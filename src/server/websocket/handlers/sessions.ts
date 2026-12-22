import { ChangeAccountError, sessionManager } from '../../sessions/manager.js';
import { isValidDimension, validateTerminalDimensions } from '../validation.js';
import {
  createMessage,
  type ClientMessage,
  type SessionCreatePayload,
  type SessionAttachPayload,
  type SessionTerminatePayload,
  type SessionDeletePayload,
  type SessionRenamePayload,
  type SessionMovePayload,
  type SessionReorderPayload,
  type SessionForkPayload,
  type SessionOpenPayload,
  type SessionRevivePayload,
  type SessionKeepPayload,
  type SessionStopPayload,
  type SessionChangeAccountPayload,
  type TerminalDataPayload,
  type TerminalResizePayload,
} from '../protocol.js';
import type { ErrorPayload, SessionAccountChangedPayload } from '../../../shared/protocol.js';
import { homedir } from 'os';
import { AccountRefusedError, cleanupAccount, isAccount } from '../../accounts.js';
import { injectCommand } from '../../sessions/session-open.js';
import { MANAGER_ROLE } from '../../manager/launch.js';
import { managerSettings } from '../../manager/settings.js';
import { noteKeystroke } from '../../manager/activity.js';
import { resolveCwdInput, type CreateFolderOptions } from '../../sessions/folder-picker.js';
import type { ActiveSession, SessionCreateOptions } from '../../sessions/types.js';
import { CODEX_START_LINE } from '../../sessions/codex-agent.js';
import { codexInstalled } from '../../codex/install.js';
import {
  updateSessionCategory,
  reorderSessions,
  getCategory,
  getSession as getSessionFromDb,
} from '../../db/queries.js';
import {
  type ClientConnection,
  WS_OPEN,
  attachToSession,
  detachFromSession,
  notifyResized,
  sessionToInfo,
  storedSessionFields,
  broadcastSessionUpdate,
  broadcastSessionAdded,
  broadcastSessionRenamed,
  broadcastSessionKept,
  broadcastSessionRow,
  detachViewers,
  viewersOf,
  broadcastLoginEnded,
  broadcastSessionMoved,
  broadcastSessionReordered,
  logger,
} from '../connections.js';

// Validation constants
const MAX_SESSION_NAME_LENGTH = 100;
const MAX_CWD_LENGTH = 500;
const VALID_SHELL_PATTERN = /^[a-zA-Z0-9/_.-]+$/;

/**
 * The factory manager's row is pinned (project/factory-manager.md): never renamed or moved
 * into a category, and deleted only once it is off. Null for every other session.
 */
export function managerRowRefusal(sessionId: string, action: 'rename' | 'move' | 'delete'): string | null {
  const row = getSessionFromDb(sessionId);
  if (row?.role !== MANAGER_ROLE) return null;
  if (action === 'rename') return 'The factory manager keeps its name';
  if (action === 'move') return 'The factory manager stays pinned above the categories';
  return managerSettings().enabled ? 'Turn the manager off in Settings → Factory → Manager before deleting it' : null;
}

export function handleSessionList(connection: ClientConnection, message: ClientMessage): void {
  const sessions = sessionManager.getSessionList().map(sessionToInfo);
  connection.ws.send(createMessage('session.list', { sessions }, message.id));
}

