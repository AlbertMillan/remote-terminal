import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TUNNEL_FILES, Tunnel, tunnelArgs, tunnelEnv, type TunnelTimes } from '../src/server/alerts/tunnel.js';
import { AlertService, authorizationFile } from '../src/server/alerts/service.js';
import { alertSettings } from '../src/server/alerts/settings.js';
import { main as setup } from '../scripts/setup-alerts.mjs';
import { removeTemp } from './helpers/run-temp.js';

/** The tunnel the server runs, against a stand-in program that connects to nothing. */

const FAKE = join(process.cwd(), 'tests', 'fixtures', 'fake-tunnel-client.mjs');
const ID = `tunnel_${'a1'.repeat(16)}`;
const KEY = 'synthetic-key';
const TIMES: TunnelTimes = { backoffMs: 20, backoffMaxMs: 60_000, probeMs: 20, recheckMs: 20 };

let dir: string;
let tunnels: Tunnel[];
let strays: ChildProcess[];

const make = (times: Partial<TunnelTimes> = {}) => {
  const tunnel = new Tunnel({
    dir,
    authorizationFile: authorizationFile(dir),
    forbiddenPort: 4220,
    times: { ...TIMES, ...times },
    command: { file: process.execPath, args: [FAKE] },
  });
  tunnels.push(tunnel);
  return tunnel;
};
const behave = (how: string) => writeFileSync(join(dir, 'behaviour.txt'), how);
const starts = (): { pid: number; at: number; args: string[]; env: string[] }[] =>
  existsSync(join(dir, 'starts.jsonl'))
    ? readFileSync(join(dir, 'starts.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    : [];
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 10 });
const ready = (tunnel: Tunnel) => until(() => expect(tunnel.status().state).toBe('ready'));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cr-alert-tunnel-'));
  tunnels = [];
  strays = [];
  writeFileSync(join(dir, TUNNEL_FILES.key), KEY);
  writeFileSync(join(dir, TUNNEL_FILES.config), JSON.stringify({ tunnelId: ID }));
  writeFileSync(authorizationFile(dir), 'Bearer synthetic-token');
});

afterEach(async () => {
  await Promise.all(tunnels.map((t) => t.stop()));
  for (const stray of strays) stray.kill();
  removeTemp(dir);
});

describe('Tunnel', () => {
  it('starts, gets ready and stops, with no secret in its arguments, environment or log', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'x');
    vi.stubEnv('CONTROL_PLANE_API_KEY', 'x');
    vi.stubEnv('CLAUDE_REMOTE_SESSION_TOKEN', 'x');
    const tunnel = make();
    expect(tunnel.status().state).toBe('off');
    tunnel.start(4391);
    await ready(tunnel);
    vi.unstubAllEnvs();
    const [{ pid, args, env }] = starts();
    expect(args).toContain('http://127.0.0.1:4391/mcp');
    expect(args).toContain(ID);
    expect(args.join(' ')).not.toMatch(/synthetic/);
    expect(args.filter((a) => a.includes('file:'))).toHaveLength(2);
    expect(env.filter((name) => /KEY|TOKEN|CLAUDE|CONTROL_PLANE/i.test(name))).toEqual([]);
    await tunnel.stop();
    expect(tunnel.status()).toEqual({ state: 'off', detail: null });
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(dir, TUNNEL_FILES.pid))).toBe(false);
  });

  it('is not ready while it runs without a connection', async () => {
    behave('connecting');
    const tunnel = make();
    tunnel.start(4391);
    await until(() => expect(tunnel.status()).toEqual({ state: 'starting', detail: 'Running, not connected yet' }));
    behave('ready');
    await ready(tunnel);
  });

  it('starts again after it ended, waiting longer each time', async () => {
    behave('crash');
    const tunnel = make({ backoffMs: 100 });
    tunnel.start(4391);
    await until(() => expect(starts()).toHaveLength(3));
    await until(() => expect(tunnel.status()).toMatchObject({ state: 'restarting', detail: expect.stringContaining('code 3') }));
    const [a, b, c] = starts().map((s) => s.at);
    expect(b - a).toBeGreaterThanOrEqual(100);
    expect(c - b).toBeGreaterThanOrEqual(200);
    behave('ready');
    await ready(tunnel);
  });

  it('replaces one that stopped answering', async () => {
    const tunnel = make();
    tunnel.start(4391);
    await ready(tunnel);
    behave('sick');
    await until(() => expect(starts()).toHaveLength(2));
    expect(alive(starts()[0].pid)).toBe(false);
    behave('ready');
    await ready(tunnel);
  });

  it('stops the one a killed server left running, before it starts its own', async () => {
    const left = spawn(process.execPath, [FAKE, '--health.listen-addr', '127.0.0.1:0'], { cwd: dir, stdio: 'ignore' });
    strays.push(left);
    await until(() => expect(starts()).toHaveLength(1));
    writeFileSync(join(dir, TUNNEL_FILES.pid), JSON.stringify({ pid: left.pid }));
    const exited = once(left, 'exit');
    const tunnel = make();
    tunnel.start(4391);
    await exited;
    await ready(tunnel);
    expect(starts()).toHaveLength(2);
  });

  it('leaves a recorded pid alone when it is another program now', async () => {
    const other = spawn(process.execPath, [FAKE, '--health.listen-addr', '127.0.0.1:0'], { cwd: dir, stdio: 'ignore' });
    strays.push(other);
    await until(() => expect(starts()).toHaveLength(1));
    writeFileSync(join(dir, TUNNEL_FILES.pid), JSON.stringify({ pid: other.pid }));
    // The configured program is another file, which here cannot start.
    const exe = join(dir, 'tunnel-client-elsewhere.exe');
    writeFileSync(exe, '');
    const tunnel = new Tunnel({ dir, authorizationFile: authorizationFile(dir), forbiddenPort: 4220, times: TIMES, command: { file: exe, args: [] } });
    tunnels.push(tunnel);
    tunnel.start(4391);
    await until(() => expect(tunnel.status().state).toBe('restarting'));
    expect(alive(other.pid!)).toBe(true);
  });

  it('says what is missing, and starts once it is there', async () => {
    writeFileSync(join(dir, TUNNEL_FILES.config), '{"tunnelId":"nope"}');
    const tunnel = make();
    tunnel.start(4391);
    await until(() => expect(tunnel.status()).toMatchObject({ state: 'not-set-up', detail: expect.stringContaining('the tunnel id') }));
    expect(starts()).toEqual([]);
    writeFileSync(join(dir, TUNNEL_FILES.config), JSON.stringify({ tunnelId: ID }));
    await ready(tunnel);
  });

  it('never leads to the main server', async () => {
    expect(() => tunnelArgs({ dir, authorizationFile: 'x', forbiddenPort: 4220 }, ID, 4220, 1)).toThrow(/main server/);
    const tunnel = make();
    tunnel.start(4220);
    await until(() => expect(tunnel.status().state).toBe('restarting'));
    expect(starts()).toEqual([]);
  });

  it('gets only the variables a network program needs', () => {
    expect(tunnelEnv({ Path: 'p', HTTPS_PROXY: 'h', ANTHROPIC_API_KEY: 'x', MCP_EXTRA_HEADERS: 'x', TUNNEL_CLIENT_CONFIG: 'x' })).toEqual({
      Path: 'p',
      HTTPS_PROXY: 'h',
    });
  });
});

