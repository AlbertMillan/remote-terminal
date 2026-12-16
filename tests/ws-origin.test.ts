import { describe, it, expect } from 'vitest';
import { isAllowedWebSocketOrigin } from '../src/server/websocket/origin.js';

/**
 * Identity is resolved from the source IP, so a socket opened by a hostile page in the
 * user's browser would authenticate as the user. The Origin check is what stops it; these
 * tests pin that it refuses foreign pages without locking out any legitimate way in.
 */

describe('isAllowedWebSocketOrigin', () => {
  const T = 'box.tail1234.ts.net';
  it.each([
    ['the served page over a tailnet name', `https://${T}:4220`, `${T}:4220`, true],
    ['the served page by tailnet IP', 'http://100.64.1.2:4220', '100.64.1.2:4220', true],
    ['the served page on localhost', 'http://localhost:4220', 'localhost:4220', true],
    ['the served page on an IPv6 literal', 'http://[::1]:4220', '[::1]:4220', true],
    ['a host differing only in case', `https://BOX.tail1234.ts.net:4220`, `${T}:4220`, true],
    ['a missing Origin, which only non-browser clients send', undefined, 'localhost:4220', true],
    ['rejects a foreign page', 'https://evil.example', `${T}:4220`, false],
    ['rejects the same host on a different port', 'http://localhost:3000', 'localhost:4220', false],
    ['rejects a host that merely contains the server name', `https://${T}.evil.example`, T, false],
    ['rejects the opaque `null` origin', 'null', 'localhost:4220', false],
    ['rejects a file: origin', 'file://', 'localhost:4220', false],
    ['rejects a chrome-extension: origin', 'chrome-extension://abc', 'abc', false],
    ['rejects when the request carries no Host', 'http://localhost:4220', undefined, false],
  ])('%s', (_name, origin, host, allowed) => {
    expect(isAllowedWebSocketOrigin(origin, host)).toBe(allowed);
  });
});
