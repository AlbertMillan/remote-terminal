import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ActiveSession, SessionCreateOptions, SessionMetadata } from '../src/server/sessions/types.js';

/**
 * The factory manager's session (project/factory-manager.md, feature 1; Verification 1):
 * one row with `role = 'manager'`, created, parked and revived in place (also at a plain
 * boot), launched with its profile and account, its CLAUDE.md written to its folder and
 * refreshed when the source changes. The sidebar's pinned row is in factory-manager-dom.test.ts.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-manager-session-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(
  configPath,
  JSON.stringify({
    persistence: { dataDir },
    accounts: { personal: { configDir: join(dataDir, 'claude-personal'), accountUuid: 'u-1' }, work: { configDir: join(dataDir, 'claude-work'), organizationUuid: 'o-1' } },
    defaultAccount: 'work',
  })
);
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, getConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const { insertSession, getManagerSession, getSession } = await import('../src/server/db/queries.js');
const { managerSettings, checkManagerPatch, saveManagerSettings } = await import('../src/server/manager/settings.js');
const { writeManagerInstructions, managerDir, managerLaunchFlags, INSTRUCTIONS_FILE, NOTES_FILE } = await import('../src/server/manager/launch.js');
const { launchFlags } = await import('../src/server/sessions/launch-profile.js');
const lifecycle = await import('../src/server/manager/lifecycle.js');
const { managerRowRefusal } = await import('../src/server/websocket/handlers/sessions.js');

const source = join(dataDir, 'manager-instructions.md');

function row(id: string, overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id,
    name: id,
    shell: 'pwsh',
    cwd: managerDir(),
    createdAt: '2026-12-13T10:00:00.000Z',
    lastAccessedAt: '2026-12-13T10:00:00.000Z',
    ownerId: null,
    status: 'idle',
    cols: 80,
    rows: 24,
    tmuxSession: null,
    categoryId: null,
    sortOrder: 0,
    claudeSessionId: null,
    isFork: false,
    forkJsonlPath: null,
    account: 'personal',
    ...overrides,
  };
}

interface Fake {
  deps: import('../src/server/manager/lifecycle.js').ManagerLifecycleDeps;
  running: Set<string>;
  created: SessionCreateOptions[];
  typed: { id: string; line: string }[];
  revived: string[];
  stopped: string[];
  moved: { id: string; account: string }[];
}

function fake(): Fake {
  const running = new Set<string>();
  const f: Fake = { running, created: [], typed: [], revived: [], stopped: [], moved: [], deps: null as never };
  const session = (m: SessionMetadata) => ({ id: m.id, cwd: m.cwd, account: m.account, name: m.name }) as unknown as ActiveSession;
  f.deps = {
    instructionsSource: source,
    async createSession(options) {
      f.created.push(options);
      const m = row(`m-${f.created.length}`, { name: options.name!, cwd: options.cwd!, account: options.account!, role: options.role, permissionMode: options.permissionMode, mcpServers: options.mcpServers, status: 'active' });
      insertSession(m);
      running.add(m.id);
      return session(m);
    },
    reviveSession(id) {
      f.revived.push(id);
      running.add(id);
      return session(getSession(id)!);
    },
    isRunning: (id) => running.has(id),
    async stopSession(id) {
      f.stopped.push(id);
      running.delete(id);
    },
    type: (s, line) => f.typed.push({ id: s.id, line }),
    announce: () => {},
    async changeAccount(id, account) {
      f.moved.push({ id, account });
      const wasRunning = running.delete(id);
      getDatabase().prepare('UPDATE sessions SET account = ? WHERE id = ?').run(account, id);
      return { resume: wasRunning };
    },
  };
  return f;
}

beforeAll(() => {
  loadConfig();
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  getDatabase().exec('DELETE FROM sessions');
  saveManagerSettings({ enabled: false, account: undefined as never, paused: false });
  writeFileSync(source, '# You are the factory manager\nv1\n');
  rmSync(managerDir(), { recursive: true, force: true });
});

describe('the role column', () => {
  it('reads back, and allows one manager row only', () => {
    insertSession(row('a', { role: 'manager' }));
    insertSession(row('b'));
    expect(getManagerSession()?.id).toBe('a');
    expect(getSession('b')?.role).toBeNull();
    expect(() => insertSession(row('c', { role: 'manager' }))).toThrow(/UNIQUE/);
  });
});

describe('settings', () => {
  it('defaults: off, the personal account, 2 interventions, asks about mockups and questions', () => {
    expect(managerSettings({})).toEqual({ enabled: false, account: 'personal', interventionsPerItem: 2, mockups: 'ask', questions: 'ask', paused: false });
    expect(managerSettings({ account: 'nobody', interventionsPerItem: 99 }).account).toBe('personal');
    expect(managerSettings({ interventionsPerItem: 99 }).interventionsPerItem).toBe(2);
  });

  it('checks a patch: only the user-editable keys, every value in range', () => {
    expect(checkManagerPatch({ account: 'work', mockups: 'approve' })).toEqual({ patch: { account: 'work', mockups: 'approve' } });
    expect(checkManagerPatch({ enabled: true })).toEqual({ error: 'Unknown manager setting enabled' });
    expect(checkManagerPatch({ interventionsPerItem: 0 })).toHaveProperty('error');
    expect(checkManagerPatch({ account: 'nobody' })).toHaveProperty('error');
    expect(checkManagerPatch({})).toHaveProperty('error');
  });

  it('is stored under factory.manager in config.json', () => {
    saveManagerSettings({ interventionsPerItem: 3 });
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).factory.manager.interventionsPerItem).toBe(3);
    expect(getConfig().factory?.manager?.interventionsPerItem).toBe(3);
    saveManagerSettings({ interventionsPerItem: 2 });
  });
});

describe('its instructions', () => {
  it('copies the source to CLAUDE.md in its folder, again only when the source changed, and seeds notes.md once', () => {
    const dir = managerDir();
    expect(writeManagerInstructions(source, dir)).toBe('written');
    expect(readFileSync(join(dir, INSTRUCTIONS_FILE), 'utf-8')).toContain('v1');
    writeFileSync(join(dir, NOTES_FILE), 'my notes');
    expect(writeManagerInstructions(source, dir)).toBe('unchanged');
    writeFileSync(source, '# You are the factory manager\nv2\n');
    expect(writeManagerInstructions(source, dir)).toBe('written');
    expect(readFileSync(join(dir, INSTRUCTIONS_FILE), 'utf-8')).toContain('v2');
    expect(readFileSync(join(dir, NOTES_FILE), 'utf-8')).toBe('my notes');
  });

  it('the real source holds the rules, the playbook, escalation and the notes file', () => {
    const text = readFileSync(join(__dirname, '..', 'src', 'server', 'manager', 'manager-instructions.md'), 'utf-8');
    for (const word of ['Land', 'Delete track', 'remove a project', 'stuck', 'loop-cap', 'verify-failed', 'runaway', 'report-gate', 'review-escalated', 'review-waiting', 'mockup', 'question', 'merge conflict', 'dirty-worktree', 'failed-launch', 'Triage', 'escalate', 'notes.md', '--reason', '--project']) {
      expect(text).toContain(word);
    }
  });
});

describe('its launch profile', () => {
  it('auto mode, no MCP servers, its hooks as --settings and the context cap', () => {
    const { flags } = launchFlags('m-1', managerDir(), { permissionMode: 'auto', mcpServers: [], role: 'manager' }, join(dataDir, 'none.json'));
    expect(flags).toMatch(/^--permission-mode auto --strict-mcp-config --settings "[^"]+\/manager\/hooks\/settings\.json" --autocompact 300000 $/);
    const settings = JSON.parse(readFileSync(join(managerDir(), 'hooks', 'settings.json'), 'utf-8'));
    expect(Object.keys(settings.hooks)).toEqual(expect.arrayContaining(['PreCompact', 'SessionStart']));
  });

  it('no other session gets them', () => {
    const { flags } = launchFlags('s-1', dataDir, { permissionMode: 'auto', mcpServers: [] }, join(dataDir, 'none.json'));
    expect(flags).toBe('--permission-mode auto --strict-mcp-config ');
  });

  it('a fresh launch types claude with the profile, its name and a first prompt', () => {
    const line = lifecycle.freshLaunchLine({ id: 'm-1', cwd: managerDir(), account: 'personal' });
    expect(line).toMatch(/^claude --permission-mode auto --strict-mcp-config --settings "[^"]+" --autocompact 300000 --name "Manager" -- "[^"$]+"$/);
    expect(managerLaunchFlags()).toContain('--settings');
  });
});

describe('lifecycle', () => {
  it('Start creates one top-level row in its folder, with its profile and the Settings account, and types claude', async () => {
    const f = fake();
    const id = await lifecycle.startManager(f.deps);
    expect(f.created).toEqual([
      { name: 'Manager', cwd: managerDir(), account: 'personal', permissionMode: 'auto', mcpServers: [], role: 'manager' },
    ]);
    expect(f.created[0]).not.toHaveProperty('spawnedBy');
    expect(f.typed).toHaveLength(1);
    expect(f.typed[0].line).toContain('--name "Manager"');
    expect(existsSync(join(managerDir(), INSTRUCTIONS_FILE))).toBe(true);
    expect(managerSettings().enabled).toBe(true);
    expect(getManagerSession()?.id).toBe(id);
    // Already running: the same one, nothing new.
    expect(await lifecycle.startManager(f.deps)).toBe(id);
    expect(f.created).toHaveLength(1);
  });

  it('Off parks it (enabled saved first); On revives the same row in place, never a second one', async () => {
    const f = fake();
    const id = await lifecycle.startManager(f.deps);
    getDatabase().prepare('UPDATE sessions SET claude_session_id = ? WHERE id = ?').run('0b3c1f7e-5a2d-4c8e-9f10-7d6e5c4b3a21', id);
    await lifecycle.stopManager(f.deps);
    expect(f.stopped).toEqual([id]);
    expect(managerSettings().enabled).toBe(false);
    expect(await lifecycle.startManager(f.deps)).toBe(id);
    expect(f.revived).toEqual([id]);
    expect(f.created).toHaveLength(1);
    // A conversation to resume: reviveSession types the resume itself, nothing fresh.
    expect(f.typed).toHaveLength(1);
  });

  it('revived with no conversation yet, it gets a fresh claude', async () => {
    const f = fake();
    insertSession(row('m-old', { role: 'manager' }));
    await lifecycle.startManager(f.deps);
    expect(f.revived).toEqual(['m-old']);
    expect(f.typed.map((t) => t.id)).toEqual(['m-old']);
  });

  it('comes back at a plain boot when it is on, and refreshes its CLAUDE.md', async () => {
    const f = fake();
    insertSession(row('m-old', { role: 'manager', claudeSessionId: '0b3c1f7e-5a2d-4c8e-9f10-7d6e5c4b3a21' }));
    saveManagerSettings({ enabled: true });
    writeFileSync(source, '# You are the factory manager\nv3\n');
    expect(await lifecycle.reviveManagerAtBoot(f.deps)).toBe('m-old');
    expect(f.revived).toEqual(['m-old']);
    expect(readFileSync(join(managerDir(), INSTRUCTIONS_FILE), 'utf-8')).toContain('v3');
  });

  it('stays parked at boot when it is off, and a refused revive never throws', async () => {
    const f = fake();
    insertSession(row('m-old', { role: 'manager' }));
    expect(await lifecycle.reviveManagerAtBoot(f.deps)).toBeNull();
    expect(f.revived).toEqual([]);
    saveManagerSettings({ enabled: true });
    f.deps.reviveSession = () => {
      throw new Error('Failed to start shell');
    };
    expect(await lifecycle.reviveManagerAtBoot(f.deps)).toBeNull();
  });

  it('a new account moves its conversation and revives it where it was running', async () => {
    const f = fake();
    const id = await lifecycle.startManager(f.deps);
    getDatabase().prepare('UPDATE sessions SET claude_session_id = ? WHERE id = ?').run('0b3c1f7e-5a2d-4c8e-9f10-7d6e5c4b3a21', id);
    await lifecycle.setManagerAccount(f.deps, 'work');
    expect(f.moved).toEqual([{ id, account: 'work' }]);
    expect(f.revived).toEqual([id]);
    expect(managerSettings().account).toBe('work');
  });

  it('a refused account move saves nothing', async () => {
    const f = fake();
    const id = await lifecycle.startManager(f.deps);
    getDatabase().prepare('UPDATE sessions SET claude_session_id = ? WHERE id = ?').run('0b3c1f7e-5a2d-4c8e-9f10-7d6e5c4b3a21', id);
    f.deps.changeAccount = vi.fn().mockRejectedValue(new Error('not logged in'));
    await expect(lifecycle.setManagerAccount(f.deps, 'work')).rejects.toThrow('not logged in');
    expect(managerSettings().account).toBe('personal');
  });
});

describe('the pinned row is never renamed, moved, or deleted while on', () => {
  it('refuses for the manager only', async () => {
    insertSession(row('m', { role: 'manager' }));
    insertSession(row('s'));
    saveManagerSettings({ enabled: true });
    expect(managerRowRefusal('m', 'rename')).toMatch(/keeps its name/);
    expect(managerRowRefusal('m', 'move')).toMatch(/pinned/);
    expect(managerRowRefusal('m', 'delete')).toMatch(/Turn the manager off/);
    saveManagerSettings({ enabled: false });
    expect(managerRowRefusal('m', 'delete')).toBeNull();
    for (const action of ['rename', 'move', 'delete'] as const) expect(managerRowRefusal('s', action)).toBeNull();
  });
});
