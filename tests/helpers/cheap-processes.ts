import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

/**
 * Setup file of every test (vitest.shared.ts): makes the processes tests start cheap.
 *
 * On Windows with Defender on, process starts are scanned one at a time for the whole
 * machine (~30 a second, whatever the parallelism), so a suite that runs git thousands of
 * times takes as long as its process count. Each of these removes processes, none changes
 * what git answers:
 *
 *  - git on PATH is Git for Windows' `cmd\git.exe`, a wrapper that starts the real one:
 *    two processes per call. The real one goes first on PATH.
 *  - `windowsHide: true` gives each process a hidden console, whose conhost.exe is one more
 *    process. Here it inherits the test run's console.
 *  - A config of the tests' own instead of this machine's: no hook templates copied into
 *    each new repository, no `git maintenance` child after each commit, no flush to disk.
 */
const CONFIG = `[user]
	name = test
	email = test@localhost
[init]
	templateDir =
	defaultBranch = main
[maintenance]
	auto = false
[gc]
	auto = 0
[core]
	fsync = none
`;

// `Path` on Windows: a worker thread's copy of the environment is case-sensitive.
const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';

function realGitDirs(): string[] {
  if (process.platform !== 'win32') return [];
  const found = (process.env[pathKey] ?? '').split(delimiter).find((dir) => dir && existsSync(join(dir, 'git.exe')));
  if (!found || basename(found).toLowerCase() !== 'cmd') return [];
  const root = dirname(found);
  const bin = join(root, 'mingw64', 'bin');
  // usr\bin as the wrapper adds it: hooks need its sh.
  return existsSync(join(bin, 'git.exe')) ? [bin, join(root, 'usr', 'bin')] : [];
}

function configFile(): string {
  const dir = join(tmpdir(), 'cr-v1-test-git');
  const file = join(dir, 'gitconfig');
  if (existsSync(file) && readFileSync(file, 'utf-8') === CONFIG) return file;
  mkdirSync(dir, { recursive: true });
  // Renamed into place: another worker may be reading it.
  const fresh = join(dir, `gitconfig-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(fresh, CONFIG);
  try {
    renameSync(fresh, file);
  } catch (error) {
    // Every worker does this at the start of a run, and Windows refuses to replace a file
    // another one has open: theirs is then in place, with the same content.
    rmSync(fresh, { force: true });
    if (!existsSync(file) || readFileSync(file, 'utf-8') !== CONFIG) throw error;
  }
  return file;
}

process.env.GIT_CONFIG_GLOBAL = configFile();
process.env.GIT_CONFIG_NOSYSTEM = '1';
const dirs = realGitDirs();
if (dirs.length) process.env[pathKey] = [...dirs, process.env[pathKey]].join(delimiter);

// What child_process.spawn and execFile start a process through (libuv's options pass here).
const proto = ChildProcess.prototype as unknown as { spawn(options: object): unknown; cheap?: true };
if (process.platform === 'win32' && !proto.cheap) {
  const spawn = proto.spawn;
  proto.spawn = function (options) {
    return spawn.call(this, { ...options, windowsHide: false });
  };
  proto.cheap = true;
}
