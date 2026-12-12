import { html, joinHtml, type SafeHtml } from './html-utils.js';
import type { FactoryMergeSummary, FactoryVerifyProgress, FactoryVerifyStep } from '../shared/protocol.js';

/**
 * A merge entry's verify on the board (project/factory-verify-retries.md): the
 * merging card's status line, thin bar and ✓/✕/∑ counts, and the merge drawer's
 * Tests, Steps, Timeout and Flaky blocks. Counts come only from the server's
 * reading of the runner's output; an unknown runner shows elapsed time only.
 */

/** "40s", "4m", "4m 12s" (`seconds`), "1h 5m". */
export function verifyDuration(ms: number, seconds = false): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return seconds && s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
}

const count = (n: number) => n.toLocaleString('en-US');

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** The step running now, or the last one that ran. */
function currentStep(v: FactoryVerifyProgress): FactoryVerifyStep | null {
  return v.steps.find((s) => s.status === 'running') ?? [...v.steps].reverse().find((s) => s.status !== 'pending') ?? null;
}

/** "npm test · 4m", or "re-run · sidecar.test.ts · 40s" while a re-run runs. */
function statusText(v: FactoryVerifyProgress, now: number, seconds: boolean): string {
  const step = currentStep(v);
  const elapsed = v.running ? now - Date.parse(step?.startedAt ?? v.startedAt) : (step?.durationMs ?? 0);
  const what = step?.rerunFiles ? `re-run · ${step.rerunFiles.map(baseName).join(', ')}` : v.command;
  return `${what} · ${verifyDuration(elapsed, seconds)}`;
}

function counts(v: FactoryVerifyProgress): SafeHtml | '' {
  if (v.passed === null) return '';
  return html`<span class="fb-vf-counts"><span class="fb-vf-pass" title="passed">✓ ${count(v.passed)}</span>${(v.failed ?? 0) > 0 && html`<span class="fb-vf-fail" title="failed">✕ ${count(v.failed ?? 0)}</span>`}${v.expected !== null && html`<span class="fb-vf-total" title="expected, from the last passing run">∑ ${count(v.expected)}</span>`}</span>`;
}

/** The thin bar: passed and failed against the expected total; none without one. */
function bar(v: FactoryVerifyProgress): SafeHtml | '' {
  if (v.passed === null || !v.expected) return '';
  const pct = (n: number) => `${Math.min(100, (n / (v.expected as number)) * 100).toFixed(1)}%`;
  return html`<span class="fb-vf-bar" aria-hidden="true"><i class="p" style="width:${pct(v.passed)}"></i><i class="f" style="width:${pct(v.failed ?? 0)}"></i></span>`;
}

/**
 * The verify a card shows in place of its status line: only while the entry is being
 * processed. Parked or waiting again, the card says that; the drawer keeps the counts.
 */
export function liveVerify(m: FactoryMergeSummary | undefined): FactoryVerifyProgress | null {
  return m?.status === 'running' ? (m.verify ?? null) : null;
}

/** On a merging card: what verifies now and for how long, the bar, then ✓/✕/∑. */
export function renderVerifyCard(v: FactoryVerifyProgress | null | undefined, now = Date.now()): SafeHtml | '' {
  if (!v) return '';
  const failed = !v.running && currentStep(v)?.status === 'failed';
  return html`<span class="fb-vf-card">
      <span class="fb-vf-st${failed ? ' bad' : ''}">${v.running ? html`<span class="fb-dot working"></span>` : failed ? '✕ ' : '✓ '}${statusText(v, now, false)}</span>
      ${bar(v)}${counts(v)}
    </span>`;
}

const STEP_ICON: Record<FactoryVerifyStep['status'], SafeHtml> = {
  pending: html`<span class="fb-vf-i pending" title="not run yet">○</span>`,
  running: html`<span class="fb-vf-i running" title="running">▶</span>`,
  passed: html`<span class="fb-vf-i passed" title="passed">✓</span>`,
  failed: html`<span class="fb-vf-i failed" title="failed">✕</span>`,
};

