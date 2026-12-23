import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCallbackTransport, isPublicAddress, type CallbackOptions } from '../src/server/alerts/callback.js';
import { deliverAll } from '../src/server/alerts/delivery.js';
import { EVENT, EVENT_NAME, alertEvent, matches } from '../src/server/alerts/event.js';
import { createMcpListener } from '../src/server/alerts/mcp-listener.js';
import { Subscriptions } from '../src/server/alerts/subscriptions.js';
import { decodeSecret, sign } from '../src/server/alerts/webhook.js';
import type { Wait } from '../src/server/alerts/waits.js';
import { MockReceiver, makeCertificate } from './helpers/mock-receiver.js';
import { removeTemp } from './helpers/run-temp.js';

/**
 * The alerts' MCP side over real HTTP and TLS, all on loopback: the endpoint, subscriptions,
 * signing, the callback checks and delivery (project/carmille-alerts.md). Ported from the pilot.
 */

const HOST = 'receiver.test';
const newSecret = () => `whsec_${randomBytes(32).toString('base64')}`;
const wait = (over: Partial<Wait> = {}): Wait => ({
  sessionId: '11111111-2222-4333-8444-555555555555',
  type: 'question',
  since: Date.parse('2026-01-02T03:04:05.678Z'),
  requestId: randomUUID(),
  ...over,
});

let certDir: string;
let certificate: ReturnType<typeof makeCertificate>;
beforeAll(() => {
  certDir = mkdtempSync(join(tmpdir(), 'cr-alert-cert-'));
  certificate = makeCertificate(certDir, HOST);
});
afterAll(() => removeTemp(certDir));

let dir: string;
let receiver: MockReceiver;
let secret: string;
let token: string;
let clock: number;
let dns: { address: string }[];
let dnsCalls: string[];
let refused: string[];
let subscriptions: Subscriptions;
let server: http.Server;
let base: string;
let rpcId = 0;

