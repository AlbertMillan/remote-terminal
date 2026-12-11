import { git } from '../utils/git.js';
import { getRunState } from './run-state.js';
import type { ChangedFile } from './diff-rules.js';
import type { FactoryDiffArea, FactoryDiffAreas } from '../../shared/protocol.js';

/**
 * A unit's diff grouped by area for the escalation brief (project/factory-escalation-brief.md):
 * `git diff --numstat` summed per folder, so a 30k-line unit reads as a handful of rows.
 * No agent names the areas; they are folder paths.
 */

/** Folders that only hold modules: their area goes deeper (`src/server/factory`, `crates/core/src`). */
const CONTAINERS = new Set(['src', 'lib', 'packages', 'apps', 'app', 'crates', 'modules', 'source']);
/** Folders of an area under a container; elsewhere the top folder alone (`tests`, `docs`). */
const CONTAINER_DEPTH = 3;
/** Rows the brief shows; the rest fold into one. */
export const MAX_AREAS = 8;
/** A file at the repository root. */
export const ROOT_AREA = '(root)';

/** `git diff --numstat -z --no-renames` rows: path verbatim, added plus deleted (0 for a binary file). */
export function parseNumstat(out: string): ChangedFile[] {
  return out
    .split('\0')
    .filter((row) => row.trim())
    .map((row) => {
      const [added, deleted, ...rest] = row.split('\t');
      const n = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : 0);
      return { path: rest.join('\t'), lines: n(added) + n(deleted) };
    })
    .filter((f) => f.path);
}

/** The area a changed file belongs to: its folder, cut to the top one, or deeper under `src/`-like folders. */
export function areaOf(path: string): string {
  const dirs = path.replace(/\\/g, '/').split('/').filter(Boolean).slice(0, -1);
  if (dirs.length === 0) return ROOT_AREA;
  const depth = CONTAINERS.has(dirs[0].toLowerCase()) ? CONTAINER_DEPTH : 1;
  return dirs.slice(0, depth).join('/');
}

/**
 * Changed lines per area, most first (ties by name). Past `max` rows the smallest
 * fold into one `other` row, so the brief stays one screen.
 */
export function groupByArea(files: ChangedFile[], max = MAX_AREAS): FactoryDiffArea[] {
  const by = new Map<string, FactoryDiffArea>();
  for (const f of files) {
    const area = areaOf(f.path);
    const row = by.get(area) ?? { area, lines: 0, files: 0, other: false };
    row.lines += f.lines;
    row.files += 1;
    by.set(area, row);
  }
  const rows = [...by.values()].sort((a, b) => b.lines - a.lines || a.area.localeCompare(b.area));
  if (rows.length <= max) return rows;
  const kept = rows.slice(0, max - 1);
  const rest = rows.slice(max - 1);
  return [
    ...kept,
    {
      area: `${rest.length} other areas`,
      lines: rest.reduce((s, r) => s + r.lines, 0),
      files: rest.reduce((s, r) => s + r.files, 0),
      other: true,
    },
  ];
}

export type DiffAreasError = 'none' | 'base' | 'git';

export const AREAS_ERROR: Record<DiffAreasError, string> = {
  none: 'This unit has no worktree yet',
  base: "The unit's base branch is not a branch name",
  git: "git could not diff the unit's worktree",
};

/** The unit's branch against its base (`base...HEAD`, as Open diff reads it), by area; or why not. */
export async function diffAreas(cwd: string, unit: string): Promise<FactoryDiffAreas | DiffAreasError> {
  const state = getRunState(cwd, unit);
  if (!state?.worktreePath || !state.baseBranch) return 'none';
  if (state.baseBranch.startsWith('-')) return 'base';
  const range = `${state.baseBranch}...HEAD`;
  // -z: paths verbatim, never C-quoted.
  const out = await git(state.worktreePath, ['diff', '--numstat', '-z', '--no-renames', range, '--']);
  if (out === null) return 'git';
  const files = parseNumstat(out);
  return {
    range,
    areas: groupByArea(files),
    totalLines: files.reduce((s, f) => s + f.lines, 0),
    totalFiles: files.length,
  };
}
