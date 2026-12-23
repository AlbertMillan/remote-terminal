import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../src/server/sessions/types.js';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/** Settings → Alerts and each session's switch, over the real config file and database. */

const dataDir = makeTmpDataDir('alert-routes');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, getConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { getSession, insertSession, setClaudeSessionId, setSessionAccount, updateSession } = await import('../src/server/db/queries.js');
const { registerAlertRoutes } = await import('../src/server/alerts/routes.js');
const { alertService, watchedSessions } = await import('../src/server/alerts/wire.js');
const { AlertService } = await import('../src/server/alerts/service.js');
const { alertSettings } = await import('../src/server/alerts/settings.js');
const { sessionToInfo } = await import('../src/server/websocket/connections.js');

const ID = '11111111-2222-4333-8444-555555555555';
const CLAUDE = '99999999-8888-4777-8666-555555555555';
const row = (id: string, over: Partial<SessionMetadata> = {}): SessionMetadata => ({
  id, name: 'a session', shell: 'pwsh', cwd: 'C:\\somewhere', createdAt: '2026-01-01T00:00:00.000Z', lastAccessedAt: '2026-01-01T00:00:00.000Z',
  ownerId: null, status: 'active', cols: 80, rows: 24, tmuxSession: null, categoryId: null, sortOrder: 0, claudeSessionId: CLAUDE,
  isFork: false, forkJsonlPath: null, account: 'personal', ...over,
});

loadConfig();
initDatabase();
afterAll(() => closeDatabase());

let service: InstanceType<typeof AlertService>;
let app: ReturnType<typeof Fastify>;
beforeEach(() => {
  getDatabase().exec('DELETE FROM sessions');
  writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, sessions: { maxSessions: 7 } }));
  loadConfig();
  insertSession(row(ID));
  service = new AlertService({
    dir: join(dataDir, 'alerts'), settings: () => alertSettings(), sessions: () => [], readings: () => new Map(), lastKeystroke: () => null, port: null,
  });
  app = Fastify();
  registerAlertRoutes(app, { service: () => service });
});
const call = async (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload });
  return { status: res.statusCode, body: res.json(), text: res.body };
};
const SWITCH = `/api/sessions/${ID}/alerts`;

describe('a session’s switch', () => {
  it('is off for a new session, and shows exactly what an alert would hold', async () => {
    const { body, text } = await call('GET', SWITCH);
    expect(body).toMatchObject({ on: false, blocked: null, enabled: false });
    expect(Object.keys(body.payload)).toEqual(['session_id', 'session_name', 'request_id', 'wait_type', 'timestamp']);
    expect(body.payload).toMatchObject({ session_id: ID, session_name: 'a session' });
    expect(text).not.toContain(CLAUDE);
    expect(text).not.toContain('somewhere');
  });

  it('is kept through what a revive and an account move write, and shows on the row', async () => {
    const watch = vi.spyOn(service, 'watch');
    expect((await call('PUT', SWITCH, { on: true })).body.on).toBe(true);
    expect(watch).toHaveBeenCalledWith(ID);
    updateSession(ID, { status: 'idle' });
    updateSession(ID, { status: 'active', lastAccessedAt: '2026-01-02T00:00:00.000Z' });
    setSessionAccount(ID, 'work');
    setClaudeSessionId(ID, '99999999-8888-4777-8666-000000000000');
    const session = getSession(ID)!;
    expect(session.alerts).toBe(true);
    expect(sessionToInfo({ ...session, attachable: false })).toMatchObject({ id: ID, alerts: true, alertsBlocked: null });
    expect((await call('PUT', SWITCH, { on: false })).body.on).toBe(false);
    expect(getSession(ID)!.alerts).toBe(false);
  });

  it('is never carried to a new row, as a fork’s is', async () => {
    await call('PUT', SWITCH, { on: true });
    insertSession({ ...getSession(ID)!, id: 'fork', isFork: true });
    expect(getSession('fork')!.alerts).toBe(false);
  });

  it('refuses a session the user did not open, a Codex one, the manager and bad input', async () => {
    insertSession(row('child', { spawnedBy: ID }));
    insertSession(row('codex', { agentKind: 'codex' }));
    insertSession(row('manager', { role: 'manager' }));
    for (const id of ['child', 'codex', 'manager']) {
      expect((await call('PUT', `/api/sessions/${id}/alerts`, { on: true })).status, id).toBe(409);
      expect(getSession(id)!.alerts, id).toBe(false);
      expect(sessionToInfo(getSession(id)!).alertsBlocked, id).toBeTruthy();
    }
    expect((await call('PUT', SWITCH, { on: 'yes' })).status).toBe(400);
    expect((await call('PUT', '/api/sessions/none/alerts', { on: true })).status).toBe(404);
  });
});

