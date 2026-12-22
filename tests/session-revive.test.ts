import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * reviveSession() brings a stale session — a DB row that outlived its PTY when the server
 * restarted — back to life in place. These tests pin the four things that make it a revive
 * rather than a fresh session: the row keeps its identity, the persisted scrollback survives,
 * a recorded conversation is resumed, and rows that cannot be revived are refused rather
 * than silently producing a broken session.
 */

const ptys: Array<{ pid: number; write: ReturnType<typeof vi.fn>; exit?: (e: { exitCode: number }) => void }> = [];
let ptySpawnError: Error | null = null;

const createPty = vi.fn(() => {
  if (ptySpawnError) throw ptySpawnError;
  const pty: (typeof ptys)[number] & Record<string, unknown> = {
    pid: 1000 + ptys.length,
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
    // Emit once, so _injectResumeCommand's "shell is ready" debounce fires the way it does
    // in practice instead of falling through to its 5s hard fallback.
    onData: vi.fn((cb: (data: string) => void) => {
      setTimeout(() => cb('$ '), 0);
      return { dispose: vi.fn() };
    }),
    // Kept so a test can make the shell exit while the server runs.
    onExit: vi.fn((cb: (e: { exitCode: number }) => void) => {
      pty.exit = cb;
      return { dispose: vi.fn() };
    }),
  };
  ptys.push(pty);
  return pty;
});

const writeToPty = vi.fn();

// Preflight reads the account's real login; these tests launch nothing real.
// A terminated row is revived only while its transcript exists; none does unless a test says so.
const findTranscript = vi.fn(
  (_cwd: string, _id: string, _account?: string | null): { path: string; account: string } | null => null
);
// No track holds a row's folder here unless a test sets one: a read-only peer's was landed.
vi.mock('../src/server/projects/track-store.js', async (actual) => ({ ...(await actual<object>()), trackBranchContaining: () => trackBranch }));
let trackBranch: { id: string; projectCwd: string; landedAt: string | null } | null = null;
const withoutMcp = vi.hoisted(() => vi.fn<(flags: string[], cwd: string) => Promise<string[]>>());
vi.mock('../src/server/codex/mcp.js', () => ({ withoutMcp }));
vi.mock('../src/server/accounts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server/accounts.js')>()),
  assertAccountReady: vi.fn(),
  findTranscript: (cwd: string, id: string, account?: string | null) => findTranscript(cwd, id, account),
}));
// Which project a worktree belongs to is read from the DB, which these tests don't open.
vi.mock('../src/server/projects/worktree-owner.js', () => ({
  projectCwdFor: vi.fn((cwd: string | undefined) => cwd),
}));

vi.mock('../src/server/sessions/pty-handler.js', async () => {
  // ScrollbackBuffer is real: the seeding assertion is only meaningful against the real one.
  const actual = await vi.importActual<typeof import('../src/server/sessions/pty-handler.js')>(
    '../src/server/sessions/pty-handler.js'
  );
  return {
    ...actual,
    createPty: (...args: unknown[]) => createPty(...(args as [])),
    writeToPty: (...args: unknown[]) => writeToPty(...(args as [])),
    killPty: (...args: unknown[]) => killPty(...(args as [])),
    resizePty: vi.fn(),
  };
});

const rows = new Map<string, Record<string, unknown>>();
const updateSession = vi.fn((id: string, patch: Record<string, unknown>) => {
  const row = rows.get(id);
  if (row) Object.assign(row, patch);
});
const logSessionEvent = vi.fn();

const insertSession = vi.fn();
const launchProfileForTranscript = vi.fn(
  (_id: string): { permissionMode: string | null; mcpServers: string[]; access?: string | null } | null => null
);
const countActiveSessions = vi.fn(() => rows.size);

vi.mock('../src/server/db/queries.js', () => ({
  insertSession: (...args: unknown[]) => insertSession(...(args as [])),
  launchProfileForTranscript: (id: string) => launchProfileForTranscript(id),
  accountForTranscript: vi.fn(() => null),
  updateSession: (...args: unknown[]) => updateSession(...(args as [string, Record<string, unknown>])),
  getAllSessions: vi.fn(() => []),
  deleteSession: vi.fn(),
  getSession: vi.fn((id: string) => rows.get(id) ?? null),
  countActiveSessions: () => countActiveSessions(),
  logSessionEvent: (...args: unknown[]) => logSessionEvent(...(args as [])),
  getMaxSessionSortOrder: vi.fn(() => 0),
  clearForkFlag: vi.fn(),
  getUnloggedSessionsForLog: vi.fn(() => []),
}));

