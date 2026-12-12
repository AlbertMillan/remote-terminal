// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BugContext, browserName, describeClick, safeMessage } from '../src/client/bug-context.js';
import { BugReporter } from '../src/client/bug-report.js';
import { bindGlobalShortcuts, type GlobalShortcutActions } from '../src/client/global-shortcuts.js';
import { SHORTCUT_GROUPS } from '../src/client/shortcuts.js';
import { encode, fakeServer, FakeCapture, flat } from './helpers/fake-capture.js';

/**
 * The bug reporter's window (project/bug-reporter.md): opened by Alt+R or the button once
 * the picture is taken, without one where the browser can't capture, every stream stopped
 * on every way out, and a report kept when filing fails. Capture and server are fakes.
 */

vi.setConfig({ testTimeout: 20_000 });

let capture: FakeCapture;
let server: ReturnType<typeof fakeServer>;
let logged: ReturnType<typeof vi.fn>;
const realError = console.error;
let opened: [string, boolean][];
let reporter: BugReporter;
/** Aborted after each test, or the reporters of earlier ones would hear the keys too. */
const listeners: [EventTarget, string, unknown, unknown][] = [];

const $ = <T extends HTMLElement>(sel: string) => document.querySelector<T>(sel);
const text = (sel: string) => ($(sel)?.textContent ?? '').replace(/\s+/g, ' ').trim();
const shown = () => !!$('#bug-modal') && !$('#bug-modal')!.classList.contains('hidden');
const settle = async () => {
  for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r));
};
const click = async (sel: string) => {
  const el = $(sel);
  if (!el) throw new Error(`no ${sel}`);
  el.click();
  await settle();
};
const key = async (k: string, over: KeyboardEventInit = {}, target: EventTarget = document.activeElement ?? document.body) => {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...over });
  target.dispatchEvent(e);
  await settle();
  return e;
};
const write = (value: string) => {
  $<HTMLTextAreaElement>('#br-text')!.value = value;
};
const picture = (name: string, value = 90) => new File([encode(flat(40, 30, value)) as BlobPart], name, { type: 'image/jpeg' });
async function paste(files: File[]) {
  const e = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'clipboardData', { value: { types: ['Files'], files, items: [] } });
  $('#br-text')!.dispatchEvent(e);
  await settle();
  return e;
}

function start(options: { capture?: boolean } = {}) {
  capture.install(options);
  reporter = new BugReporter({
    openItem: (unitKey, inTriage) => opened.push([unitKey, inTriage]),
    where: () => ({ view: 'session', session: { id: 'id-1', name: 'builder' } }),
  });
  reporter.attach();
}

beforeEach(() => {
  document.body.innerHTML = `<button id="bug-btn"></button><main id="main-content"></main><textarea id="elsewhere"></textarea>`;
  capture = new FakeCapture();
  server = fakeServer();
  vi.stubGlobal('fetch', server.fetch);
  logged = vi.fn();
  console.error = logged;
  opened = [];
  for (const target of [window, document]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation(((type: string, fn: never, o: never) => {
      listeners.push([target, type, fn, o]);
      add(type, fn, o);
    }) as never);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [target, type, fn, o] of listeners.splice(0)) target.removeEventListener(type, fn as never, o as never);
  capture.uninstall();
  console.error = realError;
  vi.unstubAllGlobals();
});

