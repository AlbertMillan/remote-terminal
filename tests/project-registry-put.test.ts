import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify from 'fastify';

// Loads the route modules cold, like project-favorites.test.ts.
vi.setConfig({ testTimeout: 30_000 });

/**
 * A declared network path is one discovery will read, so the registry PUT must not
 * be a way to declare one, while a hand-written one must not block later saves.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-registry-put-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

// A successful PUT answers with the board, which would scan this machine.
const getWorkspaceBoard = vi.hoisted(() => vi.fn(() => []));
vi.mock('../src/server/projects/workspace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/projects/workspace.js')>();
  return { ...actual, getWorkspaceBoard };
});

const { loadConfig } = await import('../src/server/config.js');
loadConfig();
const { getRegistryPath } = await import('../src/server/projects/registry.js');
const { registerProjectRoutes } = await import('../src/server/projects/routes.js');

const registryPath = getRegistryPath();
const LOCAL = 'C:\\Projects\\alpha';
const UNC = '\\\\host\\share\\proj';

async function put(body: object) {
  const app = Fastify({ logger: false });
  registerProjectRoutes(app);
  const res = await app.inject({ method: 'PUT', url: '/api/projects/registry', payload: body });
  await app.close();
  return res;
}

const stored = (): unknown => JSON.parse(readFileSync(registryPath, 'utf-8'));
const write = (body: object): void => writeFileSync(registryPath, JSON.stringify(body));

beforeEach(() => {
  rmSync(registryPath, { force: true });
  getWorkspaceBoard.mockClear();
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('PUT /api/projects/registry', () => {
  it.each([
    UNC,
    '//host/share/proj',
    '\\/host/share',
    '/\\host\\share',
    '\\\\?\\UNC\\host\\share',
    '\\\\?\\C:\\Projects\\alpha',
    '\\\\.\\pipe\\x',
  ])('refuses %s as a project cwd, before saving or building the board', async (cwd) => {
    const res = await put({ projects: [{ cwd: LOCAL }, { cwd }] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('network path');
    expect(existsSync(registryPath)).toBe(false);
    expect(getWorkspaceBoard).not.toHaveBeenCalled();
  });

  it('refuses a network path as a splitChildren root', async () => {
    expect((await put({ splitChildren: [UNC] })).statusCode).toBe(400);
    expect(existsSync(registryPath)).toBe(false);
  });

  it.each(['../OTHER.md', '..\\..\\OTHER.md', 'C:\\Windows\\win.ini'])(
    'refuses the doc %s, which leaves the project, before saving',
    async (doc) => {
      const res = await put({ projects: [{ cwd: LOCAL, doc }] });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('inside the project');
      expect(existsSync(registryPath)).toBe(false);
      expect(getWorkspaceBoard).not.toHaveBeenCalled();
    }
  );

  it('saves a doc inside the project', async () => {
    expect((await put({ projects: [{ cwd: LOCAL, doc: 'docs/INDEX.md' }] })).statusCode).toBe(200);
    expect(stored()).toMatchObject({ projects: [{ cwd: LOCAL, doc: 'docs/INDEX.md' }] });
  });

  it('saves local paths', async () => {
    const res = await put({ projects: [{ cwd: LOCAL }], splitChildren: ['C:\\ideas'] });
    expect(res.statusCode).toBe(200);
    expect(stored()).toEqual({ projects: [{ cwd: LOCAL }], splitChildren: ['C:\\ideas'], favorites: [] });
  });

  it('keeps network paths already written into the file by hand', async () => {
    write({ projects: [{ cwd: UNC }], splitChildren: ['\\\\host\\ideas'] });
    const res = await put({
      projects: [{ cwd: '//HOST/share/proj/', name: 'renamed' }, { cwd: LOCAL }],
      splitChildren: ['\\\\host\\ideas'],
    });
    expect(res.statusCode).toBe(200);
  });

  it('refuses another network path beside a hand-written one, leaving the file alone', async () => {
    const hand = { projects: [{ cwd: UNC }] };
    write(hand);
    const res = await put({ projects: [{ cwd: UNC }, { cwd: '\\\\other\\share' }] });
    expect(res.statusCode).toBe(400);
    expect(stored()).toEqual(hand);
  });

  it('does not let a hand-written network cwd admit the same path as a split root', async () => {
    write({ projects: [{ cwd: UNC }] });
    expect((await put({ projects: [{ cwd: UNC }], splitChildren: [UNC] })).statusCode).toBe(400);
  });

  it('does not take a stored local path with the same pathKey as permission', async () => {
    expect((await put({ projects: [{ cwd: '\\host\\share\\proj' }] })).statusCode).toBe(200);
    expect((await put({ projects: [{ cwd: UNC }] })).statusCode).toBe(400);
  });
});
