import { mkdirSync } from 'fs';
import { createLogger } from '../utils/logger.js';
import { getManagerSession, setSessionAccount } from '../db/queries.js';
import { claudeJsonPath } from '../accounts.js';
import { launchFlags, type LaunchProfile } from '../sessions/launch-profile.js';
import { claudeNameFlag } from '../sessions/session-open.js';
import type { ActiveSession, SessionCreateOptions, SessionMetadata } from '../sessions/types.js';
import { MANAGER_NAME, MANAGER_ROLE, managerDir, writeManagerInstructions } from './launch.js';
import { managerSettings, saveManagerSettings } from './settings.js';

const logger = createLogger('manager');

/**
 * The manager session's life (project/factory-manager.md, feature 1): created once, parked
 * (`idle`) when turned off, revived in place when turned on and at every boot. One row, by
 * a unique index on `sessions.role`. It is a top-level session (`spawnedBy` null) in
 * `<dataDir>/manager/`, launched with mode `auto`, no MCP servers, its hooks and the context
 * cap (`launchFlags()` with `role: 'manager'`), under the account Settings names.
 */

export interface ManagerLifecycleDeps {
  /** `<repo>/src/server/manager/manager-instructions.md`, copied into its folder as CLAUDE.md. */
  instructionsSource: string;
  createSession(options: SessionCreateOptions): Promise<ActiveSession>;
  /** In place (sessions/session-open.ts reviveSession): same id, name, scrollback, conversation. */
  reviveSession(id: string): ActiveSession;
  isRunning(id: string): boolean;
  /** As the sidebar's Stop: scrollback kept, browsers detached, row `idle`. */
  stopSession(id: string): Promise<void>;
  /** Type a line once the shell is ready (session-open.ts injectCommand). */
  type(session: ActiveSession, line: string): void;
  /** Tell every sidebar about the row: added, or changed. */
  announce(id: string, added: boolean): void;
  /** Move a parked or running conversation to another account (sessionManager.changeSessionAccount). */
  changeAccount(id: string, account: string): Promise<{ resume: boolean }>;
}

const PROFILE: LaunchProfile = { permissionMode: 'auto', mcpServers: [], access: null, role: MANAGER_ROLE };

/** Its first prompt: start from its notes and the events waiting (no `$` in it: every shell quotes it the same). */
const FIRST_PROMPT = 'You are the factory manager. Read notes.md, then list the factory events and work them.';

/** The line typed for a manager with no conversation yet: a fresh `claude` with its profile. */
export function freshLaunchLine(session: Pick<ActiveSession, 'id' | 'cwd' | 'account'>): string {
  const { flags } = launchFlags(session.id, session.cwd, PROFILE, claudeJsonPath(session.account));
  return `claude ${flags}${claudeNameFlag(MANAGER_NAME).trimStart()} -- "${FIRST_PROMPT}"`;
}

export function managerRow(): SessionMetadata | null {
  return getManagerSession();
}

/** The manager's session id when this one is it. */
export function isManagerSession(id: string | null | undefined): boolean {
  return !!id && managerRow()?.id === id;
}

function refreshInstructions(deps: ManagerLifecycleDeps): void {
  writeManagerInstructions(deps.instructionsSource, managerDir());
}

/** Revive the parked row in place; a row that never had a conversation gets a fresh `claude`. */
function revive(deps: ManagerLifecycleDeps, row: SessionMetadata): string {
  const session = deps.reviveSession(row.id);
  if (!row.claudeSessionId) deps.type(session, freshLaunchLine(session));
  deps.announce(row.id, false);
  return row.id;
}

/**
 * Turn the manager on: revive its row, or create it. Throws a refusal (account not ready, a
 * missing folder) with nothing saved; on success `enabled` is saved, so every boot revives it.
 */
export async function startManager(deps: ManagerLifecycleDeps): Promise<string> {
  refreshInstructions(deps);
  const row = managerRow();
  let id: string;
  if (row && deps.isRunning(row.id)) id = row.id;
  else if (row) id = revive(deps, row);
  else {
    const dir = managerDir();
    mkdirSync(dir, { recursive: true });
    const session = await deps.createSession({
      name: MANAGER_NAME,
      cwd: dir,
      account: managerSettings().account,
      permissionMode: 'auto',
      mcpServers: [],
      role: MANAGER_ROLE,
    });
    deps.type(session, freshLaunchLine(session));
    deps.announce(session.id, true);
    id = session.id;
  }
  if (!managerSettings().enabled) saveManagerSettings({ enabled: true });
  logger.info({ id }, 'The factory manager is on');
  return id;
}

/** Turn it off: saved first (a boot in between must not revive it), then parked as Stop parks it. */
export async function stopManager(deps: ManagerLifecycleDeps): Promise<void> {
  if (managerSettings().enabled) saveManagerSettings({ enabled: false });
  const row = managerRow();
  if (row && deps.isRunning(row.id)) {
    await deps.stopSession(row.id);
    deps.announce(row.id, false);
  }
  logger.info({ id: row?.id ?? null }, 'The factory manager is off');
}

/**
 * At every boot, after configureSessionEnv() (or its PTY lacks the server URL and the CLI):
 * refresh its instructions and, when it is on, bring it back. Never throws: a refusal is
 * logged and leaves the row stale with its Play button, as for every revive at boot.
 * Runs on an isolated boot too: it has its own database, so it only ever finds its own manager.
 */
export async function reviveManagerAtBoot(deps: ManagerLifecycleDeps): Promise<string | null> {
  try {
    const row = managerRow();
    if (row || managerSettings().enabled) refreshInstructions(deps);
    if (!managerSettings().enabled) return null;
    if (row && deps.isRunning(row.id)) return row.id;
    return await startManager(deps);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Could not bring the factory manager back at boot');
    return null;
  }
}

/**
 * Settings → Manager → Account: saved, and the manager's conversation follows (moved as the
 * session header's account chip moves one, revived where it was running). A refusal throws
 * before anything is saved or stopped.
 */
export async function setManagerAccount(deps: ManagerLifecycleDeps, account: string): Promise<void> {
  const row = managerRow();
  if (row && row.account !== account) {
    if (!row.claudeSessionId && !deps.isRunning(row.id)) {
      // Nothing to move: the next launch simply runs under the new account.
      setSessionAccount(row.id, account);
    } else {
      const { resume } = await deps.changeAccount(row.id, account);
      if (resume) revive(deps, { ...row, account });
    }
  }
  saveManagerSettings({ account });
}
