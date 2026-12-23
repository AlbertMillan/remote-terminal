import { createHash, randomBytes, randomUUID } from 'crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { URL } from 'url';
import { createLogger } from '../utils/logger.js';
import { CallbackError, type CallbackResponse, type CallbackTransport } from './callback.js';
import { EVENT, EVENT_NAME, matches } from './event.js';
import { constantTimeEqual, decodeSecret, sign } from './webhook.js';

const logger = createLogger('alerts');

const MINUTE = 60_000;
const DEFAULT_TTL = 60 * MINUTE;
const MIN_TTL = MINUTE;
const MAX_TTL = 24 * 60 * MINUTE;
const VERIFIED_FOR = 10 * MINUTE;
const ROTATION_WINDOW = 5 * MINUTE;
const MAX_SUBSCRIPTIONS = 20;
const MAX_BODY_BYTES = 256 * 1024;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Record<string, unknown>
  ) {
    super(message);
  }
}
const invalid = (message: string) => new RpcError(-32602, message);

export interface Subscription {
  id: string;
  name: string;
  url: string;
  secret: string;
  previousSecret: string | null;
  previousSecretUntil: number;
  expiresAt: number;
}

export interface SubscriptionsOptions {
  /** Holds the signing secrets, so it never goes to the log or an API answer. */
  storeFile: string;
  transport: CallbackTransport;
  now?: () => number;
  /** A subscribe was refused only because its host isn't allowed yet: Settings offers it. */
  onRefusedHost?: (host: string) => void;
}

interface SubscribeParams {
  name?: unknown;
  arguments?: unknown;
  delivery?: { mode?: unknown; url?: unknown; secret?: unknown } | null;
  ttlMs?: unknown;
}

/**
 * Who gets the alerts: ChatGPT subscribes over MCP and renews by itself, so they are kept on
 * disk and outlive a restart of the server.
 */
