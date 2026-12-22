import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * The factory's write-side routes (project/code-factory.md, f-wlr5dc and
 * f-h1nykc): add, send, status, answer and triage, for the board under
 * /api/factory/* and for sessions under /api/agent/factory/* (loopback plus
 * the caller's session token; a cwd naming another project is 403). The
 * intake model, the track branch and the worktree commit are fakes; the plan
 * is a real PROJECT.md in a temp folder (writes that need git are covered by
 * factory-intake.test.ts).
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-routes-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { saveRunState, ensureRunState, getRunState } = await import('../src/server/factory/run-state.js');
const { insertMerge } = await import('../src/server/factory/merge-queue-store.js');
const { isInside } = await import('../src/server/utils/paths.js');
const { ProjectStoreError } = await import('../src/server/projects/project-store.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

const DOC = `## Track: Alpha
- [x] \`f-aaaaaa\` Done already
- [ ] \`f-bbbbbb\` P1 Build it → project/alpha.md
- [ ] \`f-cccccc\` Test it

## Track: Empty
- [x] \`f-dddddd\` All done
`;

let project: string;
let other: string;
let app: FastifyInstance;
let asked: string[];
let reply: string;
let branched: string[];
let dirty: string[] | null;
/** What making the track branch throws, when a test sets it. */
let refusal: Error | null;
/** Spec texts the send reads, by path. */
let specs: Record<string, string>;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-wt': 'sess-wt', 'tok-lost': 'sess-lost', 'tok-kid': 'sess-kid' };

function deps(): FactoryRouteDeps {
  const wt = join(project, '.wt-alpha');
  return {
    intake: { ask: async (_cwd, prompt) => (asked.push(prompt), reply) },
    send: {
      ensureTrackBranch: async (_p, track) => {
        if (refusal) throw refusal;
        branched.push(track);
        return { branch: 'track/alpha-1234', worktreePath: wt } as never;
      },
      commitPlanning: async () => dirty,
      readSpec: (_wt, spec) => specs[spec] ?? null,
    },
    findProject: (cwd) => (cwd === project ? { cwd: project } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
    getSession: (id) =>
      ({
        'sess-main': { id, cwd: project },
        'sess-wt': { id, cwd: wt },
        // A session sess-main started (spawned_by): refused every triage action.
        'sess-kid': { id, cwd: project, spawnedBy: 'sess-main' },
      } as Record<string, SessionMetadata>)[id] ?? null,
    trackOfFolder: (cwd) => (cwd === wt ? 'Alpha' : null),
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
  getDatabase().exec(
    'DELETE FROM factory_merges; DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_check_results; DELETE FROM factory_build_reports; DELETE FROM factory_session_claims'
  );
  project = mkdtempSync(join(tmpdir(), 'cr-factory-routes-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-factory-routes-other-'));
  writeFileSync(join(project, 'PROJECT.md'), DOC);
  asked = [];
  reply = JSON.stringify({ features: [{ title: 'Loose thing', requirements: ['one'], mockupFirst: true }] });
  branched = [];
  dirty = null;
  refusal = null;
  specs = {};
  app = Fastify();
  registerFactoryRoutes(app, deps());
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}, remoteAddress?: string) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers, ...(remoteAddress ? { remoteAddress } : {}) });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('a refused plan file', () => {
  it.each([
    ['the board', '/api/factory/send', () => ({ cwd: project, track: 'Alpha' }), {}],
    ['a session', '/api/agent/factory/send', () => ({ track: 'Alpha' }), bearer('tok-main')],
  ] as const)('answers %s with its own status and message, not 500', async (_who, url, payload, headers) => {
    refusal = new ProjectStoreError('PROJECT.md leads outside the project folder through a link.', 403);
    const res = await post(url, payload(), headers);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: refusal.message });
  });
});

