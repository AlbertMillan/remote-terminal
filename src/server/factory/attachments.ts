import { existsSync, readdirSync, rmSync, statSync } from 'fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { dirname, join, resolve } from 'path';
import type { FastifyInstance } from 'fastify';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { MAX_UPLOAD_BYTES, safeFileName, sniffImage, uploadFileName } from '../sessions/uploads.js';
import { referencedAttachments } from './intake-store.js';

const logger = createLogger('factory-attachments');

/**
 * Images attached to Add work (project/factory-add-attachments.md). The board
 * uploads each one here first (`POST /api/factory/attachments`), then names the
 * returned ids in `POST /api/factory/add`. Intake records their absolute paths
 * on every feature it files (`factory_intake.attachments`), and shaping copies
 * them into the spec, which the mockup, work and review steps all read.
 *
 * Under `<dataDir>/factory/attachments/`, never a worktree (`commitAll` would
 * commit them) and never `uploads/` (its boot sweep deletes any folder that is
 * not a session id). One `<stamp>-<uuid8>/` folder per file so it keeps its
 * own name. Images only: Claude's Read tool views PNG, JPEG, GIF and WebP;
 * video needs frames extracted first, which is a feature of its own.
 */

export const MAX_ATTACHMENTS = 10;

/** An upload no intake row names is dropped once it is this old (an Add that failed or was abandoned). */
export const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The most that uploads no intake row names yet may hold on disk. Every
 * tailnet device passes the access gate, and each request alone is capped at
 * 20 MB: without this, repeated uploads fill the disk until the next sweep.
 * Ten 20 MB images in flight for one Add fit twice over.
 */
export const MAX_UNFILED_BYTES = 500 * 1024 * 1024;

/** `<folder>/<file name>`: the folder as saveAttachment makes it, the name as safeFileName leaves it. */
const ID = /^([\w-]+)\/([^\\/]+)$/;

export function attachmentsRoot(): string {
  return join(getConfig().persistence.dataDir, 'factory', 'attachments');
}

export class AttachmentError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'AttachmentError';
  }
}

export interface SavedAttachment {
  id: string;
  name: string;
  path: string;
}

export async function saveAttachment(data: Buffer, name: string | undefined): Promise<SavedAttachment> {
  if (data.length === 0) throw new AttachmentError(400, 'Send the image as the body');
  if (!sniffImage(data)) throw new AttachmentError(415, 'Not a PNG, JPEG, GIF or WebP image');
  const fileName = uploadFileName(name, data);
  const folder = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const dir = join(attachmentsRoot(), folder);
  // Asynchronous: a 20 MB synchronous write would stall every terminal's output.
  await mkdir(dir, { recursive: true });
  const path = join(dir, fileName);
  await writeFile(path, data);
  logger.info({ bytes: data.length, name: fileName }, 'Saved a factory attachment');
  return { id: `${folder}/${fileName}`, name: fileName, path };
}

/**
 * The absolute paths of the attachments `ids` names, in order. Ids come from
 * the client, so each is checked by shape (one plain folder, one cleaned name:
 * nothing can walk out of the root) and must exist. Undefined or empty → [].
 */
export function resolveAttachments(ids: unknown): string[] {
  if (ids === undefined || ids === null) return [];
  if (!Array.isArray(ids)) throw new AttachmentError(400, 'attachments must be a list of attachment ids');
  if (ids.length > MAX_ATTACHMENTS) throw new AttachmentError(400, `at most ${MAX_ATTACHMENTS} attachments`);
  const paths: string[] = [];
  for (const id of ids) {
    const m = typeof id === 'string' ? ID.exec(id) : null;
    if (!m || safeFileName(m[2]) !== m[2]) throw new AttachmentError(400, 'attachments holds an id that is not one');
    const path = join(attachmentsRoot(), m[1], m[2]);
    if (!existsSync(path)) throw new AttachmentError(404, `attachment ${m[2]} is gone; attach it again`);
    if (!paths.includes(path)) paths.push(path);
  }
  return paths;
}

/** The attachment folder a recorded path lives in, or null when it is not under the root. */
export function attachmentFolderOf(path: string): string | null {
  const root = attachmentsRoot();
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const rel = norm(path).startsWith(`${norm(root)}/`) ? path.slice(root.length + 1) : null;
  const folder = rel?.split(/[\\/]/)[0];
  return folder && /^[\w-]+$/.test(folder) ? folder : null;
}

const CONTENT_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' } as const;

/** What names each of an item's images to the page: its folder, never its path. */
export function attachmentNames(paths: string[]): string[] {
  return paths.map(attachmentFolderOf).filter((f): f is string => f !== null);
}

/**
 * The one image of `paths` (an item's own) that `name` names, with the type its bytes
 * say. Nothing is built from `name`: it only picks among the recorded paths, so it can
 * reach neither another item's image nor a path. No message says where the file is.
 */