const restoreScrollbackRaw = vi.fn((): string => '');
const killPty = vi.fn();

vi.mock('../src/server/sessions/persistence.js', () => ({
  isTmuxAvailable: vi.fn(() => Promise.resolve(false)),
  createTmuxSession: vi.fn(),
  killTmuxSession: vi.fn(),
  persistScrollback: vi.fn(),
  restoreScrollback: vi.fn(() => [] as string[]),
  restoreScrollbackRaw: () => restoreScrollbackRaw(),
}));

vi.mock('../src/server/sessions/project-log.js', () => ({
  generateSessionLog: vi.fn(() => Promise.resolve()),
  anyDirtyFileTouchedSince: vi.fn(() => false),
}));

vi.mock('../src/server/config.js', () => ({
  getConfig: vi.fn(() => ({
    sessions: { maxSessions: 10, defaultShell: undefined, idleTimeoutMinutes: 0 },
    persistence: { scrollbackLines: 1000, dataDir: '/tmp/test' },
    projectLog: { enabled: false },
  })),
  loadConfig: vi.fn(),
}));

vi.mock('../src/server/utils/platform.js', () => ({
  getDefaultShell: vi.fn(() => '/bin/bash'),
  getShellArgs: vi.fn(() => []),
  isWindows: vi.fn(() => false),
  getPlatform: vi.fn(() => 'linux'),
}));

vi.mock('../src/server/utils/logger.js', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
}));

import { createSessionManager } from '../src/server/sessions/manager.js';
import { SNAPSHOT_MARKER } from '../src/server/sessions/screen-mirror.js';

const STALE_ID = '11111111-1111-4111-8111-111111111111';
const CLAUDE_ID = '22222222-2222-4222-8222-222222222222';

function staleRow(overrides: Record<string, unknown> = {}) {
  return {
    id: STALE_ID,
    name: 'claude-remote',
    shell: '/bin/bash',
    cwd: '/home/albert/NodeProjects/claude-remote',
    createdAt: '2026-09-17T10:00:00.000Z',
    lastAccessedAt: '2026-09-17T18:00:00.000Z',
    ownerId: 'albert',
    // shutdown() parks sessions as 'idle', not 'terminated', precisely so they can come back.
    status: 'idle',
    cols: 120,
    rows: 40,
    tmuxSession: null,
    categoryId: 'cat-1',
    sortOrder: 7,
    claudeSessionId: null,
    isFork: false,
    forkJsonlPath: null,
    account: 'personal',
    ...overrides,
  };
}

let manager: ReturnType<typeof createSessionManager>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  trackBranch = null;
  ptys.length = 0;
  ptySpawnError = null;
  rows.clear();
  restoreScrollbackRaw.mockReturnValue('');
  // clearAllMocks keeps a mockReturnValue, which would leak a found transcript into later tests.
  findTranscript.mockReturnValue(null);
  updateSession.mockImplementation((id: string, patch: Record<string, unknown>) => {
    const row = rows.get(id);
    if (row) Object.assign(row, patch);
  });
  manager = createSessionManager();
});

