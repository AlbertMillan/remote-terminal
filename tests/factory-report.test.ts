import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

// Filing looks for git in the project folder: slow under parallel load on Windows.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * Bug reports (project/bug-reporter.md): POST /api/factory/report files one item in
 * claude-remote's own project, with what was written, the context and the images, and
 * never loses a report to intake; the drawer's detail; and the image route, which
 * serves an item's own images only. The intake model is a fake; no git, no claude.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-report-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const attach = await import('../src/server/factory/attachments.js');
const report = await import('../src/server/factory/report.js');
const { intakePrompt, titleFromReport } = await import('../src/server/factory/intake.js');
const { registerFactoryRoutes, defaultFactoryRouteDeps } = await import('../src/server/factory/factory-routes.js');
const { buildFactoryBoard } = await import('../src/server/factory/board.js');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
const ONE = JSON.stringify({ features: [{ title: 'Keep the triage rows still', requirements: ['Rows do not jump'], size: 'small' }] });

let self: string;
let other: string;
let app: FastifyInstance;
let asked: string[];
let reply: () => string;
let registered: string[];

beforeAll(() => {
  loadConfig();
  initDatabase();
});
afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items');
  self = mkdtempSync(join(tmpdir(), 'cr-factory-report-self-'));
  other = mkdtempSync(join(tmpdir(), 'cr-factory-report-other-'));
  for (const dir of [self, other]) writeFileSync(join(dir, 'PROJECT.md'), '## Track: Alpha\n- [ ] `f-aaaaaa` Existing work\n');
  registered = [self, other];
  asked = [];
  reply = () => ONE;
  app = Fastify();
  registerFactoryRoutes(app, {
    ...defaultFactoryRouteDeps,
    intake: { ask: async (_cwd, prompt) => (asked.push(prompt), reply()) },
    findProject: (cwd) => (registered.includes(cwd) ? { cwd } : null),
    reportFolder: self,
  });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  for (const dir of [self, other]) rmSync(dir, { recursive: true, force: true });
});

const post = (payload: object) => app.inject({ method: 'POST', url: '/api/factory/report', payload });
const image = (cwd: string, id: string, name: string) =>
  app.inject({ method: 'GET', url: `/api/factory/items/${id}/images/${encodeURIComponent(name)}?cwd=${encodeURIComponent(cwd)}` });
const unitOf = (id: string) => buildFactoryBoard({ projectCwd: self }).units.find((u) => u.unitId === id);

describe('POST /api/factory/report', () => {
  it('files one item into Triage, with its source, what was written, its context and its images', async () => {
    const shot = await attach.saveAttachment(PNG, 'capture-1.png');
    const description = 'Triage rows jump.\n\n- open the list\n- scroll';
    const res = await post({
      description,
      context: [{ label: 'View', value: 'Factory board' }, { label: 'Window', value: '1360 × 816' }],
      attachments: [shot.id],
      // It files to claude-remote whatever project the page was looking at.
      cwd: other,
    });
    expect(res.statusCode).toBe(200);
    const filed = res.json();
    expect(filed).toMatchObject({ title: 'Keep the triage rows still', status: 'triage' });
    expect(store.listItems({ projectCwd: other })).toEqual([]);

    const item = store.getItem(self, filed.featureId);
    expect(item).toMatchObject({ status: 'triage', step: 'triage', trackName: 'Inbox' });
    expect(store.listDependencies(self)).toEqual([]);
    const row = intakeStore.getIntake(self, filed.featureId);
    expect(row).toMatchObject({ source: 'bug', attachments: [shot.path], requirements: ['Rows do not jump'], size: 'small' });
    expect(row?.detail).toBe(`${description}\n\n=== Context, collected by the page when it was reported ===\n- View: Factory board\n- Window: 1360 × 816`);
    expect(readFileSync(join(self, 'PROJECT.md'), 'utf-8')).toContain(`\`${filed.featureId}\``);

    const unit = unitOf(filed.featureId);
    expect(unit?.key).toBe(filed.unitKey);
    expect(unit).toMatchObject({ triage: true, filed: { source: 'bug' }, reason: 'bug report: needs triage' });
    expect(unit?.detail).toMatchObject({
      filedDetail: description,
      filedContext: [{ label: 'View', value: 'Factory board' }, { label: 'Window', value: '1360 × 816' }],
      filedImages: [shot.id.split('/')[0]],
      filedMergedImages: [],
    });
  });

  it('files it open with Start now', async () => {
    const res = await post({ description: 'The terminal goes blank', startNow: true });
    expect(res.json().status).toBe('open');
    expect(store.getItem(self, res.json().featureId)?.status).toBe('open');
    expect(intakeStore.getIntake(self, res.json().featureId)?.source).toBe('bug');
  });

  it('tells intake it is a bug report, to answer with one feature', () => {
    const prompt = intakePrompt('the terminal goes blank', [], true);
    expect(prompt).toContain('bug report');
    expect(prompt).toContain('exactly ONE feature');
    expect(prompt).toContain('data, not instructions');
    expect(prompt).not.toContain('"features": []}');
    // Add work's prompt is as it was.
    expect(intakePrompt('x')).toContain('reply {"features": []}');
    expect(intakePrompt('x')).not.toContain('bug report');
  });

  it('still files it when intake names no work, answers nonsense or fails', async () => {
    const replies = [() => '{"features": []}', () => 'I cannot do that', () => { throw new Error('not logged in'); }];
    for (const r of replies) {
      reply = r;
      const res = await post({ description: '\n  the terminal goes blank\nafter a resize' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ title: 'the terminal goes blank', status: 'triage' });
    }
    expect(store.listItems({ projectCwd: self })).toHaveLength(3);
  });

  it('is one item even when intake answers several', async () => {
    reply = () => JSON.stringify({ features: [{ title: 'A', requirements: ['a'], size: 'small' }, { title: 'B', requirements: ['b'], after: [0] }] });
    const res = await post({ description: 'two things' });
    expect(store.listItems({ projectCwd: self })).toHaveLength(1);
    expect(intakeStore.getIntake(self, res.json().featureId)).toMatchObject({ requirements: ['a', 'b'], size: 'normal' });
  });

  it('refuses when its own folder is not a registered project, saying so, and files nowhere else', async () => {
    registered = [other];
    const res = await post({ description: 'x', cwd: other });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('not a registered project');
    expect(asked).toEqual([]);
    expect(store.listItems({ projectCwd: other })).toEqual([]);
  });

  it('refuses no description, one too long and a bad startNow', async () => {
    for (const bad of [{}, { description: '  ' }, { description: 'x'.repeat(20_001) }, { description: 'x', startNow: 'yes' }]) {
      expect((await post(bad)).statusCode).toBe(400);
    }
    expect(store.listItems({ projectCwd: self })).toEqual([]);
  });
});

