import type { FactoryReportContext } from '../shared/protocol.js';
import { failureMessage, jsonPost, requestJson } from './api.js';
import { copyImage } from './clipboard.js';
import { BugContext, type Where } from './bug-context.js';
import { AddAttachments, MAX_ATTACHMENTS, pastesText, refusal } from './factory-add-attachments.js';
import { chooseFrames, MAX_FRAMES, type FrameReason } from './frame-choice.js';
import { html, patchHtml, setHtml, type SafeHtml } from './html-utils.js';
import { loadImage, markedPng, paintMarks, type ImageMark } from './image-marks.js';
import { dragHasFiles, filesFromTransfer } from './pasted-file.js';
import { canCapture, captureFailure, takeScreenshot } from './screen-capture.js';
import { MAX_RECORDING_S, Recorder, releaseRecording, type Recording } from './screen-recorder.js';

/**
 * Report a bug in claude-remote from anywhere in it (project/bug-reporter.md): F2 or
 * the sidebar's bug button takes a picture of the tab, then this window opens on it. The
 * picture comes first, so the window is never in it. Record takes pictures for up to a
 * minute instead, of which the report keeps a few (frame-choice.ts). Filing runs behind a
 * toast; a report that could not be filed opens again with everything in it.
 */

/** One image of the report. */
interface Shot {
  id: number;
  label: string;
  /** As taken. With `marks`, only `paintMarks()` of it is ever uploaded. */
  file: File;
  /** A blob: URL of `file`, revoked when the report is gone. */
  url: string;
  width: number;
  height: number;
  /** A recording's frame: which of its pictures, and why it is kept. */
  frame?: { index: number; at: number; why: FrameReason | 'Picked' };
  /** A screenshot or a frame, so it shows the same screen as the others; false for an attached image. */
  captured: boolean;
  marks: ImageMark[];
  /** Something was hidden in every capture since this one was last looked at. */
  check: boolean;
}

