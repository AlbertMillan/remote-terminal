import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { UNSAFE_IN_QUOTES } from '../utils/shell-quote.js';
import { HOOK_SCRIPT } from '../factory/context-cap.js';
import { factoryRunSettings } from '../factory/run-settings.js';

const logger = createLogger('manager');

/**
 * The manager's folder and how its `claude` is launched (project/factory-manager.md, feature 1).
 *
 * It runs in `<dataDir>/manager/`, never in a repository, so `commitAll` and Land never see its
 * files. Its instructions are `CLAUDE.md` there, copied from `manager-instructions.md` in the
 * repo: a global skill would be listed in every session of every account. Its hooks live in
 * `hooks/` there, passed with `--settings` like a factory run's compaction hooks (context-cap.ts).
 */

export const MANAGER_ROLE = 'manager';
export const MANAGER_NAME = 'Manager';
export const INSTRUCTIONS_FILE = 'CLAUDE.md';
export const NOTES_FILE = 'notes.md';

/** The CLI's floor for `--autocompact`, as for factory runs (claude-run.ts). */
const MIN_AUTOCOMPACT = 100_000;

export function managerDir(dataDir: string = getConfig().persistence.dataDir): string {
  return join(dataDir, 'manager');
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * Copy the instructions into the manager's folder when their content changed. Returns what it
 * did; a source it can't read throws (the manager would run without its rules).
 */
export function writeManagerInstructions(source: string, dir: string = managerDir()): 'written' | 'unchanged' {
  const text = readFileSync(source, 'utf-8');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, INSTRUCTIONS_FILE);
  let current: string | null = null;
  try {
    current = readFileSync(target, 'utf-8');
  } catch {
    // Not written yet.
  }
  if (current !== null && sha(current) === sha(text)) return 'unchanged';
  writeFileSync(target, text, 'utf-8');
  const notes = join(dir, NOTES_FILE);
  if (!existsSync(notes)) writeFileSync(notes, '# Manager notes\n\nKept by the manager (see CLAUDE.md, "Your notes").\n', 'utf-8');
  logger.info({ target }, 'Wrote the manager instructions');
  return 'written';
}

/** What a compaction summary of the manager's conversation must keep. */
export const MANAGER_COMPACTION = `This is the claude-remote factory manager's conversation. When you summarise it, keep
VERBATIM: every feature id (f-xxxxxx) and project you acted on or are watching, with the
action, its reason and what is still open; every escalation you sent and whether it was
answered; every standing instruction the user gave you. Drop command output the factory
can show again (status listings, event lists).`;

/** Said again after a compaction. */
export const MANAGER_AFTER_COMPACT = `## You are the factory manager (re-stated after a compaction)
Re-read CLAUDE.md and notes.md in your folder now: your rules, the playbook and your own
notes are there. Then run \`node "$CLAUDE_REMOTE_CLI" factory events\` to see what is waiting.`;

const hookPath = (path: string) => path.replace(/\\/g, '/');

/**
 * The activity hook: tells the server the manager's Claude went idle or busy, with the
 * session's own URL and token (session-env.ts). Always exits 0, and fast: a hook that
 * failed or hung would show in its terminal, or hold up its turn.
 */
export const ACTIVITY_SCRIPT = `const state = process.argv[2];
const url = process.env.CLAUDE_REMOTE_URL;
const token = process.env.CLAUDE_REMOTE_TOKEN;
process.stdin.resume();
process.stdin.on('error', () => {});
const done = () => process.exit(0);
if (!url || !token || (state !== 'idle' && state !== 'busy' && state !== 'ended')) done();
else
  fetch(url.replace(/\\/+$/, '') + '/api/agent/manager/activity', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ state }),
    signal: AbortSignal.timeout(3000),
  }).then(done, done);
`;

/** The hook files, rewritten at every launch; their folder. */
export function writeManagerHooks(dir: string = managerDir()): string {
  const hooks = join(dir, 'hooks');
  mkdirSync(hooks, { recursive: true });
  const script = join(hooks, 'print-file.mjs');
  const instructions = join(hooks, 'compact-instructions.md');
  const goal = join(hooks, 'compact-goal.md');
  writeFileSync(script, HOOK_SCRIPT, 'utf-8');
  writeFileSync(instructions, MANAGER_COMPACTION, 'utf-8');
  writeFileSync(goal, MANAGER_AFTER_COMPACT, 'utf-8');
  const activity = join(hooks, 'activity.mjs');
  writeFileSync(activity, ACTIVITY_SCRIPT, 'utf-8');
  const print = (file: string) => `node "${hookPath(script)}" "${hookPath(file)}"`;
  // Idle and busy for the wake-up (activity.ts): never `compact`, which runs mid-turn. Ended:
  // its Claude exited (/exit, a crash), leaving a bare shell that must not be typed into.
  const say = (state: 'idle' | 'busy' | 'ended') => ({ type: 'command', command: `node "${hookPath(activity)}" ${state}`, timeout: 10 });
  const settings = {
    hooks: {
      PreCompact: [{ hooks: [{ type: 'command', command: print(instructions) }] }],
      SessionStart: [
        { matcher: 'compact', hooks: [{ type: 'command', command: print(goal) }] },
        ...['startup', 'resume', 'clear'].map((matcher) => ({ matcher, hooks: [say('idle')] })),
      ],
      UserPromptSubmit: [{ hooks: [say('busy')] }],
      Stop: [{ hooks: [say('idle')] }],
      SessionEnd: [{ hooks: [say('ended')] }],
    },
  };
  writeFileSync(join(hooks, 'settings.json'), JSON.stringify(settings, null, 2), 'utf-8');
  return hooks;
}

/**
 * The flags a manager launch adds after its profile's (`--permission-mode auto
 * --strict-mcp-config`, from the row): its hooks as `--settings` and the context cap
 * (`factory.runs.contextCap`, as factory runs), so a months-long session stays bounded.
 * Never throws: a launch without its hooks still runs, logged.
 */
export function managerLaunchFlags(dir: string = managerDir()): string {
  const cap = factoryRunSettings().contextCap;
  const autocompact = cap >= MIN_AUTOCOMPACT ? `--autocompact ${cap} ` : '';
  try {
    const settings = hookPath(join(writeManagerHooks(dir), 'settings.json'));
    if (UNSAFE_IN_QUOTES.test(settings)) throw new Error(`${settings} has a character no shell quotes safely`);
    return `--settings "${settings}" ${autocompact}`;
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, 'Could not write the manager hooks; launching without them');
    return autocompact;
  }
}