function validateSessionOptions(payload: SessionCreatePayload | undefined): {
  name?: string;
  shell?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  account?: string;
  createCwd?: CreateFolderOptions;
} {
  const validated: {
    name?: string;
    shell?: string;
    cwd?: string;
    cols?: number;
    rows?: number;
    account?: string;
    createCwd?: CreateFolderOptions;
  } = {};

  // Validate and sanitize name
  if (payload?.name) {
    if (typeof payload.name !== 'string') {
      throw new Error('Session name must be a string');
    }
    validated.name = payload.name.slice(0, MAX_SESSION_NAME_LENGTH).trim();
  }

  // Validate shell path
  if (payload?.shell) {
    if (typeof payload.shell !== 'string') {
      throw new Error('Shell must be a string');
    }
    if (!VALID_SHELL_PATTERN.test(payload.shell)) {
      throw new Error('Invalid shell path');
    }
    validated.shell = payload.shell;
  }

  // Validate working directory
  if (payload?.cwd) {
    if (typeof payload.cwd !== 'string') {
      throw new Error('Working directory must be a string');
    }
    if (payload.cwd.length > MAX_CWD_LENGTH) {
      throw new Error('Working directory path too long');
    }
    // Basic path traversal check
    if (payload.cwd.includes('..')) {
      throw new Error('Invalid working directory path');
    }
    // As the New Session field means it: `~` is the home folder, a relative path is under
    // the default folder (sessions/folder-picker.ts).
    validated.cwd = resolveCwdInput(payload.cwd);
  }

  // Created by createSession once the launch is admitted; createFolder re-checks the path.
  if (payload?.createCwd !== undefined) {
    const c = payload.createCwd as unknown;
    if (!validated.cwd || typeof c !== 'object' || c === null) {
      throw new Error('createCwd needs a working directory and an options object');
    }
    const { git, projectDoc } = c as Record<string, unknown>;
    validated.createCwd = { git: git === true, projectDoc: projectDoc === true };
  }

  if (payload?.agent !== undefined && payload.agent !== 'claude' && payload.agent !== 'codex') {
    throw new Error('Agent must be "claude" or "codex"');
  }

  // An unknown name is refused by createSession (resolveStartAccount), never swapped for another.
  if (payload?.account !== undefined) {
    if (typeof payload.account !== 'string') {
      throw new Error('Account must be a string');
    }
    validated.account = payload.account;
  }

  // Validate terminal dimensions
  Object.assign(validated, validateTerminalDimensions(payload));

  return validated;
}

/**
 * A `session.error` for a failed launch. A preflight refusal carries the refusal
 * itself, so the client can offer Log in / Clean up (docs/accounts.md).
 */
export function sessionErrorPayload(error: unknown, fallback: string): ErrorPayload {
  if (error instanceof AccountRefusedError) return { message: error.message, refusal: error.refusal };
  return { message: error instanceof Error ? error.message : fallback };
}

/**
 * A Log in session: `claude` in the account's folder with its clean env and no
 * preflight — it is how the right login gets there. Clean up first deletes the
 * org-pushed settings of an account that expects no organization.
 */
async function createLoginSession(
  connection: ClientConnection,
  payload: SessionCreatePayload,
  dims: { cols?: number; rows?: number }
): Promise<ActiveSession> {
  if (!isAccount(payload.account)) throw new Error('A Log in session needs a known account');
  if (payload.cleanup) {
    const deleted = cleanupAccount(payload.account);
    logger.info({ account: payload.account, deleted }, 'accounts: cleaned up org-pushed settings');
  }
  const session = await sessionManager.createSession({
    name: `Log in: ${payload.account}`,
    cwd: homedir(),
    account: payload.account,
    skipPreflight: true,
    ownerId: connection.identity?.userId,
    ...dims,
  });
  injectCommand(session, 'claude');
  // `terminal.exit` reaches only attached connections; the retry waits on this instead.
  const off = sessionManager.onExit(session.id, (exitCode) => {
    off();
    broadcastLoginEnded({ sessionId: session.id, exitCode });
  });
  return session;
}

/** A Codex session: a terminal that starts `codex`, under the user's own Codex login (docs/codex-sessions.md). */
async function createCodexSession(connection: ClientConnection, options: SessionCreateOptions): Promise<ActiveSession> {
  if (!codexInstalled()) throw new Error('Codex is not installed on this machine (no `codex` on the server’s PATH)');
  const session = await sessionManager.createSession({ ...options, agentKind: 'codex', ownerId: connection.identity?.userId });
  injectCommand(session, CODEX_START_LINE);
  return session;
}

/**
 * Attach after an await. The socket may have closed meanwhile, its clean-up done: attaching it
 * then would leave its listeners on the session until that ends, and count it as a viewer.
 */
function attachIfOpen(connection: ClientConnection, sessionId: string): void {
  if (connection.ws.readyState === WS_OPEN) attachToSession(connection, sessionId);
}

