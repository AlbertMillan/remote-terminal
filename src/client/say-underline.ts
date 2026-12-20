import { jsonPost, requestJson } from './api.js';
import { html, setHtml } from './html-utils.js';
import { canWriteAfter, findWord, isBracketed, readPrompt, wordSpots, type PromptBox, type Screen, type WordSpot } from './prompt-box.js';
import type { SaySuggestion } from '../shared/say-it-right.js';

/**
 * The underline of Say It Right (project/say-it-right.md): a dotted line under a vague word
 * while it is typed, so Alt+W opens at once. Off until turned on in Settings, and quiet by
 * design: a word list here costs nothing, Haiku is asked only after a pause and only about a
 * word on the list, and the server allows one underline per session (server/say/words.ts).
 */

/** Words that often stand for something a professional has a term for. Haiku decides. */
const MAYBE_VAGUE =
  /(?<![\p{L}\p{N}])(smooth\p{L}*|gentl[ey]\p{L}*|snapp\p{L}+|bouncy|playful|fluid|jerky|janky|stiff|clunky|robotic|floaty|weighty|heavy|punch(?:y|ier)|impactful|juic\p{L}+|satisfying|blocky|chunky|bulky|generic|ordinary|boring|bland|flat|dull|lifeless|emphasis|pops?|stands? out|busy|clutter\p{L}*|cramped|crowded|messy|airy|clean(?:er)?|sharp(?:er)?|soft(?:er)?|faint|washed out|cos[yi]\p{L}*|coz[yi]\p{L}*|warm(?:er)?|cold(?:er)?|moody|dramatic|epic|modern|elegant|polished|premium|cheap|natural|native|weird|odd|off|harsh|muddy|nicer|prettier|beautiful|better|cool(?:er)?)(?![\p{L}\p{N}])/giu;

const PAUSE_MS = 1000;
const PLACE_MS = 100;
const REQUEST_TIMEOUT_MS = 60_000;
/** Sent on `window` when the server's settings were saved here (session-limit-setting.ts). */
export const SERVER_SETTINGS_EVENT = 'claude-remote:server-settings';

export interface SayUnderlineHost {
  sessionId(): string | null;
  screen(): Screen | null;
  grid(): { rect: { left: number; top: number; width: number }; rowHeight: number; colWidth: number } | null;
}

interface Shown {
  session: string;
  word: string;
  answer: SaySuggestion;
}

export class SayUnderline {
  private on = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private placing: ReturnType<typeof setInterval> | undefined;
  private request: AbortController | null = null;
  private shown: Shown | null = null;
  /** The prompt being typed holds a paste: text from elsewhere, not the person's own words. */
  private pasted = false;
  /** `session word` pairs already asked about: no pause asks twice. */
  private readonly asked = new Set<string>();

  constructor(private readonly host: SayUnderlineHost) {}

  attach(): void {
    window.addEventListener(SERVER_SETTINGS_EVENT, () => void this.readSetting());
    void this.readSetting();
  }

  private async readSetting(): Promise<void> {
    const result = await requestJson<{ underlineWords?: boolean }>('/api/server/settings');
    this.on = result.ok && result.data.underlineWords === true;
    if (!this.on) this.clear();
  }

  /** The user's own input on its way to the session. */
  typed(data: string): void {
    if (data === '\r') {
      // Sent as it is: the underline was seen and not used.
      if (this.shown) this.report('ignored', this.shown.session, this.shown.word);
      this.pasted = false;
      return this.clear();
    }
    if (data.startsWith('\x1b[200~')) this.pasted = true;
    if (!this.on || this.shown) return;
    this.stopAsking();
    this.timer = setTimeout(() => void this.check(), PAUSE_MS);
  }

  /** The answer to open the panel with, when its word is still in the prompt. Takes the underline away. */
  take(prompt: PromptBox): SaySuggestion | null {
    const shown = this.shown;
    this.clear();
    return shown && shown.session === this.host.sessionId() && findWord(prompt, shown.word) ? shown.answer : null;
  }

  /** A term went in for `word`; `term` null for the person's own words. */
  used(session: string, word: string, term: string | null): void {
    this.report('used', session, word, term);
  }

