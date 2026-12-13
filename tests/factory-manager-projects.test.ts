import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Every project (project/factory-manager.md, feature 2; Verification 2 and 6): the manager
 * names the project it acts on and may name any; every other session stays on its own (403,
 * as before); take and start refused on another account's project; `status --all` grouped by
 * project with each one's account; Land refused for the manager. A real store and database in
 * a temp folder, fake session and takeover deps, no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-manager-projects-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(
  configPath,
  JSON.stringify({
    persistence: { dataDir },
    accounts: { personal: { configDir: join(dataDir, 'claude-personal') }, work: { configDir: join(dataDir, 'claude-work') } },
    defaultAccount: 'personal',
  })
);
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const runState = await import('../src/server/factory/run-state.js');
const parks = await import('../src/server/factory/parks.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { registerFactorySessionRoutes } = await import('../src/server/factory/session-routes.js');
const api = await import('../src/server/agent/sessions-api.js');
const { callerProject, projectNamed, OWN_PROJECT_ONLY } = await import('../src/server/manager/caller.js');
const { isInside } = await import('../src/server/utils/paths.js');
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;
type RegistryProject = import('../src/server/projects/registry.js').RegistryProject;

let alpha: string;
let beta: string;
let app: FastifyInstance;
let takes: string[];

const managerDir = join(dataDir, 'manager');
const TOKENS: Record<string, string> = { 'tok-mgr': 'mgr', 'tok-main': 'sess-main', 'tok-kid': 'sess-kid' };

function sessions(): Record<string, SessionMetadata> {
  return {
    mgr: { id: 'mgr', cwd: managerDir, spawnedBy: null, role: 'manager', account: 'personal' } as SessionMetadata,
    'sess-main': { id: 'sess-main', cwd: alpha, spawnedBy: null, role: null, account: 'personal' } as SessionMetadata,
    'sess-kid': { id: 'sess-kid', cwd: alpha, spawnedBy: 'sess-main', role: null, account: 'personal' } as SessionMetadata,
  };
}

const projects = (): RegistryProject[] => [
  { cwd: alpha, name: 'alpha' },
  { cwd: beta, name: 'beta' },
];
const projectForCwd = (cwd: string): RegistryProject | null =>
  isInside(alpha, cwd) ? { cwd: alpha, name: 'alpha' } : isInside(beta, cwd) ? { cwd: beta, name: 'beta' } : null;

function common() {
  return {
    findProject: (cwd: string) => projectForCwd(cwd),
    projectForCwd,
    projectNamed: (ref: string) => projectNamed(ref, { projectForCwd }, projects),
    sessionForToken: (token: string) => TOKENS[token] ?? null,
    getSession: (id: string) => sessions()[id] ?? null,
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
  takes = [];
  getDatabase().exec('DELETE FROM factory_items; DELETE FROM factory_parks; DELETE FROM factory_runs; DELETE FROM factory_merges');
  alpha = mkdtempSync(join(tmpdir(), 'cr-mgr-alpha-'));
  beta = mkdtempSync(join(tmpdir(), 'cr-mgr-beta-'));
  for (const dir of [alpha, beta]) writeFileSync(join(dir, 'PROJECT.md'), '## Track: Inbox\n- [ ] `f-loose1` Loose\n');
  // beta is on the work account; alpha, like the manager, on personal.
  writeFileSync(join(dataDir, 'projects.json'), JSON.stringify({ projects: [{ cwd: alpha, account: 'personal' }, { cwd: beta, account: 'work' }] }));
  app = Fastify();
  registerFactoryRoutes(app, {
    ...common(),
    intake: { ask: async () => '' },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    trackOfFolder: () => null,
    knownProjects: projects,
  });
  registerFactorySessionRoutes(app, {
    ...common(),
    takeover: () => {
      throw new Error('take reached the takeover');
    },
    trackOfFolder: () => null,
    childrenOf: () => [],
    cancel: async (cwd, featureId) => {
      takes.push(`cancel ${cwd} ${featureId}`);
      return { cancelled: [featureId] } as never;
    },
  });
  api.registerAgentSessionRoutes(app, { ...api.defaultDeps, ...common() }, {} as never, {} as never);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(alpha, { recursive: true, force: true });
  rmSync(beta, { recursive: true, force: true });
});

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const post = (path: string, payload: Record<string, unknown>, token: string) =>
  app.inject({ method: 'POST', url: path, payload, headers: bearer(token) });
const get = (url: string, token: string) => app.inject({ method: 'GET', url, headers: bearer(token) });

function parked(cwd: string, id = 'f-loose1') {
  store.createItem({ projectCwd: cwd, featureId: id, trackName: 'Inbox', workflow: 'item' });
  store.updateItem(cwd, id, { status: 'parked', step: 'self-review' });
  const state = runState.ensureRunState(cwd, id);
  state.progress.parked = 'self-review';
  runState.saveRunState(cwd, id, { progress: state.progress, parkReason: 'build: failed', worktreePath: join(cwd, 'wt'), branch: `factory/${id}`, baseBranch: 'main' });
  parks.openPark(cwd, id, { kind: 'stuck', step: 'build', reason: 'build: failed' });
}

describe('callerProject', () => {
  const lookup = { projectForCwd, projectNamed: (ref: string) => projectNamed(ref, { projectForCwd }, projects) };
  const s = () => sessions();

  it('the manager names any project, by name (case ignored) or path, and must name one', () => {
    expect(callerProject(s().mgr, { project: 'BETA' }, lookup).cwd).toBe(beta);
    expect(callerProject(s().mgr, { project: alpha }, lookup).cwd).toBe(alpha);
    expect(callerProject(s().mgr, { cwd: beta }, lookup).cwd).toBe(beta);
    expect(() => callerProject(s().mgr, {}, lookup)).toThrow(/--project/);
    expect(() => callerProject(s().mgr, { project: 'gamma' }, lookup)).toThrow(/No project named gamma/);
  });

  it('any other session: its own project, and naming another is 403 as before', () => {
    expect(callerProject(s()['sess-main'], {}, lookup).cwd).toBe(alpha);
    expect(callerProject(s()['sess-main'], { project: 'alpha', cwd: alpha }, lookup).cwd).toBe(alpha);
    expect(() => callerProject(s()['sess-main'], { project: 'beta' }, lookup)).toThrow(OWN_PROJECT_ONLY);
    expect(() => callerProject(s()['sess-main'], { cwd: beta }, lookup)).toThrow(OWN_PROJECT_ONLY);
    expect(() => callerProject(s()['sess-main'], { project: 'gamma' }, lookup)).toThrow(OWN_PROJECT_ONLY);
  });

  it('two projects of one name are refused, naming both paths', () => {
    const twins = () => [{ cwd: alpha, name: 'same' }, { cwd: beta, name: 'same' }];
    expect(() => projectNamed('same', { projectForCwd }, twins)).toThrow(/Two projects are named same/);
  });
});

describe('the factory agent routes', () => {
  it('the manager releases parked work on another project', async () => {
    parked(beta);
    const res = await post('/api/agent/factory/release', { target: 'f-loose1', project: 'beta', reason: 'why' }, 'tok-mgr');
    expect(res.statusCode).toBe(200);
    expect(store.getItem(beta, 'f-loose1')?.status).toBe('open');
  });

  it('the manager without --project is 400; another session naming another project is 403 and changes nothing', async () => {
    parked(beta);
    expect((await post('/api/agent/factory/release', { target: 'f-loose1' }, 'tok-mgr')).statusCode).toBe(400);
    const res = await post('/api/agent/factory/release', { target: 'f-loose1', project: 'beta' }, 'tok-main');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe(OWN_PROJECT_ONLY);
    expect(store.getItem(beta, 'f-loose1')?.status).toBe('parked');
    expect((await post('/api/agent/factory/release', { target: 'f-loose1', cwd: beta }, 'tok-main')).statusCode).toBe(403);
  });

  it('another session on its own project works as before, project named or not', async () => {
    parked(alpha);
    expect((await get('/api/agent/factory/status', 'tok-main')).json().parked).toHaveLength(1);
    expect((await get('/api/agent/factory/status?project=alpha', 'tok-main')).statusCode).toBe(200);
    expect((await get('/api/agent/factory/status?project=beta', 'tok-main')).statusCode).toBe(403);
    // A started session is still refused, as it always was.
    expect((await post('/api/agent/factory/release', { target: 'f-loose1' }, 'tok-kid')).statusCode).toBe(403);
  });

  it('status --all: every project with open work, by name, with its account; the manager only', async () => {
    parked(alpha);
    parked(beta, 'f-loose1');
    const res = await get('/api/agent/factory/status/all', 'tok-mgr');
    expect(res.statusCode).toBe(200);
    const all = res.json().projects as { name: string; cwd: string; account: string; status: { parked: unknown[] } }[];
    expect(all.map((p) => [p.name, p.account, p.status.parked.length])).toEqual([
      ['alpha', 'personal', 1],
      ['beta', 'work', 1],
    ]);
    expect((await get('/api/agent/factory/status/all', 'tok-main')).statusCode).toBe(403);
  });
});

describe('take, start and Land', () => {
  it('take on another account\'s project is 403 naming the account; on its own it reaches the takeover', async () => {
    parked(beta);
    parked(alpha);
    const refused = await post('/api/agent/factory/take', { target: 'f-loose1', project: 'beta', reason: 'why' }, 'tok-mgr');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/beta runs under the work account/);
    const own = await post('/api/agent/factory/take', { target: 'f-loose1', project: 'alpha', reason: 'why' }, 'tok-mgr');
    expect(own.statusCode).toBe(500);
  });

  it('cancel on another account\'s project is allowed', async () => {
    parked(beta);
    expect((await post('/api/agent/factory/cancel', { target: 'f-loose1', project: 'beta', reason: 'why' }, 'tok-mgr')).statusCode).toBe(200);
    expect(takes).toEqual([`cancel ${beta} f-loose1`]);
  });

  it("start on another account's project is 403; another session naming a project not its own is 403", async () => {
    const refused = await post('/api/agent/sessions', { track: 'Inbox', prompt: 'go', project: 'beta', reason: 'why' }, 'tok-mgr');
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/start a session there/);
    const other = await post('/api/agent/sessions', { track: 'Inbox', prompt: 'go', project: 'beta' }, 'tok-main');
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toBe(OWN_PROJECT_ONLY);
    expect((await post('/api/agent/sessions', { track: 'Inbox', prompt: 'go', reason: 'why' }, 'tok-mgr')).statusCode).toBe(400);
  });

  it('Land is always the user\'s: refused for the manager before anything runs', async () => {
    const res = await post('/api/agent/land', { track: 'Inbox' }, 'tok-mgr');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/Land is always the user's/);
  });
});
