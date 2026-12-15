import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Discarding a parked merge-queue entry (f-xq6wei): the board route and `cr factory drop-merge`'s
 * agent route, refused by status and for a live unit, who and why recorded, the board and
 * `factory status` leaving it out, and a later merge of the branch a new entry. A real database
 * in a temp folder; no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-merge-discard-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const runState = await import('../src/server/factory/run-state.js');
const mergeStore = await import('../src/server/factory/merge-queue-store.js');
const { requeueMerge } = await import('../src/server/factory/merge-queue.js');
const { buildFactoryBoard } = await import('../src/server/factory/board.js');
const { registerFactoryRoutes, factoryStatus } = await import('../src/server/factory/factory-routes.js');
const { registerFactoryBoardRoutes } = await import('../src/server/factory/board-routes.js');
const { listDecisions } = await import('../src/server/manager/decisions.js');
const { isInside } = await import('../src/server/utils/paths.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

let project: string;
let other: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-kid': 'sess-kid', 'tok-other': 'sess-other' };

function deps(): FactoryRouteDeps {
  const sessions: Record<string, Partial<SessionMetadata>> = {
    'sess-main': { id: 'sess-main', cwd: project, spawnedBy: null },
    'sess-kid': { id: 'sess-kid', cwd: project, spawnedBy: 'sess-main' },
    'sess-other': { id: 'sess-other', cwd: other, spawnedBy: null },
  };
  return {
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : cwd === other ? { cwd: other } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
    getSession: (id) => (sessions[id] as SessionMetadata) ?? null,
    trackOfFolder: () => null,
  };
}

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(async () => {
  getDatabase().exec('DELETE FROM factory_merges; DELETE FROM factory_runs; DELETE FROM factory_items; DELETE FROM factory_decisions');
  project = mkdtempSync(join(tmpdir(), 'cr-discard-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-discard-other-'));
  writeFileSync(join(project, 'PROJECT.md'), '## Track: Inbox\n- [ ] `f-loose1` Loose\n');
  app = Fastify();
  registerFactoryRoutes(app, deps());
  registerFactoryBoardRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const agent = (payload: Record<string, unknown>, token = 'tok-main') =>
  app.inject({ method: 'POST', url: '/api/agent/factory/drop-merge', payload, headers: bearer(token) });
const board = (id: string, payload: unknown) => app.inject({ method: 'POST', url: `/api/factory/merges/${id}/discard`, payload: payload as object });

function entry(status: mergeStore.MergeStatus, branch = 'factory/x', featureIds: string[] = [], cwd = project) {
  const m = mergeStore.insertMerge({ projectCwd: cwd, kind: 'item', branch, worktreePath: cwd, baseBranch: 'main', featureIds });
  if (status !== 'queued') mergeStore.updateMerge(m.id, { status });
  return m;
}
const statusOf = (id: string) => mergeStore.getMerge(id)?.status;

describe('refusals', () => {
  it.each(['queued', 'holding', 'running', 'merged'] as const)('a %s entry is refused with 409 and not changed', async (status) => {
    const m = entry(status);
    const before = JSON.stringify(mergeStore.getMerge(m.id));
    const viaBoard = await board(m.id, { reason: 'stale' });
    expect(viaBoard.statusCode).toBe(409);
    const viaAgent = await agent({ target: m.id, reason: 'stale' });
    expect(viaAgent.statusCode).toBe(409);
    expect(JSON.stringify(mergeStore.getMerge(m.id))).toBe(before);
  });

  it('an entry already discarded is refused', async () => {
    const m = entry('parked');
    expect((await board(m.id, { reason: 'first' })).statusCode).toBe(200);
    expect((await board(m.id, { reason: 'again' })).statusCode).toBe(409);
    expect((await agent({ target: m.id, reason: 'again' })).statusCode).toBe(409);
    expect(mergeStore.getMerge(m.id)?.discardedReason).toBe('first');
  });

  it('the status check and the write are one conditional UPDATE', () => {
    const m = entry('parked');
    mergeStore.updateMerge(m.id, { status: 'queued' });
    expect(mergeStore.discardMerge(m.id, 'board', 'late')).toBe(false);
    expect(statusOf(m.id)).toBe('queued');
  });

  it('a missing or blank reason is 400 on both routes, and nothing changes', async () => {
    const m = entry('parked');
    for (const reason of [undefined, '', '   ', 5]) {
      expect((await board(m.id, reason === undefined ? {} : { reason })).statusCode).toBe(400);
      expect((await agent({ target: m.id, ...(reason === undefined ? {} : { reason }) })).statusCode).toBe(400);
    }
    expect(statusOf(m.id)).toBe('parked');
  });

  it('refuses a malformed id, an unknown id, another project\'s entry and a started session', async () => {
    const m = entry('parked');
    expect((await board('mq-zzz', { reason: 'x' })).statusCode).toBe(400);
    expect((await agent({ target: 'f-loose1', reason: 'x' })).statusCode).toBe(400);
    expect((await agent({ target: 'mq-0000', reason: 'x' })).statusCode).toBe(404);
    expect((await agent({ target: m.id, reason: 'x' }, 'tok-other')).statusCode).toBe(404);
    expect((await agent({ target: m.id, reason: 'x' }, 'tok-kid')).statusCode).toBe(403);
    expect(statusOf(m.id)).toBe('parked');
  });

  it('the current entry of a live handed-off unit is refused: cancel the unit instead', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-loose1', trackName: 'Inbox', workflow: 'item' });
    store.updateItem(project, 'f-loose1', { status: 'parked' });
    runState.ensureRunState(project, 'f-loose1');
    runState.saveRunState(project, 'f-loose1', { branch: 'factory/live', handedOffAt: new Date().toISOString() });
    const m = entry('parked', 'factory/live', ['f-loose1']);
    for (const res of [await board(m.id, { reason: 'x' }), await agent({ target: m.id, reason: 'x' })]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/cancel the unit instead/);
    }
    expect(statusOf(m.id)).toBe('parked');
    // Once the unit is cancelled, nothing live depends on it.
    store.updateItem(project, 'f-loose1', { status: 'cancelled' });
    expect((await board(m.id, { reason: 'x' })).statusCode).toBe(200);
  });
});

describe('a discard', () => {
  it('keeps the row with who, why and when, and logs a drop-merge decision', async () => {
    const m = entry('parked');
    const res = await agent({ target: m.id, reason: 'refused Land, nothing to retry' });
    expect(res.statusCode).toBe(200);
    const row = mergeStore.getMerge(m.id)!;
    expect(row).toMatchObject({ status: 'discarded', discardedBy: 'sess-main', discardedReason: 'refused Land, nothing to retry' });
    expect(Date.parse(row.discardedAt as string)).not.toBeNaN();
    expect(listDecisions({ projectCwd: project }).map((d) => d.action)).toContain('drop-merge');

    const b = entry('parked', 'factory/b');
    expect((await board(b.id, { reason: ' from the board ' })).statusCode).toBe(200);
    expect(mergeStore.getMerge(b.id)).toMatchObject({ discardedBy: 'board', discardedReason: 'from the board' });
  });

  it('leaves the board and factory status, and Retry merge on it is refused', async () => {
    const m = entry('parked');
    const keep = entry('parked', 'factory/keep');
    expect(buildFactoryBoard({ projectCwd: project }).merges.map((x) => x.id).sort()).toEqual([m.id, keep.id].sort());
    await board(m.id, { reason: 'stale' });
    expect(buildFactoryBoard({ projectCwd: project }).merges.map((x) => x.id)).toEqual([keep.id]);
    expect(factoryStatus({ cwd: project } as never).merges.map((x) => x.id)).toEqual([keep.id]);
    expect(requeueMerge(m.id)).toBeNull();
    expect((await app.inject({ method: 'POST', url: `/api/factory/merges/${m.id}/retry` })).statusCode).toBe(409);
    expect(statusOf(m.id)).toBe('discarded');
  });

  it('is ignored by latestMergeFor, so a later merge of the branch is a new entry', () => {
    const m = entry('parked', 'factory/again');
    mergeStore.discardMerge(m.id, 'board', 'stale');
    expect(mergeStore.latestMergeFor(project, 'factory/again')).toBeNull();
    const next = entry('queued', 'factory/again');
    expect(next.id).not.toBe(m.id);
    expect(mergeStore.latestMergeFor(project, 'factory/again')?.id).toBe(next.id);
    expect(statusOf(m.id)).toBe('discarded');
    expect(mergeStore.discardedMergeIds(project)).toEqual([m.id]);
  });
});
