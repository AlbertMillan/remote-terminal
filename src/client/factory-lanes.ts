import { html, type SafeHtml } from './html-utils.js';
import type { FactoryBoardUnit, FactoryLaneLink, FactoryUnitSummary } from '../shared/protocol.js';

/**
 * Track lanes on the factory board (project/factory-track-lanes.md): lane cards
 * ("Lane n/m"), why a track split or stayed one agent, and the drawer's optional
 * split by hand while a track is still in Ready, with its warnings. The server
 * decides (send.ts, POST /api/factory/tracks/lanes); this only shows and asks.
 */

/** The card's id slot: the lane and how many its track has, else "Track", else the item's id. */
export function laneLabel(u: FactoryUnitSummary): string {
  if (!u.isTrack) return u.unitId;
  if (u.lane !== null && u.lane !== undefined) return `Lane ${u.lane}/${u.split?.lanes || '?'}`;
  return 'Track';
}

/** The card's one line on how its track was sent; '' when the board does not know. */
export function splitLine(u: FactoryUnitSummary): string {
  const s = u.split;
  if (!u.isTrack || !s) return '';
  if (u.lane !== null && u.lane !== undefined) {
    return s.reason === 'by-hand' ? 'split by you' : s.reason === 'declared' ? 'lanes from the planning session' : 'split automatically';
  }
  if (u.unitId.startsWith('track:') && s.lanes > 0) return `track review after ${s.lanes} lanes`;
  switch (s.reason) {
    case 'linked':
      return 'one agent: features linked';
    case 'one-agent':
      return 'one agent (sent that way)';
    case 'never':
      return 'one agent (Settings: never split)';
    case 'by-hand':
      return 'one agent (kept whole by you)';
    default:
      return 'one agent';
  }
}

const LINK_LABEL: Record<FactoryLaneLink['kind'], string> = {
  spec: 'same spec',
  names: 'uses',
  after: 'after',
  file: 'same file',
  'no-spec': 'no spec',
};

/** The drawer's block on why the track runs as it does, with the links found. */
export function renderSplitVerdict(u: FactoryBoardUnit): SafeHtml {
  const s = u.split;
  if (!u.isTrack || !s) return html``;
  const links = u.detail.links ?? [];
  const head =
    s.lanes > 0
      ? html`<span class="fb-chip v">${splitLine({ ...u, lane: u.lane ?? 1 })}</span> ${s.lanes} lanes, each its own agent and worktree`
      : html`<span class="fb-chip">${splitLine({ ...u, lane: null })}</span> ${s.reason === 'linked' ? 'Every feature is linked to another, so nothing runs in parallel' : 'It runs whole, as one agent'}`;
  return html`<div class="fb-verdict fb-split"><div>${head}</div>${links.length > 0 &&
    html`<ul class="fb-links">${links.map(
      (l) => html`<li><span class="fb-mono">${LINK_LABEL[l.kind] ?? l.kind}</span> ${l.from} · ${l.to} <span class="fb-path">${l.detail}</span></li>`
    )}</ul>`}</div>`;
}

/** The units of one track on the board, in board order. */
export function trackUnits(units: FactoryBoardUnit[], u: FactoryUnitSummary): FactoryBoardUnit[] {
  return units.filter((x) => x.isTrack && x.projectCwd === u.projectCwd && x.trackName === u.trackName && x.column !== 'done');
}

/**
 * Whether the drawer may offer Split by hand: every unit of the track still in Ready,
 * unclaimed, and none of them the review after lanes (the server checks again).
 */
export function canSplitByHand(units: FactoryBoardUnit[], u: FactoryUnitSummary): boolean {
  if (!u.isTrack || !u.split) return false;
  const all = trackUnits(units, u);
  return all.length > 0 && all.every((x) => x.column === 'ready' && x.status === 'open' && !x.claim && !x.mergeId && x.features.every((f) => f.state !== 'done'));
}

