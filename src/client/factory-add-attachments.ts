import { html, type SafeHtml } from './html-utils.js';
import { failureMessage, requestJson } from './api.js';
import { MAX_UPLOAD_BYTES } from './pasted-file.js';

/**
 * Images attached to Add work (project/factory-add-attachments.md). They stay
 * in the browser until Add work is pressed: then each is uploaded
 * (`POST /api/factory/attachments`, factory/attachments.ts) and the add names
 * the returned ids, so removing one before filing never leaves a file behind.
 * Images only: the agents read them with Read, which can't view video.
 */

/** The server's MAX_ATTACHMENTS (factory/attachments.ts). */
export const MAX_ATTACHMENTS = 10;

export interface PendingImage {
  file: File;
  /** A blob: URL for the thumbnail; revoked when the image is removed. */
  preview: string;
  /** The server's id once uploaded: a retried Add names it again instead of saving another copy. */
  id?: string;
}

/**
 * Whether a paste carries text to type. Office apps (and some pages) put a
 * bitmap of the copied cells or paragraph on the clipboard beside the text;
 * taking that as an attachment would swallow the text the user meant to paste.
 */
export function pastesText(data: DataTransfer | null): boolean {
  return Array.from(data?.types ?? []).includes('text/plain');
}

/** Why `file` can't be attached, or null when it can. */
export function refusal(file: File): string | null {
  if (!file.type.startsWith('image/')) return `${file.name || 'that file'} is not an image (video isn't supported yet)`;
  if (file.size > MAX_UPLOAD_BYTES) return `${file.name || 'that image'} is larger than 20 MB`;
  return null;
}

export class AddAttachments {
  private images: PendingImage[] = [];

  constructor(private readonly createUrl: (file: File) => string = (f) => globalThis.URL.createObjectURL(f)) {}

  get count(): number {
    return this.images.length;
  }

  /** Adds what can be attached; answers the refusals, for one notice. */
  add(files: File[]): string[] {
    const refused: string[] = [];
    for (const file of files) {
      const why = refusal(file);
      if (why) refused.push(why);
      else if (this.images.length >= MAX_ATTACHMENTS) refused.push(`at most ${MAX_ATTACHMENTS} images`);
      else this.images.push({ file, preview: this.createUrl(file) });
    }
    return [...new Set(refused)];
  }

  remove(index: number): void {
    // splice(NaN) would take the first image: a stale or missing index removes nothing.
    if (!Number.isInteger(index) || index < 0 || index >= this.images.length) return;
    const [gone] = this.images.splice(index, 1);
    if (gone) globalThis.URL.revokeObjectURL?.(gone.preview);
  }

  clear(): void {
    for (const image of this.images) globalThis.URL.revokeObjectURL?.(image.preview);
    this.images = [];
  }

  /** Drops the remembered ids, so the next upload() sends every image again (the server swept one). */
  forgetUploads(): void {
    for (const image of this.images) delete image.id;
  }

  /**
   * Uploads every image not uploaded yet, in order; resolves to all their ids.
   * The first failure stops it with the reason (nothing is filed with an image
   * missing); the ones already sent keep their ids for the retry.
   */
  async upload(): Promise<string[]> {
    const ids: string[] = [];
    for (const image of this.images) {
      if (image.id) {
        ids.push(image.id);
        continue;
      }
      const { file } = image;
      const name = file.name || 'image';
      const res = await requestJson<{ id?: string }>(`/api/factory/attachments?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      if (!res.ok || !res.data.id) {
        throw new Error(`${name} not attached: ${res.status === 413 ? 'larger than 20 MB' : failureMessage(res, 'upload failed')}`);
      }
      image.id = res.data.id;
      ids.push(res.data.id);
    }
    return ids;
  }

  render(busy: boolean): SafeHtml {
    return html`<div class="fb-attach">
      <div class="fb-attach-row">
        <button type="button" class="btn-secondary" data-fb="add-attach" ${busy || this.images.length >= MAX_ATTACHMENTS ? 'disabled' : ''}>Attach images</button>
        <span class="fb-path">or paste / drop · up to ${MAX_ATTACHMENTS} images</span>
        <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden data-fb-files>
      </div>
      ${this.images.length > 0
        ? html`<ul class="fb-attach-list">${this.images.map(
            (img, i) => html`<li class="fb-attach-item" title="${img.file.name}">
              <img src="${img.preview}" alt="${img.file.name}">
              <span class="fb-attach-name">${img.file.name || 'image'}</span>
              <button type="button" class="fb-x" data-fb="remove-attach" data-index="${String(i)}" aria-label="Remove ${img.file.name}" ${busy ? 'disabled' : ''}>×</button>
            </li>`
          )}</ul>`
        : ''}
    </div>`;
  }
}