describe('reviveSession — a Codex session', () => {
  const CODEX_ID = '33333333-3333-4333-8333-333333333333';
  const typed = async () => {
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    return writeToPty.mock.calls.map((c) => c[1]);
  };

  it('resumes its own conversation, without asking for a Claude login', async () => {
    const { assertAccountReady } = await import('../src/server/accounts.js');
    rows.set(STALE_ID, staleRow({ agentKind: 'codex', codexSessionId: CODEX_ID }));
    manager.reviveSession({ id: STALE_ID });
    expect(createPty).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex' }));
    expect(assertAccountReady).not.toHaveBeenCalled();
    expect(await typed()).toEqual([`codex resume --no-daemon ${CODEX_ID}\r`]);
  });

  it('refuses a read-only Codex peer with no notes folder before any terminal opens', async () => {
    // Its track is gone here, so its read-only sandbox can't be made; a builder's would let it write.
    rows.set(STALE_ID, staleRow({ agentKind: 'codex', codexSessionId: CODEX_ID, access: 'read', spawnedBy: 'p' }));
    await expect(manager.reviveChecked({ id: STALE_ID })).rejects.toThrow(/no notes folder/);
    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/reviveChecked/);
    expect(createPty).not.toHaveBeenCalled();
  });

  it('revives a read-only Codex peer without MCP servers, and not at all when they can’t be turned off', async () => {
    trackBranch = { id: 'tb-1', projectCwd: 'C:/p', landedAt: null };
    rows.set(STALE_ID, staleRow({ agentKind: 'codex', codexSessionId: CODEX_ID, access: 'read', spawnedBy: 'p' }));
    withoutMcp.mockRejectedValueOnce(new Error('codex mcp list timed out'));
    await expect(manager.reviveChecked({ id: STALE_ID })).rejects.toThrow(/timed out/);
    expect(createPty).not.toHaveBeenCalled();
    withoutMcp.mockImplementationOnce(async (flags) => [...flags, '-c', 'mcp_servers.x.enabled=false']);
    await manager.reviveChecked({ id: STALE_ID });
    const [line] = await typed();
    expect(line).toMatch(/--ask-for-approval never .*default_permissions=crpeer -c mcp_servers\.x\.enabled=false [0-9a-f-]{36}\r$/);
  });

  it('never resumes Claude from an id on a Codex row, and only respawns the shell without one', async () => {
    rows.set(STALE_ID, staleRow({ agentKind: 'codex', claudeSessionId: CLAUDE_ID }));
    manager.reviveSession({ id: STALE_ID });
    await new Promise((r) => setTimeout(r, 150)); // past the 100 ms typing debounce: nothing to wait for
    expect(writeToPty).not.toHaveBeenCalled();
  });
});

describe('reviveSession — the row keeps its identity', () => {
  it('reuses the same id, name, cwd and shell rather than creating a new session', () => {
    rows.set(STALE_ID, staleRow());

    const session = manager.reviveSession({ id: STALE_ID });

    expect(session.id).toBe(STALE_ID);
    expect(session.name).toBe('claude-remote');
    expect(session.cwd).toBe('/home/albert/NodeProjects/claude-remote');
    expect(session.shell).toBe('/bin/bash');
    // Only one row exists: revive must not insert a second "Resume: ..." session.
    expect(rows.size).toBe(1);
  });

  it('spawns the PTY with the row id as CLAUDE_REMOTE_SESSION_ID so hooks keep pointing here', () => {
    rows.set(STALE_ID, staleRow());

    manager.reviveSession({ id: STALE_ID });

    expect(createPty).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/home/albert/NodeProjects/claude-remote',
        shell: '/bin/bash',
        env: expect.objectContaining({ CLAUDE_REMOTE_SESSION_ID: STALE_ID }),
      })
    );
  });

  it('marks the row active again and records a revived event', () => {
    rows.set(STALE_ID, staleRow());

    manager.reviveSession({ id: STALE_ID });

    expect(rows.get(STALE_ID)?.status).toBe('active');
    expect(logSessionEvent).toHaveBeenCalledWith(STALE_ID, 'revived', expect.any(String));
    expect(manager.getSession(STALE_ID)).toBeDefined();
  });

  it('falls back to the stored dimensions when the client sends none', () => {
    rows.set(STALE_ID, staleRow());

    const session = manager.reviveSession({ id: STALE_ID });

    expect(session.cols).toBe(120);
    expect(session.rows).toBe(40);
  });
});

