// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  reporter = new BugReporter({ openItem: (unitKey, inTriage) => opened.push([unitKey, inTriage]) });
  reporter.attach();
}

beforeEach(() => {
  document.body.innerHTML = `<button id="bug-btn"></button><main id="main-content"></main><textarea id="elsewhere"></textarea>`;
  capture = new FakeCapture();
  server = fakeServer();
  vi.stubGlobal('fetch', server.fetch);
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

describe('filing', () => {
  it('wants a description first', async () => {
    start();
    await reporter.trigger();
    await click('[data-br="file"]');
    expect($('#br-err')!.classList.contains('hidden')).toBe(false);
    expect(server.fetch).not.toHaveBeenCalled();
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
