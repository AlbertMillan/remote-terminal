/**
 * Track lanes (project/factory-track-lanes.md): a track's features split into
 * ordered groups, one agent each, that run in parallel in their own worktrees
 * and merge back into the track's branch.
 */

/**
 * Every lane's branch starts with this (`factory/lane-<n>-<track slug>`), which is
 * how the merge queue tells a lane's merge into its track from a loose item's.
 */
export const LANE_BRANCH_PREFIX = 'factory/lane-';

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'track';

/** A lane's branch, made from its track branch. */
export function laneBranchName(trackName: string, lane: number): string {
  return `${LANE_BRANCH_PREFIX}${lane}-${slug(trackName)}`;
}

/** A lane's worktree folder name: short, as git refuses paths past ~210 chars on Windows. */
export function laneFolderName(trackBranchId: string, lane: number): string {
  return `factory-lane-${lane}-${trackBranchId.slice(0, 8)}`;
}

export function isLaneBranch(branch: string): boolean {
  return branch.startsWith(LANE_BRANCH_PREFIX);
}

/** How strong a model is, by its family; an unknown name ranks lowest. */
function modelRank(model: string): number {
  const m = model.toLowerCase();
  if (m.includes('opus')) return 3;
  if (m.includes('sonnet')) return 2;
  if (m.includes('haiku')) return 1;
  return 0;
}

/**
 * The model a unit of several features runs on: the strongest any of them asked
 * for (`--model`, or shaping's tier), the first named on a tie; null when none did.
 */
export function strongestModel(models: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const m of models) {
    if (!m) continue;
    if (best === null || modelRank(m) > modelRank(best)) best = m;
  }
  return best;
}