  /** Another session or view took the screen. */
  leave(): void {
    this.pasted = false;
    this.clear();
  }

  private clear(): void {
    this.stopAsking();
    clearInterval(this.placing);
    this.shown = null;
    const el = document.getElementById('say-underline');
    if (el) setHtml(el, html``);
  }

  private stopAsking(): void {
    clearTimeout(this.timer);
    this.request?.abort();
    this.request = null;
  }

  private report(event: 'shown' | 'used' | 'ignored', sessionId: string, word: string, term: string | null = null): void {
    // Best effort: a lost count only means one more underline.
    void requestJson('/api/say/word', jsonPost({ sessionId, word, event, term }));
  }

  private async check(): Promise<void> {
    const session = this.host.sessionId();
    const screen = this.host.screen();
    const read = session && screen && readPrompt(screen);
    // Emptied without Enter: what is typed next is no paste.
    if (read && !read.ok && read.empty) this.pasted = false;
    if (!session || !read || !read.ok || this.pasted) return;
    const word = this.candidate(session, read.box);
    if (!word) return;
    this.asked.add(`${session} ${word.toLowerCase()}`);
    const controller = new AbortController();
    this.request = controller;
    const result = await requestJson<SaySuggestion>('/api/say/suggest', {
      ...jsonPost({ sessionId: session, sentence: read.box.text, underline: word }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (this.request !== controller) {
      // They typed on before the answer: the next pause may ask again.
      this.asked.delete(`${session} ${word.toLowerCase()}`);
      return;
    }
    this.request = null;
    if (!result.ok || !result.data.word || session !== this.host.sessionId()) return;
    this.shown = { session, word: result.data.word, answer: result.data };
    this.report('shown', session, result.data.word);
    this.place();
    this.placing = setInterval(() => this.place(), PLACE_MS);
  }

  /** The first word on the list that a term could be written after, and not asked about yet. */
  private candidate(session: string, box: PromptBox): string | null {
    for (const [word] of box.text.matchAll(MAYBE_VAGUE)) {
      if (this.asked.has(`${session} ${word.toLowerCase()}`)) continue;
      if (wordSpots(box, word).some((s) => isBracketed(box, s))) continue;
      if (canWriteAfter(box, word)) return word;
    }
    return null;
  }

  /** Over the word where it is now: output moves the prompt, typing wraps it. */
  private place(): void {
    const el = document.getElementById('say-underline');
    const { shown } = this;
    if (!el || !shown) return;
    const screen = this.host.screen();
    const grid = this.host.grid();
    const main = el.offsetParent?.getBoundingClientRect();
    const active = screen?.buffer.active;
    const scrolledUp = active?.viewportY !== undefined && active.viewportY !== active.baseY;
    const read = screen && !scrolledUp && readPrompt(screen);
    if (!read || !read.ok || !grid || !main || this.host.sessionId() !== shown.session) return setHtml(el, html``);
    const spot = findWord(read.box, shown.word);
    // Reworded, or given a bracket by hand: done with, and not ignored.
    if (!spot || isBracketed(read.box, spot)) return this.clear();
    setHtml(
      el,
      html`${this.rows(read.box, spot).map(({ y, from, to }) => {
        const left = Math.round(grid.rect.left - main.left + from * grid.colWidth);
        const top = Math.round(grid.rect.top - main.top + (y + 1) * grid.rowHeight - 3);
        return html`<i style="left:${left}px;top:${top}px;width:${Math.round((to - from) * grid.colWidth)}px"></i>`;
      })}`
    );
  }

  /** The word's stretch on each row it is on. */
  private rows(box: PromptBox, { from, to }: WordSpot): { y: number; from: number; to: number }[] {
    const rows: { y: number; from: number; to: number }[] = [];
    for (const { caret, ch } of box.glyphs.slice(from, to)) {
      const row = rows[rows.length - 1];
      if (row?.y === caret.y) row.to = caret.x + 1;
      else if (ch.trim()) rows.push({ y: caret.y, from: caret.x, to: caret.x + 1 });
    }
    return rows;
  }
}
