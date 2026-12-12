/**
 * Pictures of this tab for a bug report (project/bug-reporter.md), taken from a
 * `getDisplayMedia` stream. The browser asks every time, and has the API only in a secure
 * context (localhost or HTTPS) on a computer: over plain HTTP from another device, and on
 * phones, `canCapture()` is false and the reporter takes attached images instead.
 *
 * Whoever opens a stream stops it, on every way out: one live track keeps the browser's
 * "sharing this tab" up.
 */

export interface Picture {
  blob: Blob;
  width: number;
  height: number;
}

/** How long a stream may take to show its first frame. */
const FIRST_FRAME_MS = 5000;

export function canCapture(): boolean {
  return typeof navigator.mediaDevices?.getDisplayMedia === 'function';
}

/** Why a capture failed, in one line; a refusal of the browser's prompt is the usual one. */
export function captureFailure(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'NotAllowedError') return 'The capture was not allowed.';
  return `The capture failed${error instanceof Error && error.message ? `: ${error.message.replace(/\.$/, '')}` : ''}.`;
}

/** A live capture of the tab. Always `stop()` it. */
export class ScreenStream {
  private readonly video: HTMLVideoElement;
  private stopped = false;
  /** The browser's own Stop sharing (or the captured surface going away) ended it. */
  onEnded: (() => void) | null = null;

  private constructor(private readonly stream: MediaStream) {
    this.video = document.createElement('video');
    this.video.muted = true;
    this.video.playsInline = true;
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (!this.stopped) this.onEnded?.();
      });
    }
  }

  /** Asks the browser; rejects when the user refuses. Call it straight from a click or key press. */
  static async open(): Promise<ScreenStream> {
    const options = {
      video: { displaySurface: 'browser' },
      audio: false,
      // Chromium: offer this tab first instead of a list that leaves it out.
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
    };
    const screen = new ScreenStream(await navigator.mediaDevices.getDisplayMedia(options));
    try {
      await screen.firstFrame();
    } catch (error) {
      screen.stop();
      throw error;
    }
    return screen;
  }

  private async firstFrame(): Promise<void> {
    this.video.srcObject = this.stream;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('no picture arrived')), FIRST_FRAME_MS);
    });
    const shown = new Promise<void>((resolve) => {
      if (typeof this.video.requestVideoFrameCallback === 'function') this.video.requestVideoFrameCallback(() => resolve());
      else this.video.addEventListener('loadeddata', () => resolve(), { once: true });
    });
    try {
      await Promise.race([Promise.all([this.video.play(), shown]), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the stream shows now, drawn at its own size, or scaled down to `maxWidth`; on `canvas` when given. */
  draw(maxWidth = Infinity, canvas = document.createElement('canvas')): HTMLCanvasElement {
    const { videoWidth, videoHeight } = this.video;
    if (!videoWidth || !videoHeight) throw new Error('the capture has no picture');
    const scale = Math.min(1, maxWidth / videoWidth);
    canvas.width = Math.round(videoWidth * scale);
    canvas.height = Math.round(videoHeight * scale);
    const g = canvas.getContext('2d');
    if (!g) throw new Error('the browser gave no canvas');
    g.imageSmoothingQuality = 'high';
    g.drawImage(this.video, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  stop(): void {
    this.stopped = true;
    for (const track of this.stream.getTracks()) track.stop();
    this.video.srcObject = null;
  }
}

export function canvasJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('the picture could not be saved'))), 'image/jpeg', quality);
  });
}

/** One picture of the tab as it is once the browser's prompt is answered. */
export async function takeScreenshot(): Promise<Picture> {
  const screen = await ScreenStream.open();
  try {
    const canvas = screen.draw();
    return { blob: await canvasJpeg(canvas, 0.9), width: canvas.width, height: canvas.height };
  } finally {
    screen.stop();
  }
}
