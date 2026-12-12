import { html, type SafeHtml } from './html-utils.js';
import { cardStatus } from './factory-overlay.js';
import { shortAge } from './format.js';
import type { FactorySummary, FactoryUnitSummary } from '../shared/protocol.js';

/**
 * The factory's state on the project workspace: a pill per track and per feature,
 * read from the pushed `factory.summary` (no route of its own), each linking to its
 * unit's drawer on the factory board (project/workspace-factory-polish.md).
 */

export type FactoryTone = 'you' | 'run' | 'wait' | 'done';

export interface FactoryPill {
  unitKey: string;
  label: string;
  tone: FactoryTone;
  /** The overlay card's line for the same unit, as the tooltip. */
  title: string;
}

/** The server's `pathKey()`: units carry the registry's spelling of a cwd, not always ours. */
function pathKey(p: string): string {
  return p.replace(/[\\/]+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

function unitsOf(summary: FactorySummary | null, cwd: string): FactoryUnitSummary[] {
  if (!summary) return [];
  const key = pathKey(cwd);
  return summary.units.filter((u) => pathKey(u.projectCwd) === key);
}

/** Open units before done ones, then the one that needs you, then the latest. */
function mostRelevant(units: FactoryUnitSummary[]): FactoryUnitSummary | undefined {
  const rank = (u: FactoryUnitSummary) => (u.column === 'done' ? 2 : u.needsYou ? 0 : 1);
  return [...units].sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** A short pill label for where a unit is: step, waiting, parked, merging, merged; `age` adds how long it has waited on you. */
export function unitPill(unit: FactoryUnitSummary, withAge = true): FactoryPill {
  const pill = (label: string, tone: FactoryTone): FactoryPill => ({
    unitKey: unit.key,
    label,
    tone,
    title: cardStatus(unit),
  });
  if (unit.column === 'done') return pill('merged', 'done');
  if (unit.held) return pill('held', 'wait');
  if (unit.triage) return pill('triage · waiting on you', 'you');
  if (unit.needsYou) {
    const age = withAge ? shortAge(unit.updatedAt) : '';
    const where = unit.column === 'review' ? 'in review' : unit.column === 'merging' ? 'merge parked' : `parked${unit.step ? ` at ${unit.step}` : ''}`;
    return pill(`${where} · waiting on you${age ? ` · ${age}` : ''}`, 'you');
  }
  if (unit.stalled) return pill('stalled', 'you');
  switch (unit.column) {
    case 'intake':
      return pill('shaping', 'run');
    case 'ready':
      return unit.waitsFor.length > 0 ? pill(`waiting on ${unit.waitsFor[0]}`, 'wait') : pill('queued', 'wait');
    case 'running':
      if (unit.runState === 'queued') return pill(unit.queuePos ? `waiting for a seat · #${unit.queuePos}` : 'waiting for a seat', 'wait');
      return pill(unit.step ?? 'building', 'run');
    case 'review':
      return pill('in review', 'run');
    case 'merging':
      return pill(unit.mergeStatus === 'queued' ? 'merge queued' : 'merging', 'run');
  }
}

/** The pill for a track: its whole-track or lane units, the most relevant one. */
export function trackPill(summary: FactorySummary | null, cwd: string, track: string): FactoryPill | null {
  const unit = mostRelevant(unitsOf(summary, cwd).filter((u) => u.trackName === track && (u.isTrack || u.lane !== null)));
  return unit ? unitPill(unit) : null;
}

/**
 * The pill for one feature: its loose item, or the track unit working it. A track
 * unit's feature that is done says nothing (the row's own status says done); one not
 * reached yet is queued behind the one the agent is on.
 */
export function featurePill(summary: FactorySummary | null, cwd: string, featureId: string): FactoryPill | null {
  const unit = mostRelevant(unitsOf(summary, cwd).filter((u) => u.featureIds.includes(featureId)));
  if (!unit) return null;
  if (!unit.isTrack || unit.features.length === 0) return unitPill(unit);
  const state = unit.features.find((f) => f.id === featureId)?.state;
  if (unit.column === 'done' || state === 'done') return null;
  if (state === 'todo') return { unitKey: unit.key, label: 'queued', tone: 'wait', title: cardStatus(unit) };
  return unitPill(unit);
}

/** The pill as a button that opens its unit's drawer on the factory board. */
export function renderFactoryPill(pill: FactoryPill | null): SafeHtml {
  if (!pill) return html``;
  return html`<button type="button" class="pw-factory-status ${pill.tone}" data-unit-key="${pill.unitKey}"
    title="Factory: ${pill.title} — open on the board">${pill.label}</button>`;
}

/**
 * What the workspace shows from a summary for one project, as a string: a pushed
 * summary that leaves it unchanged must not re-render the board (and wipe a title
 * being typed into Add a feature). Ages are left out, or the first push of each minute
 * would; refreshPillAges() moves them instead.
 */
export function factorySignature(summary: FactorySummary | null, cwd: string): string {
  return unitsOf(summary, cwd)
    .map((u) => {
      const p = unitPill(u, false);
      return `${u.key}:${p.label}:${u.features.map((f) => f.state).join('')}`;
    })
    .sort()
    .join('\n');
}

/** Bring the ages in the drawn pills up to date in place, for a summary whose signature is unchanged. */
export function refreshPillAges(root: Element, summary: FactorySummary | null, cwd: string): void {
  const units = new Map(unitsOf(summary, cwd).map((u) => [u.key, u]));
  // Only a pill that waits on you shows an age; a track's `queued` features share its unit key.
  for (const el of root.querySelectorAll<HTMLElement>('.pw-factory-status.you[data-unit-key]')) {
    const unit = units.get(el.dataset.unitKey as string);
    if (unit) el.textContent = unitPill(unit).label;
  }
}
