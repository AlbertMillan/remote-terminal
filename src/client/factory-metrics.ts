import { html, joinHtml, type SafeHtml } from './html-utils.js';
import { formatCost, formatTokens } from './format.js';
import { modelLabel, runsAgent, stepViews, type StepView } from './factory-workflow.js';
import type {
  FactoryCheckFinding,
  FactoryCheckResult,
  FactoryRunMetrics,
  FactoryUnitMetrics,
  FactoryUnitSummary,
} from '../shared/protocol.js';

/**
 * The drawer parts drawn from GET /api/factory/metrics (project/factory-board-v2.md):
 * the Overview's stepper and fix rounds, and the Runs tab. The board fetches the
 * metrics when a drawer opens, never on a board push (factory-board.ts).
 * `sessionMode` is debug only and shown nowhere here.
 */

/** Context past this is worth a look: the red line on the Runs bars. */
export const CONTEXT_WARN = 300_000;
/** The context bar's full width, in tokens; a run past it is drawn full. */
const CONTEXT_SCALE = 720_000;
/** A gap between runs at least this long gets its own "waiting" row. */
const GAP_MS = 10 * 60_000;

/** What a check's dot and chip say. Self-review `pass`, the reviewer `approve`, either `changes`. */
const VERDICT_LABEL: Record<FactoryCheckResult['verdict'], string> = { pass: 'pass', approve: 'approve', changes: 'changes' };

