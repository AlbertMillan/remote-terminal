import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Events and waking the manager (project/factory-manager.md, feature 3; Verification 3): each
 * source writes one event, `events` lists and marks them, only the manager marks; the wake-up
 * types one batched line only when it is idle and nobody typed into it for 30 s, never while
 * busy, and events queue while it is off. A real store and database in a temp folder; the
 * wake-up's clock and terminal are fakes. The merge queue's `merged` event runs only in the
 * integration suite (it needs git).
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-manager-events-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const parks = await import('../src/server/factory/parks.js');
const runState = await import('../src/server/factory/run-state.js');
const events = await import('../src/server/manager/events.js');
const activity = await import('../src/server/manager/activity.js');
const { ManagerWaker, wakeLine, awakeId, SUBMIT_TIMEOUT_MS } = await import('../src/server/manager/wake.js');
const { KEYSTROKE_QUIET_MS, IDLE_SETTLE_MS, ENTER_DELAY_MS } = await import('../src/server/sessions/idle-typing.js');
const { waitsToPush } = await import('../src/server/push/wire.js');
const { registerManagerAgentRoutes } = await import('../src/server/manager/agent-routes.js');
const { projectNamed } = await import('../src/server/manager/caller.js');
const { recordMergedEvent } = await import('../src/server/factory/merge-queue.js');
const { writeManagerHooks, ACTIVITY_SCRIPT } = await import('../src/server/manager/launch.js');
const { isInside } = await import('../src/server/utils/paths.js');
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

