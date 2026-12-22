import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PassThrough } from 'stream';
import { createServer } from 'http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawn } from 'child_process';

/**
 * Codex sessions and limits (docs/codex-sessions.md). Codex itself is always faked: nothing
 * here may start the real one or touch the user's ~/.codex.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'cr-codex-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase } = await import('../src/server/db/schema.js');
const q = await import('../src/server/db/queries.js');
const { sessionToInfo } = await import('../src/server/websocket/connections.js');
const { registerCodexRoutes } = await import('../src/server/codex/routes.js');
const { applyHookReport, codexStatusOf, parseHookReport, resetCodexStatus } = await import('../src/server/codex/status.js');
const { codexOnPath, codexTerminalEnv, codexInstalled, pathWithoutStorePwsh } = await import('../src/server/codex/install.js');
const { CodexLimitsReader, parseLimits } = await import('../src/server/codex/limits.js');
const { askLimits, readFromAppServer } = await import('../src/server/codex/app-server.js');
const { codexAgent, codexPromptDelivery, codexResumeLine, CODEX_START_LINE } = await import('../src/server/sessions/codex-agent.js');
const { agentFor } = await import('../src/server/sessions/agents.js');
const { reviveRefusal } = await import('../src/server/sessions/revivable.js');
const { moveBlockedReason } = await import('../src/server/sessions/account-move.js');
const { sessionMessage } = await import('../src/server/push/push.js');
const { refuseCrossAgent } = await import('../src/server/agent/agent-common.js');

const CODEX_ID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER_ID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const HOOK = join(__dirname, '..', 'scripts', 'codex-hook.mjs');

beforeEach(() => {
  loadConfig();
  initDatabase();
  resetCodexStatus('s-codex');
});
afterEach(() => closeDatabase());
process.on('exit', () => rmSync(dataDir, { recursive: true, force: true }));

function row(id: string, over: Record<string, unknown> = {}) {
  const now = new Date().toISOString();
  q.deleteSession(id);
  q.insertSession({
    id, name: id, shell: 'cmd', cwd: dataDir, createdAt: now, lastAccessedAt: now, ownerId: null, status: 'terminated',
    cols: 80, rows: 24, tmuxSession: null, categoryId: null, sortOrder: 0, claudeSessionId: null, isFork: false,
    forkJsonlPath: null, account: 'personal', ...over,
  } as never);
  return q.getSession(id)!;
}

describe('the stored row', () => {
  it('takes its status with it when it is deleted', async () => {
    const { sessionManager } = await import('../src/server/sessions/manager.js');
    row('s-codex', { agentKind: 'codex' });
    applyHookReport('s-codex', null, { event: 'UserPromptSubmit', codexSessionId: CODEX_ID, source: null, messageIds: [], opening: false });
    expect(codexStatusOf('s-codex')).toBe('working');
    await sessionManager.deleteSession('s-codex');
    expect(codexStatusOf('s-codex')).toBe('unknown');
  });

  it('is claude unless said otherwise, and keeps a Codex id out of claude_session_id', () => {
    expect(row('s-claude').agentKind).toBe('claude');
    row('s-codex', { agentKind: 'codex' });
    q.setCodexSessionId('s-codex', CODEX_ID);
    const codex = q.getSession('s-codex')!;
    expect(codex).toMatchObject({ agentKind: 'codex', codexSessionId: CODEX_ID, claudeSessionId: null });
    // What reads Claude's id finds nothing: SESSION-LOG's sweep and a history Resume.
    expect(q.getUnloggedSessionsForLog().map((s) => s.id)).not.toContain('s-codex');
    expect(q.accountForTranscript(CODEX_ID)).toBeNull();
  });

  it('never puts a Codex id on a Claude row', () => {
    row('s-claude');
    q.setCodexSessionId('s-claude', CODEX_ID);
    expect(q.getSession('s-claude')!.codexSessionId).toBeNull();
  });

  it('can be revived with a conversation, and never moves between Claude accounts', () => {
    const plain = row('s-codex', { agentKind: 'codex' });
    expect(reviveRefusal(plain, false)).toMatch(/no conversation/);
    expect(reviveRefusal({ ...plain, codexSessionId: CODEX_ID }, false)).toBeNull();
    expect(reviveRefusal({ ...plain, status: 'idle' }, false)).toBeNull();
    expect(moveBlockedReason(plain)).toMatch(/Codex login/);
  });

  it('carries its kind and status to the clients only while it runs', () => {
    const r = row('s-codex', { agentKind: 'codex', codexSessionId: CODEX_ID });
    expect(sessionToInfo({ ...r, status: 'active', attachable: true })).toMatchObject({ agentKind: 'codex', codexSessionId: CODEX_ID, agentStatus: 'unknown' });
    expect(sessionToInfo({ ...r, status: 'idle', attachable: false }).agentStatus).toBeNull();
    expect(sessionToInfo({ ...row('s-claude'), status: 'active', attachable: true })).toMatchObject({ agentKind: 'claude', agentStatus: null });
  });
});

describe('launch lines', () => {
  it('always carry --no-daemon and never a trust bypass', () => {
    for (const line of [CODEX_START_LINE, codexResumeLine(CODEX_ID)]) {
      expect(line).toContain('--no-daemon');
      expect(line).not.toContain('dangerously');
    }
    expect(codexResumeLine(CODEX_ID)).toBe(`codex resume --no-daemon ${CODEX_ID}`);
  });

  it("give a started session its sandbox on resume too, and the user's own none", async () => {
    const line = async (spawnedBy: string | null) => {
      const row = { agentKind: 'codex' as const, cwd: 'C:/p', spawnedBy };
      return codexAgent.resumeLine({ id: 's', name: 'n', cwd: 'C:/p', account: 'a' }, row, CODEX_ID, await codexAgent.prepareResume!(row));
    };
    expect(await line('parent')).toMatch(/^codex resume --no-daemon --sandbox workspace-write .*network_access=true [0-9a-f-]{36}$/);
    expect(await line(null)).toBe(`codex resume --no-daemon ${CODEX_ID}`);
  });

  it('refuse to type anything that is not a plain id', () => {
    for (const bad of ['', 'x & calc', `${CODEX_ID} & calc`, `${CODEX_ID}\r`]) expect(() => codexResumeLine(bad)).toThrow();
  });
});

describe('hook reports', () => {
  const report = (event: string, codexSessionId = CODEX_ID, source?: string) => parseHookReport({ event, codexSessionId, source })!;

  it('take the id from any event', () => {
    for (const event of ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Stop']) {
      expect(applyHookReport('s-codex', null, report(event)).storeId).toBe(CODEX_ID);
    }
    expect(applyHookReport('s-codex', CODEX_ID, report('Stop')).storeId).toBeNull();
  });

  it('say what the session is doing', () => {
    const after = (event: string, source?: string) => {
      applyHookReport('s-codex', CODEX_ID, report(event, CODEX_ID, source));
      return codexStatusOf('s-codex');
    };
    expect(codexStatusOf('s-codex')).toBe('unknown');
    expect(after('SessionStart', 'startup')).toBe('idle');
    expect(after('UserPromptSubmit')).toBe('working');
    expect(after('SessionStart', 'compact')).toBe('working');
    expect(after('Interrupt')).toBe('idle');
    expect(after('SessionEnd')).toBe('ended');
  });

  it('notify on an approval question and a finished turn only', () => {
    const notify = (event: string) => applyHookReport('s-codex', CODEX_ID, report(event)).notify;
    expect(notify('PermissionRequest')).toBe('needs-input');
    expect(notify('Stop')).toBe('completed');
    expect(notify('Interrupt')).toBeNull();
    expect(notify('UserPromptSubmit')).toBeNull();
  });

  it('ignore the late end of a conversation already left', () => {
    applyHookReport('s-codex', CODEX_ID, report('SessionStart'));
    expect(applyHookReport('s-codex', CODEX_ID, report('SessionEnd', OTHER_ID)).storeId).toBeNull();
    expect(codexStatusOf('s-codex')).toBe('idle');
  });

  it('are refused when malformed', () => {
    expect(parseHookReport({ event: 'PreToolUse', codexSessionId: CODEX_ID })).toBeNull();
    expect(parseHookReport({ event: 'Stop', codexSessionId: 'a; rm' })).toBeNull();
    expect(parseHookReport(null)).toBeNull();
  });
});

describe('POST /api/agent/codex-hook', () => {
  let app: FastifyInstance;
  const deps = {
    sessionForToken: (t: string) => ({ good: 's-codex', claude: 's-claude' })[t] ?? null,
    getSession: q.getSession,
    setCodexSessionId: q.setCodexSessionId,
    notify: vi.fn(),
    rowChanged: vi.fn(),
    installed: () => true,
    limits: { current: vi.fn() },
  };
  const post = (token: string | null, payload: object, remoteAddress = '127.0.0.1') =>
    app.inject({ method: 'POST', url: '/api/agent/codex-hook', remoteAddress, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });

  beforeEach(() => {
    vi.clearAllMocks();
    row('s-codex', { agentKind: 'codex' });
    row('s-claude');
    app = Fastify();
    registerCodexRoutes(app, deps);
  });
  afterEach(() => app.close());

  it('stores the id, notifies and refreshes the row', async () => {
    const res = await post('good', { event: 'Stop', codexSessionId: CODEX_ID });
    expect(res.json()).toEqual({ applied: true });
    expect(q.getSession('s-codex')!.codexSessionId).toBe(CODEX_ID);
    expect(deps.notify).toHaveBeenCalledWith('s-codex', 'completed');
    expect(deps.rowChanged).toHaveBeenCalledWith('s-codex');
  });

  it('refuses a missing token and any address but loopback', async () => {
    expect((await post(null, { event: 'Stop', codexSessionId: CODEX_ID })).statusCode).toBe(401);
    expect((await post('good', { event: 'Stop', codexSessionId: CODEX_ID }, '100.1.2.3')).statusCode).toBe(403);
    expect(q.getSession('s-codex')!.codexSessionId).toBeNull();
  });

  it('leaves a Claude session alone when codex runs inside it', async () => {
    expect((await post('claude', { event: 'Stop', codexSessionId: CODEX_ID })).json()).toEqual({ applied: false });
    expect(q.getSession('s-claude')).toMatchObject({ claudeSessionId: null, codexSessionId: null });
    expect(deps.notify).not.toHaveBeenCalled();
  });
});

describe('whether a started Codex got its prompt', () => {
  const NOW = Date.parse('2026-12-22T12:00:00Z');
  const screen = (...lines: string[]) => () =>
    ({ cols: 80, rows: lines.length, buffer: { active: { baseY: 0, cursorX: 0, cursorY: 0, getLine: (y: number) => ({ translateToString: () => lines[y], getCell: () => undefined }) } } }) as never;
  const ask = (over: object, on = screen('')) => codexPromptDelivery({ createdAt: '2026-12-22T11:50:00Z', ...over }, on, NOW);

  it('believes its hook only, and words what is in the way from the screen', () => {
    expect(ask({ promptReceivedAt: '2026-12-22T11:51:00Z' })).toEqual({ state: 'received' });
    expect(ask({ createdAt: '2026-12-22T11:59:30Z' }, screen('  Trust this folder? Codex can read'))).toEqual({ state: 'pending' });
    expect(ask({}, screen('  Trust this folder? Codex can read')).detail).toMatch(/trust this project’s folder.*by itself/);
    expect(ask({}, screen('  Hooks need review', '  6 hooks are new')).detail).toMatch(/review its hooks/);
    expect(ask({}, () => null)).toMatchObject({ state: 'not-received', detail: expect.stringMatching(/install-codex-hooks/) });
    expect(ask({ codexSessionId: CODEX_ID }).detail).toMatch(/not on the prompt/);
  });

  it('is recorded from the opening prompt alone', async () => {
    row('s-codex', { agentKind: 'codex' });
    const app = Fastify();
    registerCodexRoutes(app, { sessionForToken: () => 's-codex', getSession: q.getSession, setCodexSessionId: q.setCodexSessionId, notify: vi.fn(), rowChanged: vi.fn(), installed: () => true, limits: { current: vi.fn() } } as never);
    const post = (extra: object) => app.inject({ method: 'POST', url: '/api/agent/codex-hook', remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer t' }, payload: { event: 'UserPromptSubmit', codexSessionId: CODEX_ID, ...extra } });
    await post({});
    expect(q.getSession('s-codex')!.promptReceivedAt).toBeNull();
    await post({ opening: true });
    expect(q.getSession('s-codex')!.promptReceivedAt).toMatch(/^20/);
    await app.close();
  });
});

describe('scripts/codex-hook.mjs', () => {
  const run = (env: Record<string, string>, input: object) =>
    new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [HOOK], { env: { SystemRoot: process.env.SystemRoot ?? '', ...env } });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(JSON.stringify(input));
    });

  it('sends the event and the id, never the prompt, and answers Stop with JSON', async () => {
    const got: { auth?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        got.push({ auth: req.headers.authorization, body });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const input = { hook_event_name: 'Stop', session_id: CODEX_ID, cwd: 'C:/secret', prompt: 'secret', last_assistant_message: 'secret' };
    const result = await run({ CLAUDE_REMOTE_URL: url, CLAUDE_REMOTE_TOKEN: 't', CLAUDE_REMOTE_SESSION_ID: 's' }, input);
    server.close();
    expect(result).toEqual({ code: 0, stdout: '{}\n' });
    expect(got).toHaveLength(1);
    expect(got[0].auth).toBe('Bearer t');
    expect(JSON.parse(got[0].body)).toEqual({ event: 'Stop', codexSessionId: CODEX_ID });
  });

  it('names the claude-remote messages a prompt holds, and nothing else of it', async () => {
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      req.on('data', (d) => bodies.push(String(d)));
      req.on('end', () => res.end('{}'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { codexPrompt } = await import('../src/server/messages/routes.js');
    const prompt = codexPrompt({ id: OTHER_ID, fromSession: 's', fromName: 'n', fromAgent: 'claude' }, 'secret');
    await run({ CLAUDE_REMOTE_URL: url, CLAUDE_REMOTE_TOKEN: 't', CLAUDE_REMOTE_SESSION_ID: 's' }, { hook_event_name: 'UserPromptSubmit', session_id: CODEX_ID, prompt });
    // The line a start types, for this session and for another one.
    const { codexStartCommand } = await import('../src/server/sessions/codex-agent.js');
    const opening = (id: string) => /-- "(.*)"$/.exec(codexStartCommand(`C:/d/prompts/${id}/prompt.md`, '--x'))![1];
    for (const id of ['s', 'other']) {
      await run({ CLAUDE_REMOTE_URL: url, CLAUDE_REMOTE_TOKEN: 't', CLAUDE_REMOTE_SESSION_ID: 's' }, { hook_event_name: 'UserPromptSubmit', session_id: CODEX_ID, prompt: opening(id) });
    }
    server.close();
    const base = { event: 'UserPromptSubmit', codexSessionId: CODEX_ID };
    expect(bodies.map((b) => JSON.parse(b))).toEqual([{ ...base, messageIds: [OTHER_ID] }, { ...base, opening: true }, base]);
  });

  it('is a silent success outside claude-remote and with the server down', async () => {
    const input = { hook_event_name: 'UserPromptSubmit', session_id: CODEX_ID };
    const down = { CLAUDE_REMOTE_URL: 'http://127.0.0.1:1', CLAUDE_REMOTE_TOKEN: 't', CLAUDE_REMOTE_SESSION_ID: 's' };
    expect(await Promise.all([run({}, input), run(down, input)])).toEqual([{ code: 0, stdout: '' }, { code: 0, stdout: '' }]);
  });
});

describe('scripts/install-codex-hooks.mjs', () => {
  it('adds only its own hooks, once, and takes them out again', async () => {
    const { main } = await import('../scripts/install-codex-hooks.mjs');
    const home = mkdtempSync(join(dataDir, 'home-'));
    const file = join(home, 'hooks.json');
    const theirs = { description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };
    writeFileSync(file, JSON.stringify(theirs));
    const go = (...args: string[]) => {
      const out: string[] = [];
      const code = main(['--codex-home', home, ...args], (s: string) => out.push(s), 'C:\\repo\\scripts\\codex-hook.mjs');
      return { code, out: out.join('\n') };
    };
    expect(go('--dry-run').out).toContain('would write');
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual(theirs);

    expect(go().code).toBe(0);
    const installed = JSON.parse(readFileSync(file, 'utf-8'));
    expect(Object.keys(installed.hooks).sort()).toEqual(['Interrupt', 'PermissionRequest', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
    expect(installed.hooks.Stop[0]).toEqual(theirs.hooks.Stop[0]);
    expect(installed.hooks.Stop[1].hooks[0].command).toBe('node "C:/repo/scripts/codex-hook.mjs"');
    expect(JSON.parse(readFileSync(`${file}.bak`, 'utf-8'))).toEqual(theirs);
    expect(go().out).toContain('nothing to change');

    go('--remove');
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual(theirs);
  });

  it('refuses to point the hooks into a worktree', async () => {
    const { main } = await import('../scripts/install-codex-hooks.mjs');
    const home = mkdtempSync(join(dataDir, 'home-'));
    expect(main(['--codex-home', home], () => {}, 'C:\\u\\.claude-remote\\worktrees\\tracks\\x\\scripts\\codex-hook.mjs')).toBe(1);
    expect(existsSync(join(home, 'hooks.json'))).toBe(false);
  });
});

describe('finding codex and its PATH', () => {
  const STORE = 'C:\\Users\\A\\AppData\\Local\\Microsoft\\WindowsApps';
  const has = (...files: string[]) => (p: string) => files.includes(p);

  it('looks for the CLI on PATH, and never finds it in a test run', () => {
    expect(codexOnPath('C:\\a;C:\\npm', true, has('C:\\npm\\codex.cmd'))).toBe(true);
    expect(codexOnPath('C:\\a', true, has())).toBe(false);
    expect(codexInstalled()).toBe(false);
  });

  it('drops WindowsApps only when pwsh resolves there', () => {
    const path = `C:\\a;${STORE};C:\\npm`;
    const npm = 'C:\\npm\\codex.cmd';
    expect(pathWithoutStorePwsh(path, has(`${STORE}\\pwsh.exe`, npm))).toBe('C:\\a;C:\\npm');
    expect(pathWithoutStorePwsh(path, has('C:\\a\\pwsh.exe', `${STORE}\\pwsh.exe`, npm))).toBe(path);
    expect(pathWithoutStorePwsh(path, has(npm))).toBe(path);
    // Codex itself only there: a session without codex is worse.
    expect(pathWithoutStorePwsh(path, has(`${STORE}\\pwsh.exe`, `${STORE}\\codex.exe`))).toBe(path);
  });

  it('changes the variable under its own spelling, and nothing off Windows', () => {
    const env = { Path: `${STORE};C:\\npm`, X: '1' };
    const exists = has(`${STORE}\\pwsh.exe`);
    expect(codexTerminalEnv(env, true, exists)).toEqual({ Path: 'C:\\npm', X: '1' });
    expect(codexTerminalEnv(env, false, exists)).toBe(env);
  });
});

describe('limits', () => {
  const NOW = Date.parse('2026-12-22T12:00:00Z');
  const chatgpt = { account: { type: 'chatgpt', email: 'someone@example.com', planType: 'self_serve_business_prolite', workspaceName: 'W' }, userId: 'user-1', requiresOpenaiAuth: true };
  const limits = (primary: unknown, secondary: unknown = null) => ({ rateLimits: { primary, secondary, planType: 'self_serve_business_prolite' }, accountId: 'acct-1' });

  it('keeps the windows given, by length, and drops who the account is', () => {
    const weekly = { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1798453951 };
    const reading = parseLimits({ account: chatgpt, rateLimits: limits(weekly) }, NOW)!;
    expect(reading).toEqual({ state: 'limits', windows: [{ usedPercent: 12, durationMins: 10080, resetsAt: 1798453951 }], observedAt: '2026-12-22T12:00:00.000Z' });
    expect(JSON.stringify(reading)).not.toMatch(/example|user-1|acct-1|prolite/);

    const both = parseLimits({ account: chatgpt, rateLimits: limits(weekly, { usedPercent: 3, windowDurationMins: 300, resetsAt: null }) }, NOW)!;
    expect(both.windows.map((w) => [w.durationMins, w.resetsAt])).toEqual([[300, null], [10080, 1798453951]]);
    expect(parseLimits({ account: chatgpt, rateLimits: limits(null) }, NOW)!.windows).toEqual([]);
  });

  it('tells signed out, an API key and an unusable answer apart', () => {
    const state = (account: unknown, rateLimits: unknown = null) => parseLimits({ account, rateLimits }, NOW)?.state ?? null;
    expect(state({ account: null, requiresOpenaiAuth: true })).toBe('signed-out');
    expect(state({ account: null, requiresOpenaiAuth: false })).toBe('no-allowance');
    expect(state({ account: { type: 'apiKey' }, requiresOpenaiAuth: true })).toBe('no-allowance');
    expect(state(chatgpt)).toBeNull();
    expect(state(undefined)).toBeNull();
  });

  it('reads in the background, keeps the last reading over a failure, and nothing when not installed', async () => {
    const read = vi.fn(async () => ({ account: chatgpt, rateLimits: limits({ usedPercent: 40, windowDurationMins: 10080, resetsAt: null }) }) as { account: unknown; rateLimits: unknown });
    const reader = new CodexLimitsReader(read, () => true);
    expect(reader.current(NOW)).toMatchObject({ installed: true, state: 'unknown', observedAt: null });
    await reader.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    expect(reader.current(NOW + 60_000).windows[0].usedPercent).toBe(40);
    expect(read).toHaveBeenCalledTimes(1);

    read.mockRejectedValueOnce(new Error('down'));
    reader.current(NOW + 5 * 60_000);
    await reader.refresh();
    expect(read).toHaveBeenCalledTimes(2);
    expect(reader.current(NOW + 5 * 60_000).windows[0].usedPercent).toBe(40);

    const none = vi.fn();
    expect(new CodexLimitsReader(none, () => false).current(NOW)).toEqual({ installed: false, state: 'unknown', windows: [], observedAt: null });
    expect(none).not.toHaveBeenCalled();
  });

  /** Plays Codex: answers each request with `reply`, in the order given back. */
  function fakeCodex(replies: (requests: { id?: number; method: string }[]) => object[]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const seen: { id?: number; method: string }[] = [];
    input.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        seen.push(message);
        if (message.method === 'initialize') output.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
        if (message.method === 'account/rateLimits/read') for (const r of replies(seen)) output.write(`${JSON.stringify(r)}\n`);
      }
    });
    return { input, output, seen };
  }

  it('asks the app-server and waits for both answers, whichever comes first', async () => {
    const id = (seen: { id?: number; method: string }[], method: string) => seen.find((m) => m.method === method)!.id;
    const codex = fakeCodex((seen) => [
      { method: 'remoteControl/status/changed', params: {} },
      { id: id(seen, 'account/rateLimits/read'), error: { code: -32600, message: 'someone@example.com' } },
      { id: id(seen, 'account/read'), result: { account: null, requiresOpenaiAuth: true } },
    ]);
    expect(await askLimits(codex.input, codex.output)).toEqual({ account: { account: null, requiresOpenaiAuth: true }, rateLimits: null });
    expect(codex.seen.map((m) => m.method)).toEqual(['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  });

  it('fails without quoting Codex when it errors or dies', async () => {
    const failing = fakeCodex((seen) => [{ id: seen.find((m) => m.method === 'account/read')!.id, error: { code: 1, message: 'someone@example.com' } }]);
    await expect(askLimits(failing.input, failing.output)).rejects.toThrow('account/read failed (1)');
    const dead = { input: new PassThrough(), output: new PassThrough() };
    const asked = askLimits(dead.input, dead.output);
    dead.output.end();
    await expect(asked).rejects.toThrow('without an answer');
    await expect(readFromAppServer()).rejects.toThrow('No test may start');
  });
});

describe('elsewhere', () => {
  it('a push names Codex', () => {
    expect(sessionMessage({ id: 's', name: 'n', agentKind: 'codex' }, 'completed').data.body).toBe('Codex finished in n.');
    expect(sessionMessage({ id: 's', name: 'n' }, 'completed').data.body).toBe('Claude finished in n.');
  });

  it('starting the other agent needs the setting, the same one never does', () => {
    for (const [from, to] of [['codex', 'claude'], ['claude', 'codex']] as const) {
      expect(() => refuseCrossAgent({ agentKind: from }, to, false)).toThrow(/Start sessions across agents/);
      expect(() => refuseCrossAgent({ agentKind: from }, to, true)).not.toThrow();
      expect(() => refuseCrossAgent({ agentKind: from }, from, false)).not.toThrow();
    }
  });
});
