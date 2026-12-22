import { describe, it, expect, vi } from 'vitest';
import { Readable } from 'stream';
// @ts-expect-error -- a plain .mjs script with no type declarations
import { main, parseFactoryArgs } from '../scripts/cr-session.mjs';

/**
 * `cr factory add|send|status` (scripts/cr-session.mjs, f-h1nykc): the work
 * on stdin reaches /api/agent/factory/add unchanged, send's overrides become
 * the body, and every usage error fails before a request is sent.
 */

const ENV = { CLAUDE_REMOTE_URL: 'http://127.0.0.1:4399/', CLAUDE_REMOTE_TOKEN: 't0ken' };
const WORK = 'Add a dark-mode toggle\n- remember it per device\n- mockup first\nAlso sort sessions by "activity" $HOME\n';

function okFetch(body: unknown = { ok: true }) {
  return vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status: 200 }));
}

async function run(argv: string[], opts: { stdin?: unknown; fetchImpl?: ReturnType<typeof okFetch> } = {}) {
  let stdout = '';
  let stderr = '';
  const fetchImpl = opts.fetchImpl ?? okFetch();
  const code = await main({
    argv,
    env: ENV,
    stdin: opts.stdin ?? Readable.from([WORK]),
    fetchImpl,
    out: (s: string) => (stdout += s),
    err: (s: string) => (stderr += s),
  });
  return { code, stdout, stderr, fetchImpl };
}

const bodyOf = (f: ReturnType<typeof okFetch>, i = 0) => JSON.parse(f.mock.calls[i][1].body as string);

