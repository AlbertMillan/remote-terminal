import type { FactoryReportContext } from '../shared/protocol.js';
import { failureMessage, jsonPost, requestJson } from './api.js';
import { BugContext, type Where } from './bug-context.js';
import { AddAttachments, MAX_ATTACHMENTS, pastesText, refusal } from './factory-add-attachments.js';
import { html, patchHtml, setHtml, type SafeHtml } from './html-utils.js';
import { dragHasFiles, filesFromTransfer } from './pasted-file.js';
import { canCapture, captureFailure, takeScreenshot } from './screen-capture.js';

/**
 * Report a bug in claude-remote from anywhere in it (project/bug-reporter.md): Alt+R or
 * the sidebar's bug button takes a picture of the tab, then this window opens on it. The
 * picture comes first, so the window is never in it. Filing runs behind a toast; a report
 * that could not be filed opens again with everything in it.
 */

/** One image of the report. */
interface Shot {
  id: number;
  label: string;
  file: File;
  /** A blob: URL of `file`, revoked when the report is gone. */
  url: string;
  width: number;
  height: number;
}

interface Report {
  shots: Shot[];
  /** The shot on the stage; an index into `shots`. */
  selected: number;
  text: string;
  startNow: boolean;
  /** Collected as the key was pressed: the window and the prompt are not where the bug was. */
  context: FactoryReportContext[];
  /** Why this window can't capture: Screenshot and Record are then left out. Null when it can. */
  captureOff: string | null;
}

interface FiledReport {
  unitKey: string;
  title: string;
  status: 'triage' | 'open';
}

export interface BugReporterHost {
  /** Open a filed report's item on the board. */
  openItem(unitKey: string, inTriage: boolean): void;
  /** What is on screen. */
  where(): Where;
}

const BY_HAND = 'Take a screenshot yourself, then attach, paste or drop it.';
/** How long "Filed to Triage" stays; a failure stays until it is dismissed. */
const FILED_TOAST_MS = 20_000;

export class BugReporter {
  private report: Report | null = null;
  /** `asking`: the browser's capture prompt is up, so neither key nor button starts another. */
  private phase: 'idle' | 'asking' | 'open' = 'idle';
  /** Reports that could not be filed while another was being written: each opens when that one closes. */
  private readonly failed: Report[] = [];
  private filing = 0;
  private modal: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** A line under the buttons: what could not be attached, a capture that failed. */
  private note = '';
  private nextId = 1;
  private focusBefore: HTMLElement | null = null;
  private readonly context = new BugContext();

  constructor(private readonly host: BugReporterHost) {
    // Here, not in attach(): an error while the app starts is worth reporting too.
    this.context.start();
  }

