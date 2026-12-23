// Set up the tunnel ChatGPT reaches the alerts through (docs/alerts.md). Run by the user, once,
// and again to change the key, the tunnel or the program. It starts nothing: the server does,
// while Settings → Alerts is on. Cross-platform Node, no shell commands.
//
//   node scripts/setup-alerts.mjs --client <path of tunnel-client> --tunnel-id <tunnel_…>
//
// It asks for the tunnel's runtime key without showing it. The key is never an argument, which
// the shell's history and the process list would keep. Leave out --client or --tunnel-id to
// keep the one already set up; press Enter at the key to keep that.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EXE = process.platform === 'win32' ? 'tunnel-client.exe' : 'tunnel-client';
const TUNNEL_ID = /^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/;
const USAGE = 'Usage: node scripts/setup-alerts.mjs --client <path of tunnel-client> --tunnel-id <tunnel_…>';

/** Where the server keeps its data: its config names it, as in src/server/config.ts. */
export function dataDir(env = process.env) {
  const config = env.CLAUDE_REMOTE_CONFIG || join(homedir(), '.claude-remote', 'config.json');
  const fallback = join(homedir(), '.claude-remote');
  if (!existsSync(config)) return fallback;
  return JSON.parse(readFileSync(config, 'utf8')).persistence?.dataDir || fallback;
}

/** Reads one line: hidden from a terminal, plain from a pipe. */
export function readSecret(question, input = process.stdin, output = process.stdout) {
  output.write(question);
  return new Promise((done, fail) => {
    let text = '';
    if (input.isTTY) input.setRawMode(true);
    input.setEncoding('utf8');
    const finish = (settle, value) => {
      if (input.isTTY) input.setRawMode(false);
      input.off('data', onData);
      input.off('end', onEnd);
      input.pause();
      output.write('\n');
      settle(value);
    };
    const onEnd = () => finish(done, text.trim());
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') return finish(done, text.trim());
        if (char === '\u0003') return finish(fail, new Error('Cancelled'));
        if (char === '\u007f' || char === '\b') text = text.slice(0, -1);
        else text += char;
      }
    };
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  });
}

export async function main(argv = process.argv.slice(2), { env = process.env, log = console.log, askKey = () => readSecret('Tunnel runtime key (not shown): ') } = {}) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = { '--client': 'client', '--tunnel-id': 'tunnelId' }[argv[i]];
    if (!name || !argv[i + 1]) throw new Error(USAGE);
    options[name] = argv[i + 1];
  }
  const dir = join(dataDir(env), 'alerts');
  const exe = join(dir, 'bin', EXE);
  const keyFile = join(dir, 'tunnel.key');
  const configFile = join(dir, 'tunnel.json');

  // Everything is checked before anything is written.
  if (options.client && !existsSync(options.client)) throw new Error(`No such file: ${options.client}`);
  if (!options.client && !existsSync(exe)) throw new Error(`--client is needed the first time.\n${USAGE}`);
  if (options.tunnelId && !TUNNEL_ID.test(options.tunnelId)) throw new Error('--tunnel-id must look like tunnel_ and 32 letters or digits');
  if (!options.tunnelId && !existsSync(configFile)) throw new Error(`--tunnel-id is needed the first time.\n${USAGE}`);
  const key = await askKey();
  if (!key && !existsSync(keyFile)) throw new Error('A key is needed the first time');
  if (/\s/.test(key)) throw new Error('The key has a space or a line break in it');

  mkdirSync(join(dir, 'bin'), { recursive: true });
  if (options.client && resolve(options.client) !== resolve(exe)) {
    try {
      copyFileSync(options.client, exe);
      chmodSync(exe, 0o755);
    } catch (error) {
      if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
      throw new Error('tunnel-client is running: switch the alerts off in Settings → Alerts, then run this again');
    }
  }
  if (key) write(keyFile, key);
  if (options.tunnelId) write(configFile, JSON.stringify({ tunnelId: options.tunnelId }));
  log(`Saved in ${dir}. Now switch the alerts on in Settings → Alerts (off and on again if they were on).`);
}

/** Through a temp file, so the server never reads half of one. */
function write(file, content) {
  writeFileSync(`${file}.tmp`, content, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