describe('factory add', () => {
  it('sends the work from stdin byte for byte, with the token', async () => {
    const res = await run(['factory', 'add']);
    expect(res.code).toBe(0);
    const [url, init] = res.fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/factory/add');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t0ken');
    expect(bodyOf(res.fetchImpl)).toEqual({ text: WORK });
    expect(JSON.parse(res.stdout)).toEqual({ ok: true });
  });

  it('sends --track and --from (repeated or comma-separated) as discovered work', async () => {
    const res = await run(['factory', 'add', '--track', 'Polish', '--from', 'f-aaaaaa', '--from=f-bbbbbb, f-cccccc']);
    expect(bodyOf(res.fetchImpl)).toEqual({ text: WORK, track: 'Polish', discoveredFrom: ['f-aaaaaa', 'f-bbbbbb', 'f-cccccc'] });
  });

  it('sends --mockup as mockupFirst, which only add takes', async () => {
    const res = await run(['factory', 'add', '--mockup', '--track', 'Polish']);
    expect(bodyOf(res.fetchImpl)).toEqual({ text: WORK, track: 'Polish', mockupFirst: true });
    const send = await run(['factory', 'send', '--mockup']);
    expect(send.code).toBe(2);
    expect(send.fetchImpl).not.toHaveBeenCalled();
  });

  it('sends --small and --full as a size override, refuses both together, and only add takes them (f-8tqq2i)', async () => {
    expect(bodyOf((await run(['factory', 'add', '--small'])).fetchImpl)).toEqual({ text: WORK, size: 'small' });
    expect(bodyOf((await run(['factory', 'add', '--full'])).fetchImpl)).toEqual({ text: WORK, size: 'normal' });
    for (const argv of [
      ['factory', 'add', '--small', '--full'],
      ['factory', 'send', '--small'],
      ['factory', 'add', '--small=yes'],
    ]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
    expect((await run(['factory', 'add', '--small', '--full'])).stderr).toMatch(/--small and --full/);
  });

  it('fails before any request with no work, a terminal stdin, or a flag it does not take', async () => {
    for (const [argv, stdin] of [
      [['factory', 'add'], Readable.from(['  \n'])],
      [['factory', 'add'], Object.assign(Readable.from([]), { isTTY: true })],
      [['factory', 'add', '--review', 'track'], undefined],
      [['factory', 'add', '--track', ' '], undefined],
      [['factory', 'add', '--mockup=yes'], undefined],
    ] as [string[], unknown][]) {
      const res = await run(argv, { stdin });
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory send', () => {
  it('sends nothing but the track by default, so the server applies Settings defaults', async () => {
    const res = await run(['factory', 'send']);
    expect(res.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/send');
    expect(bodyOf(res.fetchImpl)).toEqual({});
    const named = await run(['factory', 'send', '--track', 'Split view']);
    expect(bodyOf(named.fetchImpl)).toEqual({ track: 'Split view' });
  });

  it('sends --review and every --model as overrides', async () => {
    const res = await run(['factory', 'send', '--track', 'X', '--review', 'feature', '--model', 'f-aaaaaa=opus', '--model=f-bbbbbb=haiku']);
    expect(bodyOf(res.fetchImpl)).toEqual({ track: 'X', review: 'feature', models: { 'f-aaaaaa': 'opus', 'f-bbbbbb': 'haiku' } });
  });

  it('sends each --lane as one lane, --after as waits across lanes, and --one-agent', async () => {
    const res = await run(['factory', 'send', '--lane', 'f-aaaaaa,f-bbbbbb', '--lane=f-cccccc', '--after', 'f-cccccc=f-aaaaaa']);
    expect(bodyOf(res.fetchImpl)).toEqual({ lanes: [['f-aaaaaa', 'f-bbbbbb'], ['f-cccccc']], after: [['f-cccccc', 'f-aaaaaa']] });
    const one = await run(['factory', 'send', '--one-agent']);
    expect(bodyOf(one.fetchImpl)).toEqual({ oneAgent: true });
  });

  it('refuses lanes it cannot send before any request', async () => {
    for (const argv of [
      ['factory', 'send', '--lane', ','],
      ['factory', 'send', '--after', 'f-aaaaaa=f-bbbbbb'],
      ['factory', 'send', '--lane', 'f-aaaaaa', '--after', 'f-aaaaaa'],
      ['factory', 'send', '--lane', 'f-aaaaaa', '--one-agent'],
      ['factory', 'add', '--one-agent'],
    ]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses a bad --review or --model before any request', async () => {
    for (const argv of [
      ['factory', 'send', '--review', 'sometimes'],
      ['factory', 'send', '--model', 'opus'],
      ['factory', 'send', '--model', 'f-aaaaaa='],
      ['factory', 'send', '--from', 'f-aaaaaa'],
    ]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("prints the server's refusal and exits 1", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'already in the factory' }), { status: 409 }));
    const res = await run(['factory', 'send', '--track', 'X'], { fetchImpl: fetchImpl as never });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr).error).toBe('409: already in the factory');
  });
});

describe('factory status and usage', () => {
  it('GETs the status', async () => {
    const res = await run(['factory', 'status'], { fetchImpl: okFetch({ items: [] }) });
    const [url, init] = res.fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/factory/status');
    expect(init.method).toBe('GET');
    expect(JSON.parse(res.stdout)).toEqual({ items: [] });
  });

  it('GETs one unit in detail with a target, encoded; no target sends the same request as before', async () => {
    const res = await run(['factory', 'status', 'Split view/2']);
    const [url, init] = res.fetchImpl.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4399/api/agent/factory/status/unit?target=Split%20view%2F2');
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
    const plain = await run(['factory', 'status']);
    expect(plain.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/status');
    expect(plain.fetchImpl.mock.calls[0][1]).toEqual({ method: 'GET', headers: { Authorization: 'Bearer t0ken' } });
  });

  it('says the server needs a Build & restart when it lacks the detail route, and passes on its own 404s', async () => {
    const missing = vi.fn(async () => new Response(JSON.stringify({ message: 'Route GET:/api/agent/factory/status/unit?target=f-x not found', error: 'Not Found', statusCode: 404 }), { status: 404 }));
    const old = await run(['factory', 'status', 'f-x'], { fetchImpl: missing as never });
    expect(old.code).toBe(1);
    expect(JSON.parse(old.stderr).error).toMatch(/needs a Build & restart/);
    const unknown = vi.fn(async () => new Response(JSON.stringify({ error: 'f-x is not a factory item of this project' }), { status: 404 }));
    const ours = await run(['factory', 'status', 'f-x'], { fetchImpl: unknown as never });
    expect(JSON.parse(ours.stderr).error).toBe('404: f-x is not a factory item of this project');
  });

  it('refuses a second status target, and a positional where a command takes none', async () => {
    for (const argv of [['factory', 'status', 'f-a', 'f-b'], ['factory', 'send', 'Alpha'], ['factory', 'status', '']]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('refuses an unknown or missing subcommand and status flags', async () => {
    for (const argv of [['factory'], ['factory', 'run'], ['factory', 'status', '--track', 'X']]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('parses flags into the shapes the routes take', () => {
    expect(parseFactoryArgs(['send', '--model', 'f-a=opus', '--model', 'f-b=claude-sonnet-5-5'])).toEqual({
      sub: 'send',
      flags: { models: { 'f-a': 'opus', 'f-b': 'claude-sonnet-5-5' } },
    });
  });
});

describe('factory followup (project/review-follow-ups.md)', () => {
  const tty = Object.assign(Readable.from([]), { isTTY: true });

  it('sends one follow-up from flags, its detail from stdin', async () => {
    const res = await run([
      'factory', 'followup', '--from', 'f-aaaaaa,f-bbbbbb', '--severity', 'nice', '--file', 'src/a.ts', '--line=12',
      '--priority', '3', '--unit', 'track:Alpha', '--stage', 'review', '--title', 'Name the magic number',
    ]);
    expect(res.code).toBe(0);
    expect(res.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/followups');
    expect(bodyOf(res.fetchImpl)).toEqual({
      from: ['f-aaaaaa', 'f-bbbbbb'],
      unitId: 'track:Alpha',
      stage: 'review',
      items: [{ title: 'Name the magic number', severity: 'nice', file: 'src/a.ts', line: 12, priority: 3, detail: WORK }],
    });
  });

  it('needs no detail when stdin is a terminal', async () => {
    const res = await run(['factory', 'followup', '--from', 'f-aaaaaa', '--title', 'T'], { stdin: tty });
    expect(bodyOf(res.fetchImpl)).toEqual({ from: ['f-aaaaaa'], items: [{ title: 'T' }] });
  });

  it('sends a --json list from stdin as it is', async () => {
    const list = [{ title: 'One', detail: 'd' }, { title: 'Two', severity: 'important', file: 'b.ts' }];
    const res = await run(['factory', 'followup', '--from', 'f-aaaaaa', '--json'], { stdin: Readable.from([JSON.stringify(list)]) });
    expect(res.code).toBe(0);
    expect(bodyOf(res.fetchImpl)).toEqual({ from: ['f-aaaaaa'], items: list });
  });

  it('refuses bad usage before any request', async () => {
    const bad: [string[], unknown?][] = [
      [['factory', 'followup', '--title', 'T']],
      [['factory', 'followup', '--from', 'f-a']],
      [['factory', 'followup', '--from', 'f-a', '--title', 'T', '--severity', 'huge']],
      [['factory', 'followup', '--from', 'f-a', '--title', 'T', '--line', '3']],
      [['factory', 'followup', '--from', 'f-a', '--title', 'T', '--file', 'a.ts', '--line', 'x']],
      [['factory', 'followup', '--from', 'f-a', '--title', 'T', '--priority', '7']],
      [['factory', 'followup', '--from', 'f-a', '--json', '--title', 'T'], Readable.from(['[]'])],
      [['factory', 'followup', '--from', 'f-a', '--json'], Readable.from(['not json'])],
      [['factory', 'followup', '--from', 'f-a', '--json'], Readable.from(['[]'])],
      [['factory', 'followup', '--from', 'f-a', '--json'], tty],
      [['factory', 'followup', '--from', 'f-a', '--title', 'T', '--mockup']],
      [['factory', 'add', '--title', 'T']],
    ];
    for (const [argv, stdin] of bad) {
      const res = await run(argv, stdin ? { stdin } : {});
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory take|return|done', () => {
  it('take names its unit positionally (a feature id or a track), or sends none', async () => {
    const byId = await run(['factory', 'take', 'f-abc123']);
    expect(byId.code).toBe(0);
    expect(byId.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/take');
    expect(bodyOf(byId.fetchImpl)).toEqual({ target: 'f-abc123' });
    const byTrack = await run(['factory', 'take', '--track', 'Split view']);
    expect(bodyOf(byTrack.fetchImpl)).toEqual({ target: 'Split view' });
    const none = await run(['factory', 'take']);
    expect(bodyOf(none.fetchImpl)).toEqual({});
  });

  it('return and done post to their routes, with an optional target', async () => {
    const back = await run(['factory', 'return']);
    expect(back.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/return');
    expect(bodyOf(back.fetchImpl)).toEqual({});
    const done = await run(['factory', 'done', 'Search']);
    expect(done.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/done');
    expect(bodyOf(done.fetchImpl)).toEqual({ target: 'Search' });
  });

  it('refuses two targets, and flags the subcommand does not take, before any request', async () => {
    for (const argv of [
      ['factory', 'take', 'f-a', 'f-b'],
      ['factory', 'return', '--track', 'X'],
      ['factory', 'done', '--review', 'track'],
      ['factory', 'take', 'f-a', '--track', 'X'],
    ]) {
      const res = await run(argv);
      expect(res.code).not.toBe(0);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory cancel', () => {
  it('posts its one target to the cancel route', async () => {
    const res = await run(['factory', 'cancel', 'Split view']);
    expect(res.code).toBe(0);
    expect(res.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/cancel');
    expect(bodyOf(res.fetchImpl)).toEqual({ target: 'Split view' });
  });

  it('needs exactly one target and takes no flags, refused before any request', async () => {
    for (const argv of [['factory', 'cancel'], ['factory', 'cancel', 'f-a', 'f-b'], ['factory', 'cancel', '--track', 'X']]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory drop-merge', () => {
  it('posts the entry id and the reason to the drop-merge route', async () => {
    const res = await run(['factory', 'drop-merge', 'mq-0a1b-2c', '--reason', 'stale Land']);
    expect(res.code).toBe(0);
    expect(res.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/drop-merge');
    expect(bodyOf(res.fetchImpl)).toEqual({ target: 'mq-0a1b-2c', reason: 'stale Land' });
  });

  it('needs one mq- id and a reason, refused before any request', async () => {
    for (const argv of [
      ['factory', 'drop-merge', '--reason', 'x'],
      ['factory', 'drop-merge', 'mq-0a', 'mq-0b', '--reason', 'x'],
      ['factory', 'drop-merge', 'f-aaaaaa', '--reason', 'x'],
      ['factory', 'drop-merge', 'mq-0a'],
      ['factory', 'drop-merge', 'mq-0a', '--note', 'x', '--reason', 'y'],
    ]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory resolve|accept|backlog|dismiss|merge (project/triage-resolve.md)', () => {
  const url = (res: Awaited<ReturnType<typeof run>>) => res.fetchImpl.mock.calls[0][0];

  it('resolves several ids in one call: the first in the path, the rest as others, with the note', async () => {
    const res = await run(['factory', 'resolve', 'f-aaaaaa', 'f-bbbbbb,f-cccccc', '--note', 'fixed in 61d487e']);
    expect(res.code).toBe(0);
    expect(url(res)).toBe('http://127.0.0.1:4399/api/agent/factory/triage/f-aaaaaa');
    expect(res.fetchImpl.mock.calls[0][1].method).toBe('POST');
    expect(bodyOf(res.fetchImpl)).toEqual({ action: 'resolve', note: 'fixed in 61d487e', others: ['f-bbbbbb', 'f-cccccc'] });
    const one = await run(['factory', 'resolve', 'f-aaaaaa', '--note=already fixed by f-lcysg1']);
    expect(bodyOf(one.fetchImpl)).toEqual({ action: 'resolve', note: 'already fixed by f-lcysg1' });
  });

  it('reopens a cancelled item, and adds held work', async () => {
    const res = await run(['factory', 'reopen', 'f-aaaaaa']);
    expect(res.code).toBe(0);
    expect(url(res)).toBe('http://127.0.0.1:4399/api/agent/factory/items/f-aaaaaa/reopen');
    expect(bodyOf(res.fetchImpl)).toEqual({});
    expect((await run(['factory', 'reopen'])).code).toBe(2);
    expect(bodyOf((await run(['factory', 'add', '--hold'])).fetchImpl)).toMatchObject({ hold: true });
    expect((await run(['factory', 'send', '--hold'])).code).toBe(2);
  });

  it('accepts, backlogs and dismisses one id each', async () => {
    for (const action of ['accept', 'backlog', 'dismiss']) {
      const res = await run(['factory', action, 'f-aaaaaa']);
      expect(res.code, action).toBe(0);
      expect(url(res)).toBe('http://127.0.0.1:4399/api/agent/factory/triage/f-aaaaaa');
      expect(bodyOf(res.fetchImpl)).toEqual({ action });
    }
  });

  it('sends --small and --full as the size of an accept, and of a follow-up (f-ms3dlb)', async () => {
    expect(bodyOf((await run(['factory', 'accept', 'f-aaaaaa', '--small'])).fetchImpl)).toEqual({ action: 'accept', size: 'small' });
    expect(bodyOf((await run(['factory', 'accept', '--full', 'f-aaaaaa'])).fetchImpl)).toEqual({ action: 'accept', size: 'normal' });
    const tty = () => Object.assign(Readable.from([]), { isTTY: true });
    for (const [flag, size] of [['--small', 'small'], ['--full', 'normal']]) {
      const res = await run(['factory', 'followup', '--from', 'f-aaaaaa', '--title', 'T', flag], { stdin: tty() });
      expect(bodyOf(res.fetchImpl)).toEqual({ from: ['f-aaaaaa'], items: [{ title: 'T', size }] });
    }
    const add = await run(['factory', 'add', '--from', 'f-aaaaaa', '--small']);
    expect(bodyOf(add.fetchImpl)).toEqual({ text: WORK, discoveredFrom: ['f-aaaaaa'], size: 'small' });
  });

  it('sends --sweep and --one-off as the chain of an accept', async () => {
    expect(bodyOf((await run(['factory', 'accept', 'f-aaaaaa', '--sweep'])).fetchImpl)).toEqual({ action: 'accept', chain: 'sweep' });
    expect(bodyOf((await run(['factory', 'accept', 'f-aaaaaa', '--one-off', '--small'])).fetchImpl)).toEqual({ action: 'accept', size: 'small', chain: 'one-off' });
  });

  it('refuses both sizes together, and a size on what takes none (f-ms3dlb)', async () => {
    for (const argv of [
      ['factory', 'accept', 'f-aaaaaa', '--sweep', '--one-off'],
      ['factory', 'accept', 'f-aaaaaa', '--sweep', '--small'],
      ['factory', 'backlog', 'f-aaaaaa', '--sweep'],
      ['factory', 'accept', 'f-aaaaaa', '--small', '--full'],
      ['factory', 'followup', '--from', 'f-aaaaaa', '--title', 'T', '--small', '--full'],
      ['factory', 'followup', '--from', 'f-aaaaaa', '--json', '--small'],
      ...['backlog', 'dismiss', 'merge', 'reopen'].flatMap((sub) => [
        ['factory', sub, 'f-aaaaaa', '--small'],
        ['factory', sub, 'f-aaaaaa', '--full'],
      ]),
      ['factory', 'resolve', 'f-aaaaaa', '--note', 'fixed', '--small'],
      ['factory', 'resolve', 'f-aaaaaa', '--note', 'fixed', '--full'],
    ]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl, argv.join(' ')).not.toHaveBeenCalled();
    }
  });

  it('merges into a survivor, with --others or its whole group', async () => {
    const res = await run(['factory', 'merge', 'f-aaaaaa', '--others', 'f-bbbbbb,f-cccccc']);
    expect(url(res)).toBe('http://127.0.0.1:4399/api/agent/factory/triage/f-aaaaaa');
    expect(bodyOf(res.fetchImpl)).toEqual({ action: 'merge', others: ['f-bbbbbb', 'f-cccccc'] });
    const group = await run(['factory', 'merge', 'f-aaaaaa']);
    expect(bodyOf(group.fetchImpl)).toEqual({ action: 'merge' });
  });

  it('refuses bad usage before any request', async () => {
    for (const argv of [
      ['factory', 'resolve', 'f-aaaaaa'],
      ['factory', 'resolve', 'f-aaaaaa', '--note', '  '],
      ['factory', 'resolve', '--note', 'fixed'],
      ['factory', 'resolve', 'nope', '--note', 'fixed'],
      ['factory', 'resolve', 'f-aaaaaa', '--note'],
      ['factory', 'accept', 'f-aaaaaa', 'f-bbbbbb'],
      ['factory', 'accept', 'f-aaaaaa', '--note', 'x'],
      ['factory', 'dismiss'],
      ['factory', 'backlog', 'f-aaaaaa', '--others', 'f-bbbbbb'],
      ['factory', 'merge', 'f-aaaaaa', 'f-bbbbbb'],
      ['factory', 'merge', 'f-aaaaaa', '--others', 'bad id'],
      ['factory', 'merge', 'f-aaaaaa', '--track', 'X'],
    ]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl, argv.join(' ')).not.toHaveBeenCalled();
    }
  });

  it("prints the server's refusal and exits 1", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: 'f-bbbbbb is not waiting in triage (it is open)' }), { status: 409 }));
    const res = await run(['factory', 'resolve', 'f-aaaaaa', 'f-bbbbbb', '--note', 'fixed'], { fetchImpl: fetchImpl as never });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('not waiting in triage');
  });
});

describe('factory release|approve|changes|retry|answer (project/factory-agent-commands.md)', () => {
  const url = (res: Awaited<ReturnType<typeof run>>) => res.fetchImpl.mock.calls[0][0];

  it('posts each command with its target, and a note where it takes one', async () => {
    const cases: [string[], string, Record<string, unknown>][] = [
      [['factory', 'release', 'f-aaaaaa'], '/api/agent/factory/release', { target: 'f-aaaaaa' }],
      [['factory', 'release', 'Split view', '--note', 'Use the stream parser.'], '/api/agent/factory/release', { target: 'Split view', note: 'Use the stream parser.' }],
      [['factory', 'release', 'f-aaaaaa', '--note=inline'], '/api/agent/factory/release', { target: 'f-aaaaaa', note: 'inline' }],
      [['factory', 'approve', 'f-aaaaaa'], '/api/agent/factory/approve', { target: 'f-aaaaaa' }],
      [['factory', 'changes', 'f-aaaaaa', '--note', 'Name it --dry-run.'], '/api/agent/factory/changes', { target: 'f-aaaaaa', note: 'Name it --dry-run.' }],
      [['factory', 'retry', 'Split view'], '/api/agent/factory/retry', { target: 'Split view' }],
      [['factory', 'answer', 'f-aaaaaa', 'b, and keep a'], '/api/agent/factory/answer', { target: 'f-aaaaaa', answer: 'b, and keep a' }],
    ];
    for (const [argv, path, body] of cases) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(0);
      expect(url(res)).toBe(`http://127.0.0.1:4399${path}`);
      expect(res.fetchImpl.mock.calls[0][1].method).toBe('POST');
      expect(bodyOf(res.fetchImpl)).toEqual(body);
    }
  });

  it('refuses before any request: no target, a missing or empty note for changes, a note where none fits, extra words', async () => {
    for (const argv of [
      ['factory', 'release'],
      ['factory', 'release', 'f-a', 'f-b'],
      ['factory', 'release', 'f-a', '--note'],
      ['factory', 'release', 'f-a', '--note', '  '],
      ['factory', 'approve', 'f-a', '--note', 'x'],
      ['factory', 'retry', 'f-a', '--note', 'x'],
      ['factory', 'retry', 'f-a', '--track', 'X'],
      ['factory', 'changes', 'f-a'],
      ['factory', 'changes', 'f-a', '--note', ''],
      ['factory', 'answer', 'f-a'],
      ['factory', 'answer', 'f-a', 'one', 'two'],
      ['factory', 'answer', '', 'x'],
    ]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("passes the server's refusal on, and says when the server is too old for the command", async () => {
    const refused = vi.fn(async () => new Response(JSON.stringify({ error: 'f-a waits on a review: approve it, or send changes' }), { status: 409 }));
    const res = await run(['factory', 'release', 'f-a'], { fetchImpl: refused as never });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr).error).toBe('409: f-a waits on a review: approve it, or send changes');
    const missing = vi.fn(async () => new Response(JSON.stringify({ message: 'Route POST:/api/agent/factory/release not found', error: 'Not Found', statusCode: 404 }), { status: 404 }));
    const old = await run(['factory', 'release', 'f-a'], { fetchImpl: missing as never });
    expect(JSON.parse(old.stderr).error).toMatch(/needs a Build & restart/);
  });
});

describe('the factory manager: --project and status --all (project/factory-manager.md)', () => {
  const urlOf = (f: ReturnType<typeof okFetch>) => f.mock.calls[0][0] as string;

  it('sends --project in the body of every POST, and in the query of a GET', async () => {
    const release = await run(['factory', 'release', 'f-aaaaaa', '--project', 'beta', '--note', 'x']);
    expect(bodyOf(release.fetchImpl)).toEqual({ target: 'f-aaaaaa', note: 'x', project: 'beta' });
    const take = await run(['factory', 'take', '--project=C:\\p\\beta', 'f-aaaaaa']);
    expect(bodyOf(take.fetchImpl)).toEqual({ target: 'f-aaaaaa', project: 'C:\\p\\beta' });
    const triage = await run(['factory', 'accept', 'f-aaaaaa', '--project', 'beta']);
    expect(bodyOf(triage.fetchImpl)).toEqual({ action: 'accept', project: 'beta' });
    const add = await run(['factory', 'add', '--project', 'beta']);
    expect(bodyOf(add.fetchImpl)).toEqual({ text: WORK, project: 'beta' });
    const status = await run(['factory', 'status', '--project', 'beta']);
    expect(urlOf(status.fetchImpl)).toBe('http://127.0.0.1:4399/api/agent/factory/status?project=beta');
    const unit = await run(['factory', 'status', 'f-aaaaaa', '--project', 'my project']);
    expect(urlOf(unit.fetchImpl)).toBe('http://127.0.0.1:4399/api/agent/factory/status/unit?target=f-aaaaaa&project=my%20project');
  });

  it('start takes --project too', async () => {
    const res = await run(['start', '--track', 'Search', '--project', 'beta'], { stdin: Readable.from(['go']) });
    expect(bodyOf(res.fetchImpl)).toEqual({ track: 'Search', prompt: 'go', project: 'beta' });
  });

  it('without --project, every request is exactly as before', async () => {
    const release = await run(['factory', 'release', 'f-aaaaaa']);
    expect(bodyOf(release.fetchImpl)).toEqual({ target: 'f-aaaaaa' });
    const status = await run(['factory', 'status']);
    expect(urlOf(status.fetchImpl)).toBe('http://127.0.0.1:4399/api/agent/factory/status');
  });

  it('status --all asks for every project; it takes no target', async () => {
    const all = await run(['factory', 'status', '--all']);
    expect(urlOf(all.fetchImpl)).toBe('http://127.0.0.1:4399/api/agent/factory/status/all');
    const bad = await run(['factory', 'status', '--all', 'f-aaaaaa']);
    expect(bad.code).toBe(2);
    expect(bad.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an empty or repeated --project, and --project on land, before any request', async () => {
    for (const argv of [['factory', 'status', '--project'], ['factory', 'status', '--project', ' '], ['factory', 'status', '--project', 'a', '--project', 'b'], ['land', '--project', 'a']]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory events (project/factory-manager.md)', () => {
  it('lists with a GET; --handled marks ids, repeated or comma-separated', async () => {
    const list = await run(['factory', 'events']);
    expect(list.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/events');
    expect(list.fetchImpl.mock.calls[0][1].method).toBe('GET');
    const mark = await run(['factory', 'events', '--handled', '3', '4,5']);
    expect(mark.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/events/handled');
    expect(bodyOf(mark.fetchImpl)).toEqual({ ids: [3, 4, 5] });
    const scoped = await run(['factory', 'events', '--project', 'beta']);
    expect(scoped.fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4399/api/agent/factory/events?project=beta');
  });

  it('refuses no ids, a bad id or another flag before any request', async () => {
    for (const argv of [['factory', 'events', '--handled'], ['factory', 'events', '--handled', 'x1'], ['factory', 'events', '--all']]) {
      const res = await run(argv);
      expect(res.code).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('--reason (project/factory-manager.md)', () => {
  it('goes in the body of every action, with --project', async () => {
    const release = await run(['factory', 'release', 'f-aaaaaa', '--reason', 'same file three rounds', '--project', 'beta']);
    expect(bodyOf(release.fetchImpl)).toEqual({ target: 'f-aaaaaa', reason: 'same file three rounds', project: 'beta' });
    const cancel = await run(['factory', 'cancel', 'f-aaaaaa', '--reason=filed twice']);
    expect(bodyOf(cancel.fetchImpl)).toEqual({ target: 'f-aaaaaa', reason: 'filed twice' });
    const start = await run(['start', '--track', 'Search', '--reason', 'fix the conflict'], { stdin: Readable.from(['go']) });
    expect(bodyOf(start.fetchImpl)).toEqual({ track: 'Search', prompt: 'go', reason: 'fix the conflict' });
  });

  it('is refused on a read, empty, or twice, before any request', async () => {
    for (const argv of [['factory', 'status', '--reason', 'x'], ['factory', 'events', '--reason', 'x'], ['factory', 'release', 'f-aaaaaa', '--reason', ''], ['factory', 'release', 'f-aaaaaa', '--reason', 'a', '--reason', 'b']]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory escalate (project/factory-manager.md)', () => {
  it('posts the target, the question and the suggestion', async () => {
    const res = await run(['factory', 'escalate', 'f-aaaaaa', 'Fix the test or the parser?', '--suggest', 'The parser', '--project', 'beta']);
    expect(res.code).toBe(0);
    expect(String(res.fetchImpl.mock.calls[0][0])).toMatch(/\/api\/agent\/factory\/escalate$/);
    expect(bodyOf(res.fetchImpl)).toEqual({ target: 'f-aaaaaa', question: 'Fix the test or the parser?', suggest: 'The parser', project: 'beta' });
  });

  it('needs the id and one question; takes no other flag', async () => {
    for (const argv of [['factory', 'escalate'], ['factory', 'escalate', 'f-aaaaaa'], ['factory', 'escalate', 'f-aaaaaa', 'q', 'extra'], ['factory', 'escalate', 'f-aaaaaa', 'q', '--note', 'x'], ['factory', 'escalate', 'f-aaaaaa', 'q', '--suggest']]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});

describe('factory spend (project/factory-manager.md)', () => {
  const urlOf = (f: { mock: { calls: unknown[][] } }) => String(f.mock.calls[0][0]);
  it('reads the last 7 days, or the days given', async () => {
    const all = await run(['factory', 'spend']);
    expect(all.code).toBe(0);
    expect(urlOf(all.fetchImpl)).toMatch(/\/api\/agent\/factory\/spend$/);
    const range = await run(['factory', 'spend', '--from', '2026-12-01', '--to=2026-12-07']);
    expect(urlOf(range.fetchImpl)).toMatch(/\/api\/agent\/factory\/spend\?from=2026-12-01&to=2026-12-07$/);
  });

  it('takes only --from and --to, each a day, once', async () => {
    for (const argv of [['factory', 'spend', '--from'], ['factory', 'spend', '--from', 'last week'], ['factory', 'spend', '--all'], ['factory', 'spend', '--to', '2026-12-01', '--to', '2026-12-02']]) {
      const res = await run(argv);
      expect(res.code, argv.join(' ')).toBe(2);
      expect(res.fetchImpl).not.toHaveBeenCalled();
    }
  });
});