export async function handleSessionCreate(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionCreatePayload | undefined;

  try {
    // Validate input before creating session
    const validatedOptions = validateSessionOptions(payload);

    const session = payload?.login
      ? await createLoginSession(connection, payload, { cols: validatedOptions.cols, rows: validatedOptions.rows })
      : payload?.agent === 'codex'
        ? await createCodexSession(connection, validatedOptions)
        : await sessionManager.createSession({
          ...validatedOptions,
          ownerId: connection.identity?.userId,
        });

    // Read back metadata from DB to get the actual sortOrder and categoryId
    const sessionMetadata = getSessionFromDb(session.id);

    const info = sessionToInfo({ ...session, ...storedSessionFields(sessionMetadata) });
    connection.ws.send(createMessage('session.created', { session: info }, message.id));
    // The others list it without attaching. Not a Log in session: a temporary
    // account-repair terminal that belongs to the client that asked for it.
    if (!payload?.login) broadcastSessionAdded(info, connection.id);

    // Auto-attach to the new session (attachToSession detaches from the old one first).
    attachIfOpen(connection, session.id);
  } catch (error) {
    connection.ws.send(createMessage('session.error', sessionErrorPayload(error, 'Failed to create session'), message.id));
  }
}

export function handleSessionAttach(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as SessionAttachPayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('session.error', { message: 'Session ID required' }, message.id));
    return;
  }

  const session = sessionManager.getSession(payload.sessionId);
  if (!session) {
    connection.ws.send(createMessage('session.error', { message: 'Session not found' }, message.id));
    return;
  }

  // Get session metadata from database to include categoryId
  const sessionMetadata = getSessionFromDb(payload.sessionId);

  // Subscribe and ask for the snapshot in the same tick, holding live output until it is
  // ready: output from before is in the snapshot, output after is held, none of it twice.
  // `session.attached` goes first, so the client resets its terminal before any of it.
  const sessionId = payload.sessionId;
  const output = attachToSession(connection, sessionId);
  output.hold();
  sessionManager.withScrollback(sessionId, (scrollback) => {
    // A later attach, a detach or a close won while the mirror caught up.
    if (connection.output !== output || connection.ws.readyState !== WS_OPEN) return;
    // Its current size: the snapshot is drawn at it, and the client replays at these dims.
    const current = sessionManager.getSession(sessionId) ?? session;
    connection.ws.send(
      createMessage(
        'session.attached',
        {
          session: sessionToInfo({ ...current, ...storedSessionFields(sessionMetadata) }),
          scrollback,
        },
        message.id
      )
    );
    output.release();
  });
}

export function handleSessionDetach(connection: ClientConnection, message: ClientMessage): void {
  if (connection.attachedSession) {
    detachFromSession(connection);
    connection.ws.send(createMessage('session.detached', {}, message.id));
  } else {
    connection.ws.send(createMessage('session.error', { message: 'Not attached to any session' }, message.id));
  }
}

export async function handleSessionTerminate(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionTerminatePayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('session.error', { message: 'Session ID required' }, message.id));
    return;
  }

  // Detach if attached to this session
  if (connection.attachedSession === payload.sessionId) {
    detachFromSession(connection);
  }

  const success = await sessionManager.terminateSession(payload.sessionId);

  if (success) {
    connection.ws.send(createMessage('session.terminated', { sessionId: payload.sessionId }, message.id));
    // Notify all connected clients
    broadcastSessionUpdate(payload.sessionId, 'terminated');
  } else {
    connection.ws.send(createMessage('session.error', { message: 'Failed to terminate session' }, message.id));
  }
}

export async function handleSessionDelete(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionDeletePayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('session.error', { message: 'Session ID required' }, message.id));
    return;
  }

  // The manager's row is deleted only once it is off (Settings → Factory → Manager).
  const refusal = managerRowRefusal(payload.sessionId, 'delete');
  if (refusal) {
    connection.ws.send(createMessage('session.error', { message: refusal }, message.id));
    return;
  }

  const success = await sessionManager.deleteSession(payload.sessionId);

  if (success) {
    connection.ws.send(createMessage('session.deleted', { sessionId: payload.sessionId }, message.id));
    broadcastSessionUpdate(payload.sessionId, 'deleted');
  } else {
    connection.ws.send(createMessage('session.error', { message: 'Failed to delete session' }, message.id));
  }
}

