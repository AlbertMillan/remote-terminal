// Add claude-remote's hooks to Codex's hooks.json (docs/codex-sessions.md), so a Codex session
// shows its status and resumes after a restart. Run by the user, never by the server or a
// test: the file is shared with the Codex desktop app. Cross-platform Node, no shell commands.
//
//   node scripts/install-codex-hooks.mjs [--dry-run] [--remove] [--codex-home <folder>]
//
// Only claude-remote's own entries (a command running codex-hook.mjs) are added, updated or
// removed; every other hook stays. The previous file is kept beside it as hooks.json.bak.
// Codex then asks the user to review the hooks before it runs them: open `codex`, type /hooks.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Event → seconds it may take. Codex caps SessionEnd and Interrupt at 3. */
const EVENTS = { SessionStart: 10, UserPromptSubmit: 10, PermissionRequest: 10, Stop: 10, Interrupt: 3, SessionEnd: 3 };

const isOurs = (handler) => typeof handler?.command === 'string' && handler.command.includes('codex-hook.mjs');

/** `config` without claude-remote's hooks; groups and events left empty by that go too. */
export function withoutHooks(config) {
  const next = structuredClone(config ?? {});
  for (const [event, groups] of Object.entries(next.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    const kept = groups.flatMap((group) => {
      if (!Array.isArray(group?.hooks) || !group.hooks.some(isOurs)) return [group];
      const hooks = group.hooks.filter((h) => !isOurs(h));
      return hooks.length > 0 ? [{ ...group, hooks }] : [];
    });
    if (kept.length > 0) next.hooks[event] = kept;
    else delete next.hooks[event];
  }
  return next;
}

/** `config` with claude-remote's hooks running `script`. The same input gives the same text, so
 *  installing again changes nothing and Codex doesn't ask for another review. */
export function withHooks(config, script) {
  const command = `node "${script.replace(/\\/g, '/')}"`;
  const next = withoutHooks(config);
  next.hooks ??= {};
  for (const [event, timeout] of Object.entries(EVENTS)) {
    next.hooks[event] = [...(next.hooks[event] ?? []), { hooks: [{ type: 'command', command, timeout }] }];
  }
  return next;
}

export function main(argv = process.argv.slice(2), log = (s) => console.log(s), script = join(dirname(fileURLToPath(import.meta.url)), 'codex-hook.mjs')) {
  const at = argv.indexOf('--codex-home');
  const home = at >= 0 ? argv[at + 1] : process.env.CODEX_HOME || join(homedir(), '.codex');
  if (!home) {
    log('usage: node scripts/install-codex-hooks.mjs [--dry-run] [--remove] [--codex-home <folder>]');
    return 2;
  }
  const remove = argv.includes('--remove');
  if (!remove && /[\\/]\.claude-remote[\\/]worktrees[\\/]/.test(script)) {
    log('Run this from the main checkout: a worktree is deleted when its track lands, and the hooks would point nowhere.');
    return 1;
  }
  const target = join(resolve(home), 'hooks.json');
  // Unreadable JSON throws: never replace a file we can't keep the rest of.
  const current = existsSync(target) ? JSON.parse(readFileSync(target, 'utf-8')) : {};
  const next = remove ? withoutHooks(current) : withHooks(current, script);
  if (JSON.stringify(next) === JSON.stringify(current)) {
    log(`${target}: nothing to change`);
    return 0;
  }
  if (argv.includes('--dry-run')) {
    log(`would write ${target}:\n${JSON.stringify(next, null, 2)}`);
    return 0;
  }
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target)) copyFileSync(target, `${target}.bak`);
  writeFileSync(`${target}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(`${target}.tmp`, target);
  log(remove ? `Removed claude-remote's hooks from ${target}.` : `Added claude-remote's hooks to ${target}.\nNow open codex, type /hooks and trust them: Codex runs none until you do.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
