import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify from 'fastify';

/**
 * Images attached to Add work (project/factory-add-attachments.md): the upload
 * route (images only, by their bytes), ids that can't walk out of the root,
 * the boot sweep of unnamed uploads, and the paths reaching intake's prompt
 * and the shaped spec the later steps read. No claude, no git.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-attach-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { insertIntake, referencedAttachments, CLOSED_ATTACHMENT_KEEP_MS } = await import('../src/server/factory/intake-store.js');
const attach = await import('../src/server/factory/attachments.js');
const { intakePrompt } = await import('../src/server/factory/intake.js');
const { specMarkdown } = await import('../src/server/factory/shape-step.js');
const { AddAttachments, refusal, pastesText } = await import('../src/client/factory-add-attachments.js');
type IntakeRecord = import('../src/server/factory/intake-store.js').IntakeRecord;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});
beforeEach(() => rmSync(attach.attachmentsRoot(), { recursive: true, force: true }));

describe('saveAttachment and resolveAttachments', () => {
  it('saves an image under its own folder, named from its bytes, and resolves its id back to that path', async () => {
    const saved = await attach.saveAttachment(PNG, 'screen shot.jpeg');
    expect(saved.name).toBe('screen shot.png');
    expect(saved.path.startsWith(attach.attachmentsRoot())).toBe(true);
    expect(readFileSync(saved.path)).toEqual(PNG);
    expect(attach.resolveAttachments([saved.id, saved.id])).toEqual([saved.path]);
    expect(attach.resolveAttachments(undefined)).toEqual([]);
  });

  it('refuses what is not an image, and an empty body', async () => {
    await expect(attach.saveAttachment(Buffer.from('not an image'), 'a.png')).rejects.toMatchObject({ status: 415 });
    await expect(attach.saveAttachment(Buffer.alloc(0), 'a.png')).rejects.toMatchObject({ status: 400 });
  });

  it('refuses ids that are not one, walk out of the root, are gone, or are too many', async () => {
    for (const bad of ['../x/a.png', 'a/../../b.png', 'folder\\a.png', 'C:/a.png', 'f/con', 42, 'nofolder']) {
      expect(() => attach.resolveAttachments([bad]), String(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(() => attach.resolveAttachments('a/b.png')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => attach.resolveAttachments(['2026-folder/missing.png'])).toThrow(expect.objectContaining({ status: 404 }));
    const many = Array.from({ length: attach.MAX_ATTACHMENTS + 1 }, (_, i) => `f${i}/a.png`);
    expect(() => attach.resolveAttachments(many)).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe('sweepAttachments', () => {
  it('removes old folders no intake row names, keeping named and fresh ones', async () => {
    const named = await attach.saveAttachment(PNG, 'named.png');
    const orphan = await attach.saveAttachment(PNG, 'orphan.png');
    const fresh = await attach.saveAttachment(PNG, 'fresh.png');
    const old = new Date(Date.now() - 2 * attach.ORPHAN_MAX_AGE_MS);
    for (const p of [named.path, orphan.path]) utimesSync(join(p, '..'), old, old);

    expect(attach.sweepAttachments([named.path])).toBe(1);
    expect(existsSync(named.path)).toBe(true);
    expect(existsSync(orphan.path)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
  });

  it('never throws when nothing was ever attached', () => {
    expect(attach.sweepAttachments([])).toBe(0);
  });

  it('keeps an open item’s attachments and a finished one’s for 30 days, then lets them go', () => {
    getDatabase().exec('DELETE FROM factory_intake; DELETE FROM factory_items');
    const cwd = join(dataDir, 'project');
    const now = Date.now();
    for (const [id, path] of [['f-open01', 'open.png'], ['f-done01', 'done.png'], ['f-gone01', 'gone.png']] as const) {
      store.createItem({ projectCwd: cwd, featureId: id, trackName: 'Inbox', workflow: 'item' }, now - 2 * CLOSED_ATTACHMENT_KEEP_MS);
      insertIntake({ projectCwd: cwd, featureId: id, source: 'intake', attachments: [join(attach.attachmentsRoot(), id, path)] });
    }
    store.updateItem(cwd, 'f-done01', { status: 'done' }, now - 1000);
    store.updateItem(cwd, 'f-gone01', { status: 'cancelled' }, now - CLOSED_ATTACHMENT_KEEP_MS - 1000);
    expect(referencedAttachments(now).map((p) => p.split(/[\\/]/).pop()).sort()).toEqual(['done.png', 'open.png']);
  });
});

describe('ensureRoom', () => {
  it('refuses an upload (507) once unfiled images would pass the cap, and counts filed ones as nothing', async () => {
    const pending = await attach.saveAttachment(PNG, 'pending.png');
    expect(await attach.unfiledBytes([])).toBe(PNG.length);
    expect(await attach.unfiledBytes([pending.path])).toBe(0);
    await expect(attach.ensureRoom([], attach.MAX_UNFILED_BYTES)).rejects.toMatchObject({ status: 507 });
    await expect(attach.ensureRoom([pending.path], attach.MAX_UNFILED_BYTES)).resolves.toBeUndefined();
  });
});

describe('POST /api/factory/attachments', () => {
  it('answers an id for an image and 415 for anything else', async () => {
    const app = Fastify();
    attach.registerAttachmentRoutes(app, () => []);
    await app.ready();
    const ok = await app.inject({ method: 'POST', url: '/api/factory/attachments?name=shot.png', headers: { 'content-type': 'image/png' }, payload: PNG });
    expect(ok.statusCode).toBe(200);
    const { id, name } = ok.json() as { id: string; name: string };
    expect(name).toBe('shot.png');
    expect(attach.resolveAttachments([id])).toHaveLength(1);
    const bad = await app.inject({ method: 'POST', url: '/api/factory/attachments?name=v.mp4', headers: { 'content-type': 'video/mp4' }, payload: Buffer.from('....ftypmp42') });
    expect(bad.statusCode).toBe(415);
    await app.close();
  });
});

describe('the paths reach the agents', () => {
  it('intake lists them after the request; without any the prompt is as before', () => {
    expect(intakePrompt('fix this', ['C:\\data\\a.png'])).toMatch(/=== END REQUEST ===\n\nThe request attaches these images[^\n]*\n- C:\\data\\a\.png/);
    expect(intakePrompt('fix this')).not.toMatch(/attaches/);
  });

  it('the shaped spec carries them, so the mockup, work and review steps read them', () => {
    const intake = { requirements: [], attachments: ['C:\\data\\a.png', 'C:\\data\\b.png'], question: null, answer: null, mockupFirst: false } as unknown as IntakeRecord;
    const spec = specMarkdown('f-abcdef', 'Fix the button', intake, { goal: 'g', acceptance: [], files: [], assumptions: [], depends: [] }, null);
    expect(spec).toContain('## Attachments (from the request)');
    expect(spec).toContain('- C:\\data\\a.png\n- C:\\data\\b.png');
    const none = specMarkdown('f-abcdef', 'Fix', { ...intake, attachments: [] }, { goal: 'g', acceptance: [], files: [], assumptions: [], depends: [] }, null);
    expect(none).not.toContain('Attachments');
  });
});

describe('the board keeps images until Add work', () => {
  const file = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type });

  it('takes images, refuses video and oversized files, and caps the count', () => {
    expect(refusal(file('a.png', 'image/png'))).toBeNull();
    expect(refusal(file('clip.mp4', 'video/mp4'))).toMatch(/not an image \(video isn't supported yet\)/);
    expect(refusal(file('big.png', 'image/png', 21 * 1024 * 1024))).toMatch(/larger than 20 MB/);

    const pending = new AddAttachments(() => 'blob:x');
    const refused = pending.add([file('clip.mp4', 'video/mp4'), ...Array.from({ length: 12 }, (_, i) => file(`${i}.png`, 'image/png'))]);
    expect(pending.count).toBe(10);
    expect(refused).toHaveLength(2);
    pending.remove(0);
    expect(pending.count).toBe(9);
    // A stale or missing index (Number(undefined) is NaN) removes nothing, never image 0.
    pending.remove(Number(undefined));
    pending.remove(99);
    expect(pending.count).toBe(9);
  });

  it('leaves a paste that carries text to the textarea, even with a bitmap beside it', () => {
    const transfer = (types: string[]) => ({ types }) as unknown as DataTransfer;
    expect(pastesText(transfer(['text/plain', 'text/html', 'Files']))).toBe(true);
    expect(pastesText(transfer(['Files']))).toBe(false);
    expect(pastesText(null)).toBe(false);
  });
});

// The root may hold a folder the sweep can't read as an upload: it is still
// judged by age alone, never parsed.
describe('a stray folder', () => {
  it('is swept like any other once old', () => {
    const dir = join(attach.attachmentsRoot(), 'stray');
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 2 * attach.ORPHAN_MAX_AGE_MS);
    utimesSync(dir, old, old);
    expect(attach.sweepAttachments([])).toBe(1);
  });
});
