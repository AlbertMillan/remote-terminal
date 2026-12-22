import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const runClaude = vi.hoisted(() => vi.fn());
vi.mock('../src/server/agent/claude-run.js', async (original) => ({
  ...(await original<typeof import('../src/server/agent/claude-run.js')>()),
  runClaude,
}));

const getActiveTrackBranch = vi.hoisted(() => vi.fn());
vi.mock('../src/server/projects/track-store.js', async (original) => ({
  ...(await original<typeof import('../src/server/projects/track-store.js')>()),
  getActiveTrackBranch,
}));

import {
  readProjectDoc,
  writeProjectDoc,
  mutateProjectDoc,
  hasProjectDoc,
  ProjectStoreError,
} from '../src/server/projects/project-store.js';
import { landPreflight } from '../src/server/projects/track-land-core.js';
import { migrateProject } from '../src/server/projects/migrate.js';
import { addFeature, allFeatures } from '../src/server/projects/project-doc-format.js';

const SAMPLE = '## Track: T\n- [ ] `f-aaa111` P1 Outside thing\n';
const DOC = 'linked/INDEX.md';

let root: string;
let dir: string;
let outside: string;

/** A junction on Windows (no privilege needed), a directory symlink elsewhere. */
const link = (target: string, path: string) => symlinkSync(target, path, 'junction');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cr-store-links-'));
  dir = join(root, 'project-dir');
  outside = join(root, 'outside');
  mkdirSync(dir);
  mkdirSync(outside);
  runClaude.mockReset();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('an index behind a link that leaves the project', () => {
  const project = () => ({ cwd: dir, doc: DOC });

  beforeEach(() => link(outside, join(dir, 'linked')));

  it('is not read', () => {
    writeFileSync(join(outside, 'INDEX.md'), SAMPLE);
    const state = readProjectDoc(project());
    expect(state).toMatchObject({ exists: false, revision: 'absent', mtimeMs: 0 });
    expect(allFeatures(state.doc)).toEqual([]);
    expect(hasProjectDoc(project())).toBe(false);
  });

  it('is not overwritten', () => {
    writeFileSync(join(outside, 'INDEX.md'), SAMPLE);
    const { doc } = readProjectDoc(project());
    addFeature(doc, { title: 'x' });
    expect(() => writeProjectDoc(project(), doc, null)).toThrow(ProjectStoreError);
    expect(() => mutateProjectDoc(project(), null, (d) => addFeature(d, { title: 'x' }))).toThrow(/outside/);
    expect(readFileSync(join(outside, 'INDEX.md'), 'utf-8')).toBe(SAMPLE);
  });

  it('is not created, however deep below the link', () => {
    const deep = { cwd: dir, doc: 'linked/new/INDEX.md' };
    for (const p of [project(), deep]) {
      expect(() => writeProjectDoc(p, readProjectDoc(p).doc, null)).toThrow(ProjectStoreError);
    }
    expect(existsSync(join(outside, 'INDEX.md'))).toBe(false);
    expect(existsSync(join(outside, 'new'))).toBe(false);
  });

  it('is refused when the link leads nowhere', () => {
    rmSync(outside, { recursive: true });
    expect(() => writeProjectDoc(project(), readProjectDoc(project()).doc, null)).toThrow(ProjectStoreError);
    expect(existsSync(outside)).toBe(false);
  });

  it.each(['main checkout', 'worktree'])('refuses Land when the %s holds the link', async (where) => {
    const clean = join(root, 'clean');
    mkdirSync(clean);
    const inMain = where === 'main checkout';
    getActiveTrackBranch.mockReturnValue({ worktreePath: inMain ? clean : dir });
    await expect(landPreflight({ cwd: inMain ? dir : clean, doc: DOC }, 'T')).rejects.toThrow(/outside/);
  });

  it('is not handed to the migration agent', async () => {
    const result = await migrateProject(project());
    expect(result.outcome).toBe('error');
    expect(result.detail).toMatch(/outside/);
    expect(runClaude).not.toHaveBeenCalled();
  });
});

describe('links that stay inside', () => {
  it('reads and writes through a linked folder of the same project', () => {
    mkdirSync(join(dir, 'real'));
    link(join(dir, 'real'), join(dir, 'linked'));
    const project = { cwd: dir, doc: DOC };
    mutateProjectDoc(project, null, (d) => addFeature(d, { title: 'Inside' }));
    expect(readFileSync(join(dir, 'real', 'INDEX.md'), 'utf-8')).toContain('Inside');
    expect(allFeatures(readProjectDoc(project).doc)).toHaveLength(1);
  });

  it('allows a project reached through a link', () => {
    const alias = join(root, 'alias');
    link(dir, alias);
    mutateProjectDoc({ cwd: alias }, null, (d) => addFeature(d, { title: 'Via alias' }));
    expect(readFileSync(join(dir, 'PROJECT.md'), 'utf-8')).toContain('Via alias');
  });
});
