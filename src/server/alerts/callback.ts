import https from 'https';
import { URL } from 'url';
import { lookup } from 'dns/promises';
import { BlockList, isIP } from 'net';

/**
 * The only way the alerts make an outbound request: an HTTPS POST to an allowed host at a
 * public address, never following a redirect. The subscriber picks the URL, so anything less
 * lets whoever holds the token make this PC call into its own network.
 */

const MAX_RESPONSE_BYTES = 16 * 1024;

export type CallbackReason =
  | 'invalid_url'
  | 'host_not_allowed'
  | 'address_blocked'
  | 'connection_failed'
  | 'timeout'
  | 'invalid_response'
  | 'challenge_failed'
  | 'too_large';

/** `reason` goes to the subscriber as `data.reason`; `retryable` is for the delivery loop. */
export class CallbackError extends Error {
  constructor(
    readonly reason: CallbackReason,
    message: string,
    readonly retryable = false,
    /** The host to offer in Settings: set only when allowing it is all that is missing. */
    readonly refusedHost?: string
  ) {
    super(message);
  }
}

const nonPublicV4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) nonPublicV4.addSubnet(net, bits, 'ipv4');

// IPv6 is allow-first: only global unicast, so mapped, ULA, link-local and NAT64 all fail.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const nonPublicV6 = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublicV6.addSubnet(net, bits, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublicV4.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !nonPublicV6.check(address, 'ipv6');
  return false;
}

/** One `.test` name that may reach 127.0.0.1 on one port: a mock receiver. */
export interface TestTarget {
  hostname: string;
  port: number;
  ca?: string | Buffer;
}

export interface CallbackOptions {
  /** Exact hostnames, read on every request; none refuses every callback. */
  allowedHosts?: () => string[];
  /** Only tests and an isolated boot give one (service.ts). */
  testTarget?: TestTarget | null;
  resolve?: (hostname: string) => Promise<{ address: string }[]>;
  timeoutMs?: number;
}

export interface CallbackResponse {
  status: number;
  body: string;
}

export interface CallbackTransport {
  /** The checks that need no network; returns the normalised URL. */
  parse(raw: string): URL;
  post(rawUrl: string, headers: Record<string, string>, body: Buffer): Promise<CallbackResponse>;
}

export function createCallbackTransport({
  allowedHosts = () => [],
  testTarget = null,
  resolve,
  timeoutMs = 10_000,
}: CallbackOptions = {}): CallbackTransport {
  if (testTarget && !testTarget.hostname.endsWith('.test')) throw new Error('testTarget must be a .test name');
  const isTestTarget = (url: URL) =>
    testTarget !== null && url.hostname === testTarget.hostname && Number(url.port) === testTarget.port;
  const resolveAll =
    resolve ??
    (async (hostname: string) =>
      hostname === testTarget?.hostname ? [{ address: '127.0.0.1' }] : lookup(hostname, { all: true, verbatim: true }));

  function parse(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new CallbackError('invalid_url', 'Callback is not a URL');
    }
    if (url.protocol !== 'https:') throw new CallbackError('invalid_url', 'Callback must use HTTPS');
    if (url.username || url.password || url.hash || raw.includes('#')) {
      throw new CallbackError('invalid_url', 'Callback must not contain credentials or a fragment');
    }
    if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
      throw new CallbackError('host_not_allowed', 'Callback must be a hostname, not an address');
    }
    if (isTestTarget(url)) return url;
    if (url.port !== '') throw new CallbackError('host_not_allowed', 'Callback must use port 443');
    if (!allowedHosts().some((host) => host.toLowerCase() === url.hostname)) {
      throw new CallbackError('host_not_allowed', 'Callback host is not allowed', false, url.hostname);
    }
    return url;
  }

  /** Resolved on every request, and connected to by address, so DNS can't change in between. */
  async function pinAddress(url: URL): Promise<string> {
    let answers: { address: string }[];
    try {
      answers = await resolveAll(url.hostname);
    } catch {
      throw new CallbackError('connection_failed', 'Callback host did not resolve', true);
    }
    if (!answers.length) throw new CallbackError('connection_failed', 'Callback host did not resolve', true);
    const ok = (a: { address: string }) => isPublicAddress(a.address) || (isTestTarget(url) && a.address === '127.0.0.1');
    // One bad answer refuses all: a mixed answer is what a rebinding host returns.
    if (!answers.every(ok)) throw new CallbackError('address_blocked', 'Callback resolves to a non-public address');
    return answers[0].address;
  }

  function send(url: URL, address: string, headers: Record<string, string>, body: Buffer, signal: AbortSignal) {
    return new Promise<CallbackResponse>((done, fail) => {
      const request = https.request(
        {
          host: address,
          port: url.port || 443,
          path: url.pathname + url.search,
          method: 'POST',
          servername: url.hostname,
          agent: new https.Agent({ keepAlive: false }),
          ca: isTestTarget(url) ? testTarget?.ca : undefined,
          rejectUnauthorized: true,
          headers: { ...headers, Host: url.host, 'Content-Length': body.length },
          signal,
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              request.destroy(new CallbackError('invalid_response', 'Callback response is too large'));
              return;
            }
            chunks.push(chunk);
          });
          // https never follows a redirect; a 3xx comes back as a plain non-2xx status.
          response.on('end', () => done({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', fail);
        }
      );
      request.on('error', fail);
      request.end(body);
    });
  }

  async function post(rawUrl: string, headers: Record<string, string>, body: Buffer): Promise<CallbackResponse> {
    const url = parse(rawUrl);
    const signal = AbortSignal.timeout(timeoutMs);
    const timedOut = new Promise<never>((_, fail) =>
      signal.addEventListener('abort', () => fail(new CallbackError('timeout', 'Callback timed out', true)), { once: true })
    );
    timedOut.catch(() => {});
    try {
      // Raced as a whole, so a slow DNS answer counts against the deadline too.
      return await Promise.race([
        pinAddress(url).then((address) => {
          signal.throwIfAborted();
          return send(url, address, headers, body, signal);
        }),
        timedOut,
      ]);
    } catch (error) {
      if (error instanceof CallbackError) throw error;
      if (signal.aborted) throw new CallbackError('timeout', 'Callback timed out', true);
      const { code, name } = error as NodeJS.ErrnoException;
      throw new CallbackError('connection_failed', `Callback connection failed (${code ?? name})`, true);
    }
  }

  return { parse, post };
}