let alpha: string;
let beta: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-mgr': 'mgr', 'tok-main': 'sess-main' };

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDatabase().exec('DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_runs; DELETE FROM manager_events');
  activity.resetManagerActivity();
  alpha = mkdtempSync(join(tmpdir(), 'cr-mgr-ev-alpha-'));
  beta = mkdtempSync(join(tmpdir(), 'cr-mgr-ev-beta-'));
  const sessions: Record<string, SessionMetadata> = {
    mgr: { id: 'mgr', cwd: join(dataDir, 'manager'), role: 'manager', spawnedBy: null, account: 'personal' } as SessionMetadata,
    'sess-main': { id: 'sess-main', cwd: alpha, role: null, spawnedBy: null, account: 'personal' } as SessionMetadata,
  };
  const projectForCwd = (cwd: string) => (isInside(alpha, cwd) ? { cwd: alpha, name: 'alpha' } : isInside(beta, cwd) ? { cwd: beta, name: 'beta' } : null);
  const known = () => [{ cwd: alpha, name: 'alpha' }, { cwd: beta, name: 'beta' }];
  // Without it a project's name is looked up on this machine's real board: seconds, and more
  // with every folder Claude has run in, until the test times out.
  const byName = { projectNamed: (ref: string) => projectNamed(ref, { projectForCwd }, known) };
  app = Fastify();
  registerManagerAgentRoutes(app, {
    ...byName,
    sessionForToken: (t) => TOKENS[t] ?? null,
    getSession: (id) => sessions[id] ?? null,
    projectForCwd,
    knownProjects: known,
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(alpha, { recursive: true, force: true });
  rmSync(beta, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function parkedItem(cwd: string, id: string) {
  store.createItem({ projectCwd: cwd, featureId: id, trackName: 'Inbox', workflow: 'item' });
  store.updateItem(cwd, id, { status: 'parked', step: 'self-review' });
  const state = runState.ensureRunState(cwd, id);
  state.progress.parked = 'self-review';
  runState.saveRunState(cwd, id, { progress: state.progress, parkReason: 'stuck', worktreePath: join(cwd, 'wt'), branch: `factory/${id}`, baseBranch: 'main' });
  parks.openPark(cwd, id, { kind: 'stuck', step: 'self-review', reason: 'self-review: stuck on a.ts' });
}

describe('sources', () => {
  it('a park opened writes one parked event, with its unit, features and why', () => {
    parkedItem(alpha, 'f-aaaaa1');
    const all = events.listManagerEvents();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ projectCwd: alpha, unitId: 'f-aaaaa1', featureIds: ['f-aaaaa1'], kind: 'parked', detail: 'stuck at self-review: self-review: stuck on a.ts' });
  });

  it("a track's park lists the track's open items", () => {
    for (const id of ['f-trk001', 'f-trk002']) store.createItem({ projectCwd: alpha, featureId: id, trackName: 'Search', workflow: 'track' });
    const unit = runState.unitIdOf({ featureId: 'f-trk001', trackName: 'Search', workflow: 'track' });
    parks.openPark(alpha, unit, { kind: 'loop-cap', step: 'review', reason: 'fix loops used up' });
    expect(events.listManagerEvents()[0]).toMatchObject({ unitId: unit, featureIds: ['f-trk001', 'f-trk002'] });
  });

  it('work filed into triage writes one triage event; held work and open work none', () => {
    store.createItem({ projectCwd: alpha, featureId: 'f-tri001', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    store.createItem({ projectCwd: alpha, featureId: 'f-hold01', trackName: 'Inbox', workflow: 'item', held: true });
    store.createItem({ projectCwd: alpha, featureId: 'f-open01', trackName: 'Inbox', workflow: 'item' });
    expect(events.listManagerEvents().map((e) => [e.kind, e.unitId])).toEqual([['triage', 'f-tri001']]);
  });

  it('factory work merged writes one merged event; a Land, or work the store has no unit for, none', () => {
    store.createItem({ projectCwd: alpha, featureId: 'f-mrg001', trackName: 'Inbox', workflow: 'item' });
    const record = (kind: 'item' | 'track' | 'session-land', featureIds: string[]) =>
      ({ id: 'm1', projectCwd: alpha, kind, branch: 'factory/f-mrg001', worktreePath: 'C:\\wt', baseBranch: 'main', featureIds, status: 'merged', detail: null, mergeSha: null, conflict: null, createdAt: '', updatedAt: '' }) as import('../src/server/factory/merge-queue-store.js').MergeRecord;
    recordMergedEvent(record('item', ['f-mrg001']), 'abcdef1234567');
    recordMergedEvent(record('session-land', ['f-mrg001']), 'abcdef1234567');
    recordMergedEvent(record('track', ['f-nofact']), null);
    expect(events.listManagerEvents().map((e) => [e.kind, e.unitId, e.featureIds, e.detail])).toEqual([
      ['merged', 'f-mrg001', ['f-mrg001'], 'merged factory/f-mrg001 at abcdef12'],
    ]);
  });

  it('events queue whatever the manager is doing: nothing reads a setting to write one', () => {
    parkedItem(alpha, 'f-aaaaa1');
    parkedItem(beta, 'f-bbbbb1');
    expect(events.listManagerEvents()).toHaveLength(2);
  });
});

describe('factory events', () => {
  it('the manager lists every project\'s unhandled events, with what each needs now and its settings', async () => {
    parkedItem(alpha, 'f-aaaaa1');
    store.createItem({ projectCwd: beta, featureId: 'f-tri001', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    const res = await app.inject({ method: 'GET', url: '/api/agent/factory/events', headers: bearer('tok-mgr') });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.settings).toEqual({ mockups: 'ask', questions: 'ask', interventionsPerItem: 2, paused: false });
    expect(body.events.map((e: { project: string; kind: string }) => [e.project, e.kind])).toEqual([
      ['alpha', 'parked'],
      ['beta', 'triage'],
    ]);
    expect(body.events[0].needs).toMatch(/^one of: .*release/);
    expect(body.events[1].needs).toMatch(/^triage: factory accept/);
  });

  it('an event someone already settled says so', async () => {
    parkedItem(alpha, 'f-aaaaa1');
    store.updateItem(alpha, 'f-aaaaa1', { status: 'open' });
    const res = await app.inject({ method: 'GET', url: '/api/agent/factory/events', headers: bearer('tok-mgr') });
    expect(res.json().events[0].needs).toMatch(/^nothing now/);
  });

  it('another session lists its own project\'s only', async () => {
    parkedItem(alpha, 'f-aaaaa1');
    parkedItem(beta, 'f-bbbbb1');
    const res = await app.inject({ method: 'GET', url: '/api/agent/factory/events', headers: bearer('tok-main') });
    expect(res.json().events.map((e: { projectCwd: string }) => e.projectCwd)).toEqual([alpha]);
    expect((await app.inject({ method: 'GET', url: '/api/agent/factory/events?project=beta', headers: bearer('tok-main') })).statusCode).toBe(403);
  });

  it('only the manager marks them handled, all or none', async () => {
    parkedItem(alpha, 'f-aaaaa1');
    parkedItem(alpha, 'f-aaaaa2');
    const [a, b] = events.listManagerEvents().map((e) => e.id);
    const mark = (ids: unknown, token = 'tok-mgr') => app.inject({ method: 'POST', url: '/api/agent/factory/events/handled', payload: { ids }, headers: bearer(token) });
    expect((await mark([a], 'tok-main')).statusCode).toBe(403);
    expect((await mark([a, 999])).statusCode).toBe(409);
    expect(events.listManagerEvents()).toHaveLength(2);
    expect((await mark([a])).json()).toEqual({ handled: [a] });
    expect((await mark([a])).statusCode).toBe(409);
    expect(events.listManagerEvents().map((e) => e.id)).toEqual([b]);
    expect((await mark('x')).statusCode).toBe(400);
  });
});

describe('activity', () => {
  it('the manager\'s hooks say idle and busy; nobody else may', async () => {
    const say = (state: string, token = 'tok-mgr') => app.inject({ method: 'POST', url: '/api/agent/manager/activity', payload: { state }, headers: bearer(token) });
    expect((await say('busy')).statusCode).toBe(200);
    expect(activity.managerActivity().state).toBe('busy');
    expect((await say('idle', 'tok-main')).statusCode).toBe(403);
    expect((await say('asleep')).statusCode).toBe(400);
    expect(activity.managerActivity().state).toBe('busy');
  });

  it('its settings file runs the activity hook on SessionStart, UserPromptSubmit and Stop, never on compact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cr-mgr-hooks-'));
    try {
      const hooks = writeManagerHooks(dir);
      const settings = JSON.parse(readFileSync(join(hooks, 'settings.json'), 'utf-8'));
      const cmd = (entry: { hooks: { command: string }[] }) => entry.hooks[0].command;
      expect(cmd(settings.hooks.UserPromptSubmit[0])).toMatch(/activity\.mjs" busy$/);
      expect(cmd(settings.hooks.Stop[0])).toMatch(/activity\.mjs" idle$/);
      expect(cmd(settings.hooks.SessionEnd[0])).toMatch(/activity\.mjs" ended$/);
      const starts = settings.hooks.SessionStart as { matcher: string; hooks: { command: string }[] }[];
      expect(starts.filter((s) => s.hooks[0].command.endsWith(' idle')).map((s) => s.matcher)).toEqual(['startup', 'resume', 'clear']);
      expect(starts.find((s) => s.matcher === 'compact')?.hooks[0].command).not.toMatch(/activity/);
      expect(readFileSync(join(hooks, 'activity.mjs'), 'utf-8')).toBe(ACTIVITY_SCRIPT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('terminal replies and focus reports are no keystrokes', () => {
    activity.noteKeystroke('s', '\x1b[I', 1);
    activity.noteKeystroke('s', '\x1b[?1;2c\x1b[12;40R', 2);
    expect(activity.lastKeystroke('s')).toBeNull();
    // Mode, colour and setting answers, and the mouse moving.
    for (const data of ['\x1b[?2004;1$y', '\x1b]11;rgb:0000/0000/0000\x07', '\x1bP1$r0m\x1b\\', '\x1b[<35;10;5M']) activity.noteKeystroke('s', data, 2);
    expect(activity.lastKeystroke('s')).toBeNull();
    activity.noteKeystroke('s', 'h', 3);
    expect(activity.lastKeystroke('s')).toBe(3);
    // A click is a person there.
    activity.noteKeystroke('s', '\x1b[<0;10;5M', 4);
    expect(activity.lastKeystroke('s')).toBe(4);
  });
});

describe('the wake-up', () => {
  interface Timer {
    at: number;
    fn: () => void;
  }
  let now: number;
  let timers: Timer[];
  let written: string[];
  let awake: string | null;

  function waker() {
    return new ManagerWaker({
      awakeManager: () => awake,
      unhandled: () => events.listManagerEvents(),
      write: (_id, data) => void written.push(data),
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { at: now + ms, fn };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        timers = timers.filter((x) => x !== t);
      },
    });
  }
  /** Move the clock, running each timer as it falls due. */
  function advance(ms: number) {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((t) => t !== due);
      now = due.at;
      due.fn();
    }
    now = end;
  }

  beforeEach(() => {
    now = 1_000_000;
    timers = [];
    written = [];
    awake = 'mgr';
  });

  it('types one batched line, then Enter, when idle and untouched', () => {
    const w = waker();
    parkedItem(alpha, 'f-aaaaa1');
    parkedItem(alpha, 'f-aaaaa2');
    parkedItem(beta, 'f-bbbbb1');
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    expect(written).toEqual([wakeLine(3)]);
    advance(ENTER_DELAY_MS);
    expect(written).toEqual([wakeLine(3), '\r']);
    expect(wakeLine(3)).toBe('3 factory events: node "$CLAUDE_REMOTE_CLI" factory events');
    // Busy now; and the same events never wake it twice.
    expect(activity.managerActivity().state).toBe('busy');
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    expect(written).toHaveLength(2);
    // A new one does.
    parkedItem(alpha, 'f-aaaaa3');
    w.poke();
    expect(written[2]).toBe(wakeLine(4));
  });

  it('never while busy: it waits for idle, and then for idle to settle', () => {
    const w = waker();
    parkedItem(alpha, 'f-aaaaa1');
    activity.setManagerActivity('busy', now);
    w.poke();
    advance(60_000);
    expect(written).toEqual([]);
    activity.setManagerActivity('idle', now);
    w.poke();
    expect(written).toEqual([]);
    advance(IDLE_SETTLE_MS - 1);
    expect(written).toEqual([]);
    advance(1);
    expect(written).toEqual([wakeLine(1)]);
  });

  it('never within 30 s of the user typing into it', () => {
    const w = waker();
    activity.setManagerActivity('idle', now - 60_000);
    activity.noteKeystroke('mgr', 'hello', now - 10_000);
    parkedItem(alpha, 'f-aaaaa1');
    w.poke();
    expect(written).toEqual([]);
    advance(KEYSTROKE_QUIET_MS - 10_000 - 1);
    expect(written).toEqual([]);
    // Typing again pushes it back.
    activity.noteKeystroke('mgr', 'x', now);
    w.poke();
    advance(KEYSTROKE_QUIET_MS - 1);
    expect(written).toEqual([]);
    advance(1);
    expect(written).toEqual([wakeLine(1)]);
  });

  it('never while off or paused, or before its activity is known; queued events wake it once it is on', () => {
    const w = waker();
    awake = null;
    parkedItem(alpha, 'f-aaaaa1');
    parkedItem(alpha, 'f-aaaaa2');
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    advance(60_000);
    expect(written).toEqual([]);
    awake = 'mgr';
    activity.setManagerActivity('unknown', now);
    w.poke();
    expect(written).toEqual([]);
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    expect(written).toEqual([wakeLine(2)]);
  });

  it('events queued while it was off wake it exactly once after a (re)launch, once idle, never while busy', () => {
    const w = waker();
    awake = 'mgr';
    parkedItem(alpha, 'f-aaaaa1');
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    expect(written).toEqual([wakeLine(1)]);
    // Turned off; two more queue; turned on again (its Claude relaunched, busy at first).
    awake = null;
    activity.setManagerActivity('unknown', now);
    parkedItem(alpha, 'f-aaaaa2');
    parkedItem(beta, 'f-bbbbb1');
    awake = 'mgr';
    w.relaunched();
    // Its first prompt's UserPromptSubmit hook.
    activity.reportManagerActivity('busy', now);
    w.poke();
    advance(60_000);
    expect(written).toEqual([wakeLine(1), '\r']);
    activity.setManagerActivity('idle', now);
    w.poke();
    advance(IDLE_SETTLE_MS);
    // One line for all three still unhandled, then no more for them.
    expect(written.slice(2)).toEqual([wakeLine(3)]);
    advance(ENTER_DELAY_MS);
    activity.setManagerActivity('idle', now);
    w.poke();
    advance(60_000);
    expect(written.slice(2)).toEqual([wakeLine(3), '\r']);
  });

  it("its Claude exiting (SessionEnd): nothing typed into the bare shell, the factory's pushes go out; SessionStart wakes it once", async () => {
    // As wire.ts composes them: awake only with a live Claude, and pushes held only while awake.
    awake = null;
    const w = new ManagerWaker({
      awakeManager: () => awakeId({ id: 'mgr' }, { enabled: true, paused: false }, () => true, activity.managerActivity().state),
      unhandled: () => events.listManagerEvents(),
      write: (_id, data) => void written.push(data),
      now: () => now,
      setTimer: (fn, ms) => {
        const t = { at: now + ms, fn };
        timers.push(t);
        return t;
      },
      clearTimer: (t) => {
        timers = timers.filter((x) => x !== t);
      },
    });
    const handling = { handling: () => awakeId({ id: 'mgr' }, { enabled: true, paused: false }, () => true, activity.managerActivity().state) !== null, isManager: () => false };
    activity.onManagerActivity((state, previous) => w.activityChanged(state, previous));
    const say = (state: string) => app.inject({ method: 'POST', url: '/api/agent/manager/activity', payload: { state }, headers: bearer('tok-mgr') });
    // The hooks' timing on the test's clock; the route's mapping is checked with `ended` below.
    activity.reportManagerActivity('idle', now);
    advance(IDLE_SETTLE_MS);
    const unit = { key: 'k', needsYou: true } as never;
    expect(waitsToPush([unit], handling)).toEqual([]);

    expect((await say('ended')).statusCode).toBe(200);
    expect(activity.managerActivity().state).toBe('unknown');
    parkedItem(alpha, 'f-aaaaa1');
    w.poke();
    advance(60_000);
    expect(written).toEqual([]);
    expect(waitsToPush([unit], handling)).toEqual([unit]);

    // Claude started again: one line for what queued meanwhile.
    activity.reportManagerActivity('idle', now);
    advance(IDLE_SETTLE_MS - 1);
    expect(written).toEqual([]);
    advance(1);
    expect(written).toEqual([wakeLine(1)]);
    advance(60_000);
    expect(written).toEqual([wakeLine(1), '\r']);
  });

  it('a line no hook answers within 30 s drops its forced busy, so the next new event tries again, once', () => {
    const w = waker();
    parkedItem(alpha, 'f-aaaaa1');
    activity.setManagerActivity('idle', now - IDLE_SETTLE_MS);
    w.poke();
    expect(written).toEqual([wakeLine(1)]);
    advance(SUBMIT_TIMEOUT_MS - 1);
    expect(activity.managerActivity().state).toBe('busy');
    advance(1);
    expect(activity.managerActivity().state).toBe('idle');
    // The same event never retries.
    w.poke();
    advance(60_000);
    expect(written).toEqual([wakeLine(1), '\r']);
    // A new one does, and the hook answering keeps it busy.
    parkedItem(alpha, 'f-aaaaa2');
    w.poke();
    advance(IDLE_SETTLE_MS);
    expect(written.slice(2)).toEqual([wakeLine(2), '\r']);
    activity.reportManagerActivity('busy', now);
    advance(SUBMIT_TIMEOUT_MS);
    expect(activity.managerActivity().state).toBe('busy');
  });

  it('keystrokes of a session that stopped are dropped', () => {
    activity.noteKeystroke('s1', 'x', 1);
    activity.forgetKeystrokes('s1');
    expect(activity.lastKeystroke('s1')).toBeNull();
  });
});
