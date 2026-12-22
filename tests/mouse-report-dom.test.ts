// @vitest-environment happy-dom
import xterm from '@xterm/headless';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { TerminalManager } from '../src/client/terminal.js';
import { PipManager } from '../src/client/pip-manager.js';
import { ptyInput } from '../src/server/sessions/pty-handler.js';

/**
 * Mouse reports in the non-SGR encoding: xterm.js hands them to onBinary, not onData. Both
 * browser terminals send them on, and the server writes them to the PTY as bytes.
 */

/** A left click at a cell (0-based), as a real xterm reports it to a program tracking the mouse. */
async function click(col: number, row: number): Promise<{ data: string[]; binary: string[] }> {
  const term = new xterm.Terminal({ allowProposedApi: true, cols: 200, rows: 50 });
  const data: string[] = [];
  const binary: string[] = [];
  term.onData((d) => data.push(d));
  term.onBinary((d) => binary.push(d));
  await new Promise<void>((done) => term.write('\x1b[?1000h', done));
  // No page to click on in the headless build: the report is made where a click makes it.
  const core = (term as unknown as { _core: { coreMouseService: { triggerMouseEvent(e: object): boolean } } })._core;
  core.coreMouseService.triggerMouseEvent({ col, row, x: 0, y: 0, button: 0, action: 1 });
  term.dispose();
  return { data, binary };
}

/** Stands in for the page's xterm.js; keeps the input listeners of the last one built. */
let listeners: { data?: (d: string) => void; binary?: (d: string) => void } = {};

class FakeTerminal {
  cols = 80;
  rows = 24;
  modes = { mouseTrackingMode: 'vt200' };
  parser = { registerCsiHandler() {} };
  open() {}
  attachCustomKeyEventHandler() {}
  onData(callback: (d: string) => void) { listeners.data = callback; }
  onBinary(callback: (d: string) => void) { listeners.binary = callback; }
  onResize() {}
  loadAddon() {}
  registerLinkProvider() {}
  focus() {}
  write() {}
  dispose() {}
}

class FitAddon { fit() {} }

afterEach(() => {
  listeners = {};
  vi.unstubAllGlobals();
});

describe('non-SGR mouse reports', () => {
  it('come from xterm on onBinary only', async () => {
    expect(await click(2, 4)).toEqual({ data: [], binary: ['\x1b[M #%'] });
  });

  it('are sent on by the main terminal, like typed input', async () => {
    vi.stubGlobal('Terminal', FakeTerminal);
    vi.stubGlobal('FitAddon', { FitAddon });
    vi.stubGlobal('WebLinksAddon', { WebLinksAddon: class {} });
    const sent: string[] = [];
    const manager = new TerminalManager();
    manager.initialize({ container: document.createElement('div'), onData: (d) => sent.push(d), onResize: () => {} });
    const [report] = (await click(2, 4)).binary;
    listeners.binary!(report);
    expect(sent).toEqual([report]);
    manager.dispose();
  });

  it('are sent on by the picture-in-picture terminal', async () => {
    const sent: { type: string; payload?: unknown }[] = [];
    let socket: { onopen: (() => void) | null } | undefined;
    vi.stubGlobal('WebSocket', class {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      onopen: (() => void) | null = null;
      constructor() { socket = this; }
      send(raw: string) { sent.push(JSON.parse(raw)); }
      close() {}
    });
    const doc = document.implementation.createHTMLDocument();
    // The window's xterm.js scripts "load" at once.
    doc.head.appendChild = <T extends Node>(node: T): T => {
      const script = node as unknown as HTMLScriptElement;
      if (script.tagName === 'SCRIPT') queueMicrotask(() => script.onload?.(new Event('load')));
      return node;
    };
    const pipWindow = {
      document: doc,
      closed: false,
      Terminal: FakeTerminal,
      FitAddon: { FitAddon },
      WebLinksAddon: { WebLinksAddon: class {} },
      addEventListener() {},
      close() {},
    };
    vi.stubGlobal('documentPictureInPicture', { requestWindow: async () => pipWindow });

    const pip = new PipManager();
    await pip.open('s1', new Map(), new Map());
    socket!.onopen!();
    const [report] = (await click(2, 4)).binary;
    listeners.binary!(report);

    expect(sent.filter((m) => m.type === 'terminal.data').map((m) => m.payload)).toEqual([{ sessionId: 's1', data: report }]);
    pip.close();
  });

  it('reach the PTY one byte each past column 95, except through ConPTY', async () => {
    const [report] = (await click(150, 4)).binary;
    expect(ptyInput(report, false)).toEqual(Buffer.from([0x1b, 0x5b, 0x4d, 32, 183, 37]));
    // ConPTY reads UTF-8: the string is what keeps the column.
    expect(ptyInput(report, true)).toBe(report);
  });

  it('leaves everything else as text', () => {
    for (const data of ['a', 'é', '\x1b[A', '\x1b[<0;151;5M', '\x1b[M é€!', '\x1b[200~\x1b[M é!\x1b[201~']) {
      expect(ptyInput(data, false), JSON.stringify(data)).toBe(data);
    }
  });
});