/** A lane number as text, or `hold`, per feature: the editor's draft. */
export type LaneDraft = Record<string, string>;

/** The draft the editor opens with: each feature where it runs now. */
export function initialDraft(units: FactoryBoardUnit[], u: FactoryUnitSummary): LaneDraft {
  const draft: LaneDraft = {};
  for (const x of trackUnits(units, u)) for (const id of x.featureIds) draft[id] = String(x.lane ?? 1);
  return draft;
}

/**
 * What the drawer warns about a split by hand: features that would run at the same
 * time and share a file (expect the resolver), and a lane that uses another's work (it
 * only waits for that merge, so it adds little speed).
 */
export function splitWarnings(draft: LaneDraft, links: FactoryLaneLink[]): string[] {
  const out: string[] = [];
  for (const l of links) {
    const a = draft[l.from];
    const b = draft[l.to];
    if (!a || !b || a === 'hold' || b === 'hold' || a === b) continue;
    if (l.kind === 'file' || l.kind === 'spec') {
      out.push(`${l.from} and ${l.to} would run at the same time and both change ${l.detail}. Expect the resolver at the merge.`);
    } else if (l.kind === 'names' || l.kind === 'after') {
      out.push(`${l.from} uses ${l.to}'s work: its lane waits for ${l.to} to merge into the track first, so it adds little speed.`);
    } else {
      out.push(`${l.from} has no spec to read, so nothing shows it is independent of ${l.to}.`);
    }
  }
  return out;
}

/** The request body for POST /api/factory/tracks/lanes. */
export function assignmentOf(draft: LaneDraft): Record<string, number | 'hold'> {
  return Object.fromEntries(Object.entries(draft).map(([id, v]) => [id, v === 'hold' ? 'hold' : Number(v)]));
}

/** The editor: every feature of the track with its lane (or Hold), the warnings, Apply and Cancel. */
export function renderSplitEditor(units: FactoryBoardUnit[], u: FactoryBoardUnit, draft: LaneDraft, busy: boolean): SafeHtml {
  const all = trackUnits(units, u);
  const titles = new Map(all.flatMap((x) => x.features.map((f) => [f.id, f.title] as const)));
  const ids = all.flatMap((x) => x.featureIds);
  const max = Math.max(2, ids.length);
  const options = (id: string) =>
    [...Array.from({ length: max }, (_, i) => String(i + 1)), 'hold'].map(
      (v) => html`<option value="${v}" ${draft[id] === v ? 'selected' : ''}>${v === 'hold' ? 'Hold' : `Lane ${v}`}</option>`
    );
  const links = all.flatMap((x) => x.detail.links ?? []);
  const unique = [...new Map(links.map((l) => [`${l.kind}|${l.from}|${l.to}`, l])).values()];
  const warnings = splitWarnings(draft, unique);
  const lanes = new Set(Object.values(draft).filter((v) => v !== 'hold'));
  return html`<h4>Split by hand</h4>
    <p class="fb-path">Optional, and only while the track is in Ready. Applying puts the lanes in the queue at once. A held feature stays unticked in PROJECT.md.</p>
    <ul class="fb-lane-edit">${ids.map(
      (id) => html`<li><span class="fb-mono">${id}</span> ${titles.get(id) ?? id}
        <select aria-label="Lane for ${id}" data-lane-for="${id}">${options(id)}</select></li>`
    )}</ul>
    ${warnings.length > 0 && html`<ul class="fb-warns">${warnings.map((w) => html`<li>${w}</li>`)}</ul>`}
    <div class="fb-acts">
      <button type="button" class="btn-primary" data-fb="apply-lanes" ${busy || lanes.size === 0 ? 'disabled' : ''}>${lanes.size > 1 ? `Apply ${lanes.size} lanes` : 'Keep one agent'}</button>
      <button type="button" class="btn-secondary" data-fb="view" data-view="main">Cancel</button>
    </div>`;
}
