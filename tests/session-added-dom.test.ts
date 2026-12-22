// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import '../src/client/session-manager.js';
import type { SessionInfo } from '../src/client/session-types.js';
import { flush } from './helpers/page-work.js';

/**
 * A browser that did not create a session gets `session.added`: it lists the row and
 * stays where it was. Through the real page and session manager, over a fake socket.
 */

const session = (id: string): SessionInfo =>
  ({ id, name: `Session ${id}`, cwd: 'C:\\p\\alpha', status: 'active', cols: 80, rows: 24, attachable: true, categoryId: null, sortOrder: 0, account: 'default' }) as SessionInfo;

const sent: { type: string }[] = [];
let socket: FakeSocket;
let terminals = 0;
let disposed = 0;

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor() {
    socket = this;
  }
  send(raw: string) {
    sent.push(JSON.parse(raw));
  }
  close() {}
}

class FakeTerminal {
  cols = 80;
  rows = 24;
  modes = { mouseTrackingMode: 'none' };
  buffer = { active: { baseY: 0, viewportY: 0 } };
  parser = { registerCsiHandler() {} };
  constructor() {
    terminals++;
  }
  open() {}
  attachCustomKeyEventHandler() {}
  onData() {}
  onBinary() {}
  onResize() {}
  loadAddon() {}
  registerLinkProvider() {}
  focus() {}
  write(_: string, done?: () => void) {
    done?.();
  }
  writeln() {}
  resize() {}
  scrollLines() {}
  dispose() {
    disposed++;
  }
}

const push = (type: string, payload: unknown) => socket.onmessage?.({ data: JSON.stringify({ type, payload }) });
const text = (id: string) => document.getElementById(id)!.textContent;

describe('session.added', () => {
  it('lists the new row and keeps the current session and terminal, without attaching', async () => {
    const page = readFileSync('src/client/index.html', 'utf8');
    document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Terminal', FakeTerminal);
    vi.stubGlobal('FitAddon', { FitAddon: class { fit() {} } });
    vi.stubGlobal('WebLinksAddon', { WebLinksAddon: class {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    socket.onopen?.();
    push('session.list', { sessions: [session('s1')] });
    push('session.attached', { session: session('s1'), scrollback: '' });
    await flush();
    const before = { terminals, disposed };
    sent.length = 0;

    push('session.added', { session: session('s2') });
    await flush();

    expect(text('session-list')).toContain('Session s2');
    expect(text('session-name')).toBe('Session s1');
    expect(document.querySelector('.session-item.active')?.textContent).toContain('Session s1');
    expect({ terminals, disposed }).toEqual(before);
    expect(sent.filter((m) => m.type === 'session.attach')).toEqual([]);
  }, 30_000);
});

// On the page the test above booted: another client's rename, pushed with no request id.
describe('session.renamed', () => {
  it('shows the new name in the list and, for the current session, in the header', () => {
    push('session.renamed', { sessionId: 's2', name: 'Build box' });

    expect(text('session-list')).toContain('Build box');
    expect(text('session-name')).toBe('Session s1');

    push('session.renamed', { sessionId: 's1', name: 'Deploy box' });

    expect(text('session-list')).toContain('Deploy box');
    expect(text('session-name')).toBe('Deploy box');
  });
});

// Still that page: the session on screen is stopped, then another client revives it.
describe('session.updated for a revived session', () => {
  it('replaces the Resume prompt with one that attaches, without attaching by itself', async () => {
    const prompt = () => document.querySelector('.session-stopped-prompt');
    push('session.updated', { session: { ...session('s1'), attachable: false, revivable: true } });
    await flush();
    expect(prompt()?.textContent).toContain('was stopped');
    sent.length = 0;

    push('session.updated', { session: session('s1') });
    await flush();

    expect(prompt()?.textContent).toContain('is running again');
    // Not attached yet: nothing typed or resized is sent for the server to refuse.
    expect(sent).toEqual([]);

    prompt()?.querySelector('button')?.click();

    // The server detached this connection at the stop, so there is nothing to detach from.
    expect(sent.map((m) => m.type)).toEqual(['session.attach']);
    push('session.attached', { session: session('s1'), scrollback: '' });
    await flush();
    expect(prompt()).toBeNull();
  });
});