export function handleSessionRename(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as SessionRenamePayload;

  if (!payload?.sessionId || !payload?.name || typeof payload.name !== 'string') {
    connection.ws.send(createMessage('session.error', { message: 'Session ID and name required' }, message.id));
    return;
  }
  const name = payload.name.trim().slice(0, MAX_SESSION_NAME_LENGTH).trim();
  if (!name) {
    connection.ws.send(createMessage('session.error', { message: 'Session name cannot be empty' }, message.id));
    return;
  }
  const refusal = managerRowRefusal(payload.sessionId, 'rename');
  if (refusal) {
    connection.ws.send(createMessage('session.error', { message: refusal }, message.id));
    return;
  }

  const success = sessionManager.renameSession(payload.sessionId, name);

  if (success) {
    connection.ws.send(
      createMessage('session.renamed', { sessionId: payload.sessionId, name }, message.id)
    );
    broadcastSessionRenamed(payload.sessionId, name, connection.id);
  } else {
    connection.ws.send(createMessage('session.error', { message: 'Failed to rename session' }, message.id));
  }
}

export function handleTerminalData(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as TerminalDataPayload;

  if (!payload?.sessionId || payload?.data === undefined) {
    return;
  }

  // Ensure client is attached to this session
  if (connection.attachedSession !== payload.sessionId) {
    connection.ws.send(createMessage('error', { message: 'Not attached to this session' }));
    return;
  }

  // The manager's wake-up never types within 30 s of the user (manager/wake.ts).
  noteKeystroke(payload.sessionId, payload.data);
  sessionManager.writeToSession(payload.sessionId, payload.data);
}

export function handleTerminalResize(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as TerminalResizePayload;

  if (!payload?.sessionId || !payload?.cols || !payload?.rows) {
    return;
  }

  // Validate terminal dimensions. A bad resize is ignored rather than reported: it arrives
  // unprompted from the client's resize observer, not from a user action.
  if (!isValidDimension(payload.cols) || !isValidDimension(payload.rows)) {
    return;
  }
  const cols = Number(payload.cols);
  const rows = Number(payload.rows);

  if (connection.attachedSession !== payload.sessionId) {
    return;
  }

  const before = sessionManager.getSession(payload.sessionId);
  const changed = !!before && (before.cols !== cols || before.rows !== rows);
  if (sessionManager.resizeSession(payload.sessionId, cols, rows) && changed) {
    // Every viewer shares one PTY: the others now get output drawn at this size.
    notifyResized(payload.sessionId, cols, rows, connection);
  }
}

// Fork handlers

