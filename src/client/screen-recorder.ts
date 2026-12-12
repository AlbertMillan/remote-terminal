import { backgrounds, changeScore, COPY_WIDTH, type FrameRecord } from './frame-choice.js';
import { canvasJpeg, ScreenStream, type Picture } from './screen-capture.js';

/**
 * A recording for a bug report: a picture of the tab twice a second for at most a minute,
 * each kept in memory as a JPEG with how much changed since the one before (frame-choice.ts
 * picks from them). Nothing leaves the browser until the report is filed.
 */

const EVERY_MS = 500;
export const MAX_RECORDING_S = 60;
/** Text stays readable at this width, and 120 pictures stay within tens of MB. */
const MAX_WIDTH = 1920;
const SMALL_WIDTH = 260;

/** One picture of a recording. */
export interface RecordedFrame extends FrameRecord, Picture {
  /** A blob: URL of a small copy, for the grid of every picture. */
  small: string;
}

export interface Recording {
  frames: RecordedFrame[];
  /** When something was clicked, in seconds. */
  clicks: number[];
}

export function releaseRecording(recording: Recording | null): void {
  for (const f of recording?.frames ?? []) globalThis.URL.revokeObjectURL(f.small);
}

export class Recorder {
  private readonly started = performance.now();
  /** In the order taken; null where a picture could not be saved. */
  private readonly taken: Promise<RecordedFrame | null>[] = [];
  private readonly clicks: number[] = [];
  private readonly copy = document.createElement('canvas');
  private before: number[] | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  marks = 0;

  /** `onEnd`: the minute is up, or the browser stopped sharing. The caller then calls `stop()`. */
  private constructor(
    private readonly screen: ScreenStream,
    private readonly onTick: () => void,
    private readonly onEnd: () => void
  ) {
    screen.onEnded = onEnd;
    this.take(false);
    this.timer = setInterval(() => {
      const took = this.tryTake(false);
      this.onTick();
      if (!took || this.elapsed() >= MAX_RECORDING_S) this.onEnd();
    }, EVERY_MS);
  }

  /** Asks the browser; rejects when the user refuses. Call it straight from a click or key press. */
  static async start(onTick: () => void, onEnd: () => void): Promise<Recorder> {
    const screen = await ScreenStream.open();
    try {
      return new Recorder(screen, onTick, onEnd);
    } catch (error) {
      screen.stop();
      throw error;
    }
  }

  elapsed(): number {
    return Math.min(MAX_RECORDING_S, (performance.now() - this.started) / 1000);
  }

  /** Keep this moment: its picture is taken now, not at the next half second. */
  mark(): void {
    if (this.tryTake(true)) this.marks++;
    this.onTick();
  }

  click(): void {
    this.clicks.push(this.elapsed());
  }

  /** Ends the capture, then answers with every picture taken. */
  async stop(): Promise<Recording> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.tryTake(false);
    this.screen.onEnded = null;
    this.screen.stop();
    const frames = (await Promise.all(this.taken)).filter((f): f is RecordedFrame => f !== null);
    return { frames, clicks: this.clicks };
  }

  /** False when the capture has no picture any more: the browser stopped sharing. */
  private tryTake(marked: boolean): boolean {
    try {
      this.take(marked);
      return true;
    } catch {
      return false;
    }
  }

  private take(marked: boolean): void {
    const at = this.elapsed();
    const full = this.screen.draw(MAX_WIDTH);
    const change = this.change();
    const small = document.createElement('canvas');
    small.width = Math.min(SMALL_WIDTH, full.width);
    small.height = Math.round((small.width * full.height) / full.width);
    small.getContext('2d')?.drawImage(full, 0, 0, small.width, small.height);
    this.taken.push(
      Promise.all([canvasJpeg(full, 0.8), canvasJpeg(small, 0.7)]).then(
        ([blob, smallBlob]) => ({ at, change, marked, blob, width: full.width, height: full.height, small: globalThis.URL.createObjectURL(smallBlob) }),
        () => null
      )
    );
  }

  /** How much of the screen is another view since the last picture. */
  private change(): number {
    const source = this.screen.draw(COPY_WIDTH, this.copy);
    const g = source.getContext('2d');
    if (!g) return 0;
    const now = backgrounds(g.getImageData(0, 0, source.width, source.height).data, source.width, source.height);
    const score = this.before ? changeScore(this.before, now) : 0;
    this.before = now;
    return score;
  }
}