describe('reviveSession — the conversation', () => {
  it('injects `claude --resume` for a row that recorded a Claude session', async () => {
    rows.set(STALE_ID, staleRow({ claudeSessionId: CLAUDE_ID }));

    manager.reviveSession({ id: STALE_ID });

    // The injection is debounced 100ms behind the shell's first output.
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    // Under its claude-remote name, so `ListAgents` still shows it after the restart.
    expect(writeToPty).toHaveBeenCalledWith(expect.anything(), `claude --resume ${CLAUDE_ID} --name "claude-remote"\r`);
  });

  it("re-applies a started session's profile: its permission mode and no MCP servers", async () => {
    // Without it a revived child comes back in the default mode with the user's whole MCP
    // roster, re-read on every turn (project/lean-started-sessions.md).
    rows.set(STALE_ID, staleRow({ claudeSessionId: CLAUDE_ID, spawnedBy: 'parent', permissionMode: 'auto', mcpServers: [] }));

    manager.reviveSession({ id: STALE_ID });

    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty).toHaveBeenCalledWith(
      expect.anything(),
      `claude --permission-mode auto --strict-mcp-config --resume ${CLAUDE_ID} --name "claude-remote"\r`
    );
  });

  it("re-applies a read-only peer's access: its settings and the tools it never asks for", async () => {
    rows.set(STALE_ID, staleRow({ claudeSessionId: CLAUDE_ID, spawnedBy: 'parent', permissionMode: 'auto', mcpServers: [], access: 'read' }));

    manager.reviveSession({ id: STALE_ID });

    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty.mock.calls[0][1]).toMatch(
      new RegExp(`^claude --permission-mode auto --strict-mcp-config --settings "[^"]+/peer-settings/${STALE_ID}\\.json" --allowedTools WebFetch WebSearch Read (--add-dir "[^"]+" )?--resume ${CLAUDE_ID} `)
    );
  });

  it('injects nothing for a plain shell row, which just gets its shell back', async () => {
    rows.set(STALE_ID, staleRow({ claudeSessionId: null }));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      manager.reviveSession({ id: STALE_ID });

      // Past the shell's output, the debounce behind it and injectCommand's 5s fallback.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(writeToPty).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

/** What an attach would replay: the screen once the mirror has caught up. */
function scrollbackOf(id: string): Promise<string> {
  return new Promise((resolve) => manager.withScrollback(id, resolve));
}

describe('reviveSession — persisted scrollback', () => {
  it('seeds the fresh screen so the pre-restart output is not silently dropped', async () => {
    rows.set(STALE_ID, staleRow());
    // A legacy raw log, from before snapshots: replayed with the CRLF join it always had.
    restoreScrollbackRaw.mockReturnValue('$ npm test\n336 passed');

    manager.reviveSession({ id: STALE_ID });

    // _initSessionPty installs an empty screen and getScrollback() prefers the in-memory one,
    // so without the seed this would come back empty.
    expect(await scrollbackOf(STALE_ID)).toMatch(/\$ npm test\r\n336 passed/);
  });

  it('keeps an unterminated final line', async () => {
    rows.set(STALE_ID, staleRow());
    // No trailing newline: a shell prompt left mid-line is the normal case.
    restoreScrollbackRaw.mockReturnValue('$ npm test\n336 passed\n$ ');

    manager.reviveSession({ id: STALE_ID });

    expect(await scrollbackOf(STALE_ID)).toMatch(/336 passed\r\n\$/);
  });

  it('replays a stored snapshot at the size it was drawn at', async () => {
    rows.set(STALE_ID, staleRow({ cols: 20, rows: 5 }));
    // \x1b[1;5H moves within rows drawn at 20 columns.
    restoreScrollbackRaw.mockReturnValue(`${SNAPSHOT_MARKER}abcdefghij\r\nsecond\x1b[1;5HX`);

    manager.reviveSession({ id: STALE_ID, cols: 40, rows: 5 });

    const replay = await scrollbackOf(STALE_ID);
    expect(replay).toContain('abcdXfghij');
    expect(replay).toContain('second');
    expect(replay).not.toContain(SNAPSHOT_MARKER);
  });

  it('survives a hard kill, where nothing was persisted', async () => {
    rows.set(STALE_ID, staleRow());
    restoreScrollbackRaw.mockReturnValue('');

    manager.reviveSession({ id: STALE_ID });

    expect(await scrollbackOf(STALE_ID)).toBe('');
  });
});

describe('reviveSession — refusals', () => {
  it('refuses an unknown session', () => {
    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/not found/i);
  });

  it('refuses a session that is already running', () => {
    rows.set(STALE_ID, staleRow());
    manager.reviveSession({ id: STALE_ID });

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/already running/i);
    expect(ptys).toHaveLength(1);
  });

  it('refuses a terminated plain shell, which has no conversation to resume', () => {
    rows.set(STALE_ID, staleRow({ status: 'terminated' }));

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/terminated/i);
    expect(createPty).not.toHaveBeenCalled();
  });

  it('refuses a fork, whose transcript is unlinked at boot', () => {
    rows.set(STALE_ID, staleRow({ isFork: true, claudeSessionId: CLAUDE_ID }));

    // Reviving would run `claude --resume` against a JSONL cleanupOrphanedForkFiles deleted.
    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/fork/i);
    expect(createPty).not.toHaveBeenCalled();
  });

  it('names the directory when the cwd is gone instead of falling back to home', () => {
    rows.set(STALE_ID, staleRow());
    ptySpawnError = new Error('chdir failed');

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(
      /Failed to start shell in \/home\/albert\/NodeProjects\/claude-remote/
    );
    // A failed revive leaves the row stale, not half-alive.
    expect(manager.getSession(STALE_ID)).toBeUndefined();
  });

  it('kills the PTY when recording the revive fails, rather than orphaning it', () => {
    rows.set(STALE_ID, staleRow());
    updateSession.mockImplementation(() => {
      throw new Error('database is locked');
    });

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/database is locked/);
    // The caller was told it failed, so nothing may still be running behind its back.
    expect(killPty).toHaveBeenCalledTimes(1);
    expect(manager.getSession(STALE_ID)).toBeUndefined();
  });

  it('does not re-check maxSessions, which a stale row already counts toward', () => {
    // Ten rows = the configured cap. Every one of them is stale after a restart; if revive
    // checked the cap, none of them could ever be brought back.
    for (let i = 0; i < 10; i++) {
      const id = `0000000${i}-1111-4111-8111-111111111111`;
      rows.set(id, staleRow({ id }));
    }

    expect(() => manager.reviveSession({ id: '00000003-1111-4111-8111-111111111111' })).not.toThrow();
  });
});

