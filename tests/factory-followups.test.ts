import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

// Each filing spawns git (a git-less folder: `git show` fails fast, but still a
// process on Windows); a test files several, so the 5 s default is too short under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Review follow-ups and triage (project/review-follow-ups.md): where each
 * filed item came from (f-l6g8m4). The plan is a real PROJECT.md in a
 * git-less temp folder, so filing writes the working copy only and no
 * repository is built (git-backed writes are factory-intake.test.ts's).
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-followups-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { getIntake } = await import('../src/server/factory/intake-store.js');
const triage = await import('../src/server/factory/triage.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { buildFactoryBoard, buildFactorySummary } = await import('../src/server/factory/board.js');
const { isInside, pathKey } = await import('../src/server/utils/paths.js');
const { parseProjectDoc, findFeature } = await import('../src/server/projects/project-doc-format.js');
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

const workingDoc = () => parseProjectDoc(readFileSync(join(project, 'PROJECT.md'), 'utf-8'));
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
  project = mkdtempSync(join(tmpdir(), 'cr-factory-followups-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-factory-followups-other-'));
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

describe('untickPlanLines (f-ndxcjy)', () => {
  it('takes back exactly the ticks it is given, and leaves other lines alone', async () => {
    const { tickPlanLines, untickPlanLines } = await import('../src/server/factory/plan-lines.js');
    writeFileSync(join(project, 'PROJECT.md'), DOC.replace('- [ ] `f-bbbbbb`', '- [x] `f-bbbbbb`'));
    const ticked = await tickPlanLines({ cwd: project }, ['f-aaaaaa', 'f-bbbbbb'], 'plan: resolve');
    expect(ticked).toEqual([{ id: 'f-aaaaaa', was: 'pending' }]);
    expect(findFeature(workingDoc(), 'f-aaaaaa')?.feature.status).toBe('done');

    expect(await untickPlanLines({ cwd: project }, ticked, 'plan: reopen')).toEqual(['f-aaaaaa']);
    expect(findFeature(workingDoc(), 'f-aaaaaa')?.feature.status).toBe('pending');
    expect(findFeature(workingDoc(), 'f-bbbbbb')?.feature.status).toBe('done');
  });

  it.each([
    ['~', 'in_progress'],
    ['!', 'blocked'],
  ])('gives a [%s] line back as %s', async (char, status) => {
    const { tickPlanLines, untickPlanLines } = await import('../src/server/factory/plan-lines.js');
    writeFileSync(join(project, 'PROJECT.md'), DOC.replace('- [ ] `f-aaaaaa`', `- [${char}] \`f-aaaaaa\``));
    const ticked = await tickPlanLines({ cwd: project }, ['f-aaaaaa'], 'plan: resolve');
    expect(ticked).toEqual([{ id: 'f-aaaaaa', was: status }]);

    await untickPlanLines({ cwd: project }, ticked, 'plan: reopen');
    expect(findFeature(workingDoc(), 'f-aaaaaa')?.feature.status).toBe(status);
  });
});

describe('a Resolve whose item moves during the plan tick (f-zjwk6g)', () => {
  const statusOf = (id: string) => store.getItem(project, id)?.status;
  const lineOf = (id: string) => findFeature(workingDoc(), id)?.feature.status;
  const file = (id: string) => store.createItem({ projectCwd: project, featureId: id, trackName: 'Alpha', workflow: 'item', status: 'triage' });

  beforeEach(() => {
    store.updateItem(project, 'f-aaaaaa', { status: 'triage' });
    file('f-bbbbbb');
  });

  // Resolve runs synchronously up to its awaited tick, so a write made right
  // after starting it lands inside that await.
  it.each(['open', 'cancelled', 'done'] as const)('refuses an item that became %s', async (status) => {
    const pending = triage.triageItem({ cwd: project }, 'f-aaaaaa', 'resolve', undefined, 'fixed already');
    store.updateItem(project, 'f-aaaaaa', { status });

    await expect(pending).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`f-aaaaaa is ${status}`) });
    expect(statusOf('f-aaaaaa')).toBe(status);
    expect(getIntake(project, 'f-aaaaaa')?.resolution ?? null).toBeNull();
    // Someone else's `done` keeps the tick; any other move takes it back.
    expect(lineOf('f-aaaaaa')).toBe(status === 'done' ? 'done' : 'pending');
  });

  it('closes none of several when one of them moved', async () => {
    const pending = triage.triageItem({ cwd: project }, 'f-aaaaaa', 'resolve', ['f-bbbbbb'], 'fixed already');
    store.updateItem(project, 'f-bbbbbb', { status: 'open' });

    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(statusOf('f-aaaaaa')).toBe('triage');
    expect(statusOf('f-bbbbbb')).toBe('open');
    expect(lineOf('f-aaaaaa')).toBe('pending');
    expect(lineOf('f-bbbbbb')).toBe('pending');
  });

  it('leaves a line that was ticked before it ticked', async () => {
    writeFileSync(join(project, 'PROJECT.md'), DOC.replace('- [ ] `f-bbbbbb`', '- [x] `f-bbbbbb`'));
    const pending = triage.triageItem({ cwd: project }, 'f-aaaaaa', 'resolve', ['f-bbbbbb'], 'fixed already');
    store.updateItem(project, 'f-aaaaaa', { status: 'open' });

    await expect(pending).rejects.toMatchObject({ status: 409 });
    expect(lineOf('f-aaaaaa')).toBe('pending');
    expect(lineOf('f-bbbbbb')).toBe('done');
  });

  it('still closes items that stayed in triage', async () => {
    const result = await triage.triageItem({ cwd: project }, 'f-aaaaaa', 'resolve', ['f-bbbbbb'], 'fixed already');
    expect(result.resolved).toEqual(['f-aaaaaa', 'f-bbbbbb']);
    expect([statusOf('f-aaaaaa'), statusOf('f-bbbbbb')]).toEqual(['done', 'done']);
    expect([lineOf('f-aaaaaa'), lineOf('f-bbbbbb')]).toEqual(['done', 'done']);
  });
});

