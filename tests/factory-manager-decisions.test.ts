import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * The decision log (project/factory-manager.md, feature 4; Verification 4): a manager command
 * without a reason is 400 and changes nothing; each action writes one decision, the board's as
 * the user's, a session's as a session's; the log and the drawer read them; today's spend sums
 * the runs after its actions until the unit stops. A real store and database in a temp folder,
 * fake sessions, no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-manager-decisions-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'me' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { insertSession } = await import('../src/server/db/queries.js');
const store = await import('../src/server/factory/store.js');
const runState = await import('../src/server/factory/run-state.js');
const parks = await import('../src/server/factory/parks.js');
const { unitJobId } = await import('../src/server/factory/deps.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { registerFactoryBoardRoutes } = await import('../src/server/factory/board-routes.js');
const { registerFactorySessionRoutes } = await import('../src/server/factory/session-routes.js');
const { registerManagerRoutes } = await import('../src/server/manager/routes.js');
const { registerManagerAgentRoutes } = await import('../src/server/manager/agent-routes.js');
const { saveManagerSettings } = await import('../src/server/manager/settings.js');
const { listManagerEvents } = await import('../src/server/manager/events.js');
const { buildFactorySummary } = await import('../src/server/factory/board.js');
const { awakeId } = await import('../src/server/manager/wake.js');
const { pathKey } = await import('../src/server/utils/paths.js');
const { waitsToPush, sessionPushAllowed } = await import('../src/server/push/wire.js');
const { escalationMessage } = await import('../src/server/push/push.js');
const { writeMockupState } = await import('../src/server/factory/mockup-files.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const { managerSpendDays } = await import('../src/server/manager/spend.js');
const decisions = await import('../src/server/manager/decisions.js');
const { managerSpendOn, managerWorkingOn } = await import('../src/server/manager/spend.js');
const { isInside } = await import('../src/server/utils/paths.js');
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

let alpha: string;
let app: FastifyInstance;
let pushed: { reason: string | null; note: string | null }[] = [];

const TOKENS: Record<string, string> = { 'tok-mgr': 'mgr', 'tok-main': 'sess-main' };
const managerDir = join(dataDir, 'manager');

function sessionRow(id: string, over: Partial<SessionMetadata>): SessionMetadata {
  return {
    id,
    name: id,
    shell: 'pwsh',
    cwd: managerDir,
    createdAt: '2026-12-13T10:00:00.000Z',
    lastAccessedAt: '2026-12-13T10:00:00.000Z',
    ownerId: null,
    status: 'idle',
    cols: 80,
    rows: 24,
    tmuxSession: null,
    categoryId: null,
    sortOrder: 0,
    claudeSessionId: null,
    isFork: false,
    forkJsonlPath: null,
    account: 'personal',
    ...over,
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
    'DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_runs; DELETE FROM factory_decisions; DELETE FROM manager_events; DELETE FROM sessions; DELETE FROM agent_runs; DELETE FROM usage_messages'
  );
  alpha = mkdtempSync(join(tmpdir(), 'cr-mgr-dec-alpha-'));
  writeFileSync(join(alpha, 'PROJECT.md'), '## Track: Inbox\n- [ ] `f-loose1` Loose\n- [ ] `f-loose2` Two\n');
  const sessions: Record<string, SessionMetadata> = {
    mgr: sessionRow('mgr', { role: 'manager' }),
    'sess-main': sessionRow('sess-main', { cwd: alpha }),
  };
  // The manager's row is what tells decisions.ts its id.
  insertSession(sessions.mgr);
  const projectForCwd = (cwd: string) => (isInside(alpha, cwd) ? { cwd: alpha, name: 'alpha' } : null);
  const common = {
    findProject: projectForCwd,
    projectForCwd,
    projectNamed: (ref: string) => (ref === 'alpha' || ref === alpha ? { cwd: alpha, name: 'alpha' } : null),
    sessionForToken: (t: string) => TOKENS[t] ?? null,
    getSession: (id: string) => sessions[id] ?? null,
    trackOfFolder: () => null,
  };
  app = Fastify();
  registerFactoryRoutes(app, {
    ...common,
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
  });
  registerFactoryBoardRoutes(app);
  registerFactorySessionRoutes(app, {
    ...common,
    takeover: () => {
      throw new Error('no takeover here');
    },
    childrenOf: () => [],
    cancel: async (_cwd, featureId) => ({ cancelled: [featureId] }) as never,
  });
  registerManagerRoutes(app, { lifecycle: () => ({ isRunning: () => false }) as never, verify: async () => true });
  pushed = [];
  registerManagerAgentRoutes(app, { ...common, knownProjects: () => [{ cwd: alpha, name: 'alpha' }] as never, pushEscalation: (d) => void pushed.push(d) });
  saveManagerSettings({ paused: false, interventionsPerItem: 2 });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(alpha, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const agent = (path: string, payload: Record<string, unknown>, token = 'tok-mgr') =>
  app.inject({ method: 'POST', url: `/api/agent/factory/${path}`, payload, headers: bearer(token) });

function parked(id: string, now = Date.now()) {
  store.createItem({ projectCwd: alpha, featureId: id, trackName: 'Inbox', workflow: 'item' });
  store.updateItem(alpha, id, { status: 'parked', step: 'self-review' });
  const state = runState.ensureRunState(alpha, id);
  state.progress.parked = 'self-review';
  runState.saveRunState(alpha, id, { progress: state.progress, parkReason: 'stuck', worktreePath: join(alpha, 'wt'), branch: `factory/${id}`, baseBranch: 'main' });
  parks.openPark(alpha, id, { kind: 'stuck', step: 'self-review', reason: 'self-review: stuck' }, now);
}

describe('reasons', () => {
  it('a manager command without --reason is 400 and changes nothing; with one it acts', async () => {
    parked('f-loose1');
    for (const [path, body] of [
      ['release', { target: 'f-loose1' }],
      ['cancel', { target: 'f-loose1' }],
      ['take', { target: 'f-loose1' }],
      ['triage/f-loose1', { action: 'accept' }],
      ['answer', { target: 'f-loose1', answer: 'x' }],
    ] as const) {
      const res = await agent(path, { ...body, project: 'alpha' });
      expect(res.statusCode, path).toBe(400);
      expect(res.json().error).toMatch(/--reason/);
    }
    expect(store.getItem(alpha, 'f-loose1')?.status).toBe('parked');
    expect(decisions.listDecisions()).toEqual([]);
    const ok = await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'The test resets the list; fix its setup first', note: 'fix the setup' });
    expect(ok.statusCode).toBe(200);
  });

  it("another session's calls are unchanged: no reason needed", async () => {
    parked('f-loose1');
    expect((await agent('release', { target: 'f-loose1' }, 'tok-main')).statusCode).toBe(200);
  });
});

describe('each action writes one decision', () => {
  it('the manager\'s, with its reason and note', async () => {
    parked('f-loose1');
    await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'Same file three rounds', note: 'fix the setup' });
    expect(decisions.listDecisions()).toMatchObject([
      { projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', reason: 'Same file three rounds', note: 'fix the setup', kind: 'decided', actor: 'manager', sessionId: 'mgr' },
    ]);
  });

  it("the board's as the user's, a session's as a session's", async () => {
    parked('f-loose1');
    parked('f-loose2');
    const board = await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: alpha } });
    expect(board.statusCode).toBe(200);
    await agent('release', { target: 'f-loose2' }, 'tok-main');
    expect(decisions.listDecisions().map((d) => [d.unitId, d.action, d.actor, d.reason])).toEqual([
      ['f-loose2', 'release', 'session', null],
      ['f-loose1', 'release', 'user', null],
    ]);
  });

  it('triage, cancel and approve each write theirs', async () => {
    store.createItem({ projectCwd: alpha, featureId: 'f-loose2', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    parked('f-loose1');
    await agent('triage/f-loose2', { action: 'accept', project: 'alpha', reason: 'A clear bug' });
    await agent('cancel', { target: 'f-loose1', project: 'alpha', reason: 'Filed twice' });
    await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/cancel', payload: { cwd: alpha } });
    expect(decisions.listDecisions().map((d) => [d.action, d.actor])).toEqual([
      ['cancel', 'user'],
      ['cancel', 'manager'],
      ['accept', 'manager'],
    ]);
  });
});

