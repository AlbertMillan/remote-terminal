import { randomBytes, randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import type http from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import type { ClaudeReading } from '../sessions/claude-registry.js';
import { createLogger } from '../utils/logger.js';
import { createCallbackTransport, type CallbackOptions } from './callback.js';
import { deliverAll } from './delivery.js';
import { alertEvent } from './event.js';
import { createMcpListener } from './mcp-listener.js';
import type { AlertSettings } from './settings.js';
import { Subscriptions } from './subscriptions.js';
import type { Tunnel, TunnelStatus } from './tunnel.js';
import { WaitDetector, stillWaiting, type Wait, type WaitType } from './waits.js';

const logger = createLogger('alerts');

const TICK_MS = 2000;
const LISTEN_RETRY_MS = 30_000;
const HOUR = 3_600_000;
/** A session in a loop must not flood ChatGPT. */
export const MAX_PER_HOUR = 60;
const MAX_RECENT = 20;
const MAX_REFUSED_HOSTS = 5;
/** The test alert's session: no session has it. */
export const TEST_SESSION_ID = '00000000-0000-0000-0000-000000000000';

/** A live, opted-in session the user opened (wire.ts decides which those are). */
export interface AlertSession {
  id: string;
  name: string;
  claudeSessionId: string | null;
}

export interface AlertDeps {
  /** `<dataDir>/alerts`: the bearer token and the subscriptions, which are secrets. */
  dir: string;
  settings: () => AlertSettings;
  sessions: () => AlertSession[];
  readings: () => Map<string, ClaudeReading>;
  lastKeystroke: (sessionId: string) => number | null;
  /** Null: this instance may not listen (settings.ts alertInstance). */
  port: number | null;
  /** Absent on an isolated boot and in tests: only the user's own server runs one. */
  tunnel?: Pick<Tunnel, 'start' | 'stop' | 'status'>;
  callback?: Pick<CallbackOptions, 'testTarget' | 'resolve' | 'timeoutMs'>;
  now?: () => number;
  tickMs?: number;
  retryBaseMs?: number;
}

export type AlertResult = 'sending' | 'accepted' | 'failed' | 'stopped' | 'no-subscriber' | 'capped';

export interface RecentAlert {
  at: string;
  sessionId: string;
  sessionName: string;
  type: WaitType;
  requestId: string;
  result: AlertResult;
  /** Every attempt's HTTP status or failure, for all subscribers. */
  attempts: (number | string)[];
}

export interface AlertStatus {
  listener: { state: 'off' | 'listening' | 'error'; port: number | null; error: string | null };
  /** Null: this instance runs none. */
  tunnel: TunnelStatus | null;
  /** The callback host of each subscription, never its URL. */
  subscriptions: { host: string; expiresAt: string }[];
  refusedHosts: string[];
  recent: RecentAlert[];
  hourly: { sent: number; max: number; /** Alerts are held back until then. */ cappedUntil: string | null };
}

/** Holds the whole header value, which is what the tunnel reads from it. */
export const authorizationFile = (dir: string) => join(dir, 'authorization');

/** The bearer token the listener asks for, made once. */
export function bearerToken(dir: string): string {
  const file = authorizationFile(dir);
  if (existsSync(file)) {
    const token = /^Bearer (\S{32,})$/.exec(readFileSync(file, 'utf8').trim())?.[1];
    if (token) return token;
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, `Bearer ${token}`, { mode: 0o600 });
  return token;
}

/**
 * Watches the opted-in sessions and tells the subscribers when one waits
 * (project/carmille-alerts.md, docs/alerts.md). Part of the server process; a failure here is
 * logged and shown in Settings, never fatal to it.
 */
export class AlertService {
  private running: { subscriptions: Subscriptions; detector: WaitDetector; timer: NodeJS.Timeout } | null = null;
  private server: http.Server | null = null;
  private listenRetry: NodeJS.Timeout | null = null;
  private listener: AlertStatus['listener'] = { state: 'off', port: null, error: null };
  private readonly refusedHosts = new Set<string>();
  private readonly recent: RecentAlert[] = [];
  private hour = { start: 0, sent: 0 };
  private changing: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: AlertDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Match what runs to the master switch: at boot and after every settings change. */
  apply(): Promise<void> {
    return this.change(() => (this.deps.settings().enabled ? this.open() : this.close()));
  }

  stop(): Promise<void> {
    return this.change(() => this.close());
  }

  /** A session was just opted in: what already waits there is old news. */
  watch(sessionId: string): void {
    this.running?.detector.watch(sessionId, this.now());
  }

  /** The user allowed a host in Settings, or it is allowed already. */
  forgetRefusedHost(host: string): void {
    this.refusedHosts.delete(host);
  }

  status(): AlertStatus {
    return {
      listener: this.listener,
      tunnel: this.deps.tunnel?.status() ?? null,
      subscriptions: (this.running?.subscriptions.list() ?? []).map((s) => ({
        host: s.host,
        expiresAt: new Date(s.expiresAt).toISOString(),
      })),
      refusedHosts: [...this.refusedHosts],
      recent: [...this.recent],
      hourly: {
        sent: this.inThisHour(),
        max: MAX_PER_HOUR,
        cappedUntil: this.inThisHour() >= MAX_PER_HOUR ? new Date(this.hour.start + HOUR).toISOString() : null,
      },
    };
  }

  /** Settings → Send a test alert: a real alert about no session. Null while the alerts are off. */
  async sendTest(): Promise<RecentAlert | null> {
    if (!this.running) return null;
    const wait: Wait = { sessionId: TEST_SESSION_ID, type: 'idle', since: this.now(), requestId: randomUUID() };
    return this.send(wait, 'Claude Remote test alert', () => this.running !== null);
  }

  /** One look at every watched session. */
  tick(): void {
    if (!this.running) return;
    const { detector } = this.running;
    const sessions = this.deps.sessions();
    detector.keepOnly(sessions.map((s) => s.id));
    if (sessions.length === 0) return;
    const readings = this.deps.readings();
    const { kinds, idleSeconds } = this.deps.settings();
    for (const session of sessions) {
      const wait = detector.observe(session.id, (session.claudeSessionId && readings.get(session.claudeSessionId)) || null, {
        now: this.now(),
        lastKeystroke: this.deps.lastKeystroke(session.id),
        idleMs: idleSeconds * 1000,
        kinds,
      });
      if (!wait) continue;
      this.send(wait, session.name, () => this.stillDue(wait)).catch((error: Error) =>
        logger.error({ sessionId: session.id, error: error.message }, 'Alert failed')
      );
    }
  }

  /** Asked before every attempt: answered, closed or switched off since means no alert. */
  private stillDue(wait: Wait): boolean {
    const settings = this.deps.settings();
    if (!this.running || !settings.enabled || !settings.kinds[wait.type]) return false;
    const claudeId = this.deps.sessions().find((s) => s.id === wait.sessionId)?.claudeSessionId;
    if (!claudeId) return false;
    // Read again when the entry is missing: Claude may have been writing it.
    for (let i = 0; i < 3; i++) {
      const reading = this.deps.readings().get(claudeId);
      if (reading) return stillWaiting(wait, reading);
    }
    return false;
  }

  private async send(wait: Wait, sessionName: string, current: () => boolean): Promise<RecentAlert> {
    const event = alertEvent(wait, sessionName);
    const { subscriptions } = this.running!;
    const entry: RecentAlert = {
      at: new Date(this.now()).toISOString(),
      sessionId: wait.sessionId,
      sessionName,
      type: wait.type,
      requestId: wait.requestId,
      result: 'sending',
      attempts: [],
    };
    this.recent.unshift(entry);
    this.recent.length = Math.min(this.recent.length, MAX_RECENT);

    if (subscriptions.live().length === 0) {
      entry.result = 'no-subscriber';
    } else if (this.inThisHour() >= MAX_PER_HOUR) {
      entry.result = 'capped';
    } else {
      if (this.hour.sent === 0 || this.now() >= this.hour.start + HOUR) this.hour = { start: this.now(), sent: 0 };
      this.hour.sent += 1;
      try {
        const deliveries = await deliverAll(event, current, { subscriptions, retryBaseMs: this.deps.retryBaseMs });
        entry.attempts = deliveries.flatMap((d) => d.attempts);
        entry.result = (['accepted', 'failed'] as const).find((o) => deliveries.some((d) => d.outcome === o)) ?? 'stopped';
      } catch (error) {
        entry.result = 'failed';
        throw error;
      }
    }
    logger.info(
      { sessionId: wait.sessionId, type: wait.type, requestId: wait.requestId, result: entry.result, attempts: entry.attempts },
      'Alert'
    );
    return entry;
  }

  private inThisHour(): number {
    return this.now() < this.hour.start + HOUR ? this.hour.sent : 0;
  }

  /** One at a time: a quick off and on must not race over the port. */
  private change(work: () => Promise<void>): Promise<void> {
    this.changing = this.changing.then(work).catch((error: Error) => {
      logger.error({ error: error.message }, 'Alerts could not change state');
      this.listener = { state: 'error', port: this.deps.port, error: error.message };
    });
    return this.changing;
  }

  private async open(): Promise<void> {
    if (this.running || this.deps.port === null) return;
    mkdirSync(this.deps.dir, { recursive: true });
    const token = bearerToken(this.deps.dir);
    const subscriptions = new Subscriptions({
      storeFile: join(this.deps.dir, 'subscriptions.json'),
      transport: createCallbackTransport({ ...this.deps.callback, allowedHosts: () => this.deps.settings().allowedHosts }),
      now: this.now,
      onRefusedHost: (host) => {
        if (this.refusedHosts.size < MAX_REFUSED_HOSTS) this.refusedHosts.add(host);
      },
    });
    const detector = new WaitDetector((value) =>
      logger.warn(value, 'Claude reports a status the alerts do not know: no alert for it (docs/alerts.md)')
    );
    const timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        logger.error({ error: (error as Error).message }, 'Alerts: could not read the sessions');
      }
    }, this.deps.tickMs ?? TICK_MS);
    timer.unref?.();
    this.running = { subscriptions, detector, timer };
    await this.listen(token);
  }

  private async listen(token: string): Promise<void> {
    if (!this.running || this.deps.port === null) return;
    const server = createMcpListener({ subscriptions: this.running.subscriptions, token });
    try {
      await new Promise<void>((done, fail) => {
        server.once('error', fail);
        server.listen(this.deps.port!, '127.0.0.1', done);
      });
      server.on('error', (error) => logger.error({ error: error.message }, 'Alert listener error'));
      this.server = server;
      this.listener = { state: 'listening', port: (server.address() as AddressInfo).port, error: null };
      logger.info({ port: this.listener.port }, 'Alerts listening');
      // Only once the port is ours: before that it would lead to whatever holds it.
      this.deps.tunnel?.start(this.listener.port!);
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      const reason = code === 'EADDRINUSE' ? `Port ${this.deps.port} is in use by another program` : message;
      if (this.listener.error !== reason) logger.error({ port: this.deps.port, error: message }, 'Alerts cannot listen');
      this.listener = { state: 'error', port: this.deps.port, error: reason };
      this.listenRetry = setTimeout(() => void this.change(() => this.listen(token)), LISTEN_RETRY_MS);
      this.listenRetry.unref?.();
    }
  }

  private async close(): Promise<void> {
    if (this.listenRetry) clearTimeout(this.listenRetry);
    this.listenRetry = null;
    await this.deps.tunnel?.stop();
    if (this.running) clearInterval(this.running.timer);
    this.running = null;
    const { server } = this;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
      logger.info('Alerts stopped');
    }
    this.listener = { state: 'off', port: null, error: null };
  }
}
