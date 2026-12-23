import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_NAME } from '../src/server/alerts/event.js';
import { AlertService, MAX_PER_HOUR, TEST_SESSION_ID, type AlertDeps, type AlertSession } from '../src/server/alerts/service.js';
import { ALERT_PORT, alertInstance, alertSettings, type AlertSettings } from '../src/server/alerts/settings.js';
import type { ClaudeReading } from '../src/server/sessions/claude-registry.js';
import { MockReceiver, makeCertificate } from './helpers/mock-receiver.js';
import { removeTemp } from './helpers/run-temp.js';

/** The whole alert: a registry reading in, a signed event at a mock receiver out. */

const HOST = 'receiver.test';
const SESSION = '11111111-2222-4333-8444-555555555555';
const CLAUDE = '99999999-8888-4777-8666-555555555555';

let certDir: string;
let certificate: ReturnType<typeof makeCertificate>;
beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), 'cr-alert-cert-'));
  certificate = makeCertificate(certDir, HOST);
});
afterAll(() => removeTemp(certDir));

let dir: string;
let receiver: MockReceiver;
let clock: number;
let settings: AlertSettings;
let sessions: AlertSession[];
let readings: Map<string, ClaudeReading>;
let typedAt: number | null;
let service: AlertService;
const services: AlertService[] = [];

function make(over: Partial<AlertDeps> = {}): AlertService {
  const made = new AlertService({
    dir,
    settings: () => settings,
    sessions: () => sessions,
    readings: () => readings,
    lastKeystroke: () => typedAt,
    port: 0,
    callback: { testTarget: { hostname: HOST, port: receiver.port, ca: certificate.cert } },
    now: () => clock,
    // Only the test's own ticks.
    tickMs: 3_600_000,
    retryBaseMs: 1,
    ...over,
  });
  services.push(made);
  return made;
}

const becomes = (status: string, waitingFor: string | null = null) => {
  clock += 1000;
  readings = new Map([[CLAUDE, { pid: 7, status, waitingFor, since: clock }]]);
};
const later = (ms: number) => {
  clock += ms;
  service.tick();
};
/** The newest alert, once it is no longer being sent. */
const settled = async () => {
  await vi.waitFor(() => expect(service.status().recent[0]?.result).not.toBe('sending'), { interval: 2 });
  return service.status().recent[0];
};

const token = () => readFileSync(join(dir, 'authorization'), 'utf8');
const rpc = (method: string, params: unknown, port = service.status().listener.port) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { Authorization: token() },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }).then((r) => r.json());
const target = (url = `https://${HOST}:${receiver.port}/cb`) => ({
  name: EVENT_NAME,
  arguments: {},
  delivery: { mode: 'webhook', url, secret: receiver.secret },
});

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cr-alert-service-'));
  clock = Date.now();
  settings = alertSettings({ enabled: true });
  sessions = [{ id: SESSION, name: 'first name', claudeSessionId: CLAUDE }];
  typedAt = null;
  receiver = new MockReceiver(certificate, `whsec_${randomBytes(32).toString('base64')}`);
  receiver.now = () => clock;
  await receiver.listen();
  service = make();
  await service.apply();
  expect((await rpc('events/subscribe', target())).error).toBeUndefined();
  becomes('idle');
  later(2000);
  becomes('busy');
  later(2000);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop()));
  await receiver.close();
  removeTemp(dir);
});