export async function handleSessionFork(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionForkPayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('session.error', { message: 'Session ID required' }, message.id));
    return;
  }

  try {
    const sourceSession = sessionManager.getSession(payload.sessionId);
    const cols = sourceSession?.cols;
    const rows = sourceSession?.rows;

    const forkedSession = await sessionManager.forkSession(payload.sessionId, {
      ownerId: connection.identity?.userId,
      cols,
      rows,
    });

    const forkMetadata = getSessionFromDb(forkedSession.id);

    const info = sessionToInfo({ ...forkedSession, ...storedSessionFields(forkMetadata), isFork: true });
    connection.ws.send(createMessage('session.forked', { session: info }, message.id));
    broadcastSessionAdded(info, connection.id);

    // Auto-attach to the fork (attachToSession detaches from the source first).
    attachIfOpen(connection, forkedSession.id);
  } catch (error) {
    connection.ws.send(createMessage('session.error', sessionErrorPayload(error, 'Failed to fork session'), message.id));
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Open a historical Claude session directly (resume the original transcript or fork a copy).
// Mirrors handleSessionCreate's response + auto-attach path so the client's existing
// isFork -> Keep-button flow works for the fork case without any special handling.
export async function handleSessionOpen(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionOpenPayload | undefined;

  try {
    if (!payload || typeof payload.claudeSessionId !== 'string' || !UUID_PATTERN.test(payload.claudeSessionId)) {
      throw new Error('A valid Claude session ID is required');
    }
    if (payload.mode !== 'resume' && payload.mode !== 'fork') {
      throw new Error('Mode must be "resume" or "fork"');
    }
    if (typeof payload.cwd !== 'string' || !payload.cwd) {
      throw new Error('Working directory is required');
    }
    if (payload.cwd.length > MAX_CWD_LENGTH || payload.cwd.includes('..')) {
      throw new Error('Invalid working directory path');
    }

    const { cols, rows } = validateTerminalDimensions(payload);

    const session = await sessionManager.openClaudeSession({
      claudeSessionId: payload.claudeSessionId,
      cwd: payload.cwd,
      mode: payload.mode,
      ownerId: connection.identity?.userId,
      cols,
      rows,
      ...(typeof payload.account === 'string' && payload.account ? { account: payload.account } : {}),
    });

    const sessionMetadata = getSessionFromDb(session.id);

    // A Resume of a read-only peer's transcript stays read-only: chip it at once.
    const info = sessionToInfo({ ...session, ...storedSessionFields(sessionMetadata), isFork: payload.mode === 'fork' });
    connection.ws.send(createMessage('session.created', { session: info }, message.id));
    broadcastSessionAdded(info, connection.id);

    attachIfOpen(connection, session.id);
  } catch (error) {
    connection.ws.send(createMessage('session.error', sessionErrorPayload(error, 'Failed to open session'), message.id));
  }
}

// Revive a stale session in place: same row, same cwd, new PTY, and `claude --resume` when
// the row carries a claudeSessionId. Answers with session.created (as handleSessionOpen does)
// so the client's existing handleSessionCreated updates the row and auto-attaches.
export async function handleSessionRevive(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionRevivePayload | undefined;

  try {
    if (!payload?.sessionId) {
      throw new Error('Session ID required');
    }

    const { cols, rows } = validateTerminalDimensions(payload);

    const viewed = connection.attachedSession;
    const session = await sessionManager.reviveChecked({
      id: payload.sessionId,
      cols,
      rows,
    });

    const info = sessionToInfo({ ...session, ...storedSessionFields(getSessionFromDb(session.id)), isFork: false });
    // A read-only Codex peer's checks can take seconds. Whoever opened another session meanwhile
    // stays there: session.created would make their client switch, session.updated only refreshes the row.
    const movedOn = connection.attachedSession !== null && connection.attachedSession !== viewed;
    connection.ws.send(createMessage(movedOn ? 'session.updated' : 'session.created', { session: info }, message.id));
    // The others already list the row, as stale: refresh it.
    broadcastSessionRow(session.id, connection.id);

    if (!movedOn) attachIfOpen(connection, session.id);
  } catch (error) {
    connection.ws.send(createMessage('session.error', sessionErrorPayload(error, 'Failed to revive session'), message.id));
  }
}

/**
 * Stop a session (and the sessions it started) so it can be resumed later. Refused with
 * `code: 'viewers'` while another browser views one of them, unless `force`: the client
 * confirms first. Every sidebar gets each row back, now not attachable, which is also how a
 * browser watching one learns to show its Resume prompt. project/stop-sessions.md
 */
export async function handleSessionStop(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionStopPayload | undefined;
  try {
    if (!payload?.sessionId) throw new Error('Session ID required');
    const targets = sessionManager.stopTargets(payload.sessionId);
    const others = viewersOf(targets, connection);
    if (others > 0 && !payload.force) {
      const error: ErrorPayload = {
        message: `${others === 1 ? 'Another browser is' : `${others} other browsers are`} viewing this session`,
        code: 'viewers',
      };
      connection.ws.send(createMessage('session.error', error, message.id));
      return;
    }
    try {
      // Each session's browsers are detached just before its own kill, so a stop that
      // fails part-way leaves the sessions it did not reach running and still attached.
      const sessionIds = await sessionManager.stopSession(payload.sessionId, {
        targets,
        beforeKill: (id) => detachViewers([id]),
      });
      connection.ws.send(createMessage('session.stopped', { sessionIds }, message.id));
    } finally {
      // Every target, stopped or not: after a failure, the ones that did stop must still
      // leave every sidebar, and the rest are re-sent as they are.
      for (const id of targets) broadcastSessionRow(id);
    }
  } catch (error) {
    connection.ws.send(createMessage('session.error', sessionErrorPayload(error, 'Failed to stop session'), message.id));
  }
}

/**
 * Move a session's conversation to another account (project/move-conversation-account.md).
 * Like Stop, refused with `code: 'viewers'` while another browser views a running session,
 * unless `force`. The requester gets `session.accountChanged` (with `resume` when it was
 * running: the client revives it) and every sidebar the row.
 */
export async function handleSessionChangeAccount(connection: ClientConnection, message: ClientMessage): Promise<void> {
  const payload = message.payload as SessionChangeAccountPayload | undefined;
  try {
    if (!payload?.sessionId) throw new Error('Session ID required');
    if (typeof payload.account !== 'string' || !payload.account) throw new Error('Account required');
    const others = viewersOf([payload.sessionId], connection);
    if (others > 0 && !payload.force && sessionManager.isRunning(payload.sessionId)) {
      const error: ErrorPayload = {
        message: `${others === 1 ? 'Another browser is' : `${others} other browsers are`} viewing this session`,
        code: 'viewers',
      };
      connection.ws.send(createMessage('session.error', error, message.id));
      return;
    }
    try {
      const { resume } = await sessionManager.changeSessionAccount(payload.sessionId, payload.account, {
        beforeKill: (id) => detachViewers([id]),
      });
      const answer: SessionAccountChangedPayload = { sessionId: payload.sessionId, account: payload.account, resume };
      connection.ws.send(createMessage('session.accountChanged', answer, message.id));
    } finally {
      broadcastSessionRow(payload.sessionId);
    }
  } catch (error) {
    const answer = sessionErrorPayload(error, 'Failed to move the session');
    if (error instanceof ChangeAccountError && error.stopped) answer.code = 'stopped';
    connection.ws.send(createMessage('session.error', answer, message.id));
  }
}

export function handleSessionKeep(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as SessionKeepPayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('session.error', { message: 'Session ID required' }, message.id));
    return;
  }

  const success = sessionManager.keepForkSession(payload.sessionId);

  if (success) {
    connection.ws.send(createMessage('session.kept', { sessionId: payload.sessionId }, message.id));
    broadcastSessionKept(payload.sessionId, connection.id);
  } else {
    connection.ws.send(createMessage('session.error', { message: 'Failed to keep session' }, message.id));
  }
}

