// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import '../src/client/session-manager.js';
import type { SessionInfo } from '../src/client/session-types.js';
import { flush } from './helpers/page-work.js';

/**
 * After another viewer resized the session, terminal replies and mouse motion still reach the
 * program but do not re-attach this browser; the user's input does.
 */

const session = { id: 's1', name: 'One', cwd: 'C:\\p\\alpha', status: 'active', cols: 80, rows: 24, attachable: true, categoryId: null, sortOrder: 0, account: 'default' } as SessionInfo;

const sent: { type: string; payload?: { data?: string } }[] = [];
let socket: FakeSocket;
/** What the page's terminal hands to its onData listener. */
let emit: (data: string) => void;
/** And to its onBinary one. */
let emitBinary: (data: string) => void;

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
  modes = { mouseTrackingMode: 'any' };
  buffer = { active: { baseY: 0, viewportY: 0 } };
  parser = { registerCsiHandler() {} };
  open() {}
  attachCustomKeyEventHandler() {}
  onData(callback: (data: string) => void) {
    emit = callback;
  }
  onBinary(callback: (data: string) => void) {
    emitBinary = callback;
  }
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
  dispose() {}
}

const push = (type: string, payload: unknown) => socket.onmessage?.({ data: JSON.stringify({ type, payload }) });
const attaches = () => sent.filter((m) => m.type === 'session.attach').length;

describe('automatic input after another viewer resized', () => {
  it('goes to the program without re-attaching; a click still re-attaches', async () => {
    const page = readFileSync('src/client/index.html', 'utf8');
    document.body.innerHTML = page.slice(page.indexOf('<body>') + 6, page.indexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g, '');
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Terminal', FakeTerminal);
    vi.stubGlobal('FitAddon', { FitAddon: class { fit() {} } });
    vi.stubGlobal('WebLinksAddon', { WebLinksAddon: class {} });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    socket.onopen?.();
    push('session.list', { sessions: [session] });
    push('session.attached', { session, scrollback: '' });
    await flush();
    push('terminal.resized', { sessionId: 's1', cols: 48, rows: 30 });
    sent.length = 0;

    const automatic = ['\x1b[I', '\x1b[?1;2c', '\x1b[12;40R', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b[<35;10;5M'];
    for (const data of automatic) emit(data);

    expect(sent.filter((m) => m.type === 'terminal.data').map((m) => m.payload?.data)).toEqual(automatic);
    expect(attaches()).toBe(0);

    // The pointer moving, as a program without SGR mode is told it.
    emitBinary('\x1b[MC*%');
    expect(attaches()).toBe(0);

    emit('\x1b[<0;10;5M');
    expect(attaches()).toBe(1);
  });
});