interface Report {
  /** Screenshots and attached images as they came, then the recording's frames in its order. */
  shots: Shot[];
  /** Every picture of the last recording, to swap frames from. */
  recording: Recording | null;
  /** The marks of frames that were dropped, by picture: one put back must not come back uncovered. */
  droppedMarks: Map<number, ImageMark[]>;
  /** What dragging on the image does. */
  tool: ImageMark['kind'];
  /** Hide covers every capture, not only the one on the stage. */
  hideAll: boolean;
  /** What is hidden in every capture, so also in one taken or put back later. */
  hidden: ImageMark[];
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
/** A mark smaller than this share of the image, either way, was a click. */
const MIN_MARK = 0.005;
/** The stage's shape (styles.css, .br-stage): which side of an image fills it. */
const STAGE_RATIO = 16 / 9.6;

export class BugReporter {
  private report: Report | null = null;
  /** `asking`: the browser's capture prompt is up, so neither key nor button starts another. */
  private phase: 'idle' | 'asking' | 'recording' | 'open' = 'idle';
  private recorder: Recorder | null = null;
  private bar: HTMLElement | null = null;
  /** Every picture of the recording is shown instead of the stage. */
  private showAll = false;
  /** Set while Play steps through the frames. */
  private playing: ReturnType<typeof setTimeout> | null = null;
  /** Reports that could not be filed while another was being written: each opens when that one closes. */
  private readonly failed: Report[] = [];
  private filing = 0;
  private modal: HTMLElement | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  /** A line under the buttons: what could not be attached, a capture that failed. */
  private note = '';
  private nextId = 1;
  /** File bug was pressed with captures still to check. */
  private askedToCheck = false;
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
      if (this.filing > 0 || this.failed.length > 0 || this.phase === 'recording') e.preventDefault();
    });
  }

  /** F2, or the bug button: a new report, or the moment marked while recording. */
  async trigger(): Promise<void> {
    if (this.phase === 'recording') return this.mark();
    if (this.phase !== 'idle') return;
    this.focusBefore = document.activeElement as HTMLElement | null;
    this.note = '';
    const report: Report = {
      shots: [],
      recording: null,
      droppedMarks: new Map(),
      tool: 'highlight',
      hideAll: true,
      hidden: [],
      selected: 0,
      text: '',
      startNow: false,
      context: this.context.rows(this.host.where()),
      captureOff: null,
    };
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
      this.addShot(report, { label: n > 1 ? `Screenshot ${n}` : 'Screenshot', file: new File([blob], `screenshot-${n}.jpg`, { type: blob.type }), width, height, captured: true });
      return null;
    } catch (error) {
      return captureFailure(error);
    }
  }

  private addShot(report: Report, shot: Omit<Shot, 'id' | 'url' | 'marks' | 'check'>): void {
    // What is hidden in every capture is hidden in this one too, and may sit elsewhere in it.
    const hidden = shot.captured ? report.hidden : [];
    const own = shot.frame ? (report.droppedMarks.get(shot.frame.index) ?? []) : [];
    const added: Shot = {
      ...shot,
      id: this.nextId++,
      url: globalThis.URL.createObjectURL(shot.file),
      marks: [...own, ...hidden],
      check: hidden.length > 0,
    };
    report.shots.push(added);
    const order = (s: Shot) => s.frame?.index ?? -1;
    report.shots.sort((a, b) => order(a) - order(b));
    report.selected = report.shots.indexOf(added);
  }

  // --- Recording -------------------------------------------------------------

  private async record(): Promise<void> {
    this.note = '';
    this.hide();
    this.phase = 'asking';
    try {
      this.recorder = await Recorder.start(
        () => this.renderBar(),
        () => void this.finishRecording()
      );
    } catch (error) {
      this.note = captureFailure(error);
      return this.show();
    }
    this.phase = 'recording';
    this.context.onClick = () => this.recorder?.click();
    this.showBar();
    // The keyboard goes back to where it was (the terminal, mostly): the bug is about to be shown.
    if (this.focusBefore?.isConnected) this.focusBefore.focus();
  }

  private mark(): void {
    const { recorder, bar } = this;
    if (!recorder) return;
    recorder.mark();
    // The press shows on the bar: the picture itself is not seen until Stop.
    bar?.classList.remove('flash');
    void bar?.offsetWidth;
    bar?.classList.add('flash');
  }

  /** Stop, the minute being up, and the browser's own Stop sharing all end here, once. */
  private async finishRecording(): Promise<void> {
    const { recorder, report } = this;
    if (!recorder || !report) return;
    this.recorder = null;
    this.context.onClick = null;
    this.bar?.classList.add('hidden');
    // The window as it was before: a browser that shares a tab resizes and rescales the page.
    const before = report.context.find((c) => c.label === 'Window');
    report.context = this.context.rows(this.host.where()).map((c) => (c.label === 'Window' && before ? before : c));
    const recording = await recorder.stop();
    // A new recording takes the old one's place.
    for (const s of report.shots) if (s.frame) globalThis.URL.revokeObjectURL(s.url);
    report.shots = report.shots.filter((s) => !s.frame);
    releaseRecording(report.recording);
    report.recording = recording;
    report.droppedMarks.clear();
    const room = Math.min(MAX_FRAMES, MAX_ATTACHMENTS - report.shots.length);
    for (const { index, why } of chooseFrames(recording.frames, recording.clicks, room)) this.addFrame(report, index, why);
    report.selected = Math.max(0, report.shots.findIndex((s) => s.frame));
    if (recording.frames.length === 0) this.note = 'The recording has no pictures.';
    this.show();
  }

  private addFrame(report: Report, index: number, why: FrameReason | 'Picked'): void {
    const f = report.recording?.frames[index];
    if (!f) return;
    // The name is all an agent is told of when and why beside the picture.
    const name = `frame-${f.at.toFixed(1)}s-${why.toLowerCase()}.jpg`;
    this.addShot(report, {
      label: clock(f.at),
      file: new File([f.blob], name, { type: f.blob.type }),
      width: f.width,
      height: f.height,
      frame: { index, at: f.at, why },
      captured: true,
    });
  }

  private showBar(): void {
    if (!this.bar) {
      const bar = document.createElement('div');
      bar.id = 'br-rec';
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', 'Recording');
      // Small and at the bottom: it is in the pictures, since the tab is what is captured.
      setHtml(
        bar,
        html`<i></i><span class="br-rec-label">Recording</span><time></time><span class="br-hint br-marks"></span>
          <button type="button" class="btn-secondary" data-br-rec="mark" title="Keep this moment (F2)">Mark <kbd>F2</kbd></button>
          <button type="button" class="btn-primary" data-br-rec="stop">Stop</button>`
      );
      bar.addEventListener('click', (e) => {
        const action = (e.target as HTMLElement).closest<HTMLElement>('[data-br-rec]')?.dataset.brRec;
        if (action === 'mark') this.mark();
        else if (action === 'stop') void this.finishRecording();
      });
      document.body.appendChild(bar);
      this.bar = bar;
    }
    this.bar.className = 'br-rec';
    this.renderBar();
  }

  private renderBar(): void {
    const { bar, recorder } = this;
    if (!bar || !recorder) return;
    const time = bar.querySelector('time');
    const marks = bar.querySelector('.br-marks');
    if (time) time.textContent = `${clock(Math.floor(recorder.elapsed()))} / ${clock(MAX_RECORDING_S)}`;
    if (marks) marks.textContent = recorder.marks ? `${recorder.marks} marked` : '';
  }

  /** Keep a picture of the recording, or drop it. */
  private toggleFrame(index: number): void {
    const { report } = this;
    if (!report) return;
    this.note = '';
    const current = report.shots[report.selected];
    const at = report.shots.findIndex((s) => s.frame?.index === index);
    if (at >= 0) this.drop(report, at);
    else if (report.shots.filter((s) => s.frame).length >= MAX_FRAMES) this.note = `${MAX_FRAMES} is the most a report takes. Drop one first.`;
    else if (report.shots.length >= MAX_ATTACHMENTS) this.note = `A report takes ${MAX_ATTACHMENTS} images in all. Drop one first.`;
    else {
      const { frames, clicks } = report.recording ?? { frames: [], clicks: [] };
      const why = chooseFrames(frames, clicks).find((f) => f.index === index)?.why;
      this.addFrame(report, index, why ?? 'Picked');
    }
    if (report.shots.includes(current)) report.selected = report.shots.indexOf(current);
    this.render();
  }

  /** Steps through the kept frames at the pace they were taken, none too fast to see or too slow to wait for. */
  private play(): void {
    if (this.playing !== null) {
      this.stopPlay();
      return this.render();
    }
    const frames = this.report?.shots.filter((s) => s.frame) ?? [];
    const step = (k: number) => {
      const { report } = this;
      if (!report) return;
      const next = frames[k + 1];
      const ms = next ? Math.min(2000, Math.max(600, ((next.frame?.at ?? 0) - (frames[k].frame?.at ?? 0)) * 1000)) : 900;
      this.playing = setTimeout(() => {
        if (next) return step(k + 1);
        this.stopPlay();
        this.render();
      }, ms);
      this.select(report.shots.indexOf(frames[k]));
    };
    if (frames.length > 0) step(0);
  }

  private stopPlay(): void {
    if (this.playing !== null) clearTimeout(this.playing);
    this.playing = null;
  }

  // --- Highlight and Hide ------------------------------------------------------

  /** Drag on the image: the mark follows the pointer, and is kept where it ends. */
  private startMark(e: PointerEvent): void {
    const { report } = this;
    const shot = report?.shots[report.selected];
    const stage = (e.target as Element).closest<HTMLElement>('.br-stage');
    const image = stage?.querySelector<HTMLElement>('.br-image');
    if (!report || !shot || !stage || !image || e.button !== 0) return;
    e.preventDefault();
    if (this.playing !== null) {
      this.stopPlay();
      this.render();
    }
    const box = image.getBoundingClientRect();
    const share = (at: number, from: number, size: number) => (size > 0 ? Math.min(1, Math.max(0, (at - from) / size)) : 0);
    const point = (ev: PointerEvent) => [share(ev.clientX, box.left, box.width), share(ev.clientY, box.top, box.height)];
    const [x0, y0] = point(e);
    const mark: ImageMark = { kind: report.tool, x: x0, y: y0, w: 0, h: 0 };
    const draft = document.createElement('span');
    draft.className = `br-mark ${mark.kind}`;
    image.appendChild(draft);
    const move = (ev: PointerEvent) => {
      const [x, y] = point(ev);
      Object.assign(mark, { x: Math.min(x, x0), y: Math.min(y, y0), w: Math.abs(x - x0), h: Math.abs(y - y0) });
      draft.style.cssText = markStyle(mark);
    };
    const end = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      draft.remove();
      // A click without a drag marks nothing.
      if (ev.type === 'pointerup' && mark.w > MIN_MARK && mark.h > MIN_MARK && this.report === report && report.shots.includes(shot)) {
        this.addMark(report, shot, mark);
      }
      this.render();
    };
    // On the window: the drag may end outside the image.
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }

  private addMark(report: Report, shot: Shot, mark: ImageMark): void {
    if (mark.kind !== 'hide' || !report.hideAll || !shot.captured) {
      shot.marks.push(mark);
      return;
    }
    const everywhere = { ...mark, group: this.nextId++ };
    report.hidden.push(everywhere);
    for (const s of report.shots) {
      if (!s.captured) continue;
      s.marks.push(everywhere);
      // It may sit elsewhere in the others: each has to be looked at before filing.
      if (s !== shot) s.check = true;
    }
  }

  private undoMark(report: Report): void {
    const gone = report.shots[report.selected]?.marks.pop();
    if (gone?.group === undefined) return;
    const others = (marks: ImageMark[]) => marks.filter((m) => m.group !== gone.group);
    report.hidden = others(report.hidden);
    for (const s of report.shots) {
      s.marks = others(s.marks);
      if (report.hidden.length === 0) s.check = false;
    }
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
            <p id="br-review" class="br-review hidden" role="alert"></p>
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
    modal.addEventListener('pointerdown', (e) => this.startMark(e));
    modal.querySelector('#br-now')?.addEventListener('change', () => this.renderSide());
    const picker = modal.querySelector<HTMLInputElement>('#br-files');
    picker?.addEventListener('change', () => {
      const files = Array.from(picker.files ?? []);
      picker.value = '';
      void this.attachFiles(files);
    });
    modal.addEventListener('keydown', (e) => {
      const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      const { report } = this;
      if (!by || !report || this.showAll || e.altKey || e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest('textarea, input')) return;
      e.preventDefault();
      this.stopPlay();
      this.select(report.selected + by);
      modal.querySelector<HTMLElement>('.br-thumb.on > button')?.focus();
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
    this.stopPlay();
    this.showAll = false;
    this.askedToCheck = false;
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
    releaseRecording(report.recording);
  }

  /**
   * Copy the image on the stage, its marks painted in (what is hidden stays hidden); the
   * button says so for a moment. A render meanwhile redraws it as Copy, which is fine.
   */
  private async copyShot(button: HTMLElement): Promise<void> {
    const shot = this.report?.shots[this.report.selected];
    if (!shot) return;
    const ok = await copyImage(markedPng(shot.file, [...shot.marks]));
    if (!button.isConnected) return;
    button.textContent = ok ? 'Copied' : 'Not copied';
    setTimeout(() => {
      if (button.isConnected) button.textContent = 'Copy image';
    }, 1600);
  }

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-br]');
    const report = this.report;
    if (!el || !report) return;
    const at = Number(el.dataset.at);
    if (el.dataset.br !== 'play') this.stopPlay();
    switch (el.dataset.br) {
      case 'cancel':
        return this.cancel();
      case 'file':
        return void this.file();
      case 'copy':
        return void this.copyShot(el);
      case 'select':
        return this.select(at);
      case 'remove':
        return this.remove(at);
      case 'attach':
        return this.modal?.querySelector<HTMLInputElement>('#br-files')?.click();
      case 'shot':
        return void this.another();
      case 'record':
        return void this.record();
      case 'play':
        return this.play();
      case 'all':
        this.showAll = !this.showAll;
        this.note = '';
        return this.render();
      case 'frame':
        return this.toggleFrame(at);
      case 'tool':
        report.tool = el.dataset.value === 'hide' ? 'hide' : 'highlight';
        return this.render();
      case 'scope':
        report.hideAll = el.dataset.value === 'all';
        return this.render();
      case 'undo':
        this.undoMark(report);
        return this.render();
      case 'next-check':
        this.showAll = false;
        this.select(report.shots.findIndex((s) => s.check));
        // On a narrow window the image is above the fold, and a capture nobody saw would count as checked.
        this.modal?.querySelector('.br-stage')?.scrollIntoView?.({ block: 'nearest' });
        return;
    }
  }

  private select(at: number): void {
    if (!this.report || !this.report.shots[at]) return;
    this.report.selected = at;
    this.render();
    this.modal?.querySelector('.br-thumb.on')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  private remove(at: number): void {
    if (!this.report) return;
    this.drop(this.report, at);
    this.note = '';
    this.render();
  }

  private drop(report: Report, at: number): void {
    const [gone] = report.shots.splice(at, 1);
    if (!gone) return;
    if (gone.frame) report.droppedMarks.set(gone.frame.index, gone.marks.filter((m) => m.group === undefined));
    globalThis.URL.revokeObjectURL(gone.url);
    if (at < report.selected) report.selected--;
    report.selected = Math.max(0, Math.min(report.selected, report.shots.length - 1));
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
      try {
        const { naturalWidth: width, naturalHeight: height } = await loadImage(file);
        this.addShot(report, { label: 'Attached', file, width, height, captured: false });
      } catch {
        refused.push(`${file.name || 'that file'} could not be read as an image`);
      }
    }
    if (this.report !== report) return;
    this.showAll = false;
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
    if (report.shots.some((s) => s.check)) {
      this.askedToCheck = true;
      this.showAll = false;
      return this.render();
    }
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
      // Painted before anything is sent: one image that can't be painted stops the whole report.
      const files = await Promise.all(report.shots.map((s) => (s.marks.length ? paintMarks(s.file, s.marks) : s.file)));
      const refused = images.add(files);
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
    if (this.showAll && report.recording) return patchHtml(left, this.allPictures(report, report.recording));
    const shot = report.shots[report.selected];
    // On the stage is looked at.
    if (shot) shot.check = false;
    this.renderReview(report);
    const full = report.shots.length >= MAX_ATTACHMENTS ? 'disabled' : '';
    // Recording again frees the old frames' places.
    const fullForFrames = report.shots.filter((s) => !s.frame).length >= MAX_ATTACHMENTS ? 'disabled' : '';
    const tools = html`<div class="br-tools">
        ${shot &&
        html`${segment('tool', 'Mark the image', report.tool, [
            ['highlight', 'Highlight', 'Outline the problem'],
            ['hide', 'Hide', 'Cover something private'],
          ])}<button type="button" class="btn-secondary" data-br="undo" ${shot.marks.length ? '' : 'disabled'}>Undo</button>
          <button type="button" class="btn-secondary" data-br="copy" title="Copy this image, as marked, to the clipboard">Copy image</button>`}
        <span class="fb-grow"></span>
        ${!report.captureOff &&
        html`<button type="button" class="btn-secondary" data-br="shot" ${full}>Screenshot</button>
          <button type="button" class="btn-secondary" data-br="record" ${fullForFrames}>${report.recording ? 'Record again' : 'Record'}</button>`}
        <button type="button" class="btn-secondary" data-br="attach" ${full}>Attach image</button>
      </div>`;
    const stage = shot
      ? html`<div class="br-stage"><div class="br-image" style="aspect-ratio: ${shot.width} / ${shot.height}; ${shot.width / shot.height > STAGE_RATIO ? 'width' : 'height'}: 100%"><img src="${shot.url}" alt="${shot.label}" draggable="false">${shot.marks.map(
          (m) => html`<span class="br-mark ${m.kind}" style="${markStyle(m)}"></span>`
        )}</div></div>`
      : html`<div class="br-none"><p>${report.captureOff ?? 'No image yet. You can also paste or drop one.'}</p></div>`;
    const strip =
      report.shots.length > 0 &&
      html`<div class="br-strip">${report.shots.map(
        (s, i) => html`<div class="br-thumb${i === report.selected ? ' on' : ''}${s.check ? ' check' : ''}" data-shot="${s.id}">
          <button type="button" data-br="select" data-at="${i}" aria-label="${s.label}${s.marks.length ? ', marked' : ''}${s.check ? ', to check' : ''}" aria-pressed="${String(i === report.selected)}"><img src="${s.url}" alt="">${s.marks.length > 0 && html`<i></i>`}${s.check ? 'Check' : s.frame ? `${s.label} ${s.frame.why}` : s.label}</button>
          <button type="button" class="br-del" data-br="remove" data-at="${i}" aria-label="Remove ${s.label}">×</button>
        </div>`
      )}</div>`;
    patchHtml(left, html`${tools}${stage}${this.stageBar(report, shot)}${this.note && html`<p class="br-err" role="alert">${this.note}</p>`}${strip}`);
  }

  /** Under the stage: Play and where in the recording it is, and what Hide covers. */
  private stageBar(report: Report, shot: Shot | undefined): SafeHtml | false {
    const { recording } = report;
    const scope = report.tool === 'hide' && shot?.captured && report.shots.filter((s) => s.captured).length > 1;
    if (!recording && !scope) return false;
    const frames = report.shots.filter((s) => s.frame);
    const at = shot ? frames.indexOf(shot) : -1;
    return html`<div class="br-bar">
      ${recording &&
      html`${frames.length > 1 && html`<button type="button" class="btn-secondary" data-br="play">${this.playing !== null ? 'Pause' : 'Play'}</button>`}
        <span class="br-hint">${at >= 0 ? `${frames[at].label}, frame ${at + 1} of ${frames.length}` : `${frames.length} frame${frames.length === 1 ? '' : 's'} kept`}</span>
        <button type="button" class="btn-secondary" data-br="all">Show all ${recording.frames.length}</button>`}
      <span class="fb-grow"></span>
      ${scope &&
      html`<span class="br-hint">Hide on</span>${segment('scope', 'Where Hide applies', report.hideAll ? 'all' : 'one', [
        ['all', 'All captures', 'Cover the same area in every screenshot and frame'],
        ['one', 'This one', 'Cover it here only'],
      ])}`}
    </div>`;
  }

  /** Why File bug did not file: captures that were covered and not looked at since. */
  private renderReview(report: Report): void {
    const el = this.modal?.querySelector('#br-review');
    if (!el) return;
    const n = report.shots.filter((s) => s.check).length;
    if (n === 0) this.askedToCheck = false;
    el.classList.toggle('hidden', !this.askedToCheck);
    if (!this.askedToCheck) return;
    patchHtml(
      el,
      html`You hid something in every capture. Check the ${n === 1 ? 'one' : n} you haven’t looked at: it may have moved. <button type="button" class="fb-link" data-br="next-check">Show next</button>`
    );
  }

  private allPictures(report: Report, recording: Recording): SafeHtml {
    const kept = new Map(report.shots.flatMap((s) => (s.frame ? [[s.frame.index, s.frame.why] as const] : [])));
    const { frames } = recording;
    return html`<div class="br-all-head"><b>Every picture taken</b>
        <span class="br-hint" role="status">${this.note || `${kept.size} of ${frames.length} kept. Click one to keep or drop it.`}</span>
        <span class="fb-grow"></span><button type="button" class="btn-primary" data-br="all">Done</button></div>
      <div class="br-all">${frames.map(
        (f, i) => html`<button type="button" class="${kept.has(i) ? 'on' : ''}" data-br="frame" data-at="${i}" aria-pressed="${String(kept.has(i))}"><img src="${f.small}" alt="" loading="lazy"><span>${clock(f.at)} ${kept.get(i) ?? ''}</span></button>`
      )}</div>`;
  }
}

/** A choice of two, as the board's own segments look. */
function segment(action: string, label: string, value: string, options: [value: string, text: string, title: string][]): SafeHtml {
  return html`<div class="fb-seg" role="group" aria-label="${label}">${options.map(
    ([v, text, title]) => html`<button type="button" data-br="${action}" data-value="${v}" aria-pressed="${String(v === value)}" title="${title}">${text}</button>`
  )}</div>`;
}

function markStyle(m: ImageMark): string {
  const percent = (share: number) => `${(share * 100).toFixed(3)}%`;
  return `left: ${percent(m.x)}; top: ${percent(m.y)}; width: ${percent(m.w)}; height: ${percent(m.h)}`;
}

/** "0:04.5": a recording's pictures are half a second apart. */
function clock(at: number): string {
  const half = Math.round(at * 2) / 2;
  const s = Math.floor(half);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}${half > s ? '.5' : ''}`;
}

const DISMISS = html`<button type="button" class="fo-toast-x" data-br-dismiss aria-label="Dismiss">×</button>`;