describe('opening it', () => {
  it('takes the picture before the window is there, then stops the capture', async () => {
    start();
    capture.onAsk = () => expect(shown()).toBe(false);
    await click('#bug-btn');
    expect(shown()).toBe(true);
    expect(capture.asked).toHaveLength(1);
    expect(capture.asked[0]).toMatchObject({ preferCurrentTab: true, audio: false });
    expect(capture.live).toBe(0);
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(1);
    expect($('.br-stage img')).not.toBeNull();
    expect(document.activeElement?.id).toBe('br-text');
  });

  it('opens once: neither the button nor the key starts another while the prompt or the window is up', async () => {
    start();
    void reporter.trigger();
    void reporter.trigger();
    await settle();
    await reporter.trigger();
    expect(capture.asked).toHaveLength(1);
  });

  it('is on Alt+R from anywhere, a field and an open dialog included, and leaves the dialog open', async () => {
    const reportBug = vi.fn();
    const closeModals = vi.fn();
    const nothing = vi.fn();
    bindGlobalShortcuts({ closeModals, reportBug, toggleShortcutsModal: nothing, showNewSessionModal: nothing, focusSessionFilter: nothing, navigateToSession: nothing, toggleSidebar: nothing } satisfies GlobalShortcutActions);
    document.body.insertAdjacentHTML('beforeend', '<div class="modal" id="settings-modal"><input id="in-dialog"></div>');
    for (const id of ['bug-btn', 'elsewhere', 'in-dialog']) {
      $(`#${id}`)!.focus();
      expect((await key('r', { altKey: true })).defaultPrevented).toBe(true);
    }
    expect(reportBug).toHaveBeenCalledTimes(3);
    expect(closeModals).not.toHaveBeenCalled();
    // Held down it is still one press; with another modifier (AltGr is Ctrl+Alt) it is another key.
    await key('r', { altKey: true, repeat: true });
    await key('r', { altKey: true, ctrlKey: true });
    await key('r');
    expect(reportBug).toHaveBeenCalledTimes(3);
    expect(SHORTCUT_GROUPS.flatMap((g) => g.shortcuts)).toContainEqual(expect.objectContaining({ keys: ['Alt', 'R'] }));
  });

  it('closes alone on Escape, and gives the focus back', async () => {
    start();
    const closeModals = vi.fn();
    document.addEventListener('keydown', (e) => e.key === 'Escape' && closeModals());
    $('#elsewhere')!.focus();
    await reporter.trigger();
    expect(document.activeElement?.id).toBe('br-text');
    await key('Escape');
    expect(shown()).toBe(false);
    expect(closeModals).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('elsewhere');
    await key('Escape');
    expect(closeModals).toHaveBeenCalledTimes(1);
    expect(capture.heldUrls).toBe(0);
  });
});