describe('a late follow-up in a chain (factory/follow-up-chain.ts)', () => {
  /** f-chain0 ← f-chain1 ← … ← f-chain<n>, each found on the one before; the last waits in triage. */
  function chain(n: number): string {
    getDatabase().exec('DELETE FROM factory_intake');
    for (let i = 0; i <= n; i++) {
      store.createItem({ projectCwd: alpha, featureId: `f-chain${i}`, trackName: 'Inbox', workflow: 'item', status: i === n ? 'triage' : 'done' });
      intakeStore.insertIntake({ projectCwd: alpha, featureId: `f-chain${i}`, source: 'review', size: 'small' });
      if (i > 0) store.addDependency({ projectCwd: alpha, fromFeature: `f-chain${i}`, toFeature: `f-chain${i - 1}`, type: 'discovered-from' });
    }
    return `f-chain${n}`;
  }
  const accept = (id: string, over: Record<string, unknown> = {}, token?: string) =>
    agent(`triage/${id}`, { action: 'accept', ...(token ? {} : { project: 'alpha' }), reason: 'worth it', ...over }, token);
  const status = (id: string) => store.getItem(alpha, id)?.status;

  it('the second is accepted as ever; the third is refused, naming the chain, until it is a sweep or a one-off', async () => {
    expect((await accept(chain(2))).statusCode).toBe(200);
    getDatabase().exec('DELETE FROM factory_items');
    const id = chain(3);
    const refused = await accept(id, { size: 'small' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('follow-up 3 in a row (f-chain0 → f-chain1 → f-chain2)');
    expect(refused.json().error).toMatch(/--sweep.*--one-off/);
    expect(status(id)).toBe('triage');
    expect(decisions.listDecisions().filter((d) => d.unitId === id)).toEqual([]);

    expect((await accept(id, { size: 'small', chain: 'one-off' })).statusCode).toBe(200);
    expect(intakeStore.getIntake(alpha, id)).toMatchObject({ size: 'small', requirements: [] });
  });

  it('events say so before the manager tries', async () => {
    const id = chain(3);
    const { events } = (await app.inject({ method: 'GET', url: '/api/agent/factory/events', headers: bearer('tok-mgr') })).json();
    expect(events.find((e: { unit: string }) => e.unit === id).needs).toMatch(/^triage: .*follow-up 3 in a row/);
  });

  it('a sweep runs in full with the sweep as a requirement, and its chain takes no second one', async () => {
    const id = chain(3);
    expect((await accept(id, { size: 'small', chain: 'sweep' })).statusCode).toBe(400);
    expect((await accept(id, { chain: 'sweep' })).statusCode).toBe(200);
    expect(status(id)).toBe('open');
    const row = intakeStore.getIntake(alpha, id);
    expect(row?.size).toBe('normal');
    expect(row?.requirements.at(-1)).toMatch(/^Sweep: /);

    store.createItem({ projectCwd: alpha, featureId: 'f-chain4', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    store.addDependency({ projectCwd: alpha, fromFeature: 'f-chain4', toFeature: id, type: 'discovered-from' });
    const again = await accept('f-chain4', { chain: 'sweep' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toContain(`${id} already swept`);
    expect((await accept('f-chain4', { chain: 'one-off' })).statusCode).toBe(200);
  });

  it("the user's own session is never refused", async () => {
    expect((await accept(chain(4), {}, 'tok-main')).statusCode).toBe(200);
  });

  it('chain is checked: only with accept, only its two values', async () => {
    const id = chain(1);
    expect((await accept(id, { chain: 'x' })).statusCode).toBe(400);
    expect((await accept(id, { action: 'backlog', chain: 'sweep' })).statusCode).toBe(400);
    expect(status(id)).toBe('triage');
  });
});

describe('reading them', () => {
  it('the log: the manager\'s, newest first, filtered by kind, with the verb', async () => {
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', reason: 'r1', by: 'mgr' });
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'escalate', reason: 'r2', kind: 'asked', by: 'mgr' });
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', by: 'board' });
    const all = (await app.inject({ method: 'GET', url: '/api/factory/decisions' })).json().decisions;
    expect(all.map((d: { past: string; reason: string }) => [d.past, d.reason])).toEqual([
      ['asked you', 'r2'],
      ['released', 'r1'],
    ]);
    const asked = (await app.inject({ method: 'GET', url: '/api/factory/decisions?kind=asked' })).json().decisions;
    expect(asked).toHaveLength(1);
    const unit = (await app.inject({ method: 'GET', url: `/api/factory/decisions?actor=all&cwd=${encodeURIComponent(alpha)}&unit=f-loose1` })).json().decisions;
    expect(unit).toHaveLength(3);
    expect((await app.inject({ method: 'GET', url: '/api/factory/decisions?kind=maybe' })).statusCode).toBe(400);
  });
});

describe('spend and work', () => {
  const T = (min: number) => new Date(Date.UTC(2026, 11, 13, 11, 0) + min * 60_000).toISOString();
  const at = (min: number) => Date.parse(T(min));

  function run(session: string, unit: string, startMin: number, endMin: number, input: number) {
    const db = getDatabase();
    const job = unitJobId(alpha, unit);
    db.prepare(
      `INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, feature_id, started_at, ended_at, queued_at, resumed)
       VALUES (?, ?, 'factory', ?, 'implement', ?, ?, ?, ?, 0)`
    ).run(session, alpha, job, unit, T(startMin), T(endMin), T(startMin));
    db.prepare(
      `INSERT INTO usage_messages (message_id, session_id, project_cwd, job_id, model, ts, input_tokens, output_tokens,
         cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
       VALUES (?, ?, ?, ?, 'claude-opus-5-5', ?, ?, 10, 0, 0, 0)`
    ).run(`m-${session}-${startMin}`, session, alpha, job, T(startMin + 1), input);
  }

  it('sums the runs after its action until the unit next stops; not before, not after, not the user\'s', () => {
    parked('f-loose1', at(0));
    run('s-before', 'f-loose1', 5, 8, 1000);
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', reason: 'go', by: 'mgr' }, at(10));
    run('s-after', 'f-loose1', 12, 20, 2000);
    parks.openPark(alpha, 'f-loose1', { kind: 'stuck', step: 'self-review', reason: 'again' }, at(30));
    run('s-later', 'f-loose1', 40, 45, 4000);
    // The user releases it: what follows is theirs.
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', by: 'board' }, at(46));
    const spend = managerSpendOn(at(60));
    expect(spend.runs).toBe(1);
    expect(spend.tokens).toBe(2010);
    expect(spend.costUsd).toBeGreaterThan(0);
  });

  it('counts the items it released that run again, not those parked again or the user\'s', () => {
    parked('f-loose1');
    parked('f-loose2');
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', reason: 'go', by: 'mgr' });
    store.updateItem(alpha, 'f-loose1', { status: 'open' });
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose2', featureIds: ['f-loose2'], action: 'release', by: 'board' });
    store.updateItem(alpha, 'f-loose2', { status: 'open' });
    expect(managerWorkingOn()).toBe(1);
    parks.openPark(alpha, 'f-loose1', { kind: 'stuck', step: 'self-review', reason: 'again' }, Date.now() + 1000);
    store.updateItem(alpha, 'f-loose1', { status: 'parked' });
    expect(managerWorkingOn(Date.now() + 2000)).toBe(0);
  });
});

// --- Feature 5: limits and escalation ------------------------------------------------------

describe('the intervention cap', () => {
  /** Park it again, as a run that stopped once more would. */
  const repark = (id: string) => {
    store.updateItem(alpha, id, { status: 'parked', step: 'self-review' });
    parks.openPark(alpha, id, { kind: 'stuck', step: 'self-review', reason: 'again' });
  };

  it('the third action on an item is 409 "escalate instead"; escalate still works; a user action resets it', async () => {
    parked('f-loose1');
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'one' })).statusCode).toBe(200);
    repark('f-loose1');
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'two' })).statusCode).toBe(200);
    repark('f-loose1');
    const third = await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'three' });
    expect(third.statusCode).toBe(409);
    expect(third.json().error).toMatch(/2 of 2 interventions used on f-loose1: escalate instead/);
    // Refused before acting: still parked, no third decision.
    expect(store.getItem(alpha, 'f-loose1')?.status).toBe('parked');
    expect((await agent('cancel', { target: 'f-loose1', project: 'alpha', reason: 'x' })).statusCode).toBe(409);

    const asked = await agent('escalate', { target: 'f-loose1', project: 'alpha', question: 'Stuck on the same file: fix the test or the parser?', suggest: 'The parser' });
    expect(asked.statusCode).toBe(200);
    expect(pushed).toMatchObject([{ reason: 'Stuck on the same file: fix the test or the parser?', note: 'The parser' }]);
    const unit = buildFactorySummary().units.find((u) => u.unitId === 'f-loose1');
    expect(unit?.managerAsks).toMatchObject({ question: 'Stuck on the same file: fix the test or the parser?', suggestion: 'The parser' });
    expect(unit?.needsYou).toBe(true);

    // The user releases it on the board: the count starts again, the question closes and goes back as an event.
    expect((await app.inject({ method: 'POST', url: '/api/factory/items/f-loose1/release', payload: { cwd: alpha } })).statusCode).toBe(200);
    expect(buildFactorySummary().units.find((u) => u.unitId === 'f-loose1')?.managerAsks).toBeNull();
    expect(listManagerEvents().filter((e) => e.kind === 'answered')).toMatchObject([{ unitId: 'f-loose1', detail: 'Stuck on the same file: fix the test or the parser? → you released it' }]);
    repark('f-loose1');
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'after the user' })).statusCode).toBe(200);
  });

  it('triage actions (accept, merge, resolve, backlog) use none of the cap', async () => {
    parked('f-loose1');
    // As the manager's triage left them before the unit ran.
    const insert = getDatabase().prepare(
      `INSERT INTO factory_decisions (at, project_key, project_cwd, unit_id, feature_ids, action, kind, actor)
       VALUES (?, ?, ?, 'f-loose1', '["f-loose1"]', ?, 'decided', 'manager')`
    );
    for (const action of ['merge', 'accept', 'resolve', 'separate', 'backlog', 'backlog-send', 'reopen']) {
      insert.run(new Date().toISOString(), pathKey(alpha), alpha, action);
    }
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'one' })).statusCode).toBe(200);
    repark('f-loose1');
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'two' })).statusCode).toBe(200);
    repark('f-loose1');
    expect((await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'three' })).statusCode).toBe(409);
  });

  it('another session is never capped and may not escalate', async () => {
    parked('f-loose1');
    for (let i = 0; i < 3; i++) {
      expect((await agent('release', { target: 'f-loose1' }, 'tok-main')).statusCode).toBe(200);
      repark('f-loose1');
    }
    expect((await agent('escalate', { target: 'f-loose1', question: 'q' }, 'tok-main')).statusCode).toBe(403);
  });

  it('escalate needs a question, and an item of the project', async () => {
    parked('f-loose1');
    expect((await agent('escalate', { target: 'f-loose1', project: 'alpha' })).statusCode).toBe(400);
    expect((await agent('escalate', { target: 'f-nope99', project: 'alpha', question: 'q' })).statusCode).toBe(404);
  });
});