describe('reviveSession — a terminated conversation', () => {
  // A Windows reboot kills every shell while the server still runs, so handleSessionExit
  // writes 'terminated' before shutdown() could park the row 'idle'. The transcript is intact.
  beforeEach(() => {
    findTranscript.mockReturnValue({ path: `/t/${CLAUDE_ID}.jsonl`, account: 'personal' });
  });

  it('resumes it in place, like a stale row', async () => {
    rows.set(STALE_ID, staleRow({ status: 'terminated', claudeSessionId: CLAUDE_ID }));

    const session = manager.reviveSession({ id: STALE_ID });

    expect(session.id).toBe(STALE_ID);
    expect(rows.get(STALE_ID)?.status).toBe('active');
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty.mock.calls[0][1]).toContain(`--resume ${CLAUDE_ID}`);
  });

  it('takes a slot, since a terminated row is not counted toward maxSessions', () => {
    rows.set(STALE_ID, staleRow({ status: 'terminated', claudeSessionId: CLAUDE_ID }));
    countActiveSessions.mockReturnValueOnce(10);

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/maximum session limit/i);
    expect(createPty).not.toHaveBeenCalled();
  });

  it('refuses one whose transcript Claude Code has since deleted', () => {
    rows.set(STALE_ID, staleRow({ status: 'terminated', claudeSessionId: CLAUDE_ID }));
    findTranscript.mockReturnValue(null);

    // Otherwise: a live shell holding a slot, with a failed `claude --resume` in it.
    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/transcript no longer exists/i);
    expect(createPty).not.toHaveBeenCalled();
    expect(findTranscript).toHaveBeenCalledWith('/home/albert/NodeProjects/claude-remote', CLAUDE_ID, 'personal');
  });
});