describe('where it cannot capture', () => {
  it('opens with no picture, says why, and has no Screenshot to press', async () => {
    start({ capture: false });
    await click('#bug-btn');
    expect(shown()).toBe(true);
    expect(text('.br-none')).toMatch(/can’t capture|needs HTTPS/);
    expect(text('.br-none')).toContain('attach, paste or drop');
    expect($('[data-br="shot"]')).toBeNull();
    await paste([picture('mine.jpg')]);
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(1);
    expect($('[data-br="shot"]')).toBeNull();
  });

  it('does the same when the prompt is refused', async () => {
    start();
    capture.refuse = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    await click('#bug-btn');
    expect(text('.br-none')).toContain('The capture was not allowed.');
    expect($('[data-br="shot"]')).toBeNull();
  });

  it('stops the stream when no picture comes of it', async () => {
    vi.useFakeTimers();
    try {
      start();
      capture.dead = true;
      const done = reporter.trigger();
      await vi.advanceTimersByTimeAsync(6000);
      await done;
      expect(capture.tracks).toHaveLength(1);
      expect(capture.live).toBe(0);
      expect(text('.br-none')).toContain('no picture arrived');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the images', () => {
  it('takes another screenshot with the window out of the way, and keeps what was written', async () => {
    start();
    await reporter.trigger();
    write('half a sentence');
    capture.onAsk = () => expect(shown()).toBe(false);
    await click('[data-br="shot"]');
    expect(shown()).toBe(true);
    expect($<HTMLTextAreaElement>('#br-text')!.value).toBe('half a sentence');
    expect([...document.querySelectorAll('.br-thumb > button:first-child')].map((b) => b.textContent)).toEqual(['Screenshot', 'Screenshot 2']);
    expect(capture.live).toBe(0);
    // Refused this time: what is there stays, and so do the buttons.
    capture.refuse = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    await click('[data-br="shot"]');
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(2);
    expect(text('#br-left .br-err')).toBe('The capture was not allowed.');
    expect($('[data-br="shot"]')).not.toBeNull();
  });

  it('attaches pasted images, refuses what is not one, and stops at ten', async () => {
    start({ capture: false });
    await reporter.trigger();
    await paste([picture('a.jpg'), new File(['x'], 'b.jpg', { type: 'image/jpeg' }), new File(['x'], 'c.mp4', { type: 'video/mp4' })]);
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(1);
    expect(text('#br-left .br-err')).toMatch(/b\.jpg could not be read.*c\.mp4 is not an image/);
    await paste(Array.from({ length: 12 }, (_, i) => picture(`n${i}.jpg`)));
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(10);
    expect(text('#br-left .br-err')).toContain('at most 10 images');
    expect($<HTMLButtonElement>('[data-br="attach"]')!.disabled).toBe(true);
    await click('[data-br="remove"][data-at="0"]');
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(9);
  });
});

describe('the context', () => {
  const rows = () => Object.fromEntries([...document.querySelectorAll('#br-ctx dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent ?? '']));

  it('is collected as the report starts, shown, and sent exactly as shown', async () => {
    start();
    await settle(); // the build is read as the page loads
    document.body.insertAdjacentHTML('beforeend', '<button id="open">Open board</button><div class="modal"><h3>Settings</h3></div>');
    $('#open')!.click();
    window.dispatchEvent(Object.assign(new Event('error'), { message: 'TypeError: x is undefined', filename: 'http://h/terminal.js?v=1', lineno: 7 }));
    await reporter.trigger();
    expect(rows()).toMatchObject({
      View: 'session · dialog “Settings”',
      Session: 'builder (id-1)',
      Window: `${window.innerWidth} × ${window.innerHeight}, pixel ratio 1`,
      Build: 'abc1234',
      'Page error': expect.stringMatching(/^TypeError: x is undefined \(terminal\.js:7\) \(\d+ s ago\)$/),
      Clicks: 'button “Open board”',
    });
    write('x');
    await click('[data-br="file"]');
    expect(Object.fromEntries(server.reports[0].context!.map((c) => [c.label, c.value]))).toMatchObject({ View: 'session · dialog “Settings”', Clicks: 'button “Open board”' });
  });

  it('never holds typed text, a field’s value or what a terminal shows', async () => {
    start();
    document.body.insertAdjacentHTML('beforeend', `<div id="terminal-container"><div class="xterm"><div class="xterm-rows" tabindex="0">SECRET-terminal</div></div></div>
      <label id="lab">Name <input id="name" value="SECRET-value"></label>
      <textarea id="note" aria-label="Note">SECRET-draft</textarea>
      <input id="pw" type="password" placeholder="Password">
      <div id="rich" contenteditable="true"><b>SECRET-rich</b></div>
      <select id="pick"><option selected>SECRET-option</option></select>
      <ul><li class="cwd-new-folder" role="option">New folder <code>SECRET-value</code></li></ul>
      <button id="echo">Create SECRET-value</button>
      <button id="wrap">Save <textarea>SECRET-inner</textarea></button>`);
    $<HTMLInputElement>('#name')!.value = 'SECRET-value';
    $<HTMLInputElement>('#pw')!.value = 'SECRET-password';
    for (const sel of ['.xterm-rows', '#lab', '#name', '#note', '#pw', '#rich b', '#pick', '.cwd-new-folder code', '#echo', '#wrap']) $(sel)!.click();
    await key('S', {}, $('#note')!);
    // session-socket.ts logs the whole message it could not read, terminal output included.
    console.error('Invalid message:', '{"type":"terminal.output","payload":"SECRET-output"}', { data: 'SECRET-object' });
    console.error('Could not read it', new SyntaxError(`Unexpected token 'S', "SECRET-a "b" SECRET-c" is not valid JSON`));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'SECRET-reason' }));
    window.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('boom') }));
    await reporter.trigger();
    write('x');
    await click('[data-br="file"]');
    const sent = JSON.stringify(server.reports[0].context);
    expect(sent).not.toContain('SECRET');
    expect(sent).toContain('Invalid message:');
    expect(sent).toContain('is not valid JSON');
    expect(sent).toContain('Unhandled rejection: string');
    expect(sent).toContain('Unhandled rejection: Error: boom');
    expect(server.reports[0].context!.find((c) => c.label === 'Clicks')!.value).toBe(
      'terminal → text field “Name” → text field “Name” → text field “Note” → text field “Password” → text field “rich” → list “pick” → row .cwd-new-folder → button → button “Save”'
    );
    // The console still gets everything.
    expect(logged).toHaveBeenCalledWith('Invalid message:', expect.stringContaining('SECRET-output'), { data: 'SECRET-object' });
  });

  it('leaves out its own clicks, old errors and all but the last few of each', () => {
    let now = 0;
    const context = new BugContext(() => now);
    context.start();
    document.body.insertAdjacentHTML('beforeend', '<div id="bug-modal"><button id="mine">File bug</button></div>');
    $('#mine')!.click();
    $('#bug-btn')!.click();
    console.error('old');
    now = 6 * 60_000;
    for (let i = 0; i < 20; i++) {
      document.body.insertAdjacentHTML('beforeend', `<button id="b${i}">B${i}</button>`);
      $(`#b${i}`)!.click();
      console.error(`e${i}`);
      console.error(`e${i}`);
    }
    const out = context.rows({ view: 'v', session: null });
    expect(out.filter((r) => r.label === 'Page error').map((r) => r.value.split(' ')[0])).toEqual(Array.from({ length: 10 }, (_, i) => `e${i + 10}`));
    expect(out.find((r) => r.label === 'Clicks')!.value.split(' → ')).toHaveLength(12);
    expect(out.some((r) => r.label === 'Session')).toBe(false);
    now += 6 * 60_000;
    expect(context.rows({ view: 'v', session: null }).find((r) => r.label === 'Page errors')!.value).toBe('none in the last 5 minutes');
  });

  it('names controls and browsers', () => {
    document.body.insertAdjacentHTML('beforeend', '<button id="i" title="Settings">\n <svg></svg>\n</button><input id="c" type="checkbox" aria-label="Start now"><p id="bg">text</p>');
    expect(describeClick($('#i svg')!)).toBe('button “Settings”');
    expect(describeClick($('#c')!)).toBe('checkbox “Start now”');
    expect(describeClick($('#bg')!)).toBeNull();
    expect(safeMessage(`a\n${'b'.repeat(500)}`)).toHaveLength(200);
    expect(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0')).toBe('Edge 143 on Windows');
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari 18 on iOS');
  });
});

describe('recording', () => {
  const bar = () => text('#br-rec');
  const thumbs = () => [...document.querySelectorAll('.br-thumb > button:first-child')].map((b) => b.textContent);
  /** Recording with fake time; `during` moves it on. */
  async function record(during: () => Promise<void>, stop = true) {
    await click('[data-br="record"]');
    await during();
    if (stop) await click('[data-br-rec="stop"]');
  }
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  };
  beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('keeps the moments that say something, Alt+R marking one, and stops the capture', async () => {
    start();
    document.body.insertAdjacentHTML('beforeend', '<button id="open">Open board</button>');
    await reporter.trigger();
    write('kept');
    await record(async () => {
      expect(shown()).toBe(false);
      expect(capture.live).toBe(1);
      await pass(4200);
      expect(bar()).toContain('0:04 / 1:00');
      await reporter.trigger(); // Alt+R
      expect(capture.asked).toHaveLength(2);
      expect(bar()).toContain('1 marked');
      await pass(3000);
      $('#open')!.click();
      await pass(3000);
      capture.screen = flat(160, 96, 90); // another view
      await pass(3000);
    });
    expect(capture.live).toBe(0);
    expect(shown()).toBe(true);
    expect($('#br-rec')!.classList.contains('hidden')).toBe(true);
    expect($<HTMLTextAreaElement>('#br-text')!.value).toBe('kept');
    expect(thumbs()).toEqual(['Screenshot', '0:00 Start', '0:02 Between', '0:04 Marked', '0:06 Between', '0:07.5 Click', '0:09 Between', '0:10.5 Changed', '0:13 End']);
    expect(document.querySelector('.br-thumb.on')!.textContent).toContain('0:00 Start');
    expect(text('#br-ctx')).toContain('button “Open board”');
    await click('[data-br="file"]');
    const names = server.uploads.map((u) => u.name);
    expect(names).toHaveLength(9);
    expect(names).toEqual(expect.arrayContaining(['screenshot-1.jpg', 'frame-0.0s-start.jpg', 'frame-4.2s-marked.jpg', 'frame-7.5s-click.jpg', 'frame-10.5s-changed.jpg']));
    expect(capture.heldUrls).toBe(0);
  });

  it('stops by itself after a minute, and when the browser stops sharing', async () => {
    start();
    await reporter.trigger();
    await record(() => pass(60_500), false);
    expect(shown()).toBe(true);
    expect(capture.live).toBe(0);
    expect(thumbs().pop()).toBe('1:00 End');
    expect(thumbs()).toHaveLength(1 + 8);

    await record(() => pass(5000), false);
    capture.tracks[2].end();
    await settle();
    expect(shown()).toBe(true);
    // The new recording took the old one's place.
    expect(thumbs()[0]).toBe('Screenshot');
    expect(thumbs().slice(-1)).toEqual(['0:05 End']);
  });

  it('keeps what there was when recording is refused', async () => {
    start();
    await reporter.trigger();
    await record(() => pass(2000));
    const before = thumbs();
    capture.refuse = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
    await click('[data-br="record"]');
    expect(thumbs()).toEqual(before);
    expect(text('#br-left .br-err')).toBe('The capture was not allowed.');
  });

  it('shows every picture, to keep or drop, at most eight', async () => {
    start();
    await reporter.trigger();
    await record(() => pass(30_000));
    expect(thumbs()).toHaveLength(9);
    expect(text('[data-br="all"]')).toBe('Show all 62');
    await click('[data-br="all"]');
    expect(document.querySelectorAll('.br-all button')).toHaveLength(62);
    expect(document.querySelectorAll('.br-all .on')).toHaveLength(8);
    await click('[data-br="frame"][data-at="3"]');
    expect(text('.br-all-head')).toContain('8 is the most a report takes. Drop one first.');
    await click('[data-br="frame"][data-at="0"]');
    await click('[data-br="frame"][data-at="3"]');
    expect(text('.br-all-head')).toContain('8 of 62 kept');
    await click('.br-all-head [data-br="all"]');
    expect(thumbs()[1]).toBe('0:01.5 Picked');
  });

  it('plays the frames at their pace, and walks them with the arrow keys', async () => {
    start();
    await reporter.trigger();
    await record(() => pass(5000));
    const at = () => text('.br-bar .br-hint');
    const n = thumbs().length - 1;
    expect(at()).toBe(`0:00, frame 1 of ${n}`);
    await click('[data-br="play"]');
    expect(text('[data-br="play"]')).toBe('Pause');
    await pass(2000);
    expect(at()).toContain(`frame 2 of ${n}`);
    await pass(2000 * n);
    expect(text('[data-br="play"]')).toBe('Play');
    expect(at()).toContain(`frame ${n} of ${n}`);
    await key('ArrowLeft', {}, $('[data-br="play"]')!);
    expect(at()).toContain(`frame ${n - 1} of ${n}`);
    // Typing is typing.
    await key('ArrowLeft', {}, $('#br-text')!);
    expect(at()).toContain(`frame ${n - 1} of ${n}`);
  });
});

