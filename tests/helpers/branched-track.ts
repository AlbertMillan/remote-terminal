import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll } from 'vitest';
import type { RegistryProject } from '../../src/server/projects/registry.js';
import type { TrackBranch } from '../../src/server/projects/track-store.js';
import { removeTemp } from './run-temp.js';
import { untouchedCopyOf } from './test-repo.js';

interface Branched {
  /** The repository and the track's worktree as `ensureTrackBranch` left them. */
  repo: string;
  worktree: string;
  row: Record<string, string | number | null>;
}

/** Branched tracks of this test file, by repository content, project and track name. */
const made = new Map<string, Branched>();
let saved: string | null = null;

/**
 * `ensureTrackBranch`, for tests that only need a branched track to start from. The first call
 * for a given `testRepo` content runs the real one; later ones copy what it left (repository,
 * worktree, database row), which starts no process where the real one starts about 28
 * (docs/verify-speed.md).
 *
 * A repository the test changed first, or a track that already has a branch, gets the real one.
 * A test of branching itself calls the real one directly.
 */
export async function branchedTrack(project: RegistryProject, trackName: string): Promise<TrackBranch> {
  // Imported here: the test file sets CLAUDE_REMOTE_CONFIG before anything loads the config.
  const { ensureTrackBranch } = await import('../../src/server/projects/track-branches.js');
  const { getActiveTrackBranch } = await import('../../src/server/projects/track-store.js');
  const { getDatabase } = await import('../../src/server/db/schema.js');
  const { pathKey } = await import('../../src/server/utils/paths.js');
  const { cwd, ...rest } = project;

  const template = untouchedCopyOf(cwd);
  const rows = () =>
    getDatabase().prepare('SELECT * FROM track_branches WHERE project_key = ?').all(pathKey(cwd)) as Branched['row'][];
  if (!template || rows().length > 0) return ensureTrackBranch(project, trackName);

  const key = JSON.stringify([template, rest, trackName]);
  const ready = made.get(key);
  if (!ready) {
    const track = await ensureTrackBranch(project, trackName);
    saved ??= mkdtempSync(join(tmpdir(), 'cr-test-tracks-'));
    const dir = join(saved, String(made.size));
    const copy: Branched = { repo: join(dir, 'repo'), worktree: join(dir, 'worktree'), row: rows()[0] };
    cpSync(cwd, copy.repo, { recursive: true, preserveTimestamps: true });
    cpSync(track.worktreePath, copy.worktree, { recursive: true, preserveTimestamps: true });
    made.set(key, copy);
    return track;
  }

  const id = randomUUID();
  const worktree = join(dirname(String(ready.row.worktree_path)), id.slice(0, 8));
  rmSync(cwd, { recursive: true, force: true });
  cpSync(ready.repo, cwd, { recursive: true, preserveTimestamps: true });
  cpSync(ready.worktree, worktree, { recursive: true, preserveTimestamps: true });
  // The two files that tie a repository and its worktree together hold absolute paths.
  const admin = join(cwd, '.git', 'worktrees', basename(String(ready.row.worktree_path)));
  relink(join(admin, 'gitdir'), join(worktree, '.git'));
  relink(join(worktree, '.git'), admin, 'gitdir: ');

  const row: Branched['row'] = {
    ...ready.row,
    id,
    project_cwd: cwd,
    project_key: pathKey(cwd),
    worktree_path: worktree,
    created_at: new Date().toISOString(),
  };
  const columns = Object.keys(row);
  getDatabase()
    .prepare(`INSERT INTO track_branches (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  return getActiveTrackBranch(cwd, trackName) as TrackBranch;
}

function relink(file: string, target: string, prefix = ''): void {
  // Not a plain overwrite: git hides a worktree's `.git` file on Windows, and creating over a
  // hidden file is refused (EPERM). Both calls also fail if git ever stops writing the file.
  truncateSync(file);
  writeFileSync(file, `${prefix}${target.replaceAll('\\', '/')}\n`, { flag: 'r+' });
}

afterAll(() => {
  if (saved) removeTemp(saved);
  saved = null;
  made.clear();
});
