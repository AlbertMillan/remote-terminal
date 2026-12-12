import type { FactoryReportContext } from '../shared/protocol.js';
import { requestJson } from './api.js';
import type { ServerStatus } from './server-restart.js';

/**
 * What a bug report says about the page (project/bug-reporter.md): the view, the window,
 * the build, recent page errors and the last clicks. All of it goes to agents and into the
 * DB, so it never holds text the user typed, terminal contents or a field's value:
 *  - a click is recorded as the kind of control and its label. Text inside a field or the
 *    terminal is never read for a label; nor is a list row's, which is named by its class
 *    ("New folder «what you typed»" is a row); and a label that holds what is in a field
 *    now is left out;
 *  - an error keeps only fixed text and error messages, with anything in double quotes cut
 *    out (the browser quotes the input it could not parse).
 */

const MAX_ERRORS = 10;
const MAX_CLICKS = 12;
const MAX_LABEL = 40;
const MAX_ERROR = 200;
const RECENT_MS = 5 * 60_000;

const oneLine = (s: string, max: number) => {
  const text = s.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Controls a click is on, the innermost first. Not labels: the browser clicks their field as well. */
const CONTROLS = 'button, a, input, textarea, select, summary, [contenteditable]:not([contenteditable="false"]), [role="button"], [role="tab"], [role="menuitem"], [role="option"], [tabindex], li';
/** Whose text is typed or chosen by the user, or is the terminal's. */
const PRIVATE_TEXT = 'input, textarea, select, option, datalist, [contenteditable]:not([contenteditable="false"]), .xterm, #terminal-container';

/** The text of `el` without any field's inside it: a `<textarea>` holds its draft as text. */
function ownText(el: Element): string {
  if (el.matches(PRIVATE_TEXT)) return '';
  if (!el.querySelector(PRIVATE_TEXT)) return (el.textContent ?? '').trim();
  const copy = el.cloneNode(true) as Element;
  for (const field of copy.querySelectorAll(PRIVATE_TEXT)) field.remove();
  return (copy.textContent ?? '').trim();
}

function fieldKind(el: Element): string | null {
  if (el.matches('textarea, [contenteditable]:not([contenteditable="false"])')) return 'text field';
  if (el.matches('select')) return 'list';
  if (!el.matches('input')) return null;
  const type = el.getAttribute('type') ?? 'text';
  return type === 'checkbox' || type === 'radio' ? type : type === 'button' || type === 'submit' ? 'button' : 'text field';
}

/** A field is named by what the page calls it, never by what is in it. */
function fieldLabel(el: Element): string {
  const named = el.getAttribute('aria-label') ?? el.getAttribute('placeholder');
  if (named) return named;
  const label = el.closest('label') ?? (el.id ? [...document.querySelectorAll('label')].find((l) => l.htmlFor === el.id) : null);
  return label ? ownText(label) : el.id;
}

/** "button “Open board”": what a click was on, or null for the page's background. */
export function describeClick(target: Element): string | null {
  if (target.closest('#terminal-container, .xterm')) return 'terminal';
  const el = target.closest(CONTROLS);
  if (!el) return null;
  const field = fieldKind(el);
  if (!field && el.matches('li, [role="option"]')) return el.classList[0] ? `row .${el.classList[0]}` : 'row';
  const kind = field ?? (el.matches('a') ? 'link' : el.matches('[role="tab"]') ? 'tab' : 'button');
  const text = field ? fieldLabel(el) : el.getAttribute('aria-label') || ownText(el) || el.getAttribute('title') || el.id;
  const label = oneLine(text, MAX_LABEL);
  return label && !echoesField(text) ? `${kind} “${label}”` : kind;
}

/** Whether `label` holds what some text field holds now. Two letters match by chance. */
function echoesField(label: string): boolean {
  const inLabel = label.toLowerCase();
  return [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].some((field) => {
    if (fieldKind(field) !== 'text field') return false;
    const typed = field.value.trim().toLowerCase();
    return typed.length > 2 && inLabel.includes(typed);
  });
}

/** The dialog on screen, by its title. */
function openDialog(): string {
  const open = [...document.querySelectorAll('.modal:not(.hidden)')].filter((m) => m.id !== 'bug-modal').pop();
  const title = open?.querySelector('h2, h3');
  return title ? oneLine(ownText(title), MAX_LABEL) : '';
}

/** An error's message as a report may carry it. */
export function safeMessage(message: string): string {
  // Greedy, over lines: the quoted part is raw input, and may hold quotes itself.
  return oneLine(message.replace(/"[\s\S]*"/, '"…"'), MAX_ERROR);
}

/** What is on screen, as the app knows it. */
export interface Where {
  view: string;
  session: { id: string; name: string } | null;
}

interface Noted {
  at: number;
  text: string;
}

export class BugContext {
  private readonly errors: Noted[] = [];
  private readonly clicks: Noted[] = [];
  private build = 'unknown';
  /** Told of each click noted, as it happens: a recording keeps a frame just after it. */
  onClick: (() => void) | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Start noting. Once, as early as the page can: what went before is lost. */
  start(): void {
    window.addEventListener('error', (e) => {
      const { message, filename, lineno } = e;
      const place = filename ? ` (${filename.split(/[\\/]/).pop()?.split('?')[0]}:${lineno})` : '';
      if (message) this.noteError(`${safeMessage(message)}${place}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
      const { reason } = e;
      this.noteError(`Unhandled rejection: ${reason instanceof Error ? safeMessage(`${reason.name}: ${reason.message}`) : typeof reason}`);
    });
    const log = console.error;
    console.error = (...args: unknown[]) => {
      log.apply(console, args);
      // The first argument is the fixed text. The rest is data (session-socket.ts logs a whole
      // message, terminal output included), of which only an error's message is kept.
      const parts = args.flatMap((a, i) => (a instanceof Error ? [`${a.name}: ${a.message}`] : i === 0 && typeof a === 'string' ? [a] : []));
      if (parts.length) this.noteError(safeMessage(parts.join(' ')));
    };
    document.addEventListener(
      'click',
      (e) => {
        const target = e.target;
        // The reporter's own controls are not what led to the bug.
        if (!(target instanceof Element) || target.closest('#bug-btn, #bug-modal, #br-rec, #br-toast')) return;
        const what = describeClick(target);
        if (!what) return;
        push(this.clicks, { at: this.now(), text: what }, MAX_CLICKS);
        this.onClick?.();
      },
      { capture: true }
    );
    void this.readBuild();
  }

  /** The build this page was loaded from: what dist/ held as it loaded, not what it holds later. */
  private async readBuild(): Promise<void> {
    const res = await requestJson<ServerStatus>('/api/server/status', { cache: 'no-store' });
    const build = res.ok ? res.data.build : undefined;
    const page = build?.onDisk?.sha.slice(0, 7);
    const server = build?.running?.sha.slice(0, 7);
    if (page) this.build = server && server !== page ? `${page} (the server runs ${server})` : page;
  }

  private noteError(text: string): void {
    const last = this.errors[this.errors.length - 1];
    // One failure repeating (a socket that keeps dropping) must not push the others out.
    if (last?.text === text) last.at = this.now();
    else push(this.errors, { at: this.now(), text }, MAX_ERRORS);
  }

  /** The context as it is now. `view` and `session` come from whoever knows what is on screen. */
  rows(where: Where): FactoryReportContext[] {
    const now = this.now();
    const dialog = openDialog();
    const recent = this.errors.filter((e) => now - e.at <= RECENT_MS);
    return [
      { label: 'View', value: `${where.view}${dialog && ` · dialog “${dialog}”`}` },
      ...(where.session ? [{ label: 'Session', value: `${where.session.name} (${where.session.id})` }] : []),
      { label: 'Window', value: `${window.innerWidth} × ${window.innerHeight}, pixel ratio ${Math.round(window.devicePixelRatio * 100) / 100}` },
      { label: 'Browser', value: browserName() },
      { label: 'Build', value: this.build },
      ...(recent.length
        ? recent.map((e) => ({ label: 'Page error', value: `${e.text} (${ago(now - e.at)})` }))
        : [{ label: 'Page errors', value: 'none in the last 5 minutes' }]),
      ...(this.clicks.length ? [{ label: 'Clicks', value: this.clicks.map((c) => c.text).join(' → ') }] : []),
    ];
  }
}

function push(list: Noted[], item: Noted, max: number): void {
  list.push(item);
  if (list.length > max) list.shift();
}

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

/** "Edge 143 on Windows". */
export function browserName(ua = navigator.userAgent): string {
  const names: [string, RegExp][] = [
    ['Edge', /Edg(?:A|iOS)?\/(\d+)/],
    ['Opera', /OPR\/(\d+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
    ['Safari', /Version\/(\d+).*Safari/],
  ];
  const systems: [string, RegExp][] = [
    ['Android', /Android/],
    ['iOS', /iPhone|iPad/],
    ['Windows', /Windows/],
    ['macOS', /Mac OS X/],
    ['Linux', /Linux/],
  ];
  const system = systems.find(([, re]) => re.test(ua))?.[0];
  for (const [name, re] of names) {
    const m = re.exec(ua);
    if (m) return `${name} ${m[1]}${system ? ` on ${system}` : ''}`;
  }
  return system ? `Unknown browser on ${system}` : 'Unknown browser';
}
