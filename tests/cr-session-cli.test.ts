import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { createServer, type Server } from 'http';
import { join } from 'path';
import { Readable } from 'stream';
import type { AddressInfo } from 'net';
// @ts-expect-error -- a plain .mjs script with no type declarations
import { main } from '../scripts/cr-session.mjs';

/**
 * scripts/cr-session.mjs, the agent's way into the agent-sessions API. The
 * prompt arrives on stdin, from a quoted heredoc, and must reach the server
 * byte for byte; a missing prompt must fail before any request is sent.
 */

const SCRIPT = join(__dirname, '..', 'scripts', 'cr-session.mjs');
const ENV = { CLAUDE_REMOTE_URL: 'http://127.0.0.1:4399', CLAUDE_REMOTE_TOKEN: 't0ken' };
const PROMPT = 'Implement f-abc123 per "project/split-view.md".\nKeep $HOME, `ticks`, \'quotes\' and \\back\\slashes.\n\nDone.\n';

function okFetch(body: unknown = { sessionId: 's1' }) {
  return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));
}

async function run(opts: { argv: string[]; stdin?: unknown; env?: Record<string, string>; fetchImpl?: unknown }) {
  let stdout = '';
  let stderr = '';
  const code = await main({
    argv: opts.argv,
    env: opts.env ?? ENV,
    stdin: opts.stdin ?? Readable.from([PROMPT]),
    fetchImpl: opts.fetchImpl ?? okFetch(),
    out: (s: string) => (stdout += s),
    err: (s: string) => (stderr += s),
  });
  return { code, stdout, stderr };
}

