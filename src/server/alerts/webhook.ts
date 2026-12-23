import { createHmac, timingSafeEqual } from 'crypto';

/** Standard Webhooks signing (standardwebhooks.com), as MCP Events uses it. */

/** Decode a `whsec_` secret; null unless it is strict base64 for 24-64 bytes. */
export function decodeSecret(secret: unknown): Buffer | null {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return null;
  const encoded = secret.slice('whsec_'.length);
  const key = Buffer.from(encoded, 'base64');
  // Buffer skips characters it doesn't know, so a round trip is the strict check.
  if (key.toString('base64') !== encoded) return null;
  return key.length >= 24 && key.length <= 64 ? key : null;
}

/** Several secrets give space-separated signatures: both hold while one replaces the other. */
export function sign(secrets: string[], id: string, timestampSeconds: number, body: Buffer | string): string {
  return secrets
    .map((secret) => {
      const key = decodeSecret(secret);
      if (!key) throw new Error('Invalid signing secret');
      const mac = createHmac('sha256', key).update(`${id}.${timestampSeconds}.`).update(body);
      return `v1,${mac.digest('base64')}`;
    })
    .join(' ');
}

export function constantTimeEqual(a: unknown, b: unknown): boolean {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
