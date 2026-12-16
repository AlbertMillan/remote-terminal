import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

// Each filing spawns git (a git-less folder: `git show` fails fast, but still a
// process on Windows); a test files several, so the 5 s default is too short under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * The size of work filed without intake and of a triage accept
 * (f-ms3dlb). Set up as factory-followups.test.ts is: a real PROJECT.md in a git-less folder.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-size-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, setFactoryConfig } = await import('../src/server/config.js');
const { startRunState, SMALL_ITEM_NOTE } = await import('../src/server/factory/small-item.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { getIntake } = await import('../src/server/factory/intake-store.js');
const triage = await import('../src/server/factory/triage.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { isInside } = await import('../src/server/utils/paths.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` Build it
- [ ] \`f-bbbbbb\` Test it
`;

let project: string;
let other: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-other': 'sess-other' };

function deps(): FactoryRouteDeps {
  return {
    intake: { ask: async () => JSON.stringify({ features: [{ title: 'Found a flaky footer test while testing' }] }) },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
    getSession: (id) =>
      ({ 'sess-main': { id, cwd: project }, 'sess-other': { id, cwd: other } } as Record<string, SessionMetadata>)[id] ?? null,
    trackOfFolder: () => null,
  };
}

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDatabase().exec('DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items');
  project = mkdtempSync(join(tmpdir(), 'cr-factory-size-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-factory-size-other-'));
  writeFileSync(join(project, 'PROJECT.md'), DOC);
  writeFileSync(join(other, 'PROJECT.md'), DOC);
  store.createItem({ projectCwd: project, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'item' });
  app = Fastify();
  registerFactoryRoutes(app, deps());
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

describe('the size of filed work and of an accept (f-ms3dlb)', () => {
  const call = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers: bearer('tok-main') });
  const file = (items: unknown[]) => call('/api/agent/factory/followups', { from: ['f-aaaaaa'], items });
  const fileOne = async (extra: Record<string, unknown> = {}) => {
    const res = await file([{ title: 'Name the retry limit', ...extra }]);
    expect(res.statusCode).toBe(200);
    return res.json()[0].featureId as string;
  };

  beforeEach(async () => {
    setFactoryConfig('runs', { smallItems: true });
  });

  afterEach(async () => {
    setFactoryConfig('runs', { smallItems: true });
  });

  it('files a follow-up with no size, or auto, as normal', async () => {
    const res = await file([{ title: 'First thing', file: 'src/retry.ts' }, { title: 'Second sized', size: 'small' }, { title: 'Third other', size: 'auto' }]);
    expect(res.statusCode).toBe(200);
    expect(res.json().map((r: { featureId: string }) => getIntake(project, r.featureId)?.size)).toEqual(['normal', 'small', 'normal']);
  });

  it('files discovered work from a step as normal, ignoring a size in an agent reply', async () => {
    const work = triage.parseDiscovered('```discovered\n[{"title": "Dead export", "size": "small"}]\n```');
    expect(work).toEqual([{ title: 'Dead export', detail: null }]);
    const [id] = await triage.fileDiscovered({ cwd: project }, 'f-aaaaaa', work);
    expect(getIntake(project, id)?.size).toBe('normal');
  });

  it('files as normal when the small-items switch is off', async () => {
    setFactoryConfig('runs', { smallItems: false });
    expect(getIntake(project, await fileOne({ size: 'small' }))?.size).toBe('normal');
  });

  it('refuses a size that is none, naming the entry, and files nothing', async () => {
    const res = await file([{ title: 'Fine' }, { title: 'Bad', size: 'tiny' }]);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('items[1]');
    expect(store.listItems({ projectCwd: project, status: ['triage'] })).toEqual([]);
  });

  it.each(['small', 'normal'])('files cr factory add --from at the size given: %s', async (size) => {
    const res = await call('/api/agent/factory/add', { text: 'found a bug', discoveredFrom: ['f-aaaaaa'], size });
    expect(res.statusCode).toBe(200);
    const id = res.json().features[0].featureId;
    expect(getIntake(project, id)).toMatchObject({ source: 'discovered', size });
  });

  it.each([
    ['session', (id: string, body: object) => call(`/api/agent/factory/triage/${id}`, body)],
    ['board', (id: string, body: object) => post(`/api/factory/triage/${id}`, { cwd: project, ...body })],
  ])('stores the size a %s accept names', async (_door, send) => {
    const id = await fileOne({ size: 'normal' });
    expect((await send(id, { action: 'accept', size: 'small' })).statusCode).toBe(200);
    expect(store.getItem(project, id)?.status).toBe('open');
    expect(getIntake(project, id)?.size).toBe('small');
  });

  it('keeps the stored size on an accept with auto or none, and lowers it on normal', async () => {
    for (const [given, stored] of [[{ size: 'auto' }, 'small'], [{}, 'small'], [{ size: 'normal' }, 'normal']] as const) {
      const res = await file([{ title: `Accepted as ${JSON.stringify(given)}`, size: 'small' }]);
      const id = res.json()[0].featureId as string;
      expect((await call(`/api/agent/factory/triage/${id}`, { action: 'accept', ...given })).statusCode).toBe(200);
      expect(getIntake(project, id)?.size).toBe(stored);
    }
  });

  it('makes the intake row when the item has none', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-norow0', trackName: 'Inbox', workflow: 'item', status: 'triage', step: 'triage' });
    expect((await call('/api/agent/factory/triage/f-norow0', { action: 'accept', size: 'small' })).statusCode).toBe(200);
    expect(getIntake(project, 'f-norow0')).toMatchObject({ source: 'intake', size: 'small' });
  });

  it('is a 400 for an invalid accept size, with nothing written', async () => {
    const id = await fileOne({ size: 'normal' });
    getDatabase().prepare('UPDATE factory_intake SET dup_group = ? WHERE feature_id = ?').run('f-group1', id);
    const before = getIntake(project, id);
    expect((await call(`/api/agent/factory/triage/${id}`, { action: 'accept', size: 'tiny' })).statusCode).toBe(400);
    expect((await post(`/api/factory/triage/${id}`, { cwd: project, action: 'accept', size: 3 })).statusCode).toBe(400);
    expect(store.getItem(project, id)).toMatchObject({ status: 'triage', step: 'triage' });
    expect(getIntake(project, id)).toEqual(before);
  });

  it('starts an item accepted small on the fast path', async () => {
    const id = await fileOne({ size: 'normal' });
    expect((await call(`/api/agent/factory/triage/${id}`, { action: 'accept', size: 'small' })).statusCode).toBe(200);
    const state = startRunState(project, { unitId: id, isTrack: false, featureIds: [id] });
    expect(state.progress.skip).toEqual(['shape', 'self-review', 'summary']);
    expect(state.progress.notes[SMALL_ITEM_NOTE]).toBe('small');
  });
});
