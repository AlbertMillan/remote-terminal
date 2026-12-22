import { lstatSync } from 'fs';
import { win32, posix } from 'path';

/**
 * Finding the Codex CLI, and the PATH a Codex session gets (docs/codex-sessions.md).
 */

type Exists = (path: string) => boolean;

// lstat, not existsSync: a Microsoft Store alias (WindowsApps\pwsh.exe) is a link whose
// target can't be read, which existsSync reports as missing.
const onDisk: Exists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The PATH folder `names` first resolves in, or null. */
function folderOf(names: string[], folders: string[], exists: Exists, join: (...p: string[]) => string): string | null {
  return folders.find((dir) => dir && names.some((name) => exists(join(dir, name)))) ?? null;
}

const WINDOWS_CODEX = ['codex.exe', 'codex.cmd'];

export function codexOnPath(pathValue: string | undefined, windows = process.platform === 'win32', exists: Exists = onDisk): boolean {
  const folders = (pathValue ?? '').split(windows ? ';' : ':');
  return folderOf(windows ? WINDOWS_CODEX : ['codex'], folders, exists, windows ? win32.join : posix.join) !== null;
}

let cached: { at: number; installed: boolean } | null = null;
const CACHE_MS = 60_000;

/** Whether the server can start `codex`. Never under vitest: no test may reach the real one. */
export function codexInstalled(now = Date.now()): boolean {
  if (process.env.VITEST) return false;
  if (!cached || now - cached.at >= CACHE_MS) cached = { at: now, installed: codexOnPath(process.env.PATH) };
  return cached.installed;
}

const isStoreFolder = (dir: string) => /[\\/]WindowsApps[\\/]*$/i.test(dir);

/**
 * A Windows PATH without its `WindowsApps` folders, when `pwsh` resolves in one: the
 * Microsoft Store's pwsh can't start inside Codex's sandbox ("access denied"), and Codex
 * picks the first pwsh it finds, so every sandboxed command would fail. Unchanged when pwsh
 * comes from elsewhere, or when `codex` itself is only there.
 */
export function pathWithoutStorePwsh(pathValue: string, exists: Exists = onDisk): string {
  const folders = pathValue.split(';');
  const pwsh = folderOf(['pwsh.exe'], folders, exists, win32.join);
  if (!pwsh || !isStoreFolder(pwsh)) return pathValue;
  const kept = folders.filter((dir) => !isStoreFolder(dir));
  if (!folderOf(WINDOWS_CODEX, kept, exists, win32.join) && folderOf(WINDOWS_CODEX, folders, exists, win32.join)) return pathValue;
  return kept.join(';');
}

/** The env of a Codex session's terminal: `env` with that PATH, on Windows only. */
export function codexTerminalEnv<T extends Record<string, string | undefined>>(env: T, windows = process.platform === 'win32', exists: Exists = onDisk): T {
  if (!windows) return env;
  const out: Record<string, string | undefined> = { ...env };
  // Windows names it `Path` or `PATH`; a second spelling added beside it would win or lose by luck.
  for (const key of Object.keys(out)) {
    const value = out[key];
    if (/^path$/i.test(key) && value) out[key] = pathWithoutStorePwsh(value, exists);
  }
  return out as T;
}