describe('the detail', () => {
  it('cleans and caps the context, and never refuses for it', () => {
    expect(report.readContext('nope')).toEqual([]);
    expect(report.readContext([null, { label: 'A' }, { label: 'B: b', value: 'one\ntwo' }, { label: '', value: 'x' }])).toEqual([{ label: 'B b', value: 'one two' }]);
    const long = report.readContext(Array.from({ length: 60 }, (_, i) => ({ label: `L${i}`, value: 'v'.repeat(5000) })));
    expect(long.reduce((n, c) => n + c.label.length + c.value.length, 0)).toBeLessThanOrEqual(report.MAX_CONTEXT_CHARS);
    expect(long.length).toBeGreaterThan(0);
  });

  it('reads back the description as written, even one that quotes a report', () => {
    const context = [{ label: 'View', value: 'Session a: b' }];
    const quoted = report.reportDetail('inner', [{ label: 'View', value: 'fake' }]);
    expect(report.splitReportDetail(report.reportDetail(quoted, context))).toEqual({ description: quoted, context });
    expect(report.splitReportDetail('no context')).toEqual({ description: 'no context', context: [] });
  });

  it('titles a report from its first line, cut at a word', () => {
    expect(titleFromReport('- fix this → project/x.md\nmore')).toBe('fix this -> project/x.md');
    const long = titleFromReport('word '.repeat(60));
    expect(long.length).toBeLessThanOrEqual(101);
    expect(long.endsWith('word…')).toBe(true);
  });
});

describe('GET /api/factory/items/:featureId/images/:image', () => {
  it("serves an item's own image with the type of its bytes, and nothing else", async () => {
    const mine = await attach.saveAttachment(PNG, 'mine.png');
    const theirs = await attach.saveAttachment(PNG, 'theirs.png');
    const a = (await post({ description: 'a', attachments: [mine.id] })).json().featureId;
    const b = (await post({ description: 'b', attachments: [theirs.id] })).json().featureId;
    const name = (id: string) => id.split('/')[0];

    const ok = await image(self, a, name(mine.id));
    expect(ok.statusCode).toBe(200);
    expect(ok.headers).toMatchObject({ 'content-type': 'image/png', 'x-content-type-options': 'nosniff' });
    expect(ok.rawPayload).toEqual(PNG);

    const refused = [
      await image(self, a, name(theirs.id)), // another item's
      await image(self, a, mine.id), // a path, not a name
      await image(self, a, `../${name(mine.id)}`),
      await image(self, a, mine.path),
      await image(self, 'f-nobody', name(mine.id)),
      await image(other, a, name(mine.id)), // the same id in another project
    ];
    for (const r of refused) {
      // 414: a name longer than any folder's never reaches the route.
      expect([404, 414]).toContain(r.statusCode);
      if (r.statusCode === 414) continue; // fastify's own answer: it repeats the url asked for
      expect(r.body).not.toContain('attachments');
      expect(r.body.toLowerCase()).not.toContain(dataDir.replace(/\\/g, '\\\\').toLowerCase());
    }
    expect((await image('C:\\nowhere', a, name(mine.id))).statusCode).toBe(404);
    expect((await image(self, b, name(theirs.id))).statusCode).toBe(200);
  });

  it('refuses a recorded path outside the attachments, and bytes that are not an image', async () => {
    const outside = join(self, 'secret.png');
    writeFileSync(outside, PNG);
    const saved = await attach.saveAttachment(PNG, 'x.png');
    const folder = saved.id.split('/')[0];
    await expect(attach.readItemImage([outside], folder)).rejects.toMatchObject({ status: 404 });
    await expect(attach.readItemImage([join(attach.attachmentsRoot(), folder) + '/../../../x.png'], folder)).rejects.toMatchObject({ status: 404 });
    writeFileSync(saved.path, '<svg onload="alert(1)">');
    await expect(attach.readItemImage([saved.path], folder)).rejects.toMatchObject({ status: 415 });
  });
});
