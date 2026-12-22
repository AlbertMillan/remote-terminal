import { mkdirSync } from 'fs';
import type { Screen } from '../../client/prompt-box.js';
import { PROMPT_GRACE_MS, type PromptDelivery } from '../agent/prompt-delivery.js';
import { withoutMcp, type ListMcp } from '../codex/mcp.js';
import { UNSAFE_IN_QUOTES } from '../utils/shell-quote.js';
import type { SessionAgent } from './agents.js';
import { peerPaths } from './launch-profile.js';

/** A Codex thread id: a plain UUID. Checked where one arrives and again where one is typed. */
const CODEX_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isCodexSessionId(value: unknown): value is string {
  return typeof value === 'string' && CODEX_SESSION_ID.test(value);
}

/**
 * Every `codex` claude-remote types carries `--no-daemon`: without it Codex may run the
 * session's commands in a shared background server, with another process's env (no
 * session token, no CLI) and outliving the terminal. docs/codex-sessions.md
 */
export const CODEX_START_LINE = 'codex --no-daemon';

/**
 * What a session another one started runs under, on every launch of it and only there
 * (project/codex-sessions.md, decision 12): it works unattended, so its commands run in the
 * sandbox without asking, and leaving the sandbox still asks. Network access is what lets it
 * reach claude-remote's CLI. It stops stray writes, not code that means to get out: with the
 * network it can open a terminal here, like any local program. `mxc` over the user's own
 * choice: `elevated` can stop at an administrator setup, and with none chosen every command
 * asks. A session the user opens keeps their settings.
 */
function builderFlags(windows = process.platform === 'win32'): string {
  return (
    '--sandbox workspace-write --ask-for-approval on-request ' +
    (windows ? '-c windows.sandbox=mxc ' : '') +
    '-c sandbox_workspace_write.network_access=true'
  );
}

/**
 * A read-only peer's: Codex's own permission profile, where everything can be read and only the
 * track's notes folder written, with the network its messages need. It can't ask to leave the
 * sandbox either: a user's yes there would write the builder's worktree. `default_permissions`
 * wins over a `sandbox_mode` in the user's config. Throws rather than run with anything wider.
 */
export function peerCodexFlags(notesDir: string, windows = process.platform === 'win32'): string[] {
  const notes = notesDir.replace(/\\/g, '/');
  // In a TOML string in single quotes, inside the shell's double quotes.
  if (UNSAFE_IN_QUOTES.test(notes) || notes.includes("'")) throw new Error(`The notes folder ${notes} has a character that can't be typed safely`);
  return [
    ...['--ask-for-approval', 'never'],
    ...(windows ? ['-c', 'windows.sandbox=mxc'] : []),
    ...['-c', `permissions.crpeer.filesystem={':root'='read','${notes}'='write'}`],
    ...['-c', 'permissions.crpeer.network.enabled=true'],
    ...['-c', 'default_permissions=crpeer'],
  ];
}