export function handleSessionMove(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as SessionMovePayload;

  if (!payload?.sessionId) {
    connection.ws.send(createMessage('error', { message: 'Session ID required' }, message.id));
    return;
  }

  // Pinned above every category: never moved into one.
  const refusal = managerRowRefusal(payload.sessionId, 'move');
  if (refusal) {
    connection.ws.send(createMessage('error', { message: refusal }, message.id));
    return;
  }

  // categoryId can be null (uncategorized)
  const categoryId = payload.categoryId || null;

  // If categoryId is provided, verify it exists
  if (categoryId) {
    const existing = getCategory(categoryId);
    if (!existing) {
      connection.ws.send(createMessage('error', { message: 'Category not found' }, message.id));
      return;
    }
  }

  updateSessionCategory(payload.sessionId, categoryId);

  // Read back the new sortOrder assigned by updateSessionCategory
  const updatedSession = getSessionFromDb(payload.sessionId);
  const sortOrder = updatedSession?.sortOrder ?? 0;

  connection.ws.send(createMessage('session.moved', { sessionId: payload.sessionId, categoryId, sortOrder }, message.id));
  broadcastSessionMoved(payload.sessionId, categoryId, sortOrder, connection.id);
}

export function handleSessionReorder(connection: ClientConnection, message: ClientMessage): void {
  const payload = message.payload as SessionReorderPayload;

  if (!payload?.sessions || !Array.isArray(payload.sessions)) {
    connection.ws.send(createMessage('error', { message: 'Sessions array required' }, message.id));
    return;
  }

  for (const s of payload.sessions) {
    if (typeof s.id !== 'string' || typeof s.sortOrder !== 'number' || !Number.isFinite(s.sortOrder)) {
      connection.ws.send(createMessage('error', { message: 'Invalid session reorder entry' }, message.id));
      return;
    }
  }

  reorderSessions(payload.sessions);

  connection.ws.send(createMessage('session.reordered', { sessions: payload.sessions }, message.id));
  broadcastSessionReordered(payload.sessions, connection.id);
}
