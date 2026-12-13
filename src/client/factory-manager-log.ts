import { requestJson } from './api.js';
import { html, type SafeHtml } from './html-utils.js';
import type { FactoryManagerAsk, FactoryManagerInfo } from '../shared/protocol.js';

/**
 * The factory manager on the board (project/factory-manager.md, feature 4): the Manager chip
 * in the header, "manager on N" on the needs line, the decision log that replaces the columns
 * (mockup screen 7), and the manager's lines in an item's drawer. Decisions come from
 * GET /api/factory/decisions on demand, never on a push.
 */

export interface DecisionRow {
  id: number;
  at: string;
  projectCwd: string;
  project: string;
  unitId: string | null;
  featureIds: string[];
  action: string;
  past: string;
  reason: string | null;
  note: string | null;
  kind: 'decided' | 'asked';
  actor: 'manager' | 'user' | 'session';
  /** An escalation's close: what the user said or did (older servers send neither). */
  answeredAt?: string | null;
  answer?: string | null;
}

/** "You answered: …" under an escalation the user has acted on. */
function answerLine(r: DecisionRow): SafeHtml {
  return r.kind === 'asked' && r.answeredAt ? html`<span class="fb-log-answer">You answered: ${r.answer ?? '(no text)'}</span>` : html``;
}

export type LogFilter = 'all' | 'decided' | 'asked';

interface Spend {
  day: string;
  runs: number;
  tokens: number;
  costUsd: number | null;
  note: string | null;
}

const FILTERS: { id: LogFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'decided', label: 'Decided' },
  { id: 'asked', label: 'Asked you' },
];

const STATE_TITLE: Record<FactoryManagerInfo['state'], string> = {
  watching: 'Watching: it acts when an item stops',
  acting: 'Working on a factory event',
  paused: 'Paused: events queue, it takes no factory action',
  off: 'Off: turned off in Settings → Factory → Manager, or its Claude is not running in its terminal (start claude there again)',
};

/** The header chip; null-safe: no manager, no chip. Opens the decision log. */
export function renderManagerChip(info: FactoryManagerInfo | null | undefined): SafeHtml {
  if (!info) return html``;
  const asks = info.escalations;
  return html`<button type="button" class="fb-chip fb-manager-chip" data-fb="manager-log" data-state="${info.state}" title="${STATE_TITLE[info.state]}. Open its decisions">
    <span class="fb-manager-dot" aria-hidden="true"></span>Manager · ${info.state}${asks > 0 && html`<span class="fb-manager-asks" title="${asks} question${asks === 1 ? '' : 's'} for you">${asks}</span>`}
  </button>`;
}

/** "manager on 1" on the needs line, while it is on. */
export function renderManagerOn(info: FactoryManagerInfo | null | undefined): SafeHtml {
  if (!info || info.state === 'off') return html``;
  return html`<span class="fb-needs-sep" aria-hidden="true"></span><span class="fb-manager-on" title="Items it acted on that are running again">manager on <b>${info.workingOn}</b></span>`;
}

