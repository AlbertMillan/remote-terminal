import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** The working-directory suggestions: claude-remote's own folders are never among them. */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-recent-paths-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

let rows: { cwd: string; lastAccessedAt: string }[] = [];
vi.mock('../src/server/db/queries.js', () => ({ getRecentCwds: () => rows }));
// No transcripts: the DB rows are the only source, and ~/.claude is never read.
vi.mock('../src/server/accounts.js', () => ({ allProjectsDirs: () => [] }));

const { loadConfig } = await import('../src/server/config.js');
const { getRecentPaths } = await import('../src/server/sessions/recent-paths.js');
loadConfig();

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('getRecentPaths', () => {
  it('leaves out worktrees and factory task folders, without spending the limit on them', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const project = join(dataDir, 'my-project');
    // More internal folders than the list holds, all newer than the project.
    rows = [
      { cwd: join(dataDir, 'factory', 'intake'), lastAccessedAt: at(59) },
      { cwd: join(dataDir, 'worktrees', 'tracks', 'abc123'), lastAccessedAt: at(58) },
      ...Array.from({ length: 20 }, (_, i) => ({
        cwd: join(dataDir, 'worktrees', `factory-f-${i}`),
        lastAccessedAt: at(30 + i),
      })),
      { cwd: project, lastAccessedAt: at(1) },
    ];

    expect(getRecentPaths().map((p) => p.cwd)).toEqual([project]);
  });
});