describe('intake source (f-l6g8m4)', () => {
  it("records a step's unit, stage and run, and a finding's severity, file and line", async () => {
    const ids = await triage.fileDiscovered(
      { cwd: project },
      'f-aaaaaa',
      [
        { title: 'Footer overlaps', detail: 'seen', severity: 'important', file: 'src/app.ts', line: 12, runId: 'run-1' },
        { title: 'Dead code', detail: null },
      ],
      { unitId: 'f-aaaaaa', stage: 'implement', runId: 'run-step' }
    );
    expect(ids).toHaveLength(2);
    expect(getIntake(project, ids[0])).toMatchObject({
      source: 'discovered',
      origin: { runId: 'run-1', unitId: 'f-aaaaaa', stage: 'implement', sessionId: null },
      severity: 'important',
      file: 'src/app.ts',
      line: 12,
    });
    // An entry with no run of its own takes the step's.
    expect(getIntake(project, ids[1])).toMatchObject({ origin: { runId: 'run-step', unitId: 'f-aaaaaa' }, severity: null, file: null, line: null });
    expect(store.getItem(project, ids[0])).toMatchObject({ status: 'triage', trackName: 'Inbox' });
    expect(findFeature(workingDoc(), ids[0])?.track.name).toBe('Inbox');
  });

  it("files a review step's approve follow-ups as review work (f-kioqfw)", async () => {
    const [id] = await triage.fileDiscovered(
      { cwd: project },
      'f-aaaaaa',
      [{ title: 'Name the retry limit', detail: 'why 3', severity: 'nice', file: 'src/a.ts', line: 3, source: 'review', runId: 'sess-r' }],
      { unitId: 'f-aaaaaa', stage: 'review' }
    );
    expect(getIntake(project, id)).toMatchObject({ source: 'review', severity: 'nice', origin: { runId: 'sess-r', stage: 'review' } });
    expect(store.getItem(project, id)?.status).toBe('triage');
  });

  it('keeps only valid optional fields from an agent reply, and never its priority', () => {
    const text = '```discovered\n[{"title": "A", "severity": "huge", "file": "a.ts", "line": 0}, {"title": "B", "line": 3, "priority": 1}]\n```';
    expect(triage.parseDiscovered(text)).toEqual([
      { title: 'A', detail: null, file: 'a.ts' },
      { title: 'B', detail: null },
    ]);
  });

  it("records the filing session of cr factory add --from", async () => {
    const res = await post('/api/agent/factory/add', { text: 'found a bug', discoveredFrom: ['f-aaaaaa'] }, bearer('tok-main'));
    expect(res.statusCode).toBe(200);
    const id = res.json().features[0].featureId;
    expect(getIntake(project, id)).toMatchObject({ source: 'discovered', origin: { sessionId: 'sess-main', runId: null } });
  });

  it('reads an old row (no source columns set) as having no origin', () => {
    store.createItem({ projectCwd: project, featureId: 'f-oldrow', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    getDatabase()
      .prepare(`INSERT INTO factory_intake (project_key, feature_id, source, created_at, updated_at) VALUES (?, 'f-oldrow', 'discovered', 'x', 'x')`)
      .run(pathKey(project));
    expect(getIntake(project, 'f-oldrow')).toMatchObject({
      origin: { runId: null, unitId: null, stage: null, sessionId: null },
      severity: null,
      file: null,
      line: null,
    });
  });
});

describe('follow-ups endpoint (f-ebhtrd)', () => {
  const url = '/api/agent/factory/followups';
  const one = (title: string, extra: Record<string, unknown> = {}) => ({ title, ...extra });

  it('refuses a caller without a token (401) and a cwd naming another project (403)', async () => {
    const body = { from: ['f-aaaaaa'], items: [one('X')] };
    expect((await post(url, body)).statusCode).toBe(401);
    expect((await post(url, body, bearer('tok-nope'))).statusCode).toBe(401);
    expect((await post(url, { ...body, cwd: other }, bearer('tok-main'))).statusCode).toBe(403);
    expect(store.listItems({ projectCwd: project, status: ['triage'] })).toEqual([]);
  });

  it('files every item into triage, never open, with its source and the review it came from', async () => {
    const res = await post(
      url,
      {
        from: ['f-aaaaaa', 'f-bbbbbb'],
        unitId: 'f-aaaaaa',
        stage: 'review',
        items: [one('Name the magic number', { severity: 'nice', file: 'src/a.ts', line: 3, detail: 'why 42' }), one('Cover the error path', { priority: 1 })],
      },
      bearer('tok-main')
    );
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject([
      { index: 0, filed: true },
      { index: 1, filed: true },
    ]);
    const [a, b] = body.map((r: { featureId: string }) => r.featureId);
    expect(store.getItem(project, a)).toMatchObject({ status: 'triage', step: 'triage', trackName: 'Inbox' });
    expect(store.getItem(project, b)).toMatchObject({ status: 'triage', priority: 1 });
    expect(getIntake(project, a)).toMatchObject({
      source: 'review',
      detail: 'why 42',
      severity: 'nice',
      file: 'src/a.ts',
      line: 3,
      origin: { sessionId: 'sess-main', unitId: 'f-aaaaaa', stage: 'review', runId: null },
    });
    // Only f-aaaaaa is a factory item: the edge goes there; f-bbbbbb is a plan feature only,
    // and still recorded as what the follow-up was found on.
    expect(store.listDependencies(project, a)).toMatchObject([{ fromFeature: a, toFeature: 'f-aaaaaa', type: 'discovered-from' }]);
    expect(getIntake(project, a)?.fromFeatures).toEqual(['f-aaaaaa', 'f-bbbbbb']);
    const card = buildFactorySummary({ projectCwd: project }).units.find((u) => u.unitId === a);
    expect(card?.filed?.reporters[0].fromFeatures).toEqual(['f-aaaaaa', 'f-bbbbbb']);
    expect(findFeature(workingDoc(), b)?.feature.priority).toBe(1);
    expect(store.readyItems(project).map((i) => i.featureId)).toEqual(['f-aaaaaa']);
  });

  it('caps a request at 5 and refuses bad entries, writing nothing', async () => {
    const six = Array.from({ length: 6 }, (_, i) => one(`Thing ${i}`));
    for (const body of [
      { from: ['f-aaaaaa'], items: six },
      { from: ['f-aaaaaa'], items: [] },
      { from: ['f-aaaaaa'], items: [one('')] },
      { from: ['f-aaaaaa'], items: [one('A'), one('a')] },
      { from: ['f-aaaaaa'], items: [one('A', { severity: 'huge' })] },
      { from: ['f-aaaaaa'], items: [one('A', { line: 4 })] },
      { from: [], items: [one('A')] },
      { from: ['nope'], items: [one('A')] },
      { from: ['f-aaaaaa'], unitId: 'bogus', items: [one('A')] },
      { from: ['f-aaaaaa'], stage: 'Not A Step', items: [one('A')] },
    ]) {
      expect((await post(url, body, bearer('tok-main'))).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(store.listItems({ projectCwd: project, status: ['triage'] })).toEqual([]);
  });

  it('answers 404 for a from that is no feature of the project', async () => {
    const res = await post(url, { from: ['f-zzzzzz'], items: [one('A')] }, bearer('tok-main'));
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain('f-zzzzzz');
  });

  it('does not file a title the Inbox already has, and says which one it is', async () => {
    const first = (await post(url, { from: ['f-aaaaaa'], items: [one('Same thing')] }, bearer('tok-main'))).json();
    const again = await post(url, { from: 'f-aaaaaa', items: [one('same  thing'), one('New thing')] }, bearer('tok-main'));
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject([
      { index: 0, featureId: first[0].featureId, filed: false, duplicateOf: first[0].featureId },
      { index: 1, filed: true },
    ]);
    expect(store.listItems({ projectCwd: project, status: ['triage'] })).toHaveLength(2);
  });

  it('files from the board too, with no session', async () => {
    const res = await post('/api/factory/followups', { cwd: project, from: ['f-aaaaaa'], unitId: 'f-aaaaaa', items: [one('From the board')] });
    expect(res.statusCode).toBe(200);
    expect(getIntake(project, res.json()[0].featureId)).toMatchObject({ source: 'review', origin: { sessionId: null, unitId: 'f-aaaaaa' } });
    expect((await post('/api/factory/followups', { cwd: other, from: ['f-aaaaaa'], items: [one('X')] })).statusCode).toBe(404);
  });
});

describe('duplicate groups and merge duplicates (f-qccgol)', () => {
  const real = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'followups', 'duplicates.json'), 'utf-8')).items as {
    featureId: string;
    title: string;
    detail: string | null;
  }[];
  const pick = (id: string) => {
    const r = real.find((i) => i.featureId === id) as { title: string; detail: string | null };
    return { title: r.title, detail: r.detail ?? undefined };
  };
  const file = async (items: unknown[], token = 'tok-main') => {
    const res = await post('/api/agent/factory/followups', { from: ['f-aaaaaa'], items }, bearer(token));
    expect(res.statusCode).toBe(200);
    return res.json() as { featureId: string; duplicateOf?: string }[];
  };

  it('groups the real port-race reports as they are filed, and leaves an unrelated one alone', async () => {
    const [first] = await file([pick('f-6w9s3y')]);
    const [second, unrelated] = await file([pick('f-8eh29h'), pick('f-dwmn07')]);
    expect(second.duplicateOf).toBe(first.featureId);
    expect(unrelated.duplicateOf).toBeUndefined();
    // The third names the first by its id in the other project: grouped by its words and file instead.
    const [third] = await file([{ title: 'Integration tests: a mid-test connection reset', detail: 'same port race in crates/daemon/tests/sidecar.rs' }]);
    expect(third.duplicateOf).toBe(first.featureId);
    expect(getIntake(project, first.featureId)?.dupGroup).toBe(first.featureId);
    expect(getIntake(project, third.featureId)?.dupGroup).toBe(first.featureId);
    expect(getIntake(project, unrelated.featureId)?.dupGroup).toBeNull();

    const board = buildFactorySummary({ projectCwd: project });
    const card = board.units.find((u) => u.unitId === first.featureId);
    expect(card?.filed).toMatchObject({
      source: 'review',
      duplicates: [second.featureId, third.featureId],
      reporters: [{ featureId: first.featureId, source: 'review', sessionId: 'sess-main', fromFeatures: ['f-aaaaaa'] }],
    });
    expect(board.units.find((u) => u.unitId === unrelated.featureId)?.filed?.duplicates).toEqual([]);
    expect(board.units.find((u) => u.unitId === 'f-aaaaaa')?.filed).toBeNull();
  });

  it('groups work intake files into triage (cr factory add --from) with what waits there', async () => {
    const [first] = await file([{ title: 'Flaky footer test again', detail: null }]);
    const res = await post('/api/agent/factory/add', { text: 'x', discoveredFrom: ['f-aaaaaa'] }, bearer('tok-main'));
    const id = res.json().features[0].featureId;
    // The fake intake files "Found a flaky footer test while testing": three words shared.
    expect(getIntake(project, id)?.dupGroup).toBe(first.featureId);
  });

  it('never groups an item filed on hold, nor merges one away with its twin', async () => {
    const [first] = await file([{ title: 'Flaky footer test again', detail: null }]);
    const res = await post('/api/agent/factory/add', { text: 'x', discoveredFrom: ['f-aaaaaa'], hold: true }, bearer('tok-main'));
    const id = res.json().features[0].featureId;
    expect(store.getItem(project, id)).toMatchObject({ status: 'triage', held: true });
    expect(getIntake(project, id)?.dupGroup).toBeNull();
    // Grouped by an earlier server: the group's Merge still leaves it alone.
    getDatabase().prepare('UPDATE factory_intake SET dup_group = ? WHERE feature_id IN (?, ?)').run(first.featureId, first.featureId, id);
    expect((await post(`/api/factory/triage/${first.featureId}`, { cwd: project, action: 'merge' })).statusCode).toBe(409);
    expect(store.getItem(project, id)).toMatchObject({ status: 'triage', held: true });
  });

  it('takes a dismissed item out of its group, and a group of one is no group', async () => {
    const [a] = await file([pick('f-dwmn07')]);
    const [b] = await file([pick('f-klcqxh')]);
    expect(getIntake(project, b.featureId)?.dupGroup).toBe(a.featureId);
    const res = await post(`/api/factory/triage/${b.featureId}`, { cwd: project, action: 'dismiss' });
    expect(res.statusCode).toBe(200);
    expect(getIntake(project, b.featureId)?.dupGroup).toBeNull();
    expect(getIntake(project, a.featureId)?.dupGroup).toBeNull();
  });

  it('never lists an item as its own duplicate, in any group size, on the board or the pushed feed', async () => {
    await file([pick('f-6w9s3y')]);
    await file([pick('f-8eh29h'), pick('f-dwmn07')]);
    await file([{ title: 'Integration tests: a mid-test connection reset', detail: 'same port race in crates/daemon/tests/sidecar.rs' }]);
    await file([pick('f-klcqxh')]);
    for (const units of [buildFactoryBoard({ projectCwd: project }).units, buildFactorySummary({ projectCwd: project }).units]) {
      const triage = units.filter((u) => u.triage);
      expect(triage.map((u) => (u.filed?.duplicates.length ?? 0) + 1).sort()).toEqual([2, 2, 3, 3, 3]);
      for (const u of triage) expect(u.filed?.duplicates).not.toContain(u.unitId);
    }
  });

  it('takes an item that is not a duplicate out of its group and leaves it waiting', async () => {
    const [a] = await file([pick('f-dwmn07')]);
    const [b] = await file([pick('f-klcqxh')]);
    const res = await post(`/api/factory/triage/${b.featureId}`, { cwd: project, action: 'separate' });
    expect(res.statusCode).toBe(200);
    expect(store.getItem(project, b.featureId)?.status).toBe('triage');
    // A group of one is no group.
    expect(getIntake(project, a.featureId)?.dupGroup).toBeNull();
    expect(getIntake(project, b.featureId)?.dupGroup).toBeNull();
    expect((await post(`/api/factory/triage/${b.featureId}`, { cwd: project, action: 'separate' })).statusCode).toBe(409);
  });

  it("gives the board the finding's body, and leaves it out of the pushed feed", async () => {
    const [a] = await file([{ title: 'Alpha thing', detail: 'The gate is skipped in `auth.ts`.' }]);
    expect(buildFactoryBoard({ projectCwd: project }).units.find((u) => u.unitId === a.featureId)?.detail.filedDetail).toBe('The gate is skipped in `auth.ts`.');
    expect(JSON.stringify(buildFactorySummary({ projectCwd: project }))).not.toContain('The gate is skipped');
  });

  it('merges a group into one survivor, keeping every report and found-on edge', async () => {
    store.createItem({ projectCwd: project, featureId: 'f-bbbbbb', trackName: 'Alpha', workflow: 'item' });
    const [a] = await file([pick('f-dwmn07')]);
    const res = await post('/api/agent/factory/followups', { from: ['f-bbbbbb'], items: [pick('f-klcqxh')] }, bearer('tok-main'));
    const [b] = res.json();
    expect(b.duplicateOf).toBe(a.featureId);

    const merged = await post(`/api/factory/triage/${a.featureId}`, { cwd: project, action: 'merge' });
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toMatchObject({ featureId: a.featureId, action: 'merge', merged: [b.featureId], item: { status: 'triage' } });
    expect(store.getItem(project, b.featureId)?.status).toBe('cancelled');
    expect(findFeature(workingDoc(), b.featureId)).toBeNull();
    expect(findFeature(workingDoc(), a.featureId)).toBeTruthy();
    const survivor = getIntake(project, a.featureId);
    expect(survivor?.mergedSources).toMatchObject([{ featureId: b.featureId, source: 'review', fromFeatures: ['f-bbbbbb'], origin: { sessionId: 'sess-main' } }]);
    // A group of one is no group; the found-on edge moved to the survivor.
    expect(survivor?.dupGroup).toBeNull();
    expect(store.listDependencies(project, a.featureId).map((d) => d.toFeature).sort()).toEqual(['f-aaaaaa', 'f-bbbbbb']);
    const card = buildFactorySummary({ projectCwd: project }).units.find((u) => u.unitId === a.featureId);
    expect(card?.filed?.reporters.map((r) => r.featureId)).toEqual([a.featureId, b.featureId]);

    // Nothing left to merge; others named explicitly must wait in triage.
    expect((await post(`/api/factory/triage/${a.featureId}`, { cwd: project, action: 'merge' })).statusCode).toBe(409);
    expect((await post(`/api/factory/triage/${a.featureId}`, { cwd: project, action: 'merge', others: [b.featureId] })).statusCode).toBe(409);
    expect((await post(`/api/factory/triage/${a.featureId}`, { cwd: project, action: 'merge', others: ['f-nope00'] })).statusCode).toBe(404);
    expect((await post(`/api/factory/triage/${a.featureId}`, { cwd: project, action: 'merge', others: 'x' })).statusCode).toBe(400);
  });

  it('merges named items even outside a group, through the session route too', async () => {
    const [a, b] = await file([{ title: 'Alpha thing' }, { title: 'Beta other' }]);
    expect(b.duplicateOf).toBeUndefined();
    const res = await post(`/api/agent/factory/triage/${a.featureId}`, { action: 'merge', others: [b.featureId] }, bearer('tok-main'));
    expect(res.statusCode).toBe(200);
    expect(store.getItem(project, b.featureId)?.status).toBe('cancelled');
  });
});

describe('backlog stays findable (f-3cchlk)', () => {
  const fileOne = async (title: string) => {
    const res = await post('/api/agent/factory/followups', { from: ['f-aaaaaa'], items: [{ title, severity: 'nice' }] }, bearer('tok-main'));
    return res.json()[0].featureId as string;
  };
  const backlog = () => buildFactorySummary({ projectCwd: project }).backlog;

  it('backlogs into a record the payload lists, then sends it to the factory', async () => {
    const id = await fileOne('Name the retry limit');
    const res = await post(`/api/factory/triage/${id}`, { cwd: project, action: 'backlog' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ action: 'backlog', item: { status: 'cancelled' } });
    // Off the cards, onto the backlog list, its line still a pending feature.
    const summary = buildFactorySummary({ projectCwd: project });
    expect(summary.units.find((u) => u.unitId === id)).toBeUndefined();
    expect(summary.backlog).toMatchObject([
      { featureId: id, title: 'Name the retry limit', trackName: 'Inbox', projectCwd: project, filed: { source: 'review', severity: 'nice' } },
    ]);
    expect(findFeature(workingDoc(), id)?.feature.status).toBe('pending');

    // cr factory status lists it, and does not count it as cancelled.
    const status = (await app.inject({ method: 'GET', url: '/api/agent/factory/status', headers: bearer('tok-main') })).json();
    expect(status.backlog).toEqual([{ featureId: id, title: 'Name the retry limit', track: 'Inbox' }]);
    expect(status.closed.cancelled).toBe(0);

    const sent = await post(`/api/factory/backlog/${id}`, { cwd: project, action: 'send' });
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toMatchObject({ featureId: id, action: 'send', item: { status: 'open', step: null } });
    expect(store.readyItems(project).map((i) => i.featureId)).toContain(id);
    expect(getIntake(project, id)?.status).toBeNull();
    expect(backlog()).toEqual([]);
    // Not in the backlog any more.
    expect((await post(`/api/factory/backlog/${id}`, { cwd: project, action: 'send' })).statusCode).toBe(409);
  });

  it('sends a backlogged item back to triage, through the session route too', async () => {
    const id = await fileOne('Cover the error path');
    await post(`/api/agent/factory/triage/${id}`, { action: 'backlog' }, bearer('tok-main'));
    expect(backlog().map((b) => b.featureId)).toEqual([id]);
    const res = await post(`/api/agent/factory/backlog/${id}`, { action: 'triage' }, bearer('tok-main'));
    expect(res.statusCode).toBe(200);
    expect(store.getItem(project, id)).toMatchObject({ status: 'triage', step: 'triage' });
    expect(buildFactorySummary({ projectCwd: project }).units.find((u) => u.unitId === id)?.triage).toBe(true);
    expect(backlog()).toEqual([]);
  });

  it('refuses what is not backlogged, an unknown action or item, and an item whose line is gone', async () => {
    const id = await fileOne('Dead code in the footer');
    expect((await post(`/api/factory/backlog/${id}`, { cwd: project, action: 'send' })).statusCode).toBe(409);
    await post(`/api/factory/triage/${id}`, { cwd: project, action: 'backlog' });
    expect((await post(`/api/factory/backlog/${id}`, { cwd: project, action: 'later' })).statusCode).toBe(400);
    expect((await post('/api/factory/backlog/f-zzzzzz', { cwd: project, action: 'send' })).statusCode).toBe(404);
    expect((await post(`/api/agent/factory/backlog/${id}`, { action: 'send' })).statusCode).toBe(401);

    // The user deleted its line by hand: nothing to send on, and the list leaves it out.
    writeFileSync(join(project, 'PROJECT.md'), DOC);
    const res = await post(`/api/factory/backlog/${id}`, { cwd: project, action: 'send' });
    expect(res.statusCode).toBe(409);
    expect(store.getItem(project, id)?.status).toBe('cancelled');
  });

  it('a new filing that repeats a backlogged item is marked as its duplicate', async () => {
    const id = await fileOne('Integration tests can share a port');
    await post(`/api/factory/triage/${id}`, { cwd: project, action: 'backlog' });
    const res = await post('/api/agent/factory/followups', { from: ['f-aaaaaa'], items: [{ title: 'Integration tests still share a port sometimes' }] }, bearer('tok-main'));
    expect(res.json()[0].duplicateOf).toBe(id);
  });
});
