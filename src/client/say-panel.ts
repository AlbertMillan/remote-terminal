import { failureMessage, jsonPost, requestJson } from './api.js';
import { html, patchHtml, raw, setHtml, type SafeHtml } from './html-utils.js';
import { findWord, insertAfterWord, KeyHold, readPrompt, type PromptBox, type Screen } from './prompt-box.js';
import { SayUnderline } from './say-underline.js';
import { playPicture, sayPicture } from './say-pictures.js';
import { MAX_OWN_WORDS, pictureUrl, termSlug, type SayOption, type SaySuggestion } from '../shared/say-it-right.js';

/**
 * Say It Right (project/say-it-right.md): Alt+W over a prompt offers the professional terms a
 * vague word could stand for, as cards above the prompt, and writes the chosen one after it.
 *
 * Nothing here knows how Claude Code draws its prompt (prompt-box.ts does), and nothing in an
 * answer is trusted: it was checked on the server, and the page escapes it.
 */

/** Alt+W; `terminal.ts` and the document handler share it. */
export function isSayShortcut(e: KeyboardEvent): boolean {
  return e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && (e.key === 'w' || e.key === 'W');
}

export interface SayPanelHost {
  /** The session on screen while its terminal runs, else null. */
  sessionId(): string | null;
  screen(): Screen | null;
  /** Where the terminal's character grid is on the page, and one row's height. */
  grid(): { rect: { left: number; top: number; width: number }; rowHeight: number; colWidth: number } | null;
  /** Keys to the session's program. */
  send(data: string): void;
  /** A paste through the terminal, which comes back as keys (`takeInput`). */
  paste(text: string): void;
  scrollToBottom(): void;
  focusTerminal(): void;
}

/** How long the person stops typing their own words before the second set is fetched. */
const OWN_WORDS_PAUSE_MS = 1100;
/** Fewer letters than this say nothing to look for. */
const MIN_OWN_WORDS = 4;
const REQUEST_TIMEOUT_MS = 60_000;
/** The server gives up on a drawing before this. */
const DRAW_TIMEOUT_MS = 200_000;

const PENCIL = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-5L16 4l4 4L9 19z"/><path d="M14 6l4 4"/></svg>');
const AGAIN = raw('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.300 6.300"/><path d="M20 4v7h-7"/></svg>');