export async function readItemImage(paths: string[], name: string): Promise<{ data: Buffer; type: string }> {
  const path = paths.find((p) => attachmentFolderOf(p) === name && dirname(resolve(p)) === join(resolve(attachmentsRoot()), name));
  if (!path) throw new AttachmentError(404, 'This item has no such image');
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch {
    throw new AttachmentError(404, 'That image is gone');
  }
  const kind = sniffImage(data);
  if (!kind) throw new AttachmentError(415, 'That file is not an image');
  return { data, type: CONTENT_TYPES[kind] };
}

const keptFolders = (referencedPaths: string[]) =>
  new Set(referencedPaths.map(attachmentFolderOf).filter((f): f is string => f !== null));

/** The attachment folders on disk; [] when nothing was ever attached. */
function folderNames(): string[] {
  try {
    return readdirSync(attachmentsRoot());
  } catch {
    return [];
  }
}

/**
 * Removes every attachment folder `referencedPaths` doesn't keep once it is
 * older than `maxAgeMs`: at boot, and before each upload. Which rows keep
 * theirs is intake-store's `referencedAttachments()` (open items, and finished
 * ones for a while). Never throws: a busy folder is left for the next sweep.
 */
export function sweepAttachments(referencedPaths: string[], now = Date.now(), maxAgeMs = ORPHAN_MAX_AGE_MS): number {
  const keep = keptFolders(referencedPaths);
  let removed = 0;
  for (const folder of folderNames()) {
    if (keep.has(folder)) continue;
    const dir = join(attachmentsRoot(), folder);
    try {
      if (now - statSync(dir).mtimeMs <= maxAgeMs) continue;
      rmSync(dir, { recursive: true, force: true });
      removed++;
    } catch (err) {
      logger.warn({ folder, err: (err as Error).message }, 'Could not sweep a factory attachment');
    }
  }
  if (removed) logger.info({ removed }, 'Swept factory attachments');
  return removed;
}

/** Bytes held by folders `referencedPaths` doesn't keep: uploads not filed yet, or abandoned. */
export async function unfiledBytes(referencedPaths: string[]): Promise<number> {
  const keep = keptFolders(referencedPaths);
  let total = 0;
  for (const folder of folderNames()) {
    if (keep.has(folder)) continue;
    const dir = join(attachmentsRoot(), folder);
    try {
      for (const name of await readdir(dir)) total += (await stat(join(dir, name))).size;
    } catch {
      /* swept or busy meanwhile: it holds nothing worth counting */
    }
  }
  return total;
}

/**
 * Room for an upload of `incoming` bytes: day-old orphans are swept first,
 * then the unfiled total must stay under MAX_UNFILED_BYTES (507 otherwise).
 */
export async function ensureRoom(referencedPaths: string[], incoming: number, now = Date.now()): Promise<void> {
  sweepAttachments(referencedPaths, now);
  if ((await unfiledBytes(referencedPaths)) + incoming > MAX_UNFILED_BYTES) {
    throw new AttachmentError(507, 'Too many images are waiting to be filed; add the work, or try again tomorrow when unused ones are cleared');
  }
}

/** The lines a prompt or spec lists attachments with; empty when there are none. */
export function attachmentLines(paths: string[]): string {
  return paths.map((p) => `- ${p}`).join('\n');
}

/**
 * A prompt's attachments paragraph: `intro`, then one path per line, set off
 * by blank lines; '' when there are none. Intake, shaping and the mockup step
 * each word the intro for what their agent should do with the images.
 */
export function attachmentsBlock(paths: string[], intro: string): string {
  return paths.length ? `\n${intro}:\n${attachmentLines(paths)}\n` : '';
}

/**
 * `POST /api/factory/attachments?name=<file name>`, the raw image as the body.
 * Answers `{ id, name }`. Its own plugin scope, so the binary body parser
 * applies to this route only. `referenced` is the sweep's keep list, read per
 * upload (intake-store's referencedAttachments).
 */
export function registerAttachmentRoutes(app: FastifyInstance, referenced: () => string[] = referencedAttachments): void {
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
    scope.post<{ Querystring: { name?: string }; Body: Buffer }>(
      '/api/factory/attachments',
      { bodyLimit: MAX_UPLOAD_BYTES },
      async (request, reply) => {
        if (!Buffer.isBuffer(request.body)) return reply.status(400).send({ error: 'Send the image as the body' });
        try {
          await ensureRoom(referenced(), request.body.length);
          const saved = await saveAttachment(request.body, request.query.name);
          return { id: saved.id, name: saved.name };
        } catch (error) {
          if (error instanceof AttachmentError) return reply.status(error.status).send({ error: error.message });
          throw error;
        }
      }
    );
  });
}
