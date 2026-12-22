import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll } from 'vitest';
import { removeTemp } from './run-temp.js';

/** Ready-made repositories of this test file, by their content. */
const made = new Map<string, string>();
/** Each copy handed out, and the ready-made repository it is a copy of. */
const copies = new Map<string, string>();
let templates: string | null = null;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

function template(files: Record<string, string>, message: string): string {
  const key = JSON.stringify([Object.entries(files), message]);
  const ready = made.get(key);
  if (ready) return ready;
  templates ??= mkdtempSync(join(tmpdir(), 'cr-test-repos-'));
  const dir = join(templates, String(made.size));
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  // Written, not three `git config` calls: the server's own git must commit here too, also
  // where the machine has no identity.
  writeFileSync(join(dir, '.git', 'config'), CONFIG, { flag: 'a' });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  made.set(key, dir);
  return dir;
}

const CONFIG = `[user]
	name = Test
	email = test@example.com
[commit]
	gpgsign = false
`;

/**
 * A real repository on `main` at `dir`, with one commit holding `files`: a copy of the one this
 * test file made for the same files. A copy starts no process; making one starts three, and six
 * the way tests used to (docs/verify-speed.md).
 */
export function testRepo(dir: string, files: Record<string, string>, message = 'plan'): void {
  // Times kept, or git reads every file again to see that nothing changed.
  const from = template(files, message);
  cpSync(from, dir, { recursive: true, preserveTimestamps: true });
  copies.set(dir, from);
}

/** The ready-made repository `dir` is still an exact copy of, `.git` included; null once anything in it changed. */
export function untouchedCopyOf(dir: string): string | null {
  const from = copies.get(dir);
  if (!from) return null;
  const files = filesIn(from);
  if (files.join('\n') !== filesIn(dir).join('\n')) return null;
  return files.every((f) => readFileSync(join(from, f)).equals(readFileSync(join(dir, f)))) ? from : null;
}

function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

afterAll(() => {
  if (templates) removeTemp(templates);
  templates = null;
  made.clear();
  copies.clear();
});