describe('filing', () => {
  it('wants a description first', async () => {
    start();
    await reporter.trigger();
    await click('[data-br="file"]');
    expect($('#br-err')!.classList.contains('hidden')).toBe(false);
    expect(server.reports).toEqual([]);
    expect(server.uploads).toEqual([]);
    expect(shown()).toBe(true);
  });

  it('closes at once, files behind a toast, and opens the item from it', async () => {
    start();
    server.hold = true;
    await reporter.trigger();
    write('The list jumps.');
    await paste([picture('mine.jpg', 33)]);
    await click('[data-br="file"]');
    expect(shown()).toBe(false);
    expect(text('#br-toast')).toBe('Filing the bug…');
    server.release();
    await settle();
    expect(server.reports).toMatchObject([{ description: 'The list jumps.', attachments: ['folder-1/screenshot-1.jpg', 'folder-2/mine.jpg'], startNow: false }]);
    expect(text('#br-toast')).toContain('Filed to Triage · A title');
    expect(capture.heldUrls).toBe(0);
    await click('[data-br-open]');
    expect(opened).toEqual([['p|f-bug111', true]]);
    expect($('#br-toast')!.classList.contains('hidden')).toBe(true);
  });

  it('starts now when ticked', async () => {
    start();
    await reporter.trigger();
    expect(text('#br-dest')).toContain('Nothing runs until you accept it');
    await click('#br-now');
    expect(text('#br-dest')).toContain('starts as soon as an agent is free');
    write('x');
    await click('[data-br="file"]');
    expect(server.reports[0].startNow).toBe(true);
    expect(text('#br-toast')).toContain('Started');
    await click('[data-br-open]');
    expect(opened).toEqual([['p|f-bug111', false]]);
  });

  it('opens again with everything in it when filing fails, under the reason', async () => {
    start();
    server.fail = 'not a registered project';
    await reporter.trigger();
    write('The list jumps.');
    await click('#br-now');
    await click('[data-br="file"]');
    expect(text('#br-toast')).toContain('Not filed · not a registered project');
    expect(shown()).toBe(true);
    expect($<HTMLTextAreaElement>('#br-text')!.value).toBe('The list jumps.');
    expect($<HTMLInputElement>('#br-now')!.checked).toBe(true);
    expect(document.querySelectorAll('.br-thumb')).toHaveLength(1);
    server.fail = null;
    await click('[data-br="file"]');
    expect(server.reports).toHaveLength(1);
    expect(server.reports[0].attachments).toHaveLength(1);
  });

  it('keeps a failed report while another is being written, and opens it after', async () => {
    start();
    server.hold = true;
    server.fail = 'down';
    await reporter.trigger();
    write('first');
    await click('[data-br="file"]');
    await reporter.trigger();
    write('second');
    server.release();
    await settle();
    expect($<HTMLTextAreaElement>('#br-text')!.value).toBe('second');
    await key('Escape');
    expect(shown()).toBe(true);
    expect($<HTMLTextAreaElement>('#br-text')!.value).toBe('first');
  });
});