export class Subscriptions {
  private readonly byId: Map<string, Subscription>;
  private readonly verified = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly options: SubscriptionsOptions) {
    this.now = options.now ?? Date.now;
    this.byId = new Map(loadStore(options.storeFile).map((s) => [s.id, s]));
  }

  /** The ones still valid, without their secrets or full URLs. */
  list(): { id: string; host: string; expiresAt: number }[] {
    return this.live().map((s) => ({ id: s.id, host: new URL(s.url).hostname, expiresAt: s.expiresAt }));
  }

  live(): Subscription[] {
    return [...this.byId.values()].filter((s) => s.expiresAt > this.now());
  }

  /** Read again before every attempt: it may have been refreshed, stopped or have expired. */
  active(id: string): Subscription | null {
    const s = this.byId.get(id);
    return s && s.expiresAt > this.now() ? s : null;
  }

  async subscribe(params: unknown) {
    const { url, id } = this.identify(params, this.options.transport.parse);
    const { delivery, ttlMs } = params as SubscribeParams;
    const secret = delivery?.secret;
    if (typeof secret !== 'string' || !decodeSecret(secret)) {
      throw invalid('delivery.secret must be whsec_ base64 for 24-64 bytes');
    }
    if (ttlMs !== undefined && ttlMs !== null && !(Number.isSafeInteger(ttlMs) && (ttlMs as number) > 0)) {
      throw invalid('ttlMs must be a positive integer or null');
    }
    // "No expiry" is never granted; null gets the longest finite lifetime.
    const ttl = ttlMs === undefined ? DEFAULT_TTL : ttlMs === null ? MAX_TTL : Math.min(MAX_TTL, Math.max(MIN_TTL, ttlMs as number));

    return this.locked(id, async () => {
      this.dropExpired();
      if (!this.byId.has(id) && this.byId.size >= MAX_SUBSCRIPTIONS) throw invalid('Too many subscriptions');

      await this.verifyCallback({ id, url, secret });

      const now = this.now();
      const old = this.byId.get(id);
      const rotated = old !== undefined && old.secret !== secret;
      this.byId.set(id, {
        id,
        name: EVENT_NAME,
        url,
        secret,
        previousSecret: rotated ? old.secret : (old?.previousSecret ?? null),
        previousSecretUntil: rotated ? now + ROTATION_WINDOW : (old?.previousSecretUntil ?? 0),
        expiresAt: now + ttl,
      });
      this.save();
      logger.info({ subscription: id, renewed: old !== undefined, minutes: Math.round(ttl / MINUTE) }, 'Alert subscription saved');
      return { id, refreshBefore: new Date(now + ttl).toISOString(), cursor: null, truncated: false };
    });
  }

  async unsubscribe(params: unknown): Promise<Record<string, never>> {
    // Not transport.parse: a host taken off the allowlist must still be stoppable.
    const { id } = this.identify(params, (raw) => new URL(raw));
    return this.locked(id, async () => {
      if (this.byId.delete(id)) {
        this.save();
        logger.info({ subscription: id }, 'Alert subscription ended');
      }
      return {};
    });
  }

  /** Signed, and serialised once: the signed bytes are the sent bytes. */
  async post(
    subscription: Pick<Subscription, 'id' | 'url' | 'secret'> & Partial<Subscription>,
    webhookId: string,
    message: unknown
  ): Promise<CallbackResponse> {
    const body = Buffer.from(JSON.stringify(message));
    if (body.length > MAX_BODY_BYTES) throw new CallbackError('too_large', 'Event exceeds 256 KiB');
    const timestamp = Math.floor(this.now() / 1000);
    const secrets = [subscription.secret];
    if (subscription.previousSecret && (subscription.previousSecretUntil ?? 0) > this.now()) {
      secrets.push(subscription.previousSecret);
    }
    return this.options.transport.post(
      subscription.url,
      {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': sign(secrets, webhookId, timestamp, body),
        'X-MCP-Subscription-Id': subscription.id,
      },
      body
    );
  }

  /** Written beside and renamed, so a crash leaves the old file or the new one. */
  private save(): void {
    const temp = `${this.options.storeFile}.tmp`;
    writeFileSync(temp, JSON.stringify([...this.byId.values()], null, 2), { mode: 0o600 });
    renameSync(temp, this.options.storeFile);
  }

  /** One change at a time per subscription: an unsubscribe can't be undone by a slower subscribe. */
  private async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.catch(() => {});
    this.locks.set(id, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    }
  }

  private identify(params: unknown, parseUrl: (raw: string) => URL): { url: string; id: string } {
    const { name, arguments: args, delivery } = (params ?? {}) as SubscribeParams;
    if (name !== EVENT_NAME) throw invalid('Unknown event name');
    // The event takes none, so leaving them out is the same as `{}`.
    if (!matches(EVENT.inputSchema, args ?? {})) throw invalid('Arguments do not match inputSchema');
    if (delivery?.mode !== 'webhook') throw invalid('Only webhook delivery is supported');
    if (typeof delivery.url !== 'string') throw invalid('delivery.url is required');
    let url: string;
    try {
      url = parseUrl(delivery.url).href;
    } catch (error) {
      if (!(error instanceof CallbackError)) throw invalid('delivery.url is not a URL');
      if (error.refusedHost) this.options.onRefusedHost?.(error.refusedHost);
      throw callbackRpcError(error);
    }
    return { url, id: `sub_${createHash('sha256').update(JSON.stringify([url, name])).digest('hex').slice(0, 32)}` };
  }

  private dropExpired(): void {
    let dropped = false;
    for (const s of this.byId.values()) {
      if (s.expiresAt <= this.now()) dropped = this.byId.delete(s.id) || dropped;
    }
    if (dropped) this.save();
  }

  /** The callback echoes a challenge before any alert goes there; good for 10 minutes. */
  private async verifyCallback(subscription: Pick<Subscription, 'id' | 'url' | 'secret'>): Promise<void> {
    if ((this.verified.get(subscription.url) ?? 0) > this.now()) return;
    this.verified.delete(subscription.url);
    const challenge = randomBytes(32).toString('base64url');
    let response: CallbackResponse;
    try {
      response = await this.post(subscription, `msg_verification_${randomUUID()}`, { type: 'verification', challenge });
    } catch (error) {
      throw callbackRpcError(error);
    }
    let echoed: unknown;
    try {
      echoed = (JSON.parse(response.body) as { challenge?: unknown } | null)?.challenge;
    } catch {
      /* Not JSON: refused below. */
    }
    if (response.status < 200 || response.status > 299 || !constantTimeEqual(echoed, challenge)) {
      throw callbackRpcError(new CallbackError('challenge_failed', 'Callback did not echo the challenge'));
    }
    this.verified.set(subscription.url, this.now() + VERIFIED_FOR);
  }
}

/** An unreadable store is no subscriptions: ChatGPT subscribes again, and the server still starts. */
function loadStore(file: string): Subscription[] {
  if (!existsSync(file)) return [];
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(stored)) throw new Error('not a list');
    return stored.filter(
      (s): s is Subscription =>
        typeof s?.id === 'string' && typeof s.expiresAt === 'number' && decodeSecret(s.secret) !== null && URL.canParse(s.url)
    );
  } catch {
    // Without the error: a JSON one quotes the text around it, which holds the secrets.
    logger.warn('Alert subscriptions could not be read; they start empty');
    return [];
  }
}

function callbackRpcError(error: unknown): unknown {
  if (!(error instanceof CallbackError)) return error;
  return new RpcError(-32015, 'CallbackEndpointError', { reason: error.reason });
}