export function minutes(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

/** "14:16", local time. */
export function clock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** The tokens a run spent as the board counts them (input, output and cache writes); cache reads are not work. */
export function runTokens(r: FactoryRunMetrics): number {
  return r.tokens.input + r.tokens.output + r.tokens.cacheWrite;
}

// --- Stepper -----------------------------------------------------------------

const STEP_MARK: Record<StepView['state'], (v: StepView) => string> = {
  done: (v) => (v.runs > 1 ? String(v.runs) : '✓'),
  back: (v) => String(Math.max(v.runs, 1)),
  now: (v) => String(Math.max(v.runs, 1)),
  next: (v) => String(v.runs + 1),
  you: () => '!',
  verify: () => '⧗',
  todo: () => '·',
  skipped: () => '–',
};

function stepSub(v: StepView, u: FactoryUnitSummary): string {
  const model = runsAgent(v.id) ? modelLabel(u.modelTier) : null;
  switch (v.state) {
    case 'done':
      return v.id === 'verify' ? 'pass' : v.runs > 1 ? `${v.runs} runs` : 'done';
    case 'back':
      return `sent back ×${v.sentBack}`;
    case 'now':
      return `now${model ? ` · ${model}` : ''}`;
    case 'next':
      if (v.sentBack > 0) return `next · sent back ×${v.sentBack} so far`;
      return u.queuePos ? `queued #${u.queuePos}${model ? ` · ${model}` : ''}` : 'next';
    case 'you':
      return 'your call';
    case 'verify':
      return 'running';
    case 'skipped':
      return 'skipped';
    case 'todo':
      return v.id === 'review-fix' ? 'if asked' : (model ?? '');
  }
}

/** Circles, one per step: ✓ done, N runs, red ×N sent back, green now, amber your call. */
export function renderStepper(u: FactoryUnitSummary, metrics: FactoryUnitMetrics | undefined): SafeHtml {
  const views = stepViews(u, metrics?.steps);
  const at = views.findIndex((v) => v.state === 'now' || v.state === 'next' || v.state === 'you' || v.state === 'verify');
  const note = u.isTrack ? 'track workflow' : 'item workflow';
  const where = at >= 0 && u.column !== 'done' ? ` · step ${at + 1} of ${views.length}` : '';
  return html`<div class="fb-sec-head"><h4>Where it is</h4><span class="fb-path">${note}${where}</span></div>
    <ol class="fb-stepper">${views.map(
      (v) => html`<li class="${v.state}"><span class="fb-sd">${STEP_MARK[v.state](v)}</span><span class="fb-sl">${v.id}<br><small>${stepSub(v, u)}</small></span></li>`
    )}</ol>`;
}

// --- Fix rounds ----------------------------------------------------------------

interface Round {
  check: FactoryCheckResult;
  /** It sent the work back: its own `changes`, or you did after it approved. */
  sentBack: boolean;
  after: string;
}

/**
 * Every self-review and review, newest first, with what followed it: the fix run
 * it caused ("→ fix 12m · $7.92"), or your send-back after an approve.
 */
export function fixRounds(metrics: FactoryUnitMetrics): Round[] {
  const runs = [...metrics.runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const rounds = metrics.checks.map((check) => {
    const own = check.runId !== null ? runs.findIndex((r) => r.runId === check.runId) : -1;
    const next = own >= 0 ? runs[own + 1] : runs.find((r) => r.startedAt > check.createdAt);
    const fixed = !!next && (next.step === 'fix' || next.step === 'review-fix');
    // Only a reviewer's approve followed by review-fix is your send-back. A fix after a
    // self-review `pass` ran because verify failed (FIX_STEP's `when`), not because of the check.
    const byYou = fixed && next.step === 'review-fix' && check.verdict === 'approve';
    const after = fixed
      ? `${byYou ? 'you sent it back ' : ''}→ ${next.step} ${next.running ? 'running' : minutes(next.durationMs)}${next.costUsd > 0 ? ` · ${formatCost(next.costUsd)}` : ''}`
      : '';
    return { check, sentBack: check.verdict === 'changes' || byYou, after };
  });
  return rounds.reverse();
}

function findingFile(f: FactoryCheckFinding): string {
  if (!f.file) return '';
  return f.line !== null ? `${f.file}:${f.line}` : f.file;
}

/** The Overview's Fix rounds: the first round that sent it back starts open. */
export function renderFixRounds(metrics: FactoryUnitMetrics | undefined, open: Map<number, boolean>, error?: string): SafeHtml {
  if (error) return html`<div class="fb-sec-head"><h4>Fix rounds</h4><span class="fb-path">${error}</span></div>`;
  if (!metrics) return html`<div class="fb-sec-head"><h4>Fix rounds</h4><span class="fb-path">Loading…</span></div>`;
  const rounds = fixRounds(metrics);
  const back = rounds.filter((r) => r.sentBack).length;
  const firstBack = rounds.findIndex((r) => r.sentBack);
  const note = rounds.length > 0 ? `${back} of ${rounds.length} checks sent it back · newest first` : 'no checks yet';
  return html`<div class="fb-sec-head"><h4>Fix rounds</h4><span class="fb-path">${note}</span></div>
    ${rounds.map((r, i) => {
      const c = r.check;
      const n = c.findings.length;
      const isOpen = n > 0 && (open.get(c.id) ?? i === firstBack);
      return html`<div class="fb-round${isOpen ? ' open' : ''}${r.sentBack ? ' back' : ''}" data-round="${c.id}">
        <button type="button" class="fb-round-head" data-fb="toggle-round" data-round-id="${c.id}" aria-expanded="${String(isOpen)}" ${n === 0 ? 'disabled' : ''}>
          <span class="fb-rdot ${r.sentBack ? 'back' : c.step === 'review' || c.step === 'track-review' ? 'review' : 'pass'}"></span>
          <span class="fb-path">${clock(c.createdAt)}</span><b>${c.step}</b>
          <span class="fb-verd${r.sentBack ? ' back' : ''}">${VERDICT_LABEL[c.verdict]}${c.stuck ? ' · stuck' : ''}</span>
          ${n > 0 && html`<span class="fb-path">${n} finding${n === 1 ? '' : 's'}</span>`}
          <span class="fb-grow"></span><span class="fb-path">${r.after}</span>${n > 0 && html`<span class="fb-caret">${isOpen ? '▾' : '▸'}</span>`}
        </button>
        ${isOpen && c.findings.map(
          (f) => html`<div class="fb-finding"><span class="fb-sev ${f.severity}">${f.severity}</span> <b>${f.title}</b> <span class="fb-path">${findingFile(f)}</span>${f.detail && html`<br><span class="fb-muted">${f.detail}</span>`}</div>`
        )}
      </div>`;
    })}`;
}

// --- Runs ----------------------------------------------------------------------

function contextBar(r: FactoryRunMetrics): SafeHtml {
  if (r.peakContext === null) return html`<span class="fb-ctx empty"></span>`;
  const pct = (n: number) => Math.min(100, (n / CONTEXT_SCALE) * 100);
  const start = r.startContext ?? 0;
  const over = r.peakContext > CONTEXT_WARN;
  // Inline widths are layout, not data markup: numbers only, never text from the run.
  return html`<span class="fb-ctx" title="${formatTokens(start)} in → ${formatTokens(r.peakContext)} peak">
      <i class="in" style="width:${pct(start).toFixed(1)}%"></i><i class="grow${over ? ' over' : ''}" style="left:${pct(start).toFixed(1)}%;width:${Math.max(0.5, pct(r.peakContext) - pct(start)).toFixed(1)}%"></i><i class="warn" style="left:${pct(CONTEXT_WARN).toFixed(1)}%"></i>
    </span><span class="fb-path${over ? ' over' : ''}">${formatTokens(start)} → ${formatTokens(r.peakContext)}</span>`;
}

/** The Runs tab: totals, then Start | Step | Time | Tokens | Cost | Context in → peak, with waits between. */
export function renderRuns(metrics: FactoryUnitMetrics | undefined, error: string | undefined): SafeHtml {
  if (error) return html`<p class="fb-path">${error}</p>`;
  if (!metrics) return html`<p class="fb-path">Loading the runs…</p>`;
  const runs = [...metrics.runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (runs.length === 0) return html`<p class="fb-path">No agent runs yet.</p>`;
  const agentMs = runs.reduce((a, r) => a + r.durationMs, 0);
  const peak = metrics.totals.peakContext;
  const rows: SafeHtml[] = [];
  runs.forEach((r, i) => {
    const prev = runs[i - 1];
    if (prev?.endedAt) {
      const gap = Date.parse(r.startedAt) - Date.parse(prev.endedAt);
      if (gap >= GAP_MS) rows.push(html`<span class="fb-gap">${minutes(gap)} waiting</span>`);
    }
    const step = r.step === 'features' && r.featureId ? r.featureId : (r.step ?? '—');
    rows.push(html`<span class="fb-path">${clock(r.startedAt)}</span><span class="${r.step === 'features' && r.featureId ? 'fb-mono' : ''}">${step}</span>
      <span class="${r.running ? 'fb-live' : ''}">${r.running ? 'running' : String(Math.round(r.durationMs / 60_000))}</span>
      <span title="in ${formatTokens(r.tokens.input)} · out ${formatTokens(r.tokens.output)} · cache write ${formatTokens(r.tokens.cacheWrite)} · cache read ${formatTokens(r.tokens.cacheRead)}">${r.calls > 0 ? formatTokens(runTokens(r)) : '—'}</span>
      <span>${r.running ? '…' : r.unpriced && r.costUsd === 0 ? 'n/p' : formatCost(r.costUsd)}</span>
      <span class="fb-ctx-cell">${contextBar(r)}</span>`);
  });
  return html`<div class="fb-stats">
      <div><span class="fb-path">Cost, list price</span><b>${formatCost(metrics.totals.costUsd)}</b><span class="fb-path">${metrics.totals.unpriced ? 'some calls have no price' : `${metrics.totals.runs} runs`}</span></div>
      <div><span class="fb-path">Agent time</span><b>${minutes(agentMs)}</b><span class="fb-path">${runs.length} runs</span></div>
      <div><span class="fb-path">Peak context</span><b>${peak === null ? '—' : formatTokens(peak)}</b><span class="fb-path">tokens in one call</span></div>
    </div>
    <div class="fb-runs" role="table" aria-label="Runs">
      <span class="fb-th">Start</span><span class="fb-th">Step</span><span class="fb-th">Min</span><span class="fb-th">Tokens</span><span class="fb-th">Cost</span><span class="fb-th">Context in → peak</span>
      ${joinHtml(rows)}
    </div>
    <p class="fb-path fb-note">Bar: grey is context carried in, blue is grown in the run (amber past 300k, the red line). Gaps are time waiting for verify or a seat.</p>`;
}