it('watches only live, opted-in sessions the user opened, by their own id', () => {
  const live = { attachable: true, alerts: true };
  const rows = [
    { ...row(ID), ...live },
    { ...row('not-opted-in'), ...live, alerts: false },
    { ...row('child', { spawnedBy: ID }), ...live },
    { ...row('codex', { agentKind: 'codex' }), ...live },
    { ...row('manager', { role: 'manager' }), ...live },
    { ...row('stopped'), ...live, attachable: false },
    { ...row('exited', { status: 'terminated' }), ...live },
  ];
  expect(watchedSessions(rows)).toEqual([{ id: ID, name: 'a session', claudeSessionId: CLAUDE }]);
});

describe('settings', () => {
  it('are off at first, and a change is saved beside the rest of the config', async () => {
    const apply = vi.spyOn(service, 'apply');
    expect((await call('GET', '/api/alerts')).body.settings).toMatchObject({ enabled: false, idleSeconds: 10 });
    const { status, body } = await call('PUT', '/api/alerts', { enabled: true, kinds: { idle: false }, idleSeconds: 45 });
    expect(status).toBe(200);
    expect(body.settings).toEqual({ enabled: true, kinds: { question: true, permission: true, idle: false }, idleSeconds: 45, allowedHosts: [] });
    expect(apply).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toMatchObject({ sessions: { maxSessions: 7 }, alerts: { enabled: true, idleSeconds: 45 } });
    loadConfig();
    expect(alertSettings()).toMatchObject({ enabled: true, idleSeconds: 45 });
  });

  it.each([
    {}, { enabled: 'yes' }, { idleSeconds: 4 }, { idleSeconds: 601 }, { idleSeconds: null }, { idleSeconds: 10.5 },
    { kinds: { other: true } }, { kinds: { idle: 1 } }, { kinds: null }, { allowedHosts: ['evil.example'] }, { enabled: true, port: 1 },
  ])('refuse %j and change nothing', async (payload) => {
    expect((await call('PUT', '/api/alerts', payload)).status).toBe(400);
    expect(getConfig().alerts).toBeUndefined();
  });

  it('allow only a host that was refused, and remove it again', async () => {
    expect((await call('POST', '/api/alerts/hosts', { host: 'cb.example', allow: true })).status).toBe(409);
    const refused = ['cb.example'];
    const status = service.status();
    vi.spyOn(service, 'status').mockImplementation(() => ({ ...status, refusedHosts: refused }));
    expect((await call('POST', '/api/alerts/hosts', { host: 'cb.example', allow: true })).body.settings.allowedHosts).toEqual(['cb.example']);
    expect((await call('POST', '/api/alerts/hosts', { host: 'cb.example', allow: false })).body.settings.allowedHosts).toEqual([]);
    expect((await call('POST', '/api/alerts/hosts', { host: 'cb.example' })).status).toBe(400);
  });

  it('send no test while off', async () => {
    expect(await call('POST', '/api/alerts/test')).toMatchObject({ status: 409, body: { error: 'Alerts are off' } });
  });

  it('start nothing on an isolated boot, even switched on', async () => {
    await call('PUT', '/api/alerts', { enabled: true });
    const own = alertService();
    await own.apply();
    expect(own.status()).toMatchObject({ listener: { state: 'off' }, tunnel: null });
    expect((await call('GET', '/api/alerts')).body.available).toBe(false);
  });
});