describe('/api/factory/send (▶ and the board)', () => {
  it("queues the track's open features as one track unit with Settings defaults", async () => {
    const res = await post('/api/factory/send', { cwd: project, track: 'Alpha' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.queued).toEqual(['f-bbbbbb', 'f-cccccc']);
    expect(body.plan).toMatchObject({ track: 'Alpha', branch: 'track/alpha-1234', review: 'track', reviewOverridden: false });
    expect(branched).toEqual(['Alpha']);
    const items = store.listItems({ projectCwd: project });
    expect(items.map((i) => [i.featureId, i.workflow, i.trackName, i.priority, i.reviewGranularity, i.modelTier])).toEqual([
      ['f-bbbbbb', 'track', 'Alpha', 1, null, null],
      ['f-cccccc', 'track', 'Alpha', 2, null, null],
    ]);

    // Sent again while its unit is in the factory: refused.
    expect((await post('/api/factory/send', { cwd: project, track: 'Alpha' })).statusCode).toBe(409);
  });

  it('sends a track again once its earlier unit closed, with its progress started over', async () => {
    await post('/api/factory/send', { cwd: project, track: 'Alpha' });
    // The earlier unit merged: handed off, its items closed.
    ensureRunState(project, 'track:Alpha');
    saveRunState(project, 'track:Alpha', { handedOffAt: new Date().toISOString() });
    store.updateItem(project, 'f-bbbbbb', { status: 'done' });
    store.updateItem(project, 'f-cccccc', { status: 'cancelled' });

    const res = await post('/api/factory/send', { cwd: project, track: 'Alpha' });
    expect(res.statusCode).toBe(200);
    expect(res.json().queued).toEqual(['f-bbbbbb', 'f-cccccc']);
    // Started over: only how it was sent is kept, for the board.
    const fresh = getRunState(project, 'track:Alpha');
    expect(fresh?.handedOffAt).toBeNull();
    expect(fresh?.progress.outcomes).toEqual({});
    expect(JSON.parse(fresh?.progress.notes.split ?? '{}')).toEqual({ reason: 'linked', lanes: 0, links: expect.any(Array) });
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual(['f-bbbbbb', 'f-cccccc']);
  });

  it('refuses what it cannot send', async () => {
    const cases: [unknown, number][] = [
      [{ track: 'Alpha' }, 400],
      [{ cwd: join(project, 'nope'), track: 'Alpha' }, 404],
      [{ cwd: project }, 400],
      [{ cwd: project, track: 'Nope' }, 404],
      [{ cwd: project, track: 'Empty' }, 400],
      [{ cwd: project, track: 'Inbox' }, 400],
      [{ cwd: project, track: 'Alpha', review: 'sometimes' }, 400],
      [{ cwd: project, track: 'Alpha', models: { 'f-bbbbbb': 'gpt-5' } }, 400],
      [{ cwd: project, track: 'Alpha', models: { 'f-aaaaaa': 'opus' } }, 400],
    ];
    for (const [payload, status] of cases) {
      const res = await post('/api/factory/send', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(status);
    }
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });

  it('refuses a worktree with uncommitted code, before queueing anything', async () => {
    dirty = ['src/half-done.ts'];
    const res = await post('/api/factory/send', { cwd: project, track: 'Alpha' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('src/half-done.ts');
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });
});

describe('/api/factory/send: lanes (project/factory-track-lanes.md)', () => {
  const LANES_DOC = `## Track: Lanes
- [x] \`f-dddddd\` The old part → project/old.md
- [ ] \`f-eeeeee\` Warn before a login ends → project/warn.md
- [ ] \`f-ffffff\` Rename the folder → project/rename.md
- [ ] \`f-gggggg\` Move the chip → project/chip.md
`;
  beforeEach(() => {
    writeFileSync(join(project, 'PROJECT.md'), `${DOC}\n${LANES_DOC}`);
    specs = {
      'project/warn.md': 'Touch `src/client/plan-usage-chip.ts`. Do it after the old part.',
      'project/rename.md': 'Rewrite `scripts/rewrite.mjs`.',
      'project/chip.md': 'Also changes `src/client/plan-usage-chip.ts`.',
    };
  });

  it('splits unlinked groups into lanes with no approval step, linked features in one lane', async () => {
    const res = await post('/api/factory/send', { cwd: project, track: 'Lanes' });
    expect(res.statusCode).toBe(200);
    const plan = res.json().plan;
    expect(plan).toMatchObject({
      split: 'split',
      lanes: [
        { lane: 1, featureIds: ['f-eeeeee', 'f-gggggg'] },
        { lane: 2, featureIds: ['f-ffffff'] },
      ],
      atOnce: 2,
    });
    expect(plan.links).toEqual([{ kind: 'file', from: 'f-eeeeee', to: 'f-gggggg', detail: 'src/client/plan-usage-chip.ts' }]);
    const lanes = Object.fromEntries(store.listItems({ projectCwd: project }).map((i) => [i.featureId, i.lane]));
    expect(lanes).toEqual({ 'f-eeeeee': 1, 'f-ffffff': 2, 'f-gggggg': 1 });
    // Each lane's order is an edge (lanes.ts chainEdges): its first feature of each is
    // ready at once, waiting only for a seat; the dispatcher claims a lane whole.
    expect(store.listDependencies(project).map((d) => [d.fromFeature, d.toFeature, d.type, d.inferred])).toEqual([
      ['f-gggggg', 'f-eeeeee', 'blocks', true],
    ]);
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual(['f-eeeeee', 'f-ffffff']);
  });

  it('keeps the track whole when sent as one agent', async () => {
    const one = await post('/api/factory/send', { cwd: project, track: 'Lanes', oneAgent: true });
    expect(one.json().plan).toMatchObject({ split: 'one-agent', lanes: [] });
    expect(store.listItems({ projectCwd: project }).every((i) => i.lane === null)).toBe(true);
  });

  it('takes declared lanes and cross-lane waits as they are', async () => {
    const res = await post('/api/factory/send', {
      cwd: project,
      track: 'Lanes',
      lanes: [['f-ffffff', 'f-eeeeee'], ['f-gggggg']],
      after: [['f-gggggg', 'f-eeeeee']],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().plan).toMatchObject({ split: 'declared', lanes: [{ lane: 1, featureIds: ['f-ffffff', 'f-eeeeee'] }, { lane: 2 }] });
    // The declared wait, then lane 1's order as declared (f-eeeeee after f-ffffff).
    expect(store.listDependencies(project).map((d) => [d.fromFeature, d.toFeature, d.type, d.inferred])).toEqual([
      ['f-gggggg', 'f-eeeeee', 'blocks', false],
      ['f-eeeeee', 'f-ffffff', 'blocks', true],
    ]);
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual(['f-ffffff']);
  });

  it('splits by hand while in Ready: renumbers in plan order, holds, and drops in-lane edges', async () => {
    await post('/api/factory/send', { cwd: project, track: 'Lanes' });
    // Sent as lanes 1 (eeeeee, gggggg) and 2 (ffffff); a stale edge inside the new lane 1.
    store.addDependency({ projectCwd: project, fromFeature: 'f-ffffff', toFeature: 'f-eeeeee', type: 'blocks' });
    const res = await post('/api/factory/tracks/lanes', {
      cwd: project,
      track: 'Lanes',
      assignment: { 'f-eeeeee': 7, 'f-ffffff': 7, 'f-gggggg': 'hold' },
    });
    expect(res.statusCode).toBe(200);
    // One lane left: one agent, the held feature out of the factory.
    expect(res.json()).toEqual({ lanes: [], held: ['f-gggggg'] });
    const items = store.listItems({ projectCwd: project });
    expect(items.map((i) => [i.featureId, i.lane])).toEqual([
      ['f-eeeeee', null],
      ['f-ffffff', null],
    ]);
    expect(store.listDependencies(project)).toEqual([]);
    expect(JSON.parse(getRunState(project, 'track:Lanes')?.progress.notes.split ?? '{}')).toMatchObject({ reason: 'by-hand', lanes: 0 });

    const again = await post('/api/factory/tracks/lanes', { cwd: project, track: 'Lanes', assignment: { 'f-eeeeee': 3, 'f-ffffff': 1 } });
    expect(again.json().lanes).toEqual([
      { lane: 1, featureIds: ['f-eeeeee'] },
      { lane: 2, featureIds: ['f-ffffff'] },
    ]);
  });

  it('refuses to split by hand once a unit has started, or an assignment that does not cover the track', async () => {
    await post('/api/factory/send', { cwd: project, track: 'Lanes' });
    for (const assignment of [{ 'f-eeeeee': 1 }, { 'f-eeeeee': 'hold', 'f-ffffff': 'hold', 'f-gggggg': 'hold' }, { 'f-eeeeee': 0, 'f-ffffff': 1, 'f-gggggg': 1 }, { 'f-zzzzzz': 1 }]) {
      const res = await post('/api/factory/tracks/lanes', { cwd: project, track: 'Lanes', assignment });
      expect(res.statusCode, JSON.stringify(assignment)).toBe(400);
    }
    expect(store.claimItem(project, 'f-ffffff', { owner: 'run:x:1', kind: 'run' }).ok).toBe(true);
    const started = await post('/api/factory/tracks/lanes', { cwd: project, track: 'Lanes', assignment: { 'f-eeeeee': 1, 'f-ffffff': 1, 'f-gggggg': 1 } });
    expect(started.statusCode).toBe(409);
    expect(store.listItems({ projectCwd: project }).map((i) => i.lane)).toEqual([1, 2, 1]);
  });

  it('refuses declared lanes that do not cover the open features exactly', async () => {
    const cases: unknown[] = [
      { lanes: [['f-eeeeee'], ['f-ffffff']] },
      { lanes: [['f-eeeeee', 'f-ffffff', 'f-gggggg'], ['f-eeeeee']] },
      { lanes: [['f-dddddd', 'f-eeeeee', 'f-ffffff', 'f-gggggg']] },
      { lanes: [[]] },
      { lanes: 'f-eeeeee' },
      { after: [['f-gggggg', 'f-eeeeee']] },
      { lanes: [['f-eeeeee', 'f-gggggg'], ['f-ffffff']], after: [['f-gggggg', 'f-eeeeee']] },
      { lanes: [['f-eeeeee', 'f-gggggg'], ['f-ffffff']], oneAgent: true },
      { oneAgent: 'yes' },
    ];
    for (const extra of cases) {
      const res = await post('/api/factory/send', { cwd: project, track: 'Lanes', ...(extra as object) });
      expect(res.statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });
});

describe('/api/factory/add', () => {
  it('files free-form text (git-less project: the working copy only) and answers features and order', async () => {
    const res = await post('/api/factory/add', { cwd: project, text: 'a loose thing, mockup first\n- one' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.features).toMatchObject([{ title: 'Loose thing', requirements: ['one'], mockupFirst: true }]);
    expect(body.order).toEqual([]);
    expect(store.getItem(project, body.features[0].featureId)?.trackName).toBe('Inbox');
    expect(asked).toHaveLength(1);
  });

  it('answers 400 for no text and 422 for text with no work', async () => {
    expect((await post('/api/factory/add', { cwd: project })).statusCode).toBe(400);
    reply = '{"features": []}';
    const res = await post('/api/factory/add', { cwd: project, text: 'hmm' });
    expect(res.statusCode).toBe(422);
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });
});

describe('hold and reopen (project/factory-stuck-and-hold.md)', () => {
  const agentStatus = async () =>
    (await app.inject({ method: 'GET', url: `/api/factory/status?cwd=${encodeURIComponent(project)}` })).json();

  it('files held work in triage, never ready to dispatch until it is released', async () => {
    expect((await post('/api/factory/add', { cwd: project, text: 'a', hold: 'yes' })).statusCode).toBe(400);
    expect(asked).toEqual([]);
    const res = await post('/api/factory/add', { cwd: project, text: 'a loose thing', hold: true });
    const id = res.json().features[0].featureId;
    expect(store.getItem(project, id)).toMatchObject({ status: 'triage', step: 'triage', held: true });
    expect(store.readyItems(project)).toEqual([]);
    expect(store.claimItem(project, id, { owner: 'run:x', kind: 'run' }).ok).toBe(false);
    expect((await agentStatus()).items).toMatchObject([{ featureId: id, held: true }]);

    expect((await post(`/api/factory/triage/${id}`, { cwd: project, action: 'accept' })).statusCode).toBe(200);
    expect(store.getItem(project, id)).toMatchObject({ status: 'open', step: null, held: false });
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual([id]);
  });

  it('a follow-up that reads like a held item is not hidden behind it', async () => {
    const held = (await post('/api/agent/factory/add', { text: 'x', hold: true }, bearer('tok-main'))).json().features[0].featureId;
    expect(store.getItem(project, held)?.held).toBe(true);
    const { fileWork } = await import('../src/server/factory/triage.js');
    const [filed] = await fileWork({ cwd: project }, ['f-bbbbbb'], [{ title: 'Loose thing again', detail: null }], { source: 'review' });
    expect(filed.duplicateOf).toBeUndefined();
  });

  const cancelled = (id = 'f-bbbbbb', workflow = 'item') => {
    store.createItem({ projectCwd: project, featureId: id, trackName: 'Alpha', workflow });
    intakeStore.insertIntake({ projectCwd: project, featureId: id, source: 'intake', detail: 'keep me' });
    store.updateItem(project, id, { status: 'cancelled' });
  };

  it('reopens a cancelled item into triage: same id, its intake, runs and findings kept, its run state new', async () => {
    cancelled();
    ensureRunState(project, 'f-bbbbbb');
    saveRunState(project, 'f-bbbbbb', { worktreePath: join(project, 'gone') });
    getDatabase()
      .prepare(`INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, started_at) VALUES ('s-old', ?, 'factory', 'f-bbbbbb', 'implement', '2026-12-01T00:00:00.000Z')`)
      .run(project);
    const res = await post('/api/factory/items/f-bbbbbb/reopen', { cwd: project });
    expect(res.statusCode).toBe(200);
    expect(store.getItem(project, 'f-bbbbbb')).toMatchObject({ status: 'triage', step: 'triage', held: false });
    expect(intakeStore.getIntake(project, 'f-bbbbbb')?.detail).toBe('keep me');
    expect(getRunState(project, 'f-bbbbbb')).toBeNull();
    expect(getDatabase().prepare(`SELECT COUNT(*) AS n FROM agent_runs WHERE session_id = 's-old'`).get()).toEqual({ n: 1 });
    // It can go round again, and only once per cancel.
    expect((await post('/api/factory/items/f-bbbbbb/reopen', { cwd: project })).statusCode).toBe(409);
    await post('/api/factory/triage/f-bbbbbb', { cwd: project, action: 'accept' });
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual(['f-bbbbbb']);
  });

  it('refuses what has nothing to reopen, and a started session', async () => {
    expect((await post('/api/factory/items/f-zzzzzz/reopen', { cwd: project })).statusCode).toBe(404);
    cancelled('f-cccccc', 'track');
    const track = await post('/api/factory/items/f-cccccc/reopen', { cwd: project });
    expect(track.statusCode).toBe(409);
    expect(track.json().error).toMatch(/send "Alpha" to the factory again/);

    // No line in PROJECT.md: dismissed, or merged into another.
    cancelled('f-gone00');
    expect((await post('/api/factory/items/f-gone00/reopen', { cwd: project })).json().error).toMatch(/no pending line/);

    cancelled();
    expect((await post('/api/agent/factory/items/f-bbbbbb/reopen', {}, bearer('tok-kid'))).statusCode).toBe(403);
    ensureRunState(project, 'f-bbbbbb');
    saveRunState(project, 'f-bbbbbb', { worktreePath: project });
    expect((await post('/api/agent/factory/items/f-bbbbbb/reopen', {}, bearer('tok-main'))).json().error).toMatch(/still has the worktree/);
    saveRunState(project, 'f-bbbbbb', { worktreePath: null });
    intakeStore.setIntakeStatus(project, 'f-bbbbbb', 'backlog');
    expect((await post('/api/factory/items/f-bbbbbb/reopen', { cwd: project })).json().error).toMatch(/in the backlog/);
    expect(store.getItem(project, 'f-bbbbbb')?.status).toBe('cancelled');
  });
});

describe('/api/factory/status, answer and triage', () => {
  it('summarises items, what they wait for, parked units with their question, and merges', async () => {
    for (const id of ['f-bbbbbb', 'f-cccccc', 'f-eeeeee']) {
      store.createItem({ projectCwd: project, featureId: id, trackName: 'Inbox', workflow: 'item' });
      intakeStore.insertIntake({ projectCwd: project, featureId: id, source: 'intake' });
    }
    store.addDependency({ projectCwd: project, fromFeature: 'f-cccccc', toFeature: 'f-bbbbbb', type: 'blocks', inferred: true });
    store.updateItem(project, 'f-bbbbbb', { status: 'parked', step: 'shape' });
    ensureRunState(project, 'f-bbbbbb');
    saveRunState(project, 'f-bbbbbb', { parkReason: 'shape: question: Which?' });
    intakeStore.updateIntake(project, 'f-bbbbbb', { question: { question: 'Which?', options: ['a', 'b'], default: 'a' } });
    store.updateItem(project, 'f-eeeeee', { status: 'done' });
    insertMerge({ projectCwd: project, kind: 'item', branch: 'factory/x', worktreePath: 'C:\\wt', baseBranch: 'main', featureIds: ['f-x'] });

    const res = await app.inject({ method: 'GET', url: `/api/factory/status?cwd=${encodeURIComponent(project)}` });
    expect(res.statusCode).toBe(200);
    const s = res.json();
    expect(s.items.map((i: { featureId: string; title: string; waitsFor: string[] }) => [i.featureId, i.title, i.waitsFor])).toEqual([
      ['f-bbbbbb', 'Build it', []],
      ['f-cccccc', 'Test it', ['f-bbbbbb']],
    ]);
    expect(s.parked).toEqual([
      {
        unitId: 'f-bbbbbb',
        featureIds: ['f-bbbbbb'],
        step: 'shape',
        reason: 'shape: question: Which?',
        question: { question: 'Which?', options: ['a', 'b'], default: 'a' },
        // Added by project/factory-status-detail.md; parked before any park row, so no kind or age.
        kind: null,
        file: null,
        since: null,
        actions: ['answer'],
      },
    ]);
    expect(s.merges).toMatchObject([{ kind: 'item', branch: 'factory/x', status: 'queued' }]);
    expect(s.closed).toEqual({ done: 1, cancelled: 0 });

    expect((await app.inject({ method: 'GET', url: '/api/factory/status' })).statusCode).toBe(400);

    const answered = await post('/api/factory/items/f-bbbbbb/answer', { cwd: project, answer: 'b' });
    expect(answered.statusCode).toBe(200);
    expect(intakeStore.getIntake(project, 'f-bbbbbb')?.answer).toBe('b');
    expect(store.getItem(project, 'f-bbbbbb')?.status).toBe('open');
    expect((await post('/api/factory/items/f-bbbbbb/answer', { cwd: project, answer: 'b' })).statusCode).toBe(409);
    expect((await post('/api/factory/items/f-bbbbbb/answer', { cwd: project })).statusCode).toBe(400);
    expect((await post('/api/factory/items/f-zzzzzz/answer', { cwd: project, answer: 'x' })).statusCode).toBe(404);
  });

  it('settles triage items and refuses the rest', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-bbbbbb', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    expect((await post('/api/factory/triage/f-bbbbbb', { cwd: project, action: 'later' })).statusCode).toBe(400);
    const res = await post('/api/factory/triage/f-bbbbbb', { cwd: project, action: 'accept' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ featureId: 'f-bbbbbb', action: 'accept', item: { status: 'open' } });
    expect((await post('/api/factory/triage/f-bbbbbb', { cwd: project, action: 'accept' })).statusCode).toBe(409);
    expect((await post('/api/factory/triage/f-zzzzzz', { cwd: project, action: 'accept' })).statusCode).toBe(404);
  });
});

describe('/api/agent/factory/* (sessions)', () => {
  it('refuses a request off loopback, without a token, or with an unknown one', async () => {
    const off = await post('/api/agent/factory/send', { track: 'Alpha' }, bearer('tok-main'), '100.64.0.9');
    expect(off.statusCode).toBe(403);
    expect((await post('/api/agent/factory/send', { track: 'Alpha' })).statusCode).toBe(401);
    expect((await post('/api/agent/factory/send', { track: 'Alpha' }, bearer('tok-nope'))).statusCode).toBe(401);
    expect((await post('/api/agent/factory/send', { track: 'Alpha' }, bearer('tok-lost'))).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/agent/factory/status' })).statusCode).toBe(401);
    expect(store.listItems({ projectCwd: project })).toEqual([]);
  });

  it("works on the caller's project only: a cwd naming another is 403", async () => {
    const res = await post('/api/agent/factory/add', { cwd: other, text: 'x' }, bearer('tok-main'));
    expect(res.statusCode).toBe(403);
    expect(asked).toEqual([]);
    const status = await app.inject({ method: 'GET', url: `/api/agent/factory/status?cwd=${encodeURIComponent(other)}`, headers: bearer('tok-main') });
    expect(status.statusCode).toBe(403);
  });

  it("sends the caller's own track when none is named, with its overrides", async () => {
    const res = await post('/api/agent/factory/send', { review: 'feature', models: { 'f-cccccc': 'opus' } }, bearer('tok-wt'));
    expect(res.statusCode).toBe(200);
    expect(res.json().plan).toMatchObject({ track: 'Alpha', review: 'feature', reviewOverridden: true });
    expect(store.getItem(project, 'f-cccccc')).toMatchObject({ modelTier: 'opus', reviewGranularity: 'feature' });
    // From the main checkout there is no track to default to.
    expect((await post('/api/agent/factory/send', {}, bearer('tok-main'))).statusCode).toBe(400);
  });

  it('adds work, discovered work into triage, and reads status, answers and triage', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'item' });
    const added = await post('/api/agent/factory/add', { text: 'found a bug', discoveredFrom: ['f-bbbbbb'] }, bearer('tok-main'));
    expect(added.statusCode).toBe(200);
    const id = added.json().features[0].featureId;
    expect(store.getItem(project, id)?.status).toBe('triage');
    expect((await post('/api/agent/factory/add', { text: 'x', discoveredFrom: ['nope'] }, bearer('tok-main'))).statusCode).toBe(400);

    const status = await app.inject({ method: 'GET', url: '/api/agent/factory/status', headers: bearer('tok-main') });
    expect(status.statusCode).toBe(200);
    expect(status.json().items.map((i: { featureId: string }) => i.featureId)).toEqual(['f-bbbbbb', id]);

    const triaged = await post(`/api/agent/factory/triage/${id}`, { action: 'accept' }, bearer('tok-main'));
    expect(triaged.statusCode).toBe(200);
    expect(store.getItem(project, id)?.status).toBe('open');

    const answer = await post('/api/agent/factory/items/f-bbbbbb/answer', { answer: 'x' }, bearer('tok-main'));
    expect(answer.statusCode).toBe(409);
  });
});

describe('triage resolve (project/triage-resolve.md)', () => {
  const plan = () => readFileSync(join(project, 'PROJECT.md'), 'utf8');
  const triage = (...ids: string[]) =>
    ids.forEach((id) => store.createItem({ projectCwd: project, featureId: id, trackName: 'Alpha', workflow: 'item', status: 'triage', step: 'triage' }));
  const resolve = (id: string, body: Record<string, unknown>, token = 'tok-main') =>
    post(`/api/agent/factory/triage/${id}`, { action: 'resolve', ...body }, bearer(token));

  it('keeps the line, ticks it, sets the item done and stores the note; a ticked line stays ticked', async () => {
    triage('f-bbbbbb', 'f-aaaaaa');
    const res = await resolve('f-bbbbbb', { note: '  fixed in 61d487e ', others: ['f-aaaaaa'] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ featureId: 'f-bbbbbb', action: 'resolve', resolved: ['f-bbbbbb', 'f-aaaaaa'], item: { status: 'done', step: null } });
    expect(plan()).toContain('- [x] `f-bbbbbb` P1 Build it → project/alpha.md');
    expect(plan()).toContain('- [x] `f-aaaaaa` Done already');
    expect(plan()).toContain('- [ ] `f-cccccc` Test it');
    for (const id of ['f-bbbbbb', 'f-aaaaaa']) {
      expect(store.getItem(project, id)).toMatchObject({ status: 'done', step: null, claimOwner: null, leaseExpiresAt: null });
      const row = intakeStore.getIntake(project, id);
      expect(row?.resolutionNote).toBe('fixed in 61d487e');
      expect(row?.resolvedAt).toBeTruthy();
      expect(row?.status).toBeNull();
    }
  });

  it('closes an item whose line is gone, and keeps an existing intake row', async () => {
    triage('f-gone11');
    intakeStore.insertIntake({ projectCwd: project, featureId: 'f-gone11', source: 'review', detail: 'seen in a.ts' });
    const before = plan();
    const res = await resolve('f-gone11', { note: 'already fixed by f-lcysg1' });
    expect(res.statusCode).toBe(200);
    expect(plan()).toBe(before);
    expect(intakeStore.getIntake(project, 'f-gone11')).toMatchObject({ source: 'review', detail: 'seen in a.ts', resolutionNote: 'already fixed by f-lcysg1' });
  });

  it('refuses the whole call when one id is unknown (404) or not in triage (409), changing nothing', async () => {
    triage('f-bbbbbb');
    store.createItem({ projectCwd: project, featureId: 'f-cccccc', trackName: 'Alpha', workflow: 'item' });
    const before = plan();
    expect((await resolve('f-bbbbbb', { note: 'x', others: ['f-zzzzzz'] })).statusCode).toBe(404);
    const busy = await resolve('f-bbbbbb', { note: 'x', others: ['f-cccccc'] });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toContain('f-cccccc');
    expect((await resolve('f-zzzzzz', { note: 'x', others: ['f-bbbbbb'] })).statusCode).toBe(404);
    expect((await resolve('f-bbbbbb', { note: 'x', others: ['not-an-id'] })).statusCode).toBe(400);
    expect(plan()).toBe(before);
    expect(store.getItem(project, 'f-bbbbbb')?.status).toBe('triage');
    expect(intakeStore.getIntake(project, 'f-bbbbbb')).toBeNull();
  });

  it('requires a one-line note of at most 500 characters (400)', async () => {
    triage('f-bbbbbb');
    const before = plan();
    for (const note of [undefined, '', '   ', 7, 'two\nlines', 'x'.repeat(501)]) {
      expect((await resolve('f-bbbbbb', note === undefined ? {} : { note })).statusCode).toBe(400);
    }
    expect(plan()).toBe(before);
    expect(store.getItem(project, 'f-bbbbbb')?.status).toBe('triage');
  });

  it('refuses a non-triage item (409)', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'item' });
    expect((await resolve('f-bbbbbb', { note: 'fixed' })).statusCode).toBe(409);
    store.updateItem(project, 'f-bbbbbb', { status: 'done' });
    expect((await resolve('f-bbbbbb', { note: 'fixed' })).statusCode).toBe(409);
  });

  it('refuses a started session every triage action (403)', async () => {
    triage('f-bbbbbb');
    const before = plan();
    for (const action of ['resolve', 'accept', 'backlog', 'dismiss', 'merge']) {
      const res = await post('/api/agent/factory/triage/f-bbbbbb', { action, note: 'fixed', others: ['f-cccccc'] }, bearer('tok-kid'));
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatch(/started session/);
    }
    expect(plan()).toBe(before);
    expect(store.getItem(project, 'f-bbbbbb')?.status).toBe('triage');
  });

  it('takes resolve on the board route too', async () => {
    triage('f-cccccc');
    expect((await post('/api/factory/triage/f-cccccc', { cwd: project, action: 'resolve' })).statusCode).toBe(400);
    const res = await post('/api/factory/triage/f-cccccc', { cwd: project, action: 'resolve', note: 'fixed in abc1234' });
    expect(res.statusCode).toBe(200);
    expect(plan()).toContain('- [x] `f-cccccc` Test it');
    expect(intakeStore.getIntake(project, 'f-cccccc')?.resolutionNote).toBe('fixed in abc1234');
  });

  it('takes a resolved item out of its duplicate group, ungrouping a group of one', async () => {
    triage('f-bbbbbb', 'f-cccccc');
    for (const id of ['f-bbbbbb', 'f-cccccc']) intakeStore.insertIntake({ projectCwd: project, featureId: id, source: 'discovered' });
    intakeStore.setDupGroup(project, ['f-bbbbbb', 'f-cccccc'], 'f-bbbbbb');
    expect((await resolve('f-bbbbbb', { note: 'fixed' })).statusCode).toBe(200);
    expect(intakeStore.getIntake(project, 'f-bbbbbb')?.dupGroup).toBeNull();
    expect(intakeStore.getIntake(project, 'f-cccccc')?.dupGroup).toBeNull();
  });

  it('lets the main session still dismiss and backlog through the agent route', async () => {
    triage('f-bbbbbb', 'f-cccccc');
    expect((await post('/api/agent/factory/triage/f-bbbbbb', { action: 'backlog' }, bearer('tok-main'))).statusCode).toBe(200);
    expect(intakeStore.getIntake(project, 'f-bbbbbb')?.status).toBe('backlog');
    expect((await post('/api/agent/factory/triage/f-cccccc', { action: 'dismiss' }, bearer('tok-main'))).statusCode).toBe(200);
    expect(plan()).not.toContain('f-cccccc');
  });
});
