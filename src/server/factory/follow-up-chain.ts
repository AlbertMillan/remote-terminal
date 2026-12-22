import { getIntake } from './intake-store.js';
import { listDependencies } from './store.js';

/**
 * Follow-ups of follow-ups. Each item's review may file what it noticed nearby, and accepted
 * one by one they never end: on 2026-12-22 one unchecked link path became six items in a
 * row, each fixing one more place. From the third follow-up in a chain on, the manager's
 * accept says which it is (manager/limits.ts `refuseChained`): a sweep of the whole codebase
 * for the shared problem, or a one-off that only happens to have been found there.
 */

/** The follow-up in a chain (1 = the first) from which the manager must choose. */
export const CHAIN_LIMIT = 3;

export const CHAIN_CHOICES = ['sweep', 'one-off'] as const;
export type ChainChoice = (typeof CHAIN_CHOICES)[number];

/** What a sweep adds to the item's requirements, so shaping plans it and the build report answers it. */
export const SWEEP_REQUIREMENT =
  'Sweep: this is one of several follow-ups of the same kind. Search the whole codebase for every other place with this problem and fix them all in this item, with one shared fix where that fits; name any place left as it is, and why.';

/** The items `featureId` was found on, nearest first, back along its longest `discovered-from` path. */
export function followUpChain(projectCwd: string, featureId: string): string[] {
  const parents = new Map<string, string[]>();
  for (const d of listDependencies(projectCwd)) {
    if (d.type === 'discovered-from') parents.set(d.fromFeature, [...(parents.get(d.fromFeature) ?? []), d.toFeature]);
  }
  const longest = new Map<string, string[]>();
  const walk = (id: string): string[] => {
    const known = longest.get(id);
    if (known) return known;
    // Merged duplicates hand their edges on, so a loop is possible: an item under way counts as no path.
    longest.set(id, []);
    let best: string[] = [];
    for (const parent of parents.get(id) ?? []) {
      const path = [parent, ...walk(parent)];
      if (path.length > best.length && !path.includes(id)) best = path;
    }
    longest.set(id, best);
    return best;
  };
  return walk(featureId);
}

/** The nearest item of `chain` that was accepted as a sweep, or null. */
export function sweepIn(projectCwd: string, chain: string[]): string | null {
  return chain.find((id) => getIntake(projectCwd, id)?.requirements.includes(SWEEP_REQUIREMENT)) ?? null;
}
