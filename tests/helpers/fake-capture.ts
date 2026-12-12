import { vi } from 'vitest';

/**
 * A browser that can capture its tab, for happy-dom, which has no media, no canvas and
 * loads no images (project/bug-reporter.md). The canvas keeps real pixels, one number
 * each, and "JPEG" bytes are those pixels with their size in front, so a test can read
 * from an upload what was in the picture.
 */

export interface FakeTrack {
  stopped: boolean;
  /** The browser's own Stop sharing. */
  end(): void;
}

interface Bitmap {
  width: number;
  height: number;
  pixels: Uint8Array;
}

const MAGIC = [0xff, 0xd8, 0xff];

export function encode(b: Bitmap): Uint8Array {
  const head = [...MAGIC, b.width >> 8, b.width & 255, b.height >> 8, b.height & 255];
  const out = new Uint8Array(head.length + b.pixels.length);
  out.set(head);
  out.set(b.pixels, head.length);
  return out;
}

export function decode(bytes: Uint8Array): Bitmap {
  return { width: (bytes[3] << 8) | bytes[4], height: (bytes[5] << 8) | bytes[6], pixels: bytes.slice(7) };
}

/** A picture whose every pixel is `value`. */
export const flat = (width: number, height: number, value: number): Bitmap => ({ width, height, pixels: new Uint8Array(width * height).fill(value) });

export class FakeCapture {
  readonly tracks: FakeTrack[] = [];
  /** Each call to getDisplayMedia, with its options. */
  readonly asked: unknown[] = [];
  /** What the tab shows; change it between frames. */
  screen: Bitmap = flat(160, 96, 200);
  /** Set to make the browser's prompt be refused, or fail in another way. */
  refuse: Error | null = null;
  /** Set to have a stream that never shows a frame. */
  dead = false;
  /** Called while the browser's prompt would be up. */
  onAsk: (() => void) | null = null;
  private readonly blobs = new Map<string, Blob>();
  private urls = 0;
  private restore: (() => void)[] = [];

  install(options: { capture?: boolean } = {}): void {
    const define = (target: object, key: string, descriptor: PropertyDescriptor) => {
      const before = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, { configurable: true, ...descriptor });
      this.restore.push(() => (before ? Object.defineProperty(target, key, before) : delete (target as Record<string, unknown>)[key]));
    };
    define(navigator, 'mediaDevices', { value: options.capture === false ? undefined : { getDisplayMedia: (o: unknown) => this.getDisplayMedia(o) } });
    define(globalThis.URL, 'createObjectURL', {
      value: (blob: Blob) => {
        const url = `blob:fake/${++this.urls}`;
        this.blobs.set(url, blob);
        return url;
      },
    });
    define(globalThis.URL, 'revokeObjectURL', { value: (url: string) => this.blobs.delete(url) });

    const video = globalThis.HTMLVideoElement.prototype;
    define(video, 'srcObject', { value: null, writable: true });
    define(video, 'play', { value: async () => {} });
    define(video, 'requestVideoFrameCallback', { value: (cb: () => void) => void (this.dead || queueMicrotask(cb)) });
    define(video, 'videoWidth', { get: () => this.screen.width });
    define(video, 'videoHeight', { get: () => this.screen.height });

    // An <img> loads the blob its URL names, when it decodes.
    const blobs = this.blobs;
    const img = globalThis.HTMLImageElement.prototype;
    define(img, 'src', {
      get(this: HTMLImageElement) {
        return this.getAttribute('src') ?? '';
      },
      set(this: HTMLImageElement, url: string) {
        this.setAttribute('src', url);
        const blob = blobs.get(url);
        void blob?.arrayBuffer().then((data) => {
          const bytes = new Uint8Array(data);
          if (!MAGIC.every((m, i) => bytes[i] === m)) return this.onerror?.(new Event('error') as never);
          (this as unknown as { bitmap: Bitmap }).bitmap = decode(bytes);
          this.onload?.(new Event('load') as never);
        });
      },
    });
    define(img, 'naturalWidth', { get(this: { bitmap?: Bitmap }) { return this.bitmap?.width ?? 0; } });
    define(img, 'naturalHeight', { get(this: { bitmap?: Bitmap }) { return this.bitmap?.height ?? 0; } });

