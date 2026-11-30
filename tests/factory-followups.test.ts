import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * Review follow-ups and triage (project/review-follow-ups.md): where each
 * filed item came from (f-l6g8m4). The plan is a real PROJECT.md in a
 * git-less temp folder, so filing writes the working copy only and no
 * repository is built (git-backed writes are factory-intake.test.ts's).
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-factory-followups-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const { getIntake } = await import('../src/server/factory/intake-store.js');
const triage = await import('../src/server/factory/triage.js');
const { registerFactoryRoutes } = await import('../src/server/factory/factory-routes.js');
const { isInside, pathKey } = await import('../src/server/utils/paths.js');
const { parseProjectDoc, findFeature } = await import('../src/server/projects/project-doc-format.js');
type FactoryRouteDeps = import('../src/server/factory/factory-routes.js').FactoryRouteDeps;
type SessionMetadata = import('../src/server/sessions/types.js').SessionMetadata;

const DOC = `## Track: Alpha
- [ ] \`f-aaaaaa\` Build it
- [ ] \`f-bbbbbb\` Test it
`;

let project: string;
let other: string;
let app: FastifyInstance;

const TOKENS: Record<string, string> = { 'tok-main': 'sess-main', 'tok-other': 'sess-other' };

function deps(): FactoryRouteDeps {
  return {
    intake: { ask: async () => JSON.stringify({ features: [{ title: 'Found while testing' }] }) },
    send: { ensureTrackBranch: async () => ({}) as never, commitPlanning: async () => null, readSpec: () => null },
    findProject: (cwd) => (cwd === project ? { cwd: project } : null),
    projectForCwd: (cwd) => (isInside(project, cwd) ? { cwd: project } : isInside(other, cwd) ? { cwd: other } : null),
    sessionForToken: (token) => TOKENS[token] ?? null,
    getSession: (id) =>
      ({ 'sess-main': { id, cwd: project }, 'sess-other': { id, cwd: other } } as Record<string, SessionMetadata>)[id] ?? null,
    trackOfFolder: () => null,
  };
}

const workingDoc = () => parseProjectDoc(readFileSync(join(project, 'PROJECT.md'), 'utf-8'));
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, payload: payload as object, headers });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDatabase().exec('DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items');
  project = mkdtempSync(join(tmpdir(), 'cr-factory-followups-proj-'));
  other = mkdtempSync(join(tmpdir(), 'cr-factory-followups-other-'));
  writeFileSync(join(project, 'PROJECT.md'), DOC);
  writeFileSync(join(other, 'PROJECT.md'), DOC);
  store.createItem({ projectCwd: project, featureId: 'f-aaaaaa', trackName: 'Alpha', workflow: 'item' });
  app = Fastify();
  registerFactoryRoutes(app, deps());
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(project, { recursive: true, force: true });
  rmSync(other, { recursive: true, force: true });
});

describe('intake source (f-l6g8m4)', () => {
  it("records a step's unit, stage and run, and a finding's severity, file and line", async () => {
    const ids = await triage.fileDiscovered(
      { cwd: project },
      'f-aaaaaa',
      [
        { title: 'Footer overlaps', detail: 'seen', severity: 'important', file: 'src/app.ts', line: 12, runId: 'run-1' },
        { title: 'Dead code', detail: null },
      ],
      { unitId: 'f-aaaaaa', stage: 'implement', runId: 'run-step' }
    );
    expect(ids).toHaveLength(2);
    expect(getIntake(project, ids[0])).toMatchObject({
      source: 'discovered',
      origin: { runId: 'run-1', unitId: 'f-aaaaaa', stage: 'implement', sessionId: null },
      severity: 'important',
      file: 'src/app.ts',
      line: 12,
    });
    // An entry with no run of its own takes the step's.
    expect(getIntake(project, ids[1])).toMatchObject({ origin: { runId: 'run-step', unitId: 'f-aaaaaa' }, severity: null, file: null, line: null });
    expect(store.getItem(project, ids[0])).toMatchObject({ status: 'triage', trackName: 'Inbox' });
    expect(findFeature(workingDoc(), ids[0])?.track.name).toBe('Inbox');
  });

  it('keeps only valid optional fields from an agent reply', () => {
    const text = '```discovered\n[{"title": "A", "severity": "huge", "file": "a.ts", "line": 0}, {"title": "B", "line": 3}]\n```';
    expect(triage.parseDiscovered(text)).toEqual([
      { title: 'A', detail: null, file: 'a.ts' },
      { title: 'B', detail: null },
    ]);
  });

  it("records the filing session of cr factory add --from", async () => {
    const res = await post('/api/agent/factory/add', { text: 'found a bug', discoveredFrom: ['f-aaaaaa'] }, bearer('tok-main'));
    expect(res.statusCode).toBe(200);
    const id = res.json().features[0].featureId;
    expect(getIntake(project, id)).toMatchObject({ source: 'discovered', origin: { sessionId: 'sess-main', runId: null } });
  });

  it('reads an old row (no source columns set) as having no origin', () => {
    store.createItem({ projectCwd: project, featureId: 'f-oldrow', trackName: 'Inbox', workflow: 'item', status: 'triage' });
    getDatabase()
      .prepare(`INSERT INTO factory_intake (project_key, feature_id, source, created_at, updated_at) VALUES (?, 'f-oldrow', 'discovered', 'x', 'x')`)
      .run(pathKey(project));
    expect(getIntake(project, 'f-oldrow')).toMatchObject({
      origin: { runId: null, unitId: null, stage: null, sessionId: null },
      severity: null,
      file: null,
      line: null,
    });
  });
});