describe('AlertService', () => {
  it('sends one signed alert per wait, with the session’s own id and the name it has now', async () => {
    becomes('waiting', 'input needed');
    const began = clock;
    sessions[0].name = 'renamed';
    later(2000);
    expect(await settled()).toMatchObject({ result: 'accepted', attempts: [200], type: 'question' });
    later(2000);
    later(60_000);
    expect(receiver.deliveries).toHaveLength(1);
    const { valid, body, raw } = receiver.deliveries[0];
    expect(valid).toBe(true);
    const timestamp = new Date(began).toISOString();
    expect(body).toMatchObject({ name: EVENT_NAME, timestamp });
    expect(body.data).toEqual({
      session_id: SESSION,
      session_name: 'renamed',
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      wait_type: 'question',
      timestamp,
    });
    expect(raw.toString()).not.toContain(CLAUDE);
  });

  it('keeps the request id across retries, and gives the next wait a new one', async () => {
    receiver.script = [503, 503];
    becomes('waiting', 'permission prompt');
    later(2000);
    await settled();
    becomes('busy');
    later(2000);
    becomes('waiting', 'permission prompt');
    later(2000);
    await vi.waitFor(() => expect(receiver.deliveries).toHaveLength(4), { interval: 2 });
    const ids = receiver.deliveries.map((d) => (d.body.data as { request_id: string }).request_id);
    expect(new Set(ids.slice(0, 3)).size).toBe(1);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it('waits 10 s of nobody typing after a finished turn', async () => {
    becomes('idle');
    later(8000);
    typedAt = clock;
    later(8000);
    expect(service.status().recent).toEqual([]);
    later(2000);
    expect(await settled()).toMatchObject({ type: 'idle', result: 'accepted' });
  });

  it('drops the alert once the wait was answered between two attempts', async () => {
    receiver.script = [503, 503, 503];
    receiver.onRequest = () => becomes('busy');
    becomes('waiting', 'input needed');
    later(2000);
    expect(await settled()).toMatchObject({ result: 'stopped', attempts: [503] });
    expect(receiver.deliveries).toHaveLength(1);
  });

  it.each([
    ['the session is opted out', () => (sessions = [])],
    ['its kind is switched off', () => (settings.kinds.question = false)],
    ['the alerts are switched off', () => (settings.enabled = false)],
  ])('stops retrying when %s', async (_, change) => {
    receiver.script = [503, 503, 503];
    receiver.onRequest = () => void change();
    becomes('waiting', 'input needed');
    later(2000);
    expect(await settled()).toMatchObject({ result: 'stopped', attempts: [503] });
  });

  it('announces nothing old after a restart, and the subscription still delivers', async () => {
    becomes('waiting', 'input needed');
    await service.stop();
    service = make();
    await service.apply();
    later(2000);
    later(2000);
    expect(service.status().recent).toEqual([]);
    becomes('busy');
    later(2000);
    becomes('waiting', 'input needed');
    later(2000);
    expect(await settled()).toMatchObject({ result: 'accepted' });
    // Nothing had to subscribe again.
    expect(receiver.verifications).toHaveLength(1);
  });

  it('holds back past the hourly limit, says until when, and goes on after it', async () => {
    const ask = async () => {
      becomes('busy');
      later(1000);
      becomes('waiting', 'input needed');
      later(1000);
      return (await settled()).result;
    };
    const first = clock;
    for (let i = 0; i < MAX_PER_HOUR; i++) expect(await ask()).toBe('accepted');
    expect(await ask()).toBe('capped');
    expect(receiver.deliveries).toHaveLength(MAX_PER_HOUR);
    const { hourly, recent } = service.status();
    expect(hourly).toMatchObject({ sent: 60, max: 60 });
    expect(Date.parse(hourly.cappedUntil!)).toBeGreaterThan(first + 3_600_000);
    expect(recent).toHaveLength(20);
    clock = Date.parse(hourly.cappedUntil!);
    receiver.now = () => clock;
    // The subscription has run out by now too: renewed, as ChatGPT does.
    await rpc('events/subscribe', target());
    expect(await ask()).toBe('accepted');
  });

  it('says when nobody is subscribed, without spending the hourly limit', async () => {
    await rpc('events/unsubscribe', target());
    becomes('waiting', 'input needed');
    later(2000);
    expect(await settled()).toMatchObject({ result: 'no-subscriber', attempts: [] });
    expect(service.status().hourly.sent).toBe(0);
  });

  it('sends a test alert about no session', async () => {
    expect(await service.sendTest()).toMatchObject({ result: 'accepted', sessionId: TEST_SESSION_ID });
    expect(receiver.deliveries[0].body.data).toMatchObject({ session_id: TEST_SESSION_ID, wait_type: 'idle' });
  });

  it('lists a host it refused, sends to it once allowed, and shows no secret or URL', async () => {
    const url = 'https://callback.example/secret-path';
    expect((await rpc('events/subscribe', target(url))).error.data).toEqual({ reason: 'host_not_allowed' });
    expect(service.status().refusedHosts).toEqual(['callback.example']);
    settings.allowedHosts = ['callback.example'];
    service.forgetRefusedHost('callback.example');
    expect(service.status().refusedHosts).toEqual([]);
    const shown = JSON.stringify(service.status());
    expect(shown).toContain(HOST);
    for (const hidden of ['whsec_', token().slice(7), '/cb', 'secret-path']) expect(shown).not.toContain(hidden);
  });

  it('opens and closes with the master switch, keeping its token', async () => {
    const { port } = service.status().listener;
    const before = token();
    settings.enabled = false;
    await service.apply();
    expect(service.status().listener.state).toBe('off');
    await expect(rpc('ping', {}, port)).rejects.toThrow();
    expect(await service.sendTest()).toBeNull();
    settings.enabled = true;
    await service.apply();
    expect(service.status().listener.state).toBe('listening');
    expect(token()).toBe(before);
  });

  it('shows a taken port instead of throwing', async () => {
    const other = http.createServer();
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    const { port } = other.address() as AddressInfo;
    try {
      const blocked = make({ port });
      await blocked.apply();
      expect(blocked.status().listener).toEqual({ state: 'error', port, error: `Port ${port} is in use by another program` });
    } finally {
      other.close();
    }
  });

  it('listens on loopback only', async () => {
    const listen = vi.spyOn(http.Server.prototype, 'listen');
    await make().apply();
    expect(listen.mock.calls[0].slice(0, 2)).toEqual([0, '127.0.0.1']);
    listen.mockRestore();
  });
});

describe('settings', () => {
  it('are off until switched on, with every kind on and 10 s', () => {
    const off = { enabled: false, kinds: { question: true, permission: true, idle: true }, idleSeconds: 10, allowedHosts: [] };
    for (const raw of [undefined, null, [], 'x', { enabled: 'yes', kinds: 1, idleSeconds: 4, allowedHosts: 'x' }, { idleSeconds: 601 }]) {
      expect(alertSettings(raw)).toEqual(off);
    }
    expect(alertSettings({ enabled: true, kinds: { idle: false }, idleSeconds: 30, allowedHosts: ['a.example', 3] })).toEqual({
      enabled: true,
      kinds: { question: true, permission: true, idle: false },
      idleSeconds: 30,
      allowedHosts: ['a.example'],
    });
  });

  it('never let an isolated boot or a test take the live port or a tunnel', () => {
    const none = { port: null, tunnel: false, testTarget: null };
    for (const env of [{ CLAUDE_REMOTE_CONFIG: 'x' }, { VITEST: 'true' }]) {
      expect(alertInstance({ enabled: true }, env)).toEqual(none);
      expect(alertInstance({ port: ALERT_PORT }, env)).toEqual(none);
      expect(alertInstance({ port: 4991 }, env)).toEqual({ ...none, port: 4991 });
    }
    // The user's own server takes neither from its config.
    const testCallback = { hostname: 'x.test', port: 1, caFile: join(certDir, `${HOST}.crt`) };
    expect(alertInstance({ port: 4991, testCallback }, {})).toEqual({ port: 4391, tunnel: true, testTarget: null });
    expect(alertInstance({ port: 4991, testCallback }, { CLAUDE_REMOTE_CONFIG: 'x' }).testTarget).toMatchObject({ hostname: 'x.test', port: 1 });
  });
});
