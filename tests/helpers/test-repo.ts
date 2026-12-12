import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';

/** Ready-made repositories of this test file, by their content. */
const made = new Map<string, string>();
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
  cpSync(template(files, message), dir, { recursive: true, preserveTimestamps: true });
}

afterAll(() => {
  if (templates) rmSync(templates, { recursive: true, force: true });
  templates = null;
  made.clear();
});
