import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const GIT_OPENSSL = 'C:/Program Files/Git/mingw64/bin/openssl.exe';

/** A throwaway self-signed certificate for a `.test` name; trusted only where `ca` is passed. */
export function makeCertificate(dir: string, hostname: string): { key: Buffer; cert: Buffer; certFile: string } {
  const config = join(dir, `${hostname}.cnf`);
  const keyFile = join(dir, `${hostname}.key`);
  const certFile = join(dir, `${hostname}.crt`);
  writeFileSync(
    config,
    `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${hostname}\n[ext]\nsubjectAltName=DNS:${hostname}\n`
  );
  execFileSync(
    existsSync(GIT_OPENSSL) ? GIT_OPENSSL : 'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config, '-keyout', keyFile, '-out', certFile],
    { stdio: 'pipe' }
  );
  return { key: readFileSync(keyFile), cert: readFileSync(certFile), certFile };
}

export interface Received {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  raw: Buffer;
  body: Record<string, unknown>;
  valid: boolean;
  status: number;
}

/**
 * Stands in for ChatGPT's callback. It checks signatures with its own code, sharing nothing
 * with src/server/alerts/webhook.ts, and applies the Standard Webhooks 5-minute tolerance.
 */
export class MockReceiver {
  requests: Received[] = [];
  /** Accepted events by webhook-id: a retry of one it has is the same event. */
  events = new Map<string, unknown>();
  /** Statuses to answer the next events with, then 200. */
  script: number[] = [];
  verification: 'echo' | 'wrong' | 'hang' | 'redirect' = 'echo';
  now: () => number = Date.now;
  port = 0;
  /** Called as each request is answered. */
  onRequest: (received: Received) => void = () => {};
  private readonly server: https.Server;

  constructor({ key, cert }: { key: Buffer; cert: Buffer }, public secret: string) {
    this.server = https.createServer({ key, cert }, (req, res) => void this.handle(req, res));
  }

  async listen(port = 0): Promise<void> {
    await new Promise<void>((done) => this.server.listen(port, '127.0.0.1', done));
    this.port = (this.server.address() as AddressInfo).port;
  }

  close(): Promise<unknown> {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(done));
  }

  verifies(headers: IncomingHttpHeaders, raw: Buffer, secret = this.secret): boolean {
    const seconds = Number(headers['webhook-timestamp']);
    if (!Number.isInteger(seconds) || Math.abs(this.now() / 1000 - seconds) > 300) return false;
    const expected = createHmac('sha256', Buffer.from(secret.replace('whsec_', ''), 'base64'))
      .update(Buffer.concat([Buffer.from(`${String(headers['webhook-id'])}.${seconds}.`), raw]))
      .digest('base64');
    return String(headers['webhook-signature']).split(' ').includes(`v1,${expected}`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const record: Received = { url: req.url, headers: req.headers, raw, body, valid: this.verifies(req.headers, raw), status: 0 };
    this.requests.push(record);
    const answer = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      record.status = status;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(value));
      this.onRequest(record);
    };

    if (!record.valid) return answer(401, { error: 'bad signature' });
    if (body.type === 'verification') {
      if (this.verification === 'hang') return;
      if (this.verification === 'redirect') return answer(307, {}, { Location: `https://${req.headers.host}/elsewhere` });
      return answer(200, { challenge: this.verification === 'wrong' ? 'nope' : body.challenge });
    }
    const status = this.script.shift() ?? 200;
    if (status === 200) this.events.set(String(req.headers['webhook-id']), body);
    answer(status, {});
  }

  get verifications(): Received[] {
    return this.requests.filter((r) => r.body.type === 'verification');
  }

  get deliveries(): Received[] {
    return this.requests.filter((r) => r.body.type === undefined);
  }
}