function makeSubscriptions(options: Partial<CallbackOptions> = {}): Subscriptions {
  return new Subscriptions({
    storeFile: join(dir, 'subscriptions.json'),
    transport: createCallbackTransport({
      testTarget: { hostname: HOST, port: receiver.port, ca: certificate.cert },
      resolve: async (host) => {
        dnsCalls.push(host);
        return dns;
      },
      timeoutMs: 400,
      ...options,
    }),
    now: () => clock,
    onRefusedHost: (host) => refused.push(host),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cr-alert-state-'));
  secret = newSecret();
  token = randomBytes(24).toString('hex');
  clock = Date.now();
  dns = [{ address: '127.0.0.1' }];
  dnsCalls = [];
  refused = [];
  receiver = new MockReceiver(certificate, secret);
  receiver.now = () => clock;
  await receiver.listen();
  subscriptions = makeSubscriptions();
  server = createMcpListener({ subscriptions, token });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await receiver.close();
  removeTemp(dir);
});

const post = (body: unknown, headers: Record<string, string> = {}, path = '/mcp') =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rpc = async (method: string, params?: unknown): Promise<any> =>
  (await post({ jsonrpc: '2.0', id: ++rpcId, method, params })).json();

const callbackUrl = () => `https://${HOST}:${receiver.port}/callback`;
const subscription = (over: Record<string, unknown> = {}) => ({
  name: EVENT_NAME,
  arguments: {},
  delivery: { mode: 'webhook', url: callbackUrl(), secret },
  cursor: null,
  ...over,
});
const delivery = (over: Record<string, unknown>) => ({ delivery: { mode: 'webhook', url: callbackUrl(), secret, ...over } });
const subscribe = async (over?: Record<string, unknown>) => {
  const answer = await rpc('events/subscribe', subscription(over));
  expect(answer.error).toBeUndefined();
  return answer.result;
};
const refusal = async (over?: Record<string, unknown>) => (await rpc('events/subscribe', subscription(over))).error;
const raise = (event = alertEvent(wait(), 'a session'), current = () => true, from = subscriptions) =>
  deliverAll(event, current, { subscriptions: from, retryBaseMs: 5 });

describe('payload', () => {
  it('is exactly the five fields, dated when the wait began, and so is the envelope', () => {
    const w = wait();
    const event = alertEvent(w, 'a session');
    expect(event).toEqual({
      eventId: expect.stringMatching(/^evt_/),
      name: 'claude_remote.needs_input',
      timestamp: '2026-01-02T03:04:05.678Z',
      data: {
        session_id: w.sessionId,
        session_name: 'a session',
        request_id: w.requestId,
        wait_type: 'question',
        timestamp: '2026-01-02T03:04:05.678Z',
      },
      cursor: null,
    });
  });

  it('refuses any other field, a missing one and a bad value', () => {
    const { data } = alertEvent(wait(), 'a session');
    expect(matches(EVENT.payloadSchema, data)).toBe(true);
    for (const extra of ['question', 'options', 'command', 'cwd', 'output', 'claude_session_id', 'session_url']) {
      expect(matches(EVENT.payloadSchema, { ...data, [extra]: 'x' }), extra).toBe(false);
    }
    for (const field of Object.keys(data)) {
      const { [field as keyof typeof data]: _, ...rest } = data;
      expect(matches(EVENT.payloadSchema, rest), field).toBe(false);
      expect(matches(EVENT.payloadSchema, { ...data, [field]: '' }), field).toBe(false);
      expect(matches(EVENT.payloadSchema, { ...data, [field]: null }), field).toBe(false);
    }
    expect(matches(EVENT.payloadSchema, { ...data, wait_type: 'done' })).toBe(false);
    expect(matches(EVENT.payloadSchema, { ...data, timestamp: '2026-01-02T03:04:05+01:00' })).toBe(false);
    expect(() => alertEvent(wait({ sessionId: 'not-a-uuid' }), 'x')).toThrow(/payloadSchema/);
  });
});

describe('MCP endpoint', () => {
  it('discovers, subscribes, delivers a signed event and unsubscribes', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    expect(init.result).toMatchObject({ protocolVersion: '2025-03-26', capabilities: { tools: {}, events: {} } });
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await rpc('tools/list')).result).toEqual({ tools: [] });
    const { events } = (await rpc('events/list')).result;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: EVENT_NAME, inputSchema: { properties: {}, additionalProperties: false } });

    const sub = await subscribe();
    expect(sub).toMatchObject({ cursor: null, truncated: false });
    expect(Date.parse(sub.refreshBefore)).toBeGreaterThan(clock);
    // Nothing is sent to a callback before it is verified.
    expect([receiver.verifications.length, receiver.deliveries.length]).toEqual([1, 0]);

    const event = alertEvent(wait(), 'a session');
    expect(await raise(event)).toEqual([{ subscriptionId: sub.id, outcome: 'accepted', attempts: [200] }]);
    const [got] = receiver.deliveries;
    expect(got.valid).toBe(true);
    expect(got.body).toEqual(event);
    expect(got.headers).toMatchObject({
      'webhook-id': event.eventId,
      'x-mcp-subscription-id': sub.id,
      'content-type': 'application/json',
    });

    const { secret: _, ...target } = subscription().delivery;
    const stop = { name: EVENT_NAME, delivery: target };
    expect((await rpc('events/unsubscribe', stop)).result).toEqual({});
    expect((await rpc('events/unsubscribe', stop)).result).toEqual({});
    expect(await raise()).toEqual([]);
    expect(receiver.deliveries).toHaveLength(1);
  });

  it('refuses everything but an authenticated POST /mcp', async () => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    expect((await post(ping)).status).toBe(200);
    expect((await post(ping, { Authorization: 'Bearer nope' })).status).toBe(401);
    expect((await post(ping, { Authorization: '' })).status).toBe(401);
    expect((await post(ping, { Authorization: `Basic ${token}` })).status).toBe(401);
    expect((await post(ping, { Origin: 'https://evil.example' })).status).toBe(403);
    // With the right token too: no route of the main server is here.
    for (const path of ['/', '/api/sessions', '/%61pi/sessions', '/api/alerts', '/ws', '/health', '/mcp/', '/mcp/../api/sessions', '/mcp?x=1']) {
      expect((await post(ping, {}, path)).status, path).toBe(404);
      expect((await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } })).status, path).toBe(404);
    }
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
      expect((await fetch(`${base}/mcp`, { method, headers: { Authorization: `Bearer ${token}` } })).status, method).toBe(405);
    }
    expect((await fetch(`${base}/mcp`)).status).toBe(401);
    expect((await post('{')).status).toBe(400);
    expect((await post([ping])).status).toBe(400);
    expect((await post('x'.repeat(70_000))).status).toBe(413);
    for (const method of ['events/poll', 'tools/call', 'resources/read']) expect((await rpc(method)).error.code).toBe(-32601);
  });
});