describe('answering an escalation', () => {
  it("the board's answer closes it, is the user's decision and an `answered` event; a second answer is 409", async () => {
    parked('f-loose1');
    const id = (await agent('escalate', { target: 'f-loose1', project: 'alpha', question: 'Raise the size budget?', suggest: 'Yes, to 12 KB' })).json().id;
    const res = await app.inject({ method: 'POST', url: '/api/factory/manager/answer', payload: { id, answer: 'Yes, to 12 KB' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().decision).toMatchObject({ answer: 'Yes, to 12 KB' });
    expect(decisions.listDecisions({ actor: 'user' })).toMatchObject([{ action: 'reply', note: 'Yes, to 12 KB' }]);
    expect(listManagerEvents().filter((e) => e.kind === 'answered')).toMatchObject([{ detail: 'Raise the size budget? → Yes, to 12 KB' }]);
    expect((await app.inject({ method: 'POST', url: '/api/factory/manager/answer', payload: { id, answer: 'again' } })).statusCode).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/api/factory/manager/answer', payload: { id: 999, answer: 'x' } })).statusCode).toBe(404);
  });
});

describe('pause', () => {
  it('refuses its actions (409) but not its questions; the switch saves it; no wake-ups while paused', async () => {
    parked('f-loose1');
    const paused = await app.inject({ method: 'POST', url: '/api/factory/manager/pause', payload: { paused: true } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().settings.paused).toBe(true);
    const res = await agent('release', { target: 'f-loose1', project: 'alpha', reason: 'go' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/the manager is paused/i);
    expect(store.getItem(alpha, 'f-loose1')?.status).toBe('parked');
    expect((await agent('escalate', { target: 'f-loose1', project: 'alpha', question: 'q' })).statusCode).toBe(200);
    // Other sessions are unaffected.
    expect((await agent('release', { target: 'f-loose1' }, 'tok-main')).statusCode).toBe(200);

    const running = () => true;
    expect(awakeId({ id: 'mgr' }, { enabled: true, paused: true }, running, 'idle')).toBeNull();
    expect(awakeId({ id: 'mgr' }, { enabled: true, paused: false }, running, 'idle')).toBe('mgr');
    expect(awakeId({ id: 'mgr' }, { enabled: true, paused: false }, running, 'busy')).toBe('mgr');
    expect(awakeId({ id: 'mgr' }, { enabled: true, paused: false }, running, 'unknown')).toBeNull();
    expect(awakeId({ id: 'mgr' }, { enabled: false, paused: false }, running, 'idle')).toBeNull();
    expect((await app.inject({ method: 'POST', url: '/api/factory/manager/pause', payload: { paused: 'yes' } })).statusCode).toBe(400);
  });
});

describe('pushes', () => {
  const unit = { key: 'k', needsYou: true } as never;
  it("while it handles what stops, the factory's waits push nothing; off or paused, as before", () => {
    expect(waitsToPush([unit], { handling: () => true, isManager: () => false })).toEqual([]);
    expect(waitsToPush([unit], { handling: () => false, isManager: () => false })).toEqual([unit]);
    expect(waitsToPush([unit], undefined)).toEqual([unit]);
  });

  it("its own completed never pushes; its needs-input and other sessions' do", () => {
    const manager = { handling: () => true, isManager: (id: string) => id === 'mgr' };
    expect(sessionPushAllowed('completed', 'mgr', manager)).toBe(false);
    expect(sessionPushAllowed('needs-input', 'mgr', manager)).toBe(true);
    expect(sessionPushAllowed('completed', 'other', manager)).toBe(true);
  });

  it('an escalation pushes its question and suggestion to the unit screen', () => {
    expect(escalationMessage({ key: 'k', projectCwd: 'C:\\p', projectName: 'p', title: 'Sidebar', question: 'Raise it?', suggestion: 'Yes' })).toEqual({
      collapseKey: 'factory-k',
      data: { kind: 'factory', event: 'escalated', projectCwd: 'C:\\p', unitKey: 'k', title: 'Manager asks: Sidebar', body: 'p: Raise it? (it suggests: Yes)' },
    });
  });
});

describe('mockups and shaping questions are the user\'s unless Settings say otherwise', () => {
  function stopped(id: string, step: string, kind: 'mockup' | 'question') {
    store.createItem({ projectCwd: alpha, featureId: id, trackName: 'Inbox', workflow: 'item' });
    store.updateItem(alpha, id, { status: 'parked', step });
    const state = runState.ensureRunState(alpha, id);
    state.progress.parked = step;
    if (kind === 'mockup') writeMockupState(state.progress, { session: 's-mock', revisions: 1, comment: null, ready: true });
    runState.saveRunState(alpha, id, { progress: state.progress, parkReason: `${step}: parked`, worktreePath: join(alpha, 'wt'), branch: `factory/${id}`, baseBranch: 'main' });
    parks.openPark(alpha, id, { kind, step, reason: `${step}: parked` });
    if (kind === 'question') {
      intakeStore.insertIntake({ projectCwd: alpha, featureId: id, source: 'intake' });
      intakeStore.updateIntake(alpha, id, { question: { question: 'Which?', options: ['a', 'b'], default: 'a' } });
    }
  }

  it('approve and changes on a mockup are refused by default (escalate instead), accepted with "it approves"', async () => {
    stopped('f-loose1', 'mockup', 'mockup');
    for (const [path, extra] of [['approve', {}], ['changes', { note: 'bluer' }]] as const) {
      const res = await agent(path, { target: 'f-loose1', project: 'alpha', reason: 'r', ...extra });
      expect(res.statusCode, path).toBe(409);
      expect(res.json().error).toMatch(/Mockups are the user's.*escalate it with your opinion instead/);
    }
    expect(decisions.listDecisions()).toEqual([]);
    // Another session is unchanged.
    expect((await agent('approve', { target: 'f-loose1' }, 'tok-main')).statusCode).toBe(200);
    stopped('f-loose2', 'mockup', 'mockup');
    saveManagerSettings({ mockups: 'approve' });
    try {
      expect((await agent('approve', { target: 'f-loose2', project: 'alpha', reason: 'follows the spec' })).statusCode).toBe(200);
    } finally {
      saveManagerSettings({ mockups: 'ask' });
    }
  });

  it('answer on both routes is refused by default, accepted with "it answers"', async () => {
    stopped('f-loose1', 'shape', 'question');
    const body = { project: 'alpha', reason: 'r', answer: 'a' };
    for (const res of [await agent('answer', { target: 'f-loose1', ...body }), await agent('items/f-loose1/answer', body)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/Shaping questions are the user's.*escalate it with your suggested answer instead/);
    }
    saveManagerSettings({ questions: 'answer' });
    try {
      expect((await agent('answer', { target: 'f-loose1', ...body })).statusCode).toBe(200);
    } finally {
      saveManagerSettings({ questions: 'ask' });
    }
  });
});

describe('spend on earlier days', () => {
  const at = (y: number, m: number, d: number, h: number) => new Date(y, m - 1, d, h).getTime();
  const iso = (ms: number) => new Date(ms).toISOString();

  function run(session: string, unit: string, startMs: number, input: number) {
    const db = getDatabase();
    const job = unitJobId(alpha, unit);
    db.prepare(
      `INSERT INTO agent_runs (session_id, project_cwd, kind, job_id, stage, feature_id, started_at, ended_at, queued_at, resumed)
       VALUES (?, ?, 'factory', ?, 'implement', ?, ?, ?, ?, 0)`
    ).run(session, alpha, job, unit, iso(startMs), iso(startMs + 600_000), iso(startMs));
    db.prepare(
      `INSERT INTO usage_messages (message_id, session_id, project_cwd, job_id, model, ts, input_tokens, output_tokens,
         cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens)
       VALUES (?, ?, ?, ?, 'claude-opus-5-5', ?, ?, 10, 0, 0, 0)`
    ).run(`m-${session}`, session, alpha, job, iso(startMs + 60_000), input);
  }

  it('one row per day: the runs after its actions on two earlier days, zeros on a day with none', () => {
    parked('f-loose1', at(2026, 12, 1, 8));
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'release', reason: 'a', by: 'mgr' }, at(2026, 12, 1, 9));
    run('s-d1', 'f-loose1', at(2026, 12, 1, 10), 1000);
    parks.openPark(alpha, 'f-loose1', { kind: 'stuck', step: 'self-review', reason: 'again' }, at(2026, 12, 1, 12));
    decisions.recordDecision({ projectCwd: alpha, unitId: 'f-loose1', featureIds: ['f-loose1'], action: 'retry', reason: 'b', by: 'mgr' }, at(2026, 12, 3, 9));
    run('s-d3a', 'f-loose1', at(2026, 12, 3, 10), 2000);
    run('s-d3b', 'f-loose1', at(2026, 12, 3, 11), 3000);
    const days = managerSpendDays('2026-12-01', '2026-12-03', at(2026, 12, 13, 12));
    expect(days.map((d) => [d.day, d.runs, d.tokens, d.note])).toEqual([
      ['2026-12-01', 1, 1010, null],
      ['2026-12-02', 0, 0, null],
      ['2026-12-03', 2, 5020, null],
    ]);
    expect(days[0].costUsd).toBeGreaterThan(0);
    expect(days[1].costUsd).toBe(0);
    expect(days[2].costUsd).toBeGreaterThan(days[0].costUsd as number);
  });

  it('the agent route: any session reads it, the last 7 days by default; bad days are 400', async () => {
    const get = (q: string, token = 'tok-main') => app.inject({ method: 'GET', url: `/api/agent/factory/spend${q}`, headers: bearer(token) });
    const def = await get('');
    expect(def.statusCode).toBe(200);
    expect(def.json().days).toHaveLength(7);
    expect(def.json().days.every((d: { runs: number; costUsd: number }) => d.runs === 0 && d.costUsd === 0)).toBe(true);
    const range = await get('?from=2026-12-01&to=2026-12-03', 'tok-mgr');
    expect(range.json().days.map((d: { day: string }) => d.day)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect((await get('?from=2026-12-05&to=2026-12-01')).statusCode).toBe(400);
    expect((await get('?from=2026-02-30')).statusCode).toBe(400);
    expect((await get('?from=2026-01-01&to=2026-12-01')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/agent/factory/spend' })).statusCode).toBe(401);
  });
});