function time(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === today.toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function costText(s: Spend): string {
  const cost = s.costUsd === null ? 'cost unknown' : `$${s.costUsd.toFixed(2)}`;
  const tokens = s.tokens >= 1_000_000 ? `${(s.tokens / 1_000_000).toFixed(1)}M` : s.tokens >= 1000 ? `${Math.round(s.tokens / 1000)}k` : String(s.tokens);
  return `Today: ${s.runs} run${s.runs === 1 ? '' : 's'} after its actions · ${tokens} tokens · ${cost}${s.note ? ` (${s.note})` : ''}`;
}

/**
 * The manager's open question in an item's drawer, above everything else: the question, its
 * suggestion, and an answer box. Any other action of yours on the item answers it too.
 */
export function renderManagerAsk(ask: FactoryManagerAsk | null | undefined, draft: string, busy: boolean): SafeHtml {
  if (!ask) return html``;
  return html`<div class="fb-ask" role="group" aria-label="The manager asks you">
    <div class="fb-ask-head"><span class="fb-ask-ic" aria-hidden="true">?</span><b>Manager asks you</b><span class="fb-manager-when">${time(ask.at)}</span></div>
    <p class="fb-ask-q">${ask.question}</p>
    ${ask.suggestion && html`<p class="fb-ask-s">It suggests: ${ask.suggestion}</p>`}
    <textarea class="fb-input fb-ask-input" rows="2" maxlength="2000" data-draft="ask:${ask.id}" placeholder="Your answer, back to the manager">${draft}</textarea>
    <div class="fb-acts">
      <button type="button" class="btn-primary fb-sm" data-fb="ask-answer" data-ask-id="${ask.id}" ${busy ? 'disabled' : ''}>Answer</button>
      ${ask.suggestion && html`<button type="button" class="btn-secondary fb-sm" data-fb="ask-suggestion" data-ask-id="${ask.id}" ${busy ? 'disabled' : ''}>Go with its suggestion</button>`}
    </div>
    <p class="fb-ask-hint">Releasing, approving or cancelling it yourself answers it too.</p>
  </div>`;
}

export class ManagerLog {
  open = false;
  filter: LogFilter = 'all';
  private rows: DecisionRow[] | null = null;
  private error: string | null = null;
  private spend: Spend | null = null;
  private byUnit = new Map<string, DecisionRow[]>();
  private loadId = 0;

  constructor(private readonly rerender: () => void) {}

  show(): void {
    this.open = true;
    void this.load();
  }

  hide(): void {
    this.open = false;
  }

  setFilter(filter: LogFilter): void {
    this.filter = filter;
    void this.load();
  }

  /** The log's rows and today's spend; the filter is the server's. */
  async load(): Promise<void> {
    const id = ++this.loadId;
    const kind = this.filter === 'all' ? '' : `&kind=${this.filter}`;
    const [log, manager] = await Promise.all([
      requestJson<{ decisions: DecisionRow[] }>(`/api/factory/decisions?actor=manager${kind}`),
      requestJson<{ spendToday?: Spend }>('/api/factory/manager'),
    ]);
    if (id !== this.loadId) return;
    this.rows = log.ok && Array.isArray(log.data.decisions) ? log.data.decisions : null;
    this.error = log.ok ? null : log.data.error || 'Could not load the decisions';
    this.spend = manager.ok ? (manager.data.spendToday ?? null) : null;
    this.rerender();
  }

  /** An item's drawer opened: its decisions by the manager, newest first. */
  async loadUnit(key: string, cwd: string, unitId: string): Promise<void> {
    const res = await requestJson<{ decisions: DecisionRow[] }>(
      `/api/factory/decisions?actor=manager&cwd=${encodeURIComponent(cwd)}&unit=${encodeURIComponent(unitId)}&limit=20`
    );
    if (!res.ok || !Array.isArray(res.data.decisions)) return;
    const before = JSON.stringify(this.byUnit.get(key) ?? []);
    this.byUnit.set(key, res.data.decisions);
    if (JSON.stringify(res.data.decisions) !== before) this.rerender();
  }

  /** "Manager: released — <reason>", newest first, in the drawer's head. */
  drawerLines(key: string): SafeHtml {
    const rows = this.byUnit.get(key) ?? [];
    if (rows.length === 0) return html``;
    return html`<div class="fb-manager-lines">${rows.map(
      (r) => html`<div class="fb-manager-line${r.kind === 'asked' ? ' asked' : ''}"><span class="fb-manager-when">${time(r.at)}</span> <b>Manager: ${r.past}</b>${r.reason && html` — ${r.reason}`}${r.note && r.kind === 'asked' && html`<div class="fb-manager-note">Its suggestion: ${r.note}</div>`}${answerLine(r)}</div>`
    )}</div>`;
  }

  render(info?: FactoryManagerInfo | null): SafeHtml {
    const rows = this.rows;
    const on = !!info && info.state !== 'off';
    return html`<div class="fb-log">
      <div class="fb-log-head">
        <button type="button" class="btn-secondary fb-sm" data-fb="log-back">← Board</button>
        <h3>Manager decisions</h3>
        ${on && html`<button type="button" class="btn-secondary fb-sm fb-manager-pause" data-fb="manager-pause" data-paused="${String(info?.state !== 'paused')}" title="${info?.state === 'paused' ? 'Let it act on factory events again' : 'Events keep queueing; it takes no factory action and is not woken. You can still talk to it.'}">${info?.state === 'paused' ? 'Resume the manager' : 'Pause the manager'}</button>`}
        <div class="fb-log-filters" role="group" aria-label="Show">${FILTERS.map(
          (f) => html`<button type="button" data-fb="log-filter" data-filter="${f.id}" aria-pressed="${String(f.id === this.filter)}">${f.label}</button>`
        )}</div>
      </div>
      ${this.spend && html`<p class="fb-log-spend">${costText(this.spend)}</p>`}
      ${this.error
        ? html`<div class="fb-empty fb-error">${this.error}</div>`
        : rows === null
          ? html`<div class="fb-empty">Loading…</div>`
          : rows.length === 0
            ? html`<div class="fb-empty">${this.filter === 'asked' ? 'It has asked you nothing yet.' : 'No decisions yet.'}</div>`
            : html`<ol class="fb-log-rows">${rows.map(
                (r) => html`<li class="fb-log-row${r.kind === 'asked' ? ' asked' : ''}">
                  <span class="fb-log-time">${time(r.at)}</span>
                  <span class="fb-log-id" title="${r.project}">${r.featureIds[0] ?? r.unitId ?? r.project}</span>
                  <span class="fb-log-what"><b>${cap(r.past)}</b>${r.reason && html`<span>${r.reason}</span>`}${r.note && html`<span class="fb-log-note">${r.kind === 'asked' ? 'Its suggestion: ' : 'Note: '}${r.note}</span>`}${answerLine(r)}</span>
                </li>`
              )}</ol>`}
    </div>`;
  }
}
