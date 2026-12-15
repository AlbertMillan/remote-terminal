import { canvasJpeg } from './screen-capture.js';

/**
 * Highlight and Hide on a bug report's images (project/bug-reporter.md). Both are painted
 * into the pixels before the upload: what is hidden never leaves the browser, and there is
 * no original beside the marked image for anyone to open.
 */

export interface ImageMark {
  kind: 'highlight' | 'hide';
  /** As shares of the image, 0 to 1, so one mark fits captures of any size. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** A Hide on every capture: the same number on each copy of it. */
  group?: number;
}

const HIGHLIGHT = '#f7768e';

/** An image as the browser decodes it; rejects when it can't. */
export function loadImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = globalThis.URL.createObjectURL(file);
    const img = document.createElement('img');
    img.onload = () => {
      globalThis.URL.revokeObjectURL(url);
      if (img.naturalWidth > 0) resolve(img);
      else reject(new Error('the image has no size'));
    };
    img.onerror = () => {
      globalThis.URL.revokeObjectURL(url);
      reject(new Error('the image could not be read'));
    };
    img.src = url;
  });
}

/** `file` drawn on a canvas of its own size, its marks painted over it. */
async function paintCanvas(file: Blob, marks: ImageMark[]): Promise<HTMLCanvasElement> {
  const img = await loadImage(file);
  const canvas = document.createElement('canvas');
  const [width, height] = [img.naturalWidth, img.naturalHeight];
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext('2d');
  if (!g) throw new Error('the browser gave no canvas');
  // JPEG has no transparency: an attached PNG's would turn black, and dark text on it with it.
  g.fillStyle = '#fff';
  g.fillRect(0, 0, width, height);
  g.drawImage(img, 0, 0, width, height);
  for (const m of marks) {
    // Outwards to whole pixels: a half-covered edge would let what is under it show through.
    const [x0, y0] = [Math.floor(m.x * width), Math.floor(m.y * height)];
    const [x1, y1] = [Math.ceil((m.x + m.w) * width), Math.ceil((m.y + m.h) * height)];
    if (m.kind === 'hide') {
      g.fillStyle = '#000';
      g.fillRect(x0, y0, x1 - x0, y1 - y0);
    } else {
      g.strokeStyle = HIGHLIGHT;
      g.lineWidth = Math.max(3, Math.round(width / 300));
      g.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }
  }
  return canvas;
}

/**
 * `file` with its marks painted in, as a new JPEG. Rejects rather than ever answering with
 * the image as it was: the caller uploads whatever this returns.
 */
export async function paintMarks(file: File, marks: ImageMark[]): Promise<File> {
  const blob = await canvasJpeg(await paintCanvas(file, marks), 0.85);
  return new File([blob], `${file.name.replace(/\.[^.]*$/, '') || 'image'}.jpg`, { type: blob.type });
}

/**
 * `file` with its marks painted in, as a PNG: the one image type every browser's clipboard
 * takes. Painted even with no marks, since a JPEG is refused there. Rejects rather than
 * answering with the image unmarked: what is hidden must not reach the clipboard either.
 */
export async function markedPng(file: Blob, marks: ImageMark[]): Promise<Blob> {
  const canvas = await paintCanvas(file, marks);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('the picture could not be saved'))), 'image/png');
  });
}