describe('start', () => {
  it('sends the prompt from stdin unchanged, with the token and flags', async () => {
    const fetchImpl = okFetch();
    const res = await run({ argv: ['start', '--track', 'Split view', '--mode', 'acceptEdits', '--name', 'impl'], fetchImpl });
    expect(res.code).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/sessions');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t0ken');
    expect(JSON.parse(init.body as string)).toEqual({ track: 'Split view', prompt: PROMPT, name: 'impl', permissionMode: 'acceptEdits' });
    expect(JSON.parse(res.stdout)).toEqual({ sessionId: 's1' });
  });

  it('sends --mcp as mcpServers, repeated or comma-separated, and nothing without it', async () => {
    const fetchImpl = okFetch();
    await run({ argv: ['start', '--track', 'X', '--mcp', 'playwright', '--mcp=a, b'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string).mcpServers).toEqual(['playwright', 'a', 'b']);
    await run({ argv: ['start', '--track', 'X'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body as string)).not.toHaveProperty('mcpServers');
  });

  it('sends --account as account, and nothing without it', async () => {
    const fetchImpl = okFetch();
    await run({ argv: ['start', '--track', 'X', '--account', 'work'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string).account).toBe('work');
    await run({ argv: ['start', '--track', 'X'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body as string)).not.toHaveProperty('account');
  });

  it('sends --read-only as access read, takes no value, and sends nothing without it', async () => {
    const fetchImpl = okFetch();
    await run({ argv: ['start', '--track', 'X', '--read-only', '--name', 'X reviewer'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string)).toMatchObject({ track: 'X', access: 'read', name: 'X reviewer' });
    await run({ argv: ['start', '--track', 'X'], fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body as string)).not.toHaveProperty('access');
  });

  it('refuses --read-only on list, land and update', async () => {
    for (const command of ['list', 'land', 'update']) {
      const fetchImpl = okFetch();
      const res = await run({ argv: [command, '--read-only'], fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses --mcp on land and update', async () => {
    for (const command of ['land', 'update']) {
      const fetchImpl = okFetch();
      const res = await run({ argv: [command, '--mcp', 'playwright'], fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('fails before any request when stdin is a terminal', async () => {
    const fetchImpl = okFetch();
    const res = await run({ argv: ['start', '--track', 'Split view'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/stdin/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails before any request when stdin is empty or blank', async () => {
    for (const input of [[], ['  \n\n']]) {
      const fetchImpl = okFetch();
      const res = await run({ argv: ['start', '--track', 'Split view'], stdin: Readable.from(input), fetchImpl });
      expect(res.code).not.toBe(0);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses a missing --track, an unknown mode or a --prompt flag', async () => {
    for (const argv of [
      ['start'],
      ['start', '--track', 'X', '--mode', 'bypassPermissions'],
      ['start', '--track', 'X', '--mode', 'dontAsk'],
      ['start', '--track', 'X', '--prompt', 'hi'],
    ]) {
      const fetchImpl = okFetch();
      const res = await run({ argv, fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('sends auto and manual, and passes the old name default on for the server to map', async () => {
    for (const mode of ['auto', 'manual', 'default']) {
      const fetchImpl = okFetch();
      const res = await run({ argv: ['start', '--track', 'X', '--mode', mode], fetchImpl });
      expect(res.code).toBe(0);
      expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string).permissionMode).toBe(mode);
    }
  });

  it('says where it is meant to run when the env is missing', async () => {
    const res = await run({ argv: ['list'], env: {} });
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/inside a claude-remote session/);
  });

  it("reports the server's error with its status", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'No track "X"' }), { status: 404 }));
    const res = await run({ argv: ['start', '--track', 'X'], fetchImpl });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr).error).toBe('404: No track "X"');
  });
});

describe('list', () => {
  it('GETs with the token and prints the JSON', async () => {
    const fetchImpl = okFetch({ sessions: [] });
    const res = await run({ argv: ['list'], fetchImpl });
    expect(res.code).toBe(0);
    expect(fetchImpl.mock.calls[0][1].method).toBe('GET');
    expect(JSON.parse(res.stdout)).toEqual({ sessions: [] });
  });
});

describe('land', () => {
  it('POSTs to the land route with the token and no body, and prints the accepted message', async () => {
    const fetchImpl = okFetch({ accepted: true, track: 'Split view' });
    const res = await run({ argv: ['land'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/land');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t0ken');
    expect(init.body).toBeUndefined();
    expect(res.stdout).toMatch(/^Land accepted; this session will close\./);
  });

  it("prints the server's refusal and exits non-zero", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: 'The track worktree has uncommitted changes: a.ts' }), { status: 409 })
    );
    const res = await run({ argv: ['land'], fetchImpl });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr).error).toBe('409: The track worktree has uncommitted changes: a.ts');
    expect(res.stdout).toBe('');
  });

  it('sends --track in the body, and says the parent stays open when the server does', async () => {
    const fetchImpl = okFetch({ accepted: true, track: 'Split view', closesCaller: false });
    const res = await run({ argv: ['land', '--track', 'Split view'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/land');
    expect(JSON.parse(init.body as string)).toEqual({ track: 'Split view' });
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(res.stdout).toMatch(/^Land accepted; the track's sessions will close\./);
  });

  it('takes only --track, and not a blank one', async () => {
    for (const argv of [['land', '--name', 'x'], ['land', '--track', ' ']]) {
      const fetchImpl = okFetch();
      const res = await run({ argv, fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('update', () => {
  it("POSTs to the update route with the token and no body, and prints the server's detail", async () => {
    const detail = 'Merged 2 commits from main into the track. Run the tests in the track’s session.';
    const fetchImpl = okFetch({ track: 'Split view', mergeSha: 'abc', install: null, detail });
    const res = await run({ argv: ['update'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(0);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/update');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t0ken');
    expect(init.body).toBeUndefined();
    expect(res.stdout).toBe(`${detail}\n`);
  });

  it('sends --track in the body', async () => {
    const fetchImpl = okFetch({ track: 'Split view', mergeSha: null, install: null, detail: 'Already up to date with main' });
    const res = await run({ argv: ['update', '--track', 'Split view'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(0);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string)).toEqual({ track: 'Split view' });
    expect(res.stdout).toBe('Already up to date with main\n');
  });

  it("prints the server's refusal and exits non-zero", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: 'Merging main into the track conflicts in a.ts' }), { status: 409 })
    );
    const res = await run({ argv: ['update'], fetchImpl });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr).error).toBe('409: Merging main into the track conflicts in a.ts');
  });

  it('sends --continue as continue: true, with or without --track', async () => {
    const fetchImpl = okFetch({ track: 'X', conflicted: false, mergeSha: 'abc', install: null, detail: 'Merged 1 commit from main into the track.' });
    const res = await run({ argv: ['update', '--continue'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(0);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body as string)).toEqual({ continue: true });
    expect(res.stdout).toBe('Merged 1 commit from main into the track.\n');
    await run({ argv: ['update', '--track', 'X', '--continue'], stdin: { isTTY: true }, fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body as string)).toEqual({ track: 'X', continue: true });
  });

  it('prints a conflict left in progress (paths and both sides) and exits 1', async () => {
    const fetchImpl = okFetch({
      track: 'X',
      conflicted: true,
      mergeSha: null,
      install: null,
      paths: ['a.ts', 'src/b.ts'],
      ours: { branch: 'track/x', sha: 'aaa111' },
      theirs: { branch: 'main', sha: 'bbb222' },
      detail: 'Merging main into track/x conflicts in a.ts, src/b.ts. … then run `update --continue`.',
    });
    const res = await run({ argv: ['update'], stdin: { isTTY: true }, fetchImpl });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('update --continue');
    expect(res.stdout).toContain('ours (the track): track/x aaa111');
    expect(res.stdout).toContain('theirs (merged in): main bbb222');
    expect(res.stdout).toContain('\n  a.ts\n  src/b.ts\n');
  });

  it('refuses --continue on land and start', async () => {
    for (const argv of [['land', '--continue'], ['start', '--track', 'X', '--continue']]) {
      const fetchImpl = okFetch();
      const res = await run({ argv, fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('takes only --track and --continue, and not a blank track', async () => {
    for (const argv of [['update', '--mode', 'auto'], ['update', '--track', ' ']]) {
      const fetchImpl = okFetch();
      const res = await run({ argv, fetchImpl });
      expect(res.code).toBe(2);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('as a process, the way the agent runs it', () => {
  let server: Server | null = null;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it('carries a heredoc-style prompt through a real pipe and HTTP request unchanged', async () => {
    let received = '';
    const url = await new Promise<string>((resolve) => {
      server = createServer((req, res) => {
        let body = '';
        req.on('data', (d) => (body += String(d)));
        req.on('end', () => {
          received = body;
          res.setHeader('Content-Type', 'application/json');
          res.end('{"sessionId":"s1"}');
        });
      });
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`));
    });
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, 'start', '--track', 'Split view'], {
        env: { ...process.env, CLAUDE_REMOTE_URL: url, CLAUDE_REMOTE_TOKEN: 't0ken' },
      });
      child.on('close', resolve);
      child.stdin.end(PROMPT);
    });
    expect(code).toBe(0);
    expect(JSON.parse(received).prompt).toBe(PROMPT);
  });
});

describe('commit', () => {
  it('sends the files and the message, from stdin or a file', async () => {
    const fetchImpl = okFetch({ sha: 'abc' });
    await run({ argv: ['commit', 'a.ts', 'b c.ts'], fetchImpl });
    await run({ argv: ['commit', '--message-file', __filename, '--', '--odd.ts'], fetchImpl });
    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body as string));
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/commit');
    expect(bodies[0]).toEqual({ files: ['a.ts', 'b c.ts'], message: PROMPT });
    expect(bodies[1].files).toEqual(['--odd.ts']);
    expect(bodies[1].message).toContain('sends the files and the message');
  });

  it('refuses no files, a flag and an unreadable message before any request', async () => {
    const fetchImpl = okFetch();
    for (const argv of [['commit'], ['commit', '-a'], ['commit', '--message-file', 'C:/nope/none.txt', 'a.ts']]) {
      expect((await run({ argv, fetchImpl })).code).toBe(2);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('message and messages', () => {
  it('sends the text as given, from an argument or stdin, flags in it included', async () => {
    const fetchImpl = okFetch({ state: 'queued' });
    await run({ argv: ['message', 'review', '--all $HOME "x"'], fetchImpl });
    await run({ argv: ['message', 'review'], fetchImpl });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, JSON.parse(init.body as string)])).toEqual([
      ['http://127.0.0.1:4399/api/agent/messages', { to: 'review', text: '--all $HOME "x"' }],
      ['http://127.0.0.1:4399/api/agent/messages', { to: 'review', text: PROMPT }],
    ]);
  });

  it('refuses no receiver, no text and unquoted words before any request', async () => {
    const fetchImpl = okFetch();
    for (const argv of [['message'], ['message', 'a', ' '], ['message', 'a', 'two', 'words'], ['messages', '--track', 'x']]) {
      expect((await run({ argv, fetchImpl })).code).toBe(2);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reads messages, and says why when the server can’t be reached', async () => {
    const fetchImpl = okFetch({ received: [], sent: [] });
    await run({ argv: ['messages'], fetchImpl });
    await run({ argv: ['messages', '--all'], fetchImpl });
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([{}, { all: true }]);
    const blocked = await run({ argv: ['messages'], fetchImpl: async () => { throw new Error('timed out'); } });
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toMatch(/timed out.*sandbox/);
  });
});
