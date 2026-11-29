/**
 * Track lanes (project/factory-track-lanes.md): a track's features split into
 * ordered groups, one agent each, that run in parallel in their own worktrees
 * and merge back into the track's branch.
 */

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