/** As typed into a shell: the profile's value needs quotes, and nothing in it ends them. */
const typed = (args: string[]) => args.map((arg) => (/[{ ]/.test(arg) ? `"${arg}"` : arg)).join(' ');

export interface CodexLaunch {
  flags: string;
  /** A read-only peer's notes folder (forward slashes), created here; null for a builder. */
  notesDir: string | null;
}

/**
 * The flags of a started session, by its row's access, on every launch of it. A peer whose track
 * has no notes folder (it was landed, or the folder can't be made) throws: it is never launched
 * another way, since a builder's flags would make the worktree writable. It throws too when its
 * MCP servers can't all be turned off (codex/mcp.ts).
 */
export async function startedCodexLaunch(row: { cwd: string; access?: string | null }, listMcp?: ListMcp): Promise<CodexLaunch> {
  if (row.access !== 'read') return { flags: builderFlags(), notesDir: null };
  const { notesDir } = peerPaths(row.cwd);
  if (!notesDir) throw new Error('This read-only Codex session has no notes folder: its track was landed or deleted. It can’t be started without one');
  const flags = typed(await withoutMcp(peerCodexFlags(notesDir), row.cwd, listMcp));
  mkdirSync(notesDir, { recursive: true });
  return { flags, notesDir };
}

/** Opens a started session on its prompt file. The hook knows the prompt by that path, so its form is `codex-hook.mjs`'s too. */
export function codexStartCommand(promptPath: string, flags: string): string {
  if (UNSAFE_IN_QUOTES.test(promptPath)) throw new Error(`The prompt path ${promptPath} has a character no shell quotes safely`);
  return `${CODEX_START_LINE} ${flags} -- "Read ${promptPath} and follow it."`;
}

export function codexResumeLine(codexSessionId: string, flags = ''): string {
  // Typed into a shell: an id that isn't one never gets there, whatever the row holds.
  if (!isCodexSessionId(codexSessionId)) throw new Error('Not a Codex session id');
  return `codex resume --no-daemon ${flags && `${flags} `}${codexSessionId}`;
}

function screenText(screen: Screen | null): string {
  if (!screen) return '';
  const { baseY, getLine } = { baseY: screen.buffer.active.baseY, getLine: (y: number) => screen.buffer.active.getLine(y) };
  return Array.from({ length: screen.rows }, (_, i) => getLine(baseY + i)?.translateToString(true) ?? '').join('\n');
}

const HOOKS_HELP = 'install its hooks (node scripts/install-codex-hooks.mjs in the main checkout) and trust them with /hooks in Codex';

/**
 * Whether Codex got the prompt it was started with: its UserPromptSubmit hook says so, and
 * nothing else does. Codex's trust questions come before the prompt, and only the user answers
 * them; Codex then goes on with the prompt by itself. The screen only words the reason.
 */
export function codexPromptDelivery(
  row: { createdAt: string; promptReceivedAt?: string | null; codexSessionId?: string | null },
  screen: () => Screen | null,
  now = Date.now()
): PromptDelivery {
  if (row.promptReceivedAt) return { state: 'received' };
  if (!(now - Date.parse(row.createdAt) >= PROMPT_GRACE_MS)) return { state: 'pending' };
  const text = screenText(screen());
  const why = /Trust this folder\?/i.test(text)
    ? 'Codex asks whether to trust this project’s folder. Open the session and answer it: Codex then starts on the prompt by itself, and doesn’t ask again in this project'
    : /hooks? needs? review/i.test(text)
      ? 'Codex asks to review its hooks. Open the session and answer it: Codex then starts on the prompt by itself'
      : row.codexSessionId
        ? 'Codex ran, but not on the prompt it was started with'
        : `Codex has reported nothing. Open the session: it may wait for an answer there. If it is working, claude-remote can't tell until you ${HOOKS_HELP}`;
  return { state: 'not-received', detail: why };
}

export const codexAgent: SessionAgent = {
  conversationOf: (row) => (isCodexSessionId(row.codexSessionId) ? row.codexSessionId : null),
  // Codex keeps its sessions until the user deletes them, and they are its own files to
  // find: a deleted one makes `codex resume` say so in the terminal.
  conversationMissing: () => false,
  promptDelivery: (row, screen) => codexPromptDelivery(row, screen),
  prepareResume: async (row) => (row.spawnedBy || row.access === 'read' ? (await startedCodexLaunch(row)).flags : ''),
  // Its MCP servers are listed, twice: normally 0.3 s, but up to 40 s with a hung `codex`.
  slowToResume: (row) => row.access === 'read',
  resumeLine: (_session, row, conversation, flags) => {
    // Without them a started session would run in whatever sandbox the user's config names.
    if (flags === undefined && (row.spawnedBy || row.access === 'read')) throw new Error('A started Codex session is revived with reviveChecked()');
    return codexResumeLine(conversation, flags);
  },
};