describe('reviveSession — a shell that exited while the server ran', () => {
  beforeEach(() => {
    findTranscript.mockReturnValue({ path: `/t/${CLAUDE_ID}.jsonl`, account: 'personal' });
  });
  // Each revive of the conversation types `claude --resume` once its debounce has passed; wait
  // for every one of them, or it shows up as the next test's first writeToPty call.
  afterEach(async () => {
    const resumes = rows.get(STALE_ID)?.claudeSessionId ? ptys.length : 0;
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalledTimes(resumes), { timeout: 2000 });
  });

  function exitedSession() {
    rows.set(STALE_ID, staleRow({ claudeSessionId: CLAUDE_ID }));
    manager.reviveSession({ id: STALE_ID });
    const [first] = ptys;
    first.exit?.({ exitCode: 0 });
    return first;
  }

  it('replaces it in place instead of refusing it as running', () => {
    exitedSession();
    expect(rows.get(STALE_ID)?.status).toBe('terminated');
    expect(manager.getSession(STALE_ID)?.status).toBe('terminated');

    const revived = manager.reviveSession({ id: STALE_ID });

    expect(ptys).toHaveLength(2);
    expect(manager.getSession(STALE_ID)).toBe(revived);
    expect(revived.status).toBe('active');
    expect(rows.get(STALE_ID)?.status).toBe('active');
  });

  it('keeps its in-memory scrollback, which only Windows persists at exit', async () => {
    const pty = exitedSession();
    // Output written through the first PTY's onData before it exited.
    const onData = (pty as unknown as { onData: ReturnType<typeof vi.fn> }).onData;
    onData.mock.calls[0][0]('line from before exit\r\n');
    // Wait for the mirror to apply it: revive reads the exited screen synchronously.
    await scrollbackOf(STALE_ID);

    manager.reviveSession({ id: STALE_ID });

    expect(await scrollbackOf(STALE_ID)).toContain('line from before exit');
    // Read from memory, not the DB: only the first revive (of the stale row) reached for it.
    expect(restoreScrollbackRaw).toHaveBeenCalledTimes(1);
  });

  it('keeps the browsers attached to it, which then see the new shell', () => {
    exitedSession();
    const seen: string[] = [];
    manager.onData(STALE_ID, (d) => seen.push(d));
    manager.addClient(STALE_ID, 'client-1');

    const revived = manager.reviveSession({ id: STALE_ID });
    const onData = (ptys[1] as unknown as { onData: ReturnType<typeof vi.fn> }).onData;
    onData.mock.calls[0][0]('fresh output');

    expect(seen).toContain('fresh output');
    expect(revived.connectedClients.has('client-1')).toBe(true);
  });

  it('tells onAnyExit listeners, so every sidebar can show the play button', () => {
    const exited: string[] = [];
    manager.onAnyExit((id) => exited.push(id));

    exitedSession();

    expect(exited).toEqual([STALE_ID]);
  });

  it('still refuses an exited plain shell, which has nothing to resume', () => {
    rows.set(STALE_ID, staleRow());
    manager.reviveSession({ id: STALE_ID });
    ptys[0].exit?.({ exitCode: 0 });

    expect(() => manager.reviveSession({ id: STALE_ID })).toThrow(/no conversation/i);
  });
});

describe("openClaudeSession — a started session's transcript", () => {
  it("resumes with its profile, on a row of the user's own", async () => {
    launchProfileForTranscript.mockReturnValueOnce({ permissionMode: 'acceptEdits', mcpServers: [] });

    await manager.openClaudeSession({ claudeSessionId: CLAUDE_ID, cwd: '/home/albert/wt', mode: 'resume' });

    expect(launchProfileForTranscript).toHaveBeenCalledWith(CLAUDE_ID);
    const inserted = insertSession.mock.calls[0][0] as Record<string, unknown>;
    expect(inserted).toMatchObject({ permissionMode: 'acceptEdits', mcpServers: [] });
    // Not the parent's: it must not count against its limit or be landable by it.
    expect(inserted.spawnedBy).toBeUndefined();
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty.mock.calls[0][1]).toMatch(
      new RegExp(`^claude --permission-mode acceptEdits --strict-mcp-config --resume ${CLAUDE_ID} `)
    );
  });

  it("resumes a read-only peer's transcript read-only, on a row that keeps the access", async () => {
    launchProfileForTranscript.mockReturnValueOnce({ permissionMode: 'auto', mcpServers: [], access: 'read' });

    await manager.openClaudeSession({ claudeSessionId: CLAUDE_ID, cwd: '/home/albert/wt', mode: 'resume' });

    expect(insertSession.mock.calls[0][0]).toMatchObject({ access: 'read' });
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty.mock.calls[0][1]).toMatch(/^claude --permission-mode auto --strict-mcp-config --settings "[^"]+" --allowedTools WebFetch WebSearch Read /);
  });

  it('resumes any other transcript with the full profile', async () => {
    await manager.openClaudeSession({ claudeSessionId: CLAUDE_ID, cwd: '/home/albert/wt', mode: 'resume' });

    expect(insertSession.mock.calls[0][0]).toMatchObject({ permissionMode: null, mcpServers: null });
    await vi.waitFor(() => expect(writeToPty).toHaveBeenCalled(), { timeout: 2000 });
    expect(writeToPty.mock.calls[0][1]).toMatch(new RegExp(`^claude --resume ${CLAUDE_ID} `));
  });
});