describe('signing', () => {
  it('matches the published Standard Webhooks vector', () => {
    // standard-webhooks/libraries/go/webhook_test.go
    expect(sign(['whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')).toBe(
      'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
    );
  });

  it('does not survive a tampered body, another secret or a stale timestamp', async () => {
    await subscribe();
    await raise();
    const [{ headers, raw }] = receiver.deliveries;
    expect(receiver.verifies(headers, raw)).toBe(true);
    expect(receiver.verifies(headers, Buffer.from(raw.toString().replace('question', 'idle')))).toBe(false);
    expect(receiver.verifies(headers, raw, newSecret())).toBe(false);
    receiver.now = () => clock + 301_000;
    expect(receiver.verifies(headers, raw)).toBe(false);
  });

  it('takes only whsec_ strict base64 of 24-64 bytes', async () => {
    const of = (n: number) => `whsec_${randomBytes(n).toString('base64')}`;
    expect(decodeSecret(of(24)) && decodeSecret(of(64))).toBeTruthy();
    for (const bad of [of(23), of(65), of(32).slice(6), `${of(32)}!`, '', undefined]) {
      expect(decodeSecret(bad)).toBeNull();
      expect((await refusal(delivery({ secret: bad }))).code).toBe(-32602);
    }
    expect(receiver.requests).toHaveLength(0);
  });

  it('signs with both keys after a rotation, then only the new one', async () => {
    await subscribe();
    const next = newSecret();
    await subscribe(delivery({ secret: next }));
    await raise();
    const during = receiver.deliveries.at(-1)!;
    expect([secret, next].map((s) => receiver.verifies(during.headers, during.raw, s))).toEqual([true, true]);
    clock += 5 * 60_000 + 1;
    receiver.secret = next;
    await raise();
    const later = receiver.deliveries.at(-1)!;
    expect([secret, next].map((s) => receiver.verifies(later.headers, later.raw, s))).toEqual([false, true]);
  });
});

describe('callback checks', () => {
  it('refuses an unverified callback with a reason, and stores nothing', async () => {
    for (const [mode, reason] of [['wrong', 'challenge_failed'], ['redirect', 'challenge_failed'], ['hang', 'timeout']] as const) {
      receiver.verification = mode;
      expect(await refusal(), mode).toMatchObject({ code: -32015, data: { reason } });
    }
    expect(subscriptions.live()).toEqual([]);
    expect(receiver.requests.some((r) => r.url === '/elsewhere')).toBe(false);
  });

  it('refuses a disallowed URL before DNS or any connection, and names only a host that could be allowed', async () => {
    for (const [url, reason] of [
      [callbackUrl().replace('https', 'http'), 'invalid_url'],
      [`https://user:pw@${HOST}:${receiver.port}/`, 'invalid_url'],
      [`${callbackUrl()}#x`, 'invalid_url'],
      ['not a url', 'invalid_url'],
      [`https://127.0.0.1:${receiver.port}/`, 'host_not_allowed'],
      ['https://2130706433/', 'host_not_allowed'],
      [`https://[::1]:${receiver.port}/`, 'host_not_allowed'],
      ['https://other.example:8443/', 'host_not_allowed'],
      [`https://${HOST}.:${receiver.port}/`, 'host_not_allowed'],
      ['https://other.example/', 'host_not_allowed'],
    ]) {
      expect(await refusal(delivery({ url })), url).toMatchObject({ code: -32015, data: { reason } });
    }
    expect([dnsCalls.length, receiver.requests.length]).toEqual([0, 0]);
    expect(refused).toEqual(['other.example']);
  });

  it('blocks an allowed host that resolves to any non-public address', async () => {
    const transport = createCallbackTransport({ allowedHosts: () => ['cb.example'], resolve: async () => dns, timeoutMs: 400 });
    for (const answers of [['127.0.0.1'], ['10.0.0.5'], ['169.254.169.254'], ['100.64.0.1'], ['::1'], ['::ffff:127.0.0.1'], ['fd00::1'], ['8.8.8.8', '10.0.0.5']]) {
      dns = answers.map((address) => ({ address }));
      await expect(transport.post('https://cb.example/', {}, Buffer.from('{}')), answers.join()).rejects.toMatchObject({
        reason: 'address_blocked',
      });
    }
    expect(isPublicAddress('8.8.8.8') && isPublicAddress('2606:4700:4700::1111')).toBe(true);
  });

  it('checks DNS again on delivery, so a rebound host gets nothing', async () => {
    await subscribe();
    dns = [{ address: '10.0.0.5' }];
    expect(await raise()).toMatchObject([{ outcome: 'failed', attempts: ['address_blocked'] }]);
    expect(receiver.deliveries).toHaveLength(0);
  });

  it('verifies TLS against the callback hostname and the trusted CA', async () => {
    const send = (hostname: string, ca?: Buffer) =>
      createCallbackTransport({ resolve: async () => dns, timeoutMs: 1000, testTarget: { hostname, port: receiver.port, ca } }).post(
        `https://${hostname}:${receiver.port}/`,
        {},
        Buffer.from('{}')
      );
    await expect(send('wrong.test', certificate.cert)).rejects.toThrow(/ERR_TLS_CERT_ALTNAME_INVALID/);
    await expect(send(HOST)).rejects.toThrow(/SELF_SIGNED_CERT/);
    expect(receiver.requests).toHaveLength(0);
    expect(() => createCallbackTransport({ testTarget: { hostname: 'example.com', port: 1 } })).toThrow(/\.test/);
  });
});

describe('subscriptions', () => {
  it('are renewed by subscribing again, without repeating the challenge for a while', async () => {
    const first = await subscribe();
    clock += 60_000;
    const [second, third] = await Promise.all([subscribe(), subscribe()]);
    expect([second.id, third.id]).toEqual([first.id, first.id]);
    expect(Date.parse(second.refreshBefore)).toBe(Date.parse(first.refreshBefore) + 60_000);
    expect([subscriptions.live().length, receiver.verifications.length]).toEqual([1, 1]);
    clock += 11 * 60_000;
    await subscribe();
    expect(receiver.verifications).toHaveLength(2);
  });

  it('refuse bad names, arguments, delivery modes and ttls, and take no arguments as none', async () => {
    for (const over of [
      { name: 'other.event' },
      { arguments: { source_id: 'x' } },
      { arguments: [] },
      { ttlMs: 0 },
      { ttlMs: '60000' },
      delivery({ mode: 'poll' }),
    ]) {
      expect((await refusal(over)).code, JSON.stringify(over)).toBe(-32602);
    }
    expect((await rpc('events/subscribe')).error.code).toBe(-32602);
    expect(receiver.requests).toHaveLength(0);
    const id = (await subscribe()).id;
    expect((await subscribe({ arguments: undefined })).id).toBe(id);
    expect((await subscribe({ arguments: null })).id).toBe(id);
  });

  it('honour ttlMs within limits, and give null an expiry too', async () => {
    const ttl = async (ttlMs?: number | null) => Date.parse((await subscribe({ ttlMs })).refreshBefore) - clock;
    expect(await ttl(120_000)).toBe(120_000);
    expect(await ttl(1)).toBe(60_000);
    expect(await ttl(null)).toBe(24 * 3_600_000);
    expect(await ttl(undefined)).toBe(3_600_000);
  });

  it('stop receiving once expired, until renewed', async () => {
    const { id } = await subscribe({ ttlMs: 60_000 });
    expect(subscriptions.active(id)).not.toBeNull();
    clock += 60_000;
    expect(await raise()).toEqual([]);
    // Asked again before each retry, too.
    expect(subscriptions.active(id)).toBeNull();
    expect((await subscribe({ ttlMs: 60_000 })).id).toBe(id);
    expect(await raise()).toMatchObject([{ outcome: 'accepted' }]);
  });

  it('survive a restart, and an unreadable file starts empty', async () => {
    const { id } = await subscribe();
    expect(await raise(undefined, undefined, makeSubscriptions())).toMatchObject([{ subscriptionId: id, outcome: 'accepted' }]);
    for (const content of ['{ half', '{}', '[null, {"id":1}]']) {
      writeFileSync(join(dir, 'subscriptions.json'), content);
      expect(makeSubscriptions().live(), content).toEqual([]);
    }
  });

  it('show their host and expiry, never the URL or a secret', async () => {
    await subscribe();
    const shown = JSON.stringify(subscriptions.list());
    expect(shown).toContain(HOST);
    expect(shown).not.toContain('/callback');
    expect(shown).not.toContain('whsec_');
  });

  it('get nothing at a host taken off the allowlist, and can still be ended', async () => {
    await subscribe();
    const restricted = makeSubscriptions({ testTarget: null });
    expect(await raise(undefined, undefined, restricted)).toMatchObject([{ attempts: ['host_not_allowed'] }]);
    expect(await restricted.unsubscribe(subscription())).toEqual({});
    expect(restricted.live()).toEqual([]);
  });
});

describe('delivery', () => {
  it('retries a transient failure with the same event, which the receiver keeps once', async () => {
    await subscribe();
    receiver.script = [503, 429];
    const event = alertEvent(wait(), 'a session');
    expect(await raise(event)).toMatchObject([{ outcome: 'accepted', attempts: [503, 429, 200] }]);
    expect(receiver.deliveries.map((r) => r.headers['webhook-id'])).toEqual(Array(3).fill(event.eventId));
    expect(receiver.deliveries.map((r) => r.body)).toEqual(Array(3).fill(event));
    expect(receiver.deliveries.every((r) => r.valid)).toBe(true);
    expect(receiver.events.size).toBe(1);
  });

  it('tries four times at most, and never again after 410, 413 or another refusal', async () => {
    await subscribe();
    for (const [script, attempts] of [[[500, 500, 500, 500, 500], 4], [[410], 1], [[413], 1], [[400], 1], [[302], 1]] as const) {
      receiver.script = [...script];
      const [result] = await raise();
      expect([result.outcome, result.attempts.length], String(script[0])).toEqual(['failed', attempts]);
    }
  });

  it('checks that the alert still holds before every attempt', async () => {
    await subscribe();
    expect(await raise(undefined, () => false)).toMatchObject([{ outcome: 'stopped', attempts: [] }]);
    expect(receiver.deliveries).toHaveLength(0);
    receiver.script = [503, 503, 503];
    const current = vi.fn(() => receiver.deliveries.length < 2);
    expect(await raise(undefined, current)).toMatchObject([{ outcome: 'stopped', attempts: [503, 503] }]);
  });

  it('stops retrying once unsubscribed', async () => {
    await subscribe();
    receiver.script = [503, 503, 503];
    let ended: Promise<unknown> | undefined;
    receiver.onRequest = () => (ended ??= subscriptions.unsubscribe(subscription()));
    const [result] = await deliverAll(alertEvent(wait(), 'x'), () => true, { subscriptions, retryBaseMs: 50 });
    await ended;
    expect(result).toMatchObject({ outcome: 'stopped', attempts: [503] });
  });
});
