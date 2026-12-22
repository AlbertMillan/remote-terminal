// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import xterm from '@xterm/headless';
import { describe, it, expect, vi } from 'vitest';
import '../src/client/session-manager.js';
import { isTerminalReply } from '../src/client/viewer-resync.js';
import type { SessionInfo } from '../src/client/session-types.js';
import { flush } from './helpers/page-work.js';

/**
 * After another viewer resized the session, xterm's automatic replies still reach the program
 * but do not re-attach this browser; the user's input does.
 */

const session = { id: 's1', name: 'One', cwd: 'C:\\p\\alpha', status: 'active', cols: 80, rows: 24, attachable: true, categoryId: null, sortOrder: 0, account: 'default' } as SessionInfo;

const sent: { type: string; payload?: { data?: string } }[] = [];
let socket: FakeSocket;
/** What the page's terminal hands to its onData listener. */
let emit: (data: string) => void;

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
  open() {}
  attachCustomKeyEventHandler() {}
  onData(callback: (data: string) => void) {
    emit = callback;
  }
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
  dispose() {}
}

const push = (type: string, payload: unknown) => socket.onmessage?.({ data: JSON.stringify({ type, payload }) });
const attaches = () => sent.filter((m) => m.type === 'session.attach').length;

/** What a real xterm answers to the queries a program may send. */
async function xtermReplies(): Promise<string[]> {
  const term = new xterm.Terminal({ allowProposedApi: true });
  const replies: string[] = [];
  term.onData((data) => replies.push(data));
  // Device attributes (primary, secondary), status, cursor position (both), two mode requests,
  // and a setting request.
  const queries = '\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n\x1b[?2004$p\x1b[4$p\x1bP$qm\x1b\\';
  await new Promise<void>((done) => term.write(queries, done));
  term.dispose();
  return replies;
}

describe("xterm's automatic replies after another viewer resized", () => {
  it('knows every reply a real xterm gives, and the browser-only ones', async () => {
    const replies = await xtermReplies();
    expect(replies).toHaveLength(8);
    // Focus, window and cell size, and colours need a browser: as xterm 5.3 writes them.
    const browserOnly = ['\x1b[I', '\x1b[O', '\x1b[8;24;80t', '\x1b[4;480;640t',
      '\x1b]10;rgb:c0c0/caca/f5f5\x1b\\', '\x1b]4;1;rgb:f7f7/7676/8e8e\x1b\\'];
    for (const reply of [...replies, ...browserOnly]) {
      expect(isTerminalReply(reply), JSON.stringify(reply)).toBe(true);
    }
  });

  it('takes nothing the user types, pastes or clicks for a reply', () => {
    const typed = ['a', '1;2R', '\r', '\x03', '\x1b', '\x1b[A', '\x1b[1;5C', '\x1bOR', '\x1b[3~',
      '\x1b]', '\x1bP', '\x1b[<0;3;4M', '\x1b[200~\x1b[6n\x1b[201~'];
    for (const data of typed) expect(isTerminalReply(data), JSON.stringify(data)).toBe(false);
  });

  it('sends them to the program without re-attaching; typing still re-attaches', async () => {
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

    const replies = [...(await xtermReplies()), '\x1b[I', '\x1b[O'];
    for (const reply of replies) emit(reply);

    expect(sent.filter((m) => m.type === 'terminal.data').map((m) => m.payload?.data)).toEqual(replies);
    expect(attaches()).toBe(0);

    emit('a');
    expect(attaches()).toBe(1);
  }, 30_000);
});