describe('with the alerts', () => {
  it('runs only while the alerts listen, on their port', async () => {
    const tunnel = { start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ state: 'ready' as const, detail: null }) };
    const settings = alertSettings({ enabled: false });
    const deps = { dir, settings: () => settings, sessions: () => [], readings: () => new Map(), lastKeystroke: () => null, tunnel };
    const service = new AlertService({ ...deps, port: 0 });
    await service.apply();
    expect(tunnel.start).not.toHaveBeenCalled();
    settings.enabled = true;
    await service.apply();
    const { port } = service.status().listener;
    expect(tunnel.start.mock.calls).toEqual([[port]]);
    // The port is another program's: the tunnel must not lead there.
    tunnel.start.mockClear();
    const second = new AlertService({ ...deps, port });
    await second.apply();
    expect(second.status().listener.state).toBe('error');
    expect(tunnel.start).not.toHaveBeenCalled();
    await second.stop();
    settings.enabled = false;
    await service.apply();
    expect(tunnel.stop).toHaveBeenCalled();
  });
});

describe('setup-alerts.mjs', () => {
  const run = (argv: string[], key: string, log = vi.fn()) => {
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ persistence: { dataDir: dir } }));
    return setup(argv, { env: { CLAUDE_REMOTE_CONFIG: config }, log, askKey: async () => key }).then(() => log.mock.calls.join('\n'));
  };

  it('puts the program, the key and the tunnel id where the server looks, and prints no key', async () => {
    const client = join(dir, 'downloaded.exe');
    copyFileSync(FAKE, client);
    const printed = await run(['--client', client, '--tunnel-id', ID], KEY);
    const alerts = join(dir, 'alerts');
    expect(readFileSync(join(alerts, TUNNEL_FILES.exe))).toEqual(readFileSync(FAKE));
    expect(readFileSync(join(alerts, TUNNEL_FILES.key), 'utf8')).toBe(KEY);
    expect(JSON.parse(readFileSync(join(alerts, TUNNEL_FILES.config), 'utf8'))).toEqual({ tunnelId: ID });
    expect(printed).not.toContain(KEY);
    // Again, to change one thing: the rest stays.
    await run([], 'new-key');
    expect(readFileSync(join(alerts, TUNNEL_FILES.key), 'utf8')).toBe('new-key');
    await run(['--tunnel-id', `tunnel_ab12_${'b'.repeat(32)}`], '');
    expect(readFileSync(join(alerts, TUNNEL_FILES.key), 'utf8')).toBe('new-key');
  });

  it('refuses what is missing or wrong, and a key as an argument, before it writes anything', async () => {
    const client = join(dir, 'downloaded.exe');
    copyFileSync(FAKE, client);
    for (const [argv, key, message] of [
      [['--key', 'x'], KEY, /Usage/],
      [[], KEY, /--client is needed/],
      [['--client', join(dir, 'nope')], KEY, /No such file/],
      [['--client', client], KEY, /--tunnel-id is needed/],
      [['--client', client, '--tunnel-id', 'tunnel_x'], KEY, /must look like/],
      [['--client', client, '--tunnel-id', ID], '', /key is needed/],
      [['--client', client, '--tunnel-id', ID], 'two words', /space/],
    ] as const) {
      await expect(run([...argv], key), String(message)).rejects.toThrow(message);
    }
    expect(existsSync(join(dir, 'alerts'))).toBe(false);
  });
});