function stepRow(s: FactoryVerifyStep, v: FactoryVerifyProgress, now: number): SafeHtml {
  const live = s.status === 'running';
  const passed = live ? v.passed : s.passed;
  const failed = live ? v.failed : s.failed;
  const took = live && s.startedAt ? now - Date.parse(s.startedAt) : s.durationMs;
  const at = s.startedAt ? new Date(s.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  return html`<div class="fb-vf-step ${s.status}">${STEP_ICON[s.status]}${s.rerunFiles
      ? html`<span>re-run <code>${s.rerunFiles.map(baseName).join(', ')}</code></span>`
      : html`<code>${s.command}</code>`}<span class="fb-vf-counts">${passed !== null && html`<span class="fb-vf-pass">✓ ${count(passed)}</span>`}${(failed ?? 0) > 0 && html`<span class="fb-vf-fail">✕ ${count(failed ?? 0)}</span>`}${took !== null && html`<span class="fb-vf-total">${verifyDuration(took, true)}</span>`}</span><span class="fb-vf-at">${at}</span></div>`;
}

function timeoutLine(v: FactoryVerifyProgress): SafeHtml {
  if (v.timeoutMs <= 0) return html`No time limit (Settings → Factory).`;
  const t = verifyDuration(v.timeoutMs);
  if (v.timeoutLastPassMs !== null && v.timeoutMultiplier !== null) {
    return html`<b>${t}</b> = last pass (${verifyDuration(v.timeoutLastPassMs, true)}) ×${v.timeoutMultiplier}`;
  }
  return html`<b>${t}</b>, the fixed timeout: this command has no passing run yet.`;
}

/**
 * The merge drawer's verify: chips (command · time, ⏱ timeout), Tests (counts, the
 * file running now, each failure named as it happens, with copy and Output),
 * Steps, Timeout, and the files that were flaky in the last 7 days.
 */
export function renderVerifyDrawer(
  v: FactoryVerifyProgress | null | undefined,
  copy: (text: string) => SafeHtml | '',
  now = Date.now()
): SafeHtml | '' {
  if (!v) return '';
  const failures = v.failures;
  return html`<div class="fb-vf">
    <div class="fb-chips"><span class="fb-chip">${v.running && html`<span class="fb-dot working"></span> `}${statusText(v, now, true)}</span>${v.timeoutMs > 0 && html`<span class="fb-chip" title="Timeout: ${v.timeoutLastPassMs !== null ? `last passing verify ×${v.timeoutMultiplier}` : 'the fixed setting'}">⏱ ${verifyDuration(v.timeoutMs)}</span>`}</div>
    <h4>Tests</h4>
    <div class="fb-vf-tests">
      ${v.passed === null
        ? html`<p class="fb-path">No test counts: this command's output is not one the factory reads (cargo test, vitest). Elapsed time only.</p>`
        : html`<div class="fb-vf-big">${counts(v)}</div>${bar(v)}`}
      ${v.runningFile && html`<div class="fb-vf-now">▶ <code>${v.runningFile}</code></div>`}
      ${joinHtml(
        failures.map(
          (f) => html`<div class="fb-vf-ftest"><span class="fb-vf-fail">✕</span><span class="fb-vf-fname">${f.file && html`<code>${f.file}</code> › `}${f.name}${f.outsideDiff === true
              ? html` <span class="fb-vf-tag" title="Not in this diff: re-run once when the commands end">outside diff</span>`
              : f.outsideDiff === false
                ? html` <span class="fb-vf-tag in" title="In this diff: parks without a re-run">in diff</span>`
                : ''}</span>${copy(f.file ?? f.name)}</div>`
        )
      )}
      ${v.output && html`<details class="fb-vf-out"><summary>Output</summary><pre>${v.output}</pre></details>`}
    </div>
    <h4>Steps</h4>
    <div class="fb-vf-steps">${joinHtml(v.steps.map((s) => stepRow(s, v, now)))}</div>
    <h4>Timeout</h4>
    <div class="fb-verdict">${timeoutLine(v)}</div>
    ${v.flaky.length > 0 &&
    html`<h4>Flaky · 7 days</h4>
      <ul class="fb-vf-flaky">${joinHtml(v.flaky.map((f) => html`<li><b>${f.count}×</b> <code>${f.file}</code></li>`))}</ul>`}
  </div>`;
}