  attach(): void {
    document.getElementById('bug-btn')?.addEventListener('click', () => void this.trigger());
    // Escape closes this window only. In the capture phase on the window: every other
    // Escape handler (the modals', the board's drawer) listens further in, and would close
    // what the report is about along with it.
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape' || this.phase !== 'open') return;
        e.preventDefault();
        e.stopPropagation();
        this.cancel();
      },
      { capture: true }
    );
    window.addEventListener('beforeunload', (e) => {
      if (this.filing > 0 || this.failed.length > 0) e.preventDefault();
    });
  }

  /** Alt+R, or the bug button. */
  async trigger(): Promise<void> {
    if (this.phase !== 'idle') return;
    this.focusBefore = document.activeElement as HTMLElement | null;
    this.note = '';
    const report: Report = { shots: [], selected: 0, text: '', startNow: false, context: this.context.rows(this.host.where()), captureOff: null };
    this.report = report;
    if (!canCapture()) {
      report.captureOff = window.isSecureContext
        ? `This browser can’t capture the page here. ${BY_HAND}`
        : `Capturing needs HTTPS or localhost, which this page isn’t on. ${BY_HAND}`;
      return this.show();
    }
    const failure = await this.shoot();
    if (failure) report.captureOff = `${failure} ${BY_HAND}`;
    this.show();
  }

  /** Takes a picture into the report; answers why it could not. The window must not be on screen. */
  private async shoot(): Promise<string | null> {
    const report = this.report;
    if (!report) return null;
    this.phase = 'asking';
    try {
      const { blob, width, height } = await takeScreenshot();
      const n = report.shots.filter((s) => s.label.startsWith('Screenshot')).length + 1;
      this.addShot(report, { label: n > 1 ? `Screenshot ${n}` : 'Screenshot', file: new File([blob], `screenshot-${n}.jpg`, { type: blob.type }), width, height });
      return null;
    } catch (error) {
      return captureFailure(error);
    }
  }

  private addShot(report: Report, shot: Omit<Shot, 'id' | 'url'>): void {
    report.shots.push({ ...shot, id: this.nextId++, url: globalThis.URL.createObjectURL(shot.file) });
    report.selected = report.shots.length - 1;
  }

  // --- The window ----------------------------------------------------------

  private build(): HTMLElement {
    if (this.modal) return this.modal;
    const modal = document.createElement('div');
    modal.id = 'bug-modal';
    modal.className = 'modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'br-title');
    setHtml(
      modal,
      html`<div class="modal-content br-modal">
        <h3 id="br-title">Report a bug</h3>
        <div class="br-grid">
          <div id="br-left" class="br-left"></div>
          <div class="br-side">
            <div>
              <label class="br-label" for="br-text">What went wrong?</label>
              <textarea id="br-text" class="fb-textarea" placeholder="What you did, what you expected, what happened"></textarea>
              <p id="br-err" class="br-err hidden" role="alert">Describe the bug in a sentence first.</p>
            </div>
            <details class="br-ctx"><summary>Sent with it: view, window, build, errors</summary><dl id="br-ctx"></dl></details>
            <label class="fb-check"><input type="checkbox" id="br-now"> <span>Start now <span class="fb-path">(skip triage)</span></span></label>
            <p class="br-hint" id="br-dest"></p>
            <div class="modal-actions">
              <button type="button" class="btn-secondary" data-br="cancel">Cancel</button>
              <button type="button" class="btn-primary" data-br="file">File bug</button>
            </div>
          </div>
        </div>
        <input type="file" id="br-files" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
      </div>`
    );
    document.body.appendChild(modal);
    this.modal = modal;

    modal.addEventListener('click', (e) => this.onClick(e));
    modal.querySelector('#br-now')?.addEventListener('change', () => this.renderSide());
    const picker = modal.querySelector<HTMLInputElement>('#br-files');
    picker?.addEventListener('change', () => {
      const files = Array.from(picker.files ?? []);
      picker.value = '';
      void this.attachFiles(files);
    });
    modal.addEventListener('paste', (e) => {
      // Text wins: Office copies a bitmap of the text beside it (pastesText).
      if (pastesText(e.clipboardData)) return;
      const files = filesFromTransfer(e.clipboardData);
      if (files.length === 0) return;
      e.preventDefault();
      void this.attachFiles(files);
    });
    // The window covers the page, so no drop falls through to the browser, which would open the image.
    modal.addEventListener('dragover', (e) => {
      if (dragHasFiles(e.dataTransfer)) e.preventDefault();
    });
    modal.addEventListener('drop', (e) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      void this.attachFiles(filesFromTransfer(e.dataTransfer));
    });
    return modal;
  }

  /** Show the window on the current report, its fields as the report has them. */
  private show(): void {
    const report = this.report;
    if (!report) return;
    const modal = this.build();
    this.phase = 'open';
    this.textarea().value = report.text;
    this.startNow().checked = report.startNow;
    modal.querySelector('#br-err')?.classList.add('hidden');
    const context = modal.querySelector('#br-ctx');
    if (context) setHtml(context, html`${report.context.map((c) => html`<dt>${c.label}</dt><dd>${c.value}</dd>`)}`);
    this.render();
    this.renderSide();
    modal.classList.remove('hidden');
    this.textarea().focus();
  }

  /** Off the screen, its fields kept in the report: for a capture, or to file. */
  private hide(): void {
    this.readFields();
    this.modal?.classList.add('hidden');
  }

  private readFields(): void {
    if (!this.report || !this.modal) return;
    this.report.text = this.textarea().value;
    this.report.startNow = this.startNow().checked;
  }

  private textarea(): HTMLTextAreaElement {
    return this.modal?.querySelector('#br-text') as HTMLTextAreaElement;
  }

  private startNow(): HTMLInputElement {
    return this.modal?.querySelector('#br-now') as HTMLInputElement;
  }

  private cancel(): void {
    const report = this.report;
    this.hide();
    if (report) this.release(report);
    this.done();
  }

  /** The window is free: the focus goes back, and a report that failed meanwhile opens. */
  private done(): void {
    this.report = null;
    this.phase = 'idle';
    this.note = '';
    const back = this.focusBefore;
    this.focusBefore = null;
    const next = this.failed.shift();
    if (next) {
      this.report = next;
      return this.show();
    }
    if (back?.isConnected) back.focus();
  }

  private release(report: Report): void {
    for (const s of report.shots) globalThis.URL.revokeObjectURL(s.url);
  }

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-br]');
    const report = this.report;
    if (!el || !report) return;
    const at = Number(el.dataset.at);
    switch (el.dataset.br) {
      case 'cancel':
        return this.cancel();
      case 'file':
        return void this.file();
      case 'select':
        return this.select(at);
      case 'remove':
        return this.remove(at);
      case 'attach':
        return this.modal?.querySelector<HTMLInputElement>('#br-files')?.click();
      case 'shot':
        return void this.another();
    }
  }

  private select(at: number): void {
    if (!this.report || !this.report.shots[at]) return;
    this.report.selected = at;
    this.render();
  }

  private remove(at: number): void {
    const report = this.report;
    const [gone] = report?.shots.splice(at, 1) ?? [];
    if (!report || !gone) return;
    globalThis.URL.revokeObjectURL(gone.url);
    if (at < report.selected) report.selected--;
    report.selected = Math.max(0, Math.min(report.selected, report.shots.length - 1));
    this.note = '';
    this.render();
  }

  /** The window's Screenshot: it steps aside for the picture and comes back. */
  private async another(): Promise<void> {
    this.note = '';
    this.hide();
    const failure = await this.shoot();
    if (failure) this.note = failure;
    this.show();
  }

  private async attachFiles(files: File[]): Promise<void> {
    const report = this.report;
    if (!report || files.length === 0) return;
    const refused: string[] = [];
    for (const file of files) {
      const why = refusal(file) ?? (report.shots.length >= MAX_ATTACHMENTS ? `at most ${MAX_ATTACHMENTS} images` : null);
      if (why) {
        refused.push(why);
        continue;
      }
      const size = await imageSize(file);
      if (!size) refused.push(`${file.name || 'that file'} could not be read as an image`);
      else this.addShot(report, { label: 'Attached', file, ...size });
    }
    if (this.report !== report) return;
    this.note = refused.length ? `Not attached: ${[...new Set(refused)].join('; ')}` : '';
    this.render();
  }

  // --- Filing ----------------------------------------------------------------

  private async file(): Promise<void> {
    const report = this.report;
    if (!report) return;
    this.readFields();
    const missing = !report.text.trim();
    this.modal?.querySelector('#br-err')?.classList.toggle('hidden', !missing);
    if (missing) return this.textarea().focus();
    // Counted before the window is free: done() may open the next report.
    this.filing++;
    this.hide();
    this.done();
    this.toast(html`<span>Filing the bug…</span>`);
    try {
      const filed = await this.send(report);
      this.release(report);
      const text = filed.status === 'triage' ? 'Filed to Triage' : 'Started';
      this.toast(
        html`<span><b>${text}</b> · ${filed.title}</span>
          <button type="button" class="btn-primary fo-toast-btn" data-br-open="${filed.unitKey}" data-br-triage="${String(filed.status === 'triage')}">Open</button>${DISMISS}`,
        FILED_TOAST_MS
      );
    } catch (error) {
      this.toast(html`<span><b class="br-bad">Not filed</b> · ${error instanceof Error ? error.message : 'something went wrong'}</span>${DISMISS}`);
      if (this.phase === 'idle') {
        this.report = report;
        this.show();
      } else this.failed.push(report);
    } finally {
      this.filing--;
    }
  }

  /** Uploads the images, then files. Throws with the reason; nothing of the report is changed. */
  private async send(report: Report): Promise<FiledReport> {
    const images = new AddAttachments();
    try {
      const refused = images.add(report.shots.map((s) => s.file));
      if (refused.length) throw new Error(refused.join('; '));
      const attachments = await images.upload();
      const res = await requestJson<FiledReport>(
        '/api/factory/report',
        jsonPost({ description: report.text, context: report.context, attachments, startNow: report.startNow })
      );
      if (!res.ok) throw new Error(failureMessage(res, 'the server did not take it'));
      return res.data;
    } finally {
      images.clear();
    }
  }

  /** Its own toast, not the Factory overlay's: a unit that needs you must not replace "Filed". */
  private toast(markup: SafeHtml, ms?: number): void {
    if (!this.toastEl) {
      const el = document.createElement('div');
      el.id = 'br-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.addEventListener('click', (e) => {
        const open = (e.target as HTMLElement).closest<HTMLElement>('[data-br-open]');
        if (!open && !(e.target as HTMLElement).closest('[data-br-dismiss]')) return;
        el.classList.add('hidden');
        if (open) this.host.openItem(open.dataset.brOpen ?? '', open.dataset.brTriage === 'true');
      });
      (document.getElementById('main-content') ?? document.body).appendChild(el);
      this.toastEl = el;
    }
    const el = this.toastEl;
    el.className = 'factory-toast br-toast';
    setHtml(el, markup);
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    this.toastTimer = ms === undefined ? null : setTimeout(() => el.classList.add('hidden'), ms);
  }

  // --- Rendering -------------------------------------------------------------

  private renderSide(): void {
    const dest = this.modal?.querySelector('#br-dest');
    if (!dest) return;
    dest.textContent = this.startNow().checked
      ? 'Goes to claude-remote and starts as soon as an agent is free.'
      : 'Goes to claude-remote’s Triage. Nothing runs until you accept it.';
  }

  private render(): void {
    const left = this.modal?.querySelector('#br-left');
    const report = this.report;
    if (!left || !report) return;
    const shot = report.shots[report.selected];
    const full = report.shots.length >= MAX_ATTACHMENTS ? 'disabled' : '';
    const tools = html`<div class="br-tools">
        <span class="fb-grow"></span>
        ${!report.captureOff && html`<button type="button" class="btn-secondary" data-br="shot" ${full}>Screenshot</button>`}
        <button type="button" class="btn-secondary" data-br="attach" ${full}>Attach image</button>
      </div>`;
    const stage = shot
      ? html`<div class="br-stage"><img src="${shot.url}" alt="${shot.label}"></div>`
      : html`<div class="br-none"><p>${report.captureOff ?? 'No image yet. You can also paste or drop one.'}</p></div>`;
    const strip =
      report.shots.length > 0 &&
      html`<div class="br-strip">${report.shots.map(
        (s, i) => html`<div class="br-thumb${i === report.selected ? ' on' : ''}" data-shot="${s.id}">
          <button type="button" data-br="select" data-at="${i}" aria-label="${s.label}" aria-pressed="${String(i === report.selected)}"><img src="${s.url}" alt="">${s.label}</button>
          <button type="button" class="br-del" data-br="remove" data-at="${i}" aria-label="Remove ${s.label}">×</button>
        </div>`
      )}</div>`;
    patchHtml(left, html`${tools}${stage}${this.note && html`<p class="br-err" role="alert">${this.note}</p>`}${strip}`);
  }
}

const DISMISS = html`<button type="button" class="fo-toast-x" data-br-dismiss aria-label="Dismiss">×</button>`;

/** An image's size as the browser shows it; null when it can't be read. */
function imageSize(file: Blob): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const url = globalThis.URL.createObjectURL(file);
    const img = document.createElement('img');
    const end = (size: { width: number; height: number } | null) => {
      globalThis.URL.revokeObjectURL(url);
      resolve(size);
    };
    img.onload = () => end(img.naturalWidth > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => end(null);
    img.src = url;
  });
}