/** Terminal input no person typed: focus and mouse reports, and answers to the program's queries. */
// eslint-disable-next-line no-control-regex
const REPORT = /^\x1b(\[[IO]$|\[<|\[M|\[\?|\[>|\]|P)/;

type State =
  | { at: 'closed' }
  /** Why nothing was done. The terminal keeps the keyboard; the next key closes it. */
  | { at: 'notice'; text: string }
  | { at: 'open' }
  | { at: 'inserting' };

/** `Hit flash` → `hit flash`, while `OKLab` and `16-bit colour` stay. */
function inSentence(term: string): string {
  return /^\p{Lu}\p{Ll}/u.test(term) ? term[0].toLowerCase() + term.slice(1) : term;
}

function withUnit(value: number, unit: string): string {
  return unit === '' || unit.startsWith('%') ? `${value}${unit}` : `${value} ${unit}`;
}

/** What goes in the brackets: `ease-out, 400 ms`. */
export function termText(option: SayOption, value: number): string {
  return inSentence(option.term) + (option.tune ? `, ${withUnit(value, option.tune.unit)}` : '');
}

export class SayPanel {
  private state: State = { at: 'closed' };
  private readonly keys = new KeyHold();
  /** The prompt as read when the panel opened: every answer and the insert are about this one. */
  private prompt: PromptBox | null = null;
  private session: string | null = null;
  private word: string | null = null;
  private options: SayOption[] = [];
  /** The selected card; -1 while the person's own words are. */
  private selected = -1;
  private value = 0;
  private own = '';
  /** 1: the first set. 2: the one second set. Never a third. */
  private round = 1;
  private busy = false;
  /** Settings → "Draw missing pictures", as the last answer had it. */
  private canDraw = false;
  /** Terms being drawn, by slug. They go on when the panel closes, and show again when it reopens. */
  private readonly drawing = new Set<string>();
  /** Said in place of the selected card's meaning. */
  private message = '';
  private request: AbortController | null = null;
  private ownTimer: ReturnType<typeof setTimeout> | undefined;
  private placeTimer: ReturnType<typeof setInterval> | undefined;
  /** The key that closed the panel, until it is let go: held down, it would repeat into Claude Code. */
  private closingKey: string | null = null;

  private readonly underline: SayUnderline;

  constructor(private readonly host: SayPanelHost) {
    this.underline = new SayUnderline(host);
  }

  private get el(): HTMLElement | null {
    return document.getElementById('say-panel');
  }

  attach(): void {
    this.underline.attach();
    const el = this.el;
    if (!el) return;
    el.addEventListener('keydown', (e) => this.onKey(e));
    el.addEventListener('click', (e) => this.onClick(e));
    el.addEventListener('input', (e) => {
      if ((e.target as Element).id === 'say-own') this.typeOwn((e.target as HTMLInputElement).value);
    });
    // A saved picture that can't be shown: the card offers to draw it again. Errors don't bubble.
    el.addEventListener('error', (e) => {
      const slug = (e.target as HTMLElement).dataset?.drawn;
      if (slug) this.setDrawn(slug, null);
    }, { capture: true });
    // Outside the panel: back to the terminal, the prompt as it was.
    document.addEventListener('pointerdown', (e) => {
      if (this.isOpen && e.target instanceof Node && !el.contains(e.target) && !(e.target as Element).closest?.('.mobile-nav-key, #say-btn')) this.close();
    }, { capture: true });
    document.addEventListener('keydown', (e) => {
      if (!e.repeat || e.key !== this.closingKey) return;
      e.preventDefault();
      e.stopPropagation();
    }, { capture: true });
    document.addEventListener('keyup', (e) => { if (e.key === this.closingKey) this.closingKey = null; }, { capture: true });
    window.addEventListener('resize', () => this.place());
    document.getElementById('say-btn')?.addEventListener('click', () => this.toggle());
  }

  get isOpen(): boolean {
    return this.state.at === 'open';
  }

  toggle(): void {
    if (this.state.at === 'inserting') return;
    if (this.state.at === 'open') return this.leave();
    this.open();
  }

  private open(): void {
    const session = this.host.sessionId();
    const screen = this.host.screen();
    if (!session || !screen) return;
    const read = readPrompt(screen);
    if (!read.ok) return this.notice(read.why);
    this.reset();
    this.session = session;
    this.prompt = read.box;
    this.state = { at: 'open' };
    this.host.scrollToBottom();
    this.show();
    this.focusOwn();
    const ready = this.underline.take(read.box);
    if (ready) this.showFirst(ready);
    else void this.suggest();
  }

  private reset(): void {
    this.abort();
    this.word = null;
    this.options = [];
    this.selected = -1;
    this.value = 0;
    this.own = '';
    this.round = 1;
    this.message = '';
  }

  private abort(): void {
    clearTimeout(this.ownTimer);
    this.request?.abort();
    this.request = null;
    this.busy = false;
  }

  /** Esc, or Alt+W again: the prompt stays as it was. */
  private leave(): void {
    this.close();
    this.host.focusTerminal();
  }

  /** Another session or view took the screen. */
  leaveSession(): void {
    this.close();
    this.underline.leave();
  }

  /** Away without touching the focus. */
  close(): void {
    if (this.state.at === 'closed' || this.state.at === 'inserting') return;
    this.abort();
    this.state = { at: 'closed' };
    this.hide();
  }

  private notice(text: string): void {
    this.abort();
    this.state = { at: 'notice', text };
    this.prompt = null;
    this.show();
  }

  // --- Suggestions ---------------------------------------------------------

  private async ask(body: Record<string, unknown>): Promise<SaySuggestion | null> {
    const controller = new AbortController();
    this.request?.abort();
    this.request = controller;
    this.busy = true;
    this.render();
    const result = await requestJson<SaySuggestion>('/api/say/suggest', {
      ...jsonPost({ sessionId: this.session, sentence: this.prompt?.text ?? '', ...body }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    // Closed, or replaced by a newer request: this answer is nobody's.
    if (this.request !== controller) return null;
    this.request = null;
    this.busy = false;
    if (result.ok) return result.data;
    this.message = `${failureMessage(result, 'Claude could not be asked')}. Your own words still work.`;
    this.render();
    return null;
  }

  private async suggest(): Promise<void> {
    const answer = await this.ask({});
    if (answer) this.showFirst(answer);
  }

  private showFirst(answer: SaySuggestion): void {
    this.message = '';
    this.word = answer.word;
    this.options = answer.options;
    this.canDraw = answer.canDraw;
    if (!answer.word) this.message = 'Nothing vague here. If something is off, say it in your own words.';
    // Words typed while it was reading stay selected.
    if (this.own.trim()) this.scheduleAgain();
    else if (answer.word) this.select(0);
    this.render();
    this.play();
  }

  /** The one second set, steered by what the person said is off. */
  private async suggestAgain(): Promise<void> {
    clearTimeout(this.ownTimer);
    const notQuite = this.own.trim();
    if (this.round !== 1 || this.busy || !notQuite) return;
    const answer = await this.ask({ offered: this.options.map((o) => o.term), notQuite });
    if (!answer) return;
    this.round = 2;
    this.word ??= answer.word;
    if (answer.options.length) this.options = answer.options;
    this.message = answer.options.length ? 'Closer? If not, use your own words.' : 'No closer word. Your own words are ready.';
    this.render();
    this.play();
    this.el?.querySelector('.say-cards')?.scrollTo?.({ left: 0 });
  }

  // --- Drawing a missing picture -------------------------------------------

  private async draw(option: SayOption): Promise<void> {
    const slug = termSlug(option.term);
    if (this.drawing.has(slug)) return;
    this.drawing.add(slug);
    this.message = '';
    this.render();
    const result = await requestJson<{ drawn: number }>('/api/say/draw', {
      ...jsonPost({ sessionId: this.session, term: option.term, means: option.means, sentence: this.prompt?.text ?? '' }),
      signal: AbortSignal.timeout(DRAW_TIMEOUT_MS),
    });
    this.drawing.delete(slug);
    // The panel may show other terms by now, or be closed: the picture is saved either way.
    if (result.ok) return this.setDrawn(slug, result.data.drawn);
    if (this.options.some((o) => termSlug(o.term) === slug)) this.message = `“${option.term}” was not drawn: ${failureMessage(result, 'Claude could not be asked')}.`;
    this.render();
  }

  private setDrawn(slug: string, drawn: number | null): void {
    for (const option of this.options) if (!option.id && termSlug(option.term) === slug) option.drawn = drawn;
    this.render();
  }

  private typeOwn(text: string): void {
    this.own = text;
    this.selected = -1;
    this.message = '';
    clearTimeout(this.ownTimer);
    // Not while the first set is still being read: it has to know the word first.
    if (this.round === 1 && (this.options.length || !this.busy)) {
      if (this.busy) this.abort();
      this.scheduleAgain();
    }
    this.render();
  }

  private scheduleAgain(): void {
    if (this.own.trim().length < MIN_OWN_WORDS) return;
    this.ownTimer = setTimeout(() => void this.suggestAgain(), OWN_WORDS_PAUSE_MS);
  }

  // --- Choosing ------------------------------------------------------------

  private select(index: number): void {
    const count = this.options.length;
    if (!count) return;
    this.selected = ((index % count) + count) % count;
    this.value = this.options[this.selected].tune?.start ?? 0;
    this.message = '';
  }

  private choose(index: number): void {
    if (!this.options.length) return;
    // A card picked while the second set is on its way: that set is no longer wanted.
    this.abort();
    this.select(index);
    this.render();
    this.play(this.selected);
    this.el?.querySelector('.say-card[aria-pressed="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  /** ←/→, from either end while the person's own words are selected. */
  private step(direction: 1 | -1): void {
    this.choose(this.selected < 0 && direction < 0 ? this.options.length - 1 : this.selected + direction);
  }

  private tuneBy(direction: 1 | -1): void {
    const tune = this.options[this.selected]?.tune;
    if (!tune) return;
    const next = Math.min(tune.max, Math.max(tune.min, this.value + direction * tune.step));
    this.value = Number(next.toFixed(3));
    this.render();
    this.play(this.selected);
  }

  /** What Enter would put in the brackets; empty with nothing to use. */
  private chosen(): string {
    const option = this.options[this.selected];
    return option ? termText(option, this.value) : this.own.replace(/\s+/g, ' ').trim();
  }

  private async use(): Promise<void> {
    const chosen = this.chosen();
    const prompt = this.prompt;
    if (!chosen || !prompt) return;
    // Still looking for the first word: the term's place isn't known yet.
    if (this.busy && !this.options.length && this.round === 1) {
      this.message = 'Still finding the word it belongs to. One moment.';
      return this.render();
    }
    this.abort();
    this.state = { at: 'inserting' };
    this.hide();
    this.keys.start();
    this.host.focusTerminal();
    const session = this.session;
    const term = this.options[this.selected]?.term ?? null;
    const result = await insertAfterWord(
      {
        screen: () => (this.host.sessionId() === session ? this.host.screen() : null),
        send: (data) => this.host.send(data),
        paste: (text) => this.pasteThrough(text),
        wait: (ms) => new Promise((done) => setTimeout(done, ms)),
        now: () => performance.now(),
      },
      { word: this.word, readText: prompt.text, addition: ` (${chosen})` }
    );
    this.state = { at: 'closed' };
    // Keys typed for a session that is gone are not the next one's.
    this.keys.release((data) => { if (this.host.sessionId() === session) this.host.send(data); });
    if (result.ok && session && this.word) this.underline.used(session, this.word, term);
    if (!result.ok && this.host.sessionId() === session) this.notice(result.why);
  }

  private pasting = false;

  /** xterm hands a paste back as terminal input, where `takeInput` would hold it with the user's keys. */
  private pasteThrough(text: string): void {
    this.pasting = true;
    try {
      this.host.paste(text);
    } finally {
      this.pasting = false;
    }
  }

  // --- Input ---------------------------------------------------------------

  /**
   * The user's terminal input, before it is sent. True when it stays here: held during an
   * insert, or, with the panel open, one of the phone's on-screen keys, which then work the
   * panel. Anything else typed into the terminal closes the panel and goes through.
   */
  takeInput(data: string): boolean {
    if (this.pasting) return false;
    if (this.keys.take(data)) return true;
    if (REPORT.test(data)) return false;
    if (this.state.at === 'closed') {
      this.underline.typed(data);
      return false;
    }
    if (this.state.at === 'notice') {
      this.close();
      return data === '\x1b';
    }
    const action = ({
      '\x1b': () => this.leave(),
      '\r': () => void this.use(),
      '\x1b[D': () => this.step(-1),
      '\x1b[C': () => this.step(1),
      '\x1b[A': () => this.tuneBy(1),
      '\x1b[B': () => this.tuneBy(-1),
    } as Record<string, (() => void) | undefined>)[data];
    if (action) {
      action();
      return true;
    }
    this.close();
    this.underline.typed(data);
    return false;
  }

  private onKey(e: KeyboardEvent): void {
    if (isSayShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) this.leave();
      return;
    }
    if (!this.isOpen || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    // Tabbed to a button: Enter presses that one.
    if (e.key === 'Enter' && (e.target as Element).closest('button:not(.say-card)')) return;
    const action = ({
      ArrowLeft: () => this.step(-1),
      ArrowRight: () => this.step(1),
      ArrowUp: () => this.tuneBy(1),
      ArrowDown: () => this.tuneBy(-1),
      Enter: () => void this.use(),
      Escape: () => this.leave(),
    } as Record<string, (() => void) | undefined>)[e.key];
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Escape') {
      if (e.repeat) return;
      this.closingKey = e.key;
    }
    action();
  }

  private onClick(e: Event): void {
    const button = (e.target as Element).closest<HTMLElement>('button[data-say]');
    if (!button) return;
    const { say, index } = button.dataset;
    if (say === 'card') this.choose(Number(index));
    else if (say === 'less') this.tuneBy(-1);
    else if (say === 'more') this.tuneBy(1);
    else if (say === 'draw') void this.draw(this.options[Number(index)]);
    else if (say === 'use') void this.use();
    else if (say === 'leave') this.leave();
    else if (say === 'opposite') {
      const option = this.options[this.selected];
      if (!option) return;
      this.typeOwn(`the opposite of ${inSentence(option.term)}`);
      void this.suggestAgain();
    }
    // The button pressed may be gone, and the keyboard with it.
    if (this.isOpen) this.focusOwn();
  }

  // --- Drawing -------------------------------------------------------------

  /** Typing goes to "None of these?". Not on touch, where it would raise the keyboard. */
  private focusOwn(): void {
    if (window.matchMedia?.('(hover: hover)').matches) document.getElementById('say-own')?.focus({ preventScroll: true });
  }

  private show(): void {
    const el = this.el;
    if (!el) return;
    el.classList.remove('hidden');
    this.render();
    // The prompt moves while Claude works: output pushes it down, a new row pushes it up.
    clearInterval(this.placeTimer);
    this.placeTimer = setInterval(() => this.place(), 200);
  }

  private hide(): void {
    clearInterval(this.placeTimer);
    const el = this.el;
    if (!el) return;
    el.classList.add('hidden');
    setHtml(el, html``);
  }

  private status(): string {
    if (this.message) return this.message;
    const option = this.options[this.selected];
    if (option) return option.means;
    if (this.busy) return this.options.length || this.own.trim() ? 'Looking for the word. Yours is ready to use.' : 'Reading your prompt…';
    return this.own.trim() ? 'Your own words are ready to use.' : 'Say what’s off, in your own words.';
  }

  /** The prompt around the word, as it will read. */
  private preview(): SafeHtml {
    const prompt = this.prompt;
    if (!prompt) return html``;
    const spot = this.word === null ? null : findWord(prompt, this.word);
    const at = spot?.to ?? prompt.glyphs.length;
    const part = (from: number, to: number) => prompt.glyphs.slice(Math.max(0, from), to).map((g) => (g.ch === '\n' ? ' ' : g.ch)).join('');
    const from = spot?.from ?? at;
    const chosen = this.chosen();
    return html`<p class="say-preview"><span class="say-before"><span>${part(from - 70, from)}</span></span><u>${part(from, at)}</u>${
      chosen && html`<mark> (${chosen})</mark>`}<span class="say-after">${part(at, at + 90)}</span></p>`;
  }

  private card(option: SayOption, index: number): SafeHtml {
    const slug = termSlug(option.term);
    const drawing = !option.id && this.drawing.has(slug);
    const label = option.drawn ? 'Draw it again' : 'Draw a picture';
    return html`<div class="say-slot"><button type="button" class="say-card" data-say="card" data-index="${index}" tabindex="-1" aria-pressed="${String(index === this.selected)}">
      <span class="say-picture">${this.picture(option, index)}</span><b>${option.term}</b></button>${
        drawing ? html`<span class="say-drawing" role="status">Drawing…</span>`
        : !option.id && this.canDraw && html`<button type="button" class="say-draw" data-say="draw" data-index="${index}" title="${label}" aria-label="${label}: ${option.term}">${option.drawn ? AGAIN : PENCIL}</button>`}</div>`;
  }

  private picture(option: SayOption, index: number): SafeHtml {
    if (option.drawn) {
      // Untrusted markup: only ever an <img>, where it runs nothing and loads nothing.
      return html`<img src="${pictureUrl(option.term, option.drawn)}" data-drawn="${termSlug(option.term)}" alt=""><i class="say-mark" title="Drawn by Claude">${PENCIL}</i>`;
    }
    if (!option.id) return html`<span class="say-means">${option.means}</span>`;
    return sayPicture(option.id, index === this.selected ? this.value : (option.tune?.start ?? 0));
  }

  /** Movement on the cards: all of them when a set arrives, the chosen one when it or its value changes. */
  private play(only?: number): void {
    this.el?.querySelectorAll('.say-card .say-picture').forEach((picture, index) => {
      const option = this.options[index];
      if (!option?.id || (only !== undefined && index !== only)) return;
      playPicture(picture, option.id, index === this.selected ? this.value : (option.tune?.start ?? 0));
    });
  }

  private render(): void {
    const el = this.el;
    if (!el || this.state.at === 'closed' || this.state.at === 'inserting') return;
    el.classList.toggle('say-notice', this.state.at === 'notice');
    if (this.state.at === 'notice') {
      setHtml(el, html`<p role="status">${this.state.text}</p>`);
      this.place();
      return;
    }
    const option = this.options[this.selected];
    const tune = option?.tune;
    const opposite = this.round === 1 && !this.busy && option;
    const cards = this.options.length
      ? html`<div class="say-cards">${this.options.map((o, i) => this.card(o, i))}</div>`
      : this.busy && html`<div class="say-cards say-waiting" aria-hidden="true">${[1, 2, 3, 4, 5, 6].map(() => html`<div class="say-slot"><span class="say-card"></span></div>`)}</div>`;
    patchHtml(el, html`<div class="say-top">${cards}</div>
      <div class="say-act">
        <p role="status">${this.status()}</p>
        ${this.options.length > 0 && html`<span class="say-keys"><kbd>←</kbd> <kbd>→</kbd> choose</span>`}
        ${tune && html`<span class="say-tune"><button type="button" data-say="less" aria-label="Less"><kbd>↓</kbd></button><span>${withUnit(this.value, tune.unit)}</span><button type="button" data-say="more" aria-label="More"><kbd>↑</kbd></button></span>`}
        <button type="button" class="say-leave" data-say="leave"><kbd>Esc</kbd> Leave it</button>
        ${this.chosen() && html`<button type="button" class="say-use" data-say="use"><kbd>Enter</kbd> Use</button>`}
      </div>
      ${this.preview()}
      <div class="say-own${this.selected < 0 && this.own.trim() ? ' on' : ''}">
        <label for="say-own">${this.options.length ? 'None of these?' : 'Own words'}</label>
        <input id="say-own" maxlength="${MAX_OWN_WORDS}" placeholder="Just type what’s off" autocomplete="off" autocapitalize="off" spellcheck="false" value="${this.own}">
        ${opposite && html`<button type="button" data-say="opposite">Opposite of ${inSentence(opposite.term)}</button>`}
      </div>`);
    this.place();
  }

  /** Above the prompt box; below it when the box is near the top; else as low as it fits. */
  private place(): void {
    const el = this.el;
    const grid = this.host.grid();
    const area = document.getElementById('terminal-container')?.getBoundingClientRect();
    const main = el?.offsetParent?.getBoundingClientRect();
    if (!el || !grid || !area || !main || this.state.at === 'closed' || this.state.at === 'inserting') return;
    const screen = this.host.screen();
    const read = screen && readPrompt(screen);
    const gap = 6;
    const height = el.offsetHeight;
    let top = area.bottom - height - gap;
    if (read && read.ok) {
      const above = grid.rect.top + read.box.top * grid.rowHeight - height - gap;
      const below = grid.rect.top + (read.box.bottom + 1) * grid.rowHeight;
      if (above >= area.top + gap) top = above;
      else if (below + height <= area.bottom - gap) top = below;
      else top = Math.min(top, Math.max(area.top + gap, above));
    }
    el.style.top = `${Math.round(Math.max(area.top + gap, top) - main.top)}px`;
    el.style.left = `${Math.round(area.left - main.left + 10)}px`;
    el.style.width = `${Math.round(Math.min(area.width - 20, 1120))}px`;
    el.style.maxHeight = `${Math.round(area.height - 2 * gap)}px`;
  }
}