    const canvas = globalThis.HTMLCanvasElement.prototype;
    const capture = this;
    define(canvas, 'getContext', { value(this: HTMLCanvasElement) { return new FakeContext(this, capture); } });
    define(canvas, 'toBlob', {
      value(this: HTMLCanvasElement & { bitmap?: Bitmap }, cb: (b: Blob | null) => void, type: string) {
        cb(this.bitmap ? new Blob([encode(this.bitmap) as BlobPart], { type }) : null);
      },
    });
  }

  uninstall(): void {
    for (const undo of this.restore.reverse()) undo();
    this.restore = [];
  }

  /** How many streams are still live: the browser would still say "sharing this tab". */
  get live(): number {
    return this.tracks.filter((t) => !t.stopped).length;
  }

  /** Blob URLs made and not revoked. */
  get heldUrls(): number {
    return this.blobs.size;
  }

  private async getDisplayMedia(options: unknown): Promise<MediaStream> {
    this.asked.push(options);
    this.onAsk?.();
    if (this.refuse) throw this.refuse;
    const listeners: (() => void)[] = [];
    const track = {
      stopped: false,
      stop: () => {
        track.stopped = true;
      },
      addEventListener: (_: string, fn: () => void) => listeners.push(fn),
      end: () => {
        track.stopped = true;
        for (const fn of listeners) fn();
      },
    };
    this.tracks.push(track);
    return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  }
}

class FakeContext {
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  constructor(
    private readonly canvas: HTMLCanvasElement & { bitmap?: Bitmap },
    private readonly capture: FakeCapture
  ) {}

  private get target(): Bitmap {
    const { width, height } = this.canvas;
    if (this.canvas.bitmap?.width !== width || this.canvas.bitmap.height !== height) this.canvas.bitmap = flat(width, height, 0);
    return this.canvas.bitmap as Bitmap;
  }

  drawImage(source: HTMLElement & { bitmap?: Bitmap }, x = 0, y = 0, w?: number, h?: number): void {
    const from = source.tagName === 'VIDEO' ? this.capture.screen : (source.bitmap as Bitmap);
    const to = this.target;
    const [dw, dh] = [w ?? from.width, h ?? from.height];
    for (let j = 0; j < dh; j++) {
      for (let i = 0; i < dw; i++) {
        const [px, py] = [x + i, y + j];
        if (px < 0 || py < 0 || px >= to.width || py >= to.height) continue;
        to.pixels[py * to.width + px] = from.pixels[Math.floor((j * from.height) / dh) * from.width + Math.floor((i * from.width) / dw)];
      }
    }
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const to = this.target;
    for (let j = Math.max(0, Math.round(y)); j < Math.min(to.height, Math.round(y + h)); j++) {
      for (let i = Math.max(0, Math.round(x)); i < Math.min(to.width, Math.round(x + w)); i++) to.pixels[j * to.width + i] = 0;
    }
  }

  strokeRect(): void {}

  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } {
    const from = this.target;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const v = from.pixels[(y + j) * from.width + x + i];
        data.set([v, v, v, 255], (j * w + i) * 4);
      }
    }
    return { data };
  }
}

export interface Upload {
  name: string;
  bytes: Uint8Array;
}

/** A server that takes uploads and reports; `fail` refuses the next report with that message. */
export function fakeServer() {
  const server = {
    uploads: [] as Upload[],
    reports: [] as { description: string; attachments: string[]; startNow: boolean; context?: { label: string; value: string }[] }[],
    fail: null as string | null,
    /** Set to hold the report's answer until `release()`. */
    hold: false,
    release: () => {},
    fetch: vi.fn(async (url: string, init?: { body?: unknown }) => {
      const answer = (status: number, data: object) => ({ ok: status < 300, status, json: async () => data });
      if (url.startsWith('/api/factory/attachments')) {
        const name = decodeURIComponent(url.split('name=')[1] ?? '');
        server.uploads.push({ name, bytes: new Uint8Array(await (init?.body as Blob).arrayBuffer()) });
        return answer(200, { id: `folder-${server.uploads.length}/${name}`, name });
      }
      if (url === '/api/factory/report') {
        if (server.hold) await new Promise<void>((r) => (server.release = r));
        if (server.fail) return answer(409, { error: server.fail });
        const body = JSON.parse(String(init?.body));
        server.reports.push(body);
        return answer(200, { unitKey: 'p|f-bug111', featureId: 'f-bug111', title: 'A title', status: body.startNow ? 'open' : 'triage' });
      }
      if (url === '/api/server/status') return answer(200, { build: { running: { sha: 'abc1234def' }, onDisk: { sha: 'abc1234def' } } });
      return answer(200, {});
    }),
  };
  return server;
}
