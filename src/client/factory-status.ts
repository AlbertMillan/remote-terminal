import { html, type SafeHtml } from './html-utils.js';
import type { CardState } from './factory-workflow.js';
import { claimStatus } from './factory-claims.js';
import type { FactoryDispatchState, FactoryParkKind, FactoryUnitSummary } from '../shared/protocol.js';

/**
 * Park history on the board (project/factory-park-history.md): each card's one
 * status line, the drawer's failure line with Retry, and the header's Pause switch
 * and bar. A status line is an icon and a colour, the step or what it waits on, and
 * an age that keeps counting; never reason text, exit codes or buttons (the drawer
 * has those). States it doesn't cover keep the card's headline (factory-workflow.ts).
 */

/** "12m", "1h51m", "8h", "6d": how long the card's state has lasted. */
export function ageText(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const mins = Math.max(0, Math.floor((now - t) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 2) return `${hours}h${String(mins % 60).padStart(2, '0')}m`;
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** What a failure park says it did, in two or three words. */
const FAILURE_WORDS: Partial<Record<FactoryParkKind, string>> = {
  'failed-launch': "didn't start",
  timeout: 'timed out',
  killed: 'was killed',
  'step-failed': 'failed',
};

export function failureWord(kind: FactoryParkKind): string {
  return FAILURE_WORDS[kind] ?? 'failed';
}

/**
 * Parked by a failed launch, a timeout, a killed process or a failed step: the drawer
 * offers Retry, never review decisions, because no verdict exists. `?.`: a server
 * from before park history sends no `park`.
 */
export function isFailurePark(u: Pick<FactoryUnitSummary, 'status' | 'park'>): boolean {
  return u.status === 'parked' && !!u.park?.failure;
}

export type StatusTone = 'run' | 'wait' | 'you' | 'bad';

export interface StatusLine {
  tone: StatusTone;
  icon: string;
  text: string;
  /** A second line, only when what it waits on isn't moving. */
  sub: string | null;
}

/** The card's status line, or null where the headline still says it (ready, queued, merging, done, a session's hold). */
export function cardStatusLine(u: FactoryUnitSummary, state: CardState, now = Date.now()): StatusLine | null {
  // The manager asks you about it (`factory escalate`): its question, ahead of why it stopped.
  // `?.`: a server from before the manager sends no `managerAsks`.
  if (u.managerAsks) {
    const asked = ageText(u.managerAsks.at, now);
    return { tone: 'you', icon: '?', text: asked ? `manager asks you · ${asked}` : 'manager asks you', sub: u.managerAsks.question };
  }
  if (u.triage || claimStatus(u)) return null;
  const age = ageText(u.since, now);
  const withAge = (text: string) => (age ? `${text} · ${age}` : text);
  if (isFailurePark(u) && u.park) return { tone: 'bad', icon: '✕', text: withAge(failureWord(u.park.kind)), sub: null };
  // Stuck on one file (runner.ts' loop check): a fix isn't settling it, so the card names it.
  if (u.status === 'parked' && u.park?.kind === 'stuck') {
    const file = u.park.file?.replace(/\\/g, '/').split('/').pop();
    return { tone: 'bad', icon: '⟳', text: file ? `stuck · ${file}` : withAge('stuck'), sub: null };
  }
  if (state === 'you') return { tone: 'you', icon: '●', text: withAge('waiting on you'), sub: null };
  if (u.waitsFor.length > 0 && u.status === 'open') {
    const more = u.waitsFor.length > 1 ? ` +${u.waitsFor.length - 1}` : '';
    return { tone: 'wait', icon: '◷', text: withAge(`after ${u.waitsFor[0]}${more}`), sub: u.blockerNote ?? null };
  }
  if ((state === 'working' || state === 'verify') && u.step) return { tone: 'run', icon: '●', text: withAge(u.step), sub: null };
  return null;
}

/** The card's status row where a status line applies; null leaves the card's headline. */
export function renderCardStatus(u: FactoryUnitSummary, state: CardState, now = Date.now()): SafeHtml | null {
  const line = cardStatusLine(u, state, now);
  if (!line) return null;
  const icon = line.icon === '●' ? html`<span class="fb-dot ${state}"></span>` : html`<span class="fb-st-icon" aria-hidden="true">${line.icon}</span>`;
  return html`<span class="fb-st fb-line ${line.tone}">${icon}<span class="fb-st-text">${line.text}</span></span>${line.sub && html`<span class="fb-sub fb-line-sub">${line.sub}</span>`}`;
}

/**
 * The drawer's failure line, above the tabs so it shows on every tab: neutral, a thin
 * red left border, what failed in a few words and a plain Retry. Empty for other units.
 */
export function renderFailureLine(u: FactoryUnitSummary, busy: boolean): SafeHtml | '' {
  if (!isFailurePark(u) || !u.park) return '';
  const step = u.park.step ?? 'setup';
  const title = `${step.charAt(0).toUpperCase()}${step.slice(1)} ${failureWord(u.park.kind)}`;
  return html`<div class="fb-failline" role="status"><span class="fb-failline-ic" aria-hidden="true">✕</span><span class="fb-failline-tx"><b>${title}</b>${u.park.detail ? ` · ${u.park.detail}` : ''}</span><button type="button" class="btn-secondary fb-sm" data-fb="retry" ${busy ? 'disabled' : ''}>↻ Retry ${step}</button></div>`;
}

// --- Pause ------------------------------------------------------------------------------

/** The header's Running / Paused switch. `?.`: a server from before Pause sends no `pause`. */
export function renderPauseSwitch(dispatch: FactoryDispatchState | undefined, busy: boolean): SafeHtml {
  const paused = !!dispatch?.pause;
  return html`<button type="button" class="fb-pause-switch${paused ? ' paused' : ''}" role="switch" aria-checked="${String(paused)}" data-fb="pause" title="${paused ? 'Resume the factory' : 'Pause the factory: running steps finish, nothing new starts'}" ${busy ? 'disabled' : ''}><span class="fb-knob"></span><span>${paused ? 'Paused' : 'Running'}</span></button>`;
}

/** "Paused. 3 running steps finish in about 12 min, then it's safe to shut down." Empty while running. */
export function pauseBarText(dispatch: FactoryDispatchState | undefined, now = Date.now()): string {
  const pause = dispatch?.pause;
  if (!pause) return '';
  if (pause.safe || pause.running === 0) return 'Paused. Safe to shut down.';
  const steps = `${pause.running} running step${pause.running === 1 ? '' : 's'}`;
  const left = pause.finishBy ? Math.max(1, Math.round((Date.parse(pause.finishBy) - now) / 60_000)) : null;
  const when = left !== null && Number.isFinite(left) ? ` in about ${left} min` : '';
  return `Paused. ${steps} finish${pause.running === 1 ? 'es' : ''}${when}, then it's safe to shut down.`;
}

export function renderPauseBar(dispatch: FactoryDispatchState | undefined, now = Date.now()): SafeHtml | '' {
  const text = pauseBarText(dispatch, now);
  if (!text) return '';
  const safe = !!dispatch?.pause?.safe;
  return html`<div class="fb-pausebar${safe ? ' safe' : ''}" role="status">${text}</div>`;
}
