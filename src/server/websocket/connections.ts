import { agentKindOf, type AgentKind } from '../sessions/agent-kind.js';
import { codexStatusOf } from '../codex/status.js';
import type { WebSocket } from 'ws';
import WebSocketModule from 'ws';
export const WS_OPEN = WebSocketModule.OPEN;
import {
  createMessage,
  type SessionInfo,
  type CategoryInfo,
  type LandNotificationPayload,
  type PromptMissingNotificationPayload,
  type AccountChangedNotificationPayload,
} from './protocol.js';
import type {
  ServerPayloads,
  SessionAccountWarningsPayload,
  SessionClaudeNamesPayload,
  SessionLoginEndedPayload,
  SessionWorkingPayload,
} from '../../shared/protocol.js';
import { sessionManager } from '../sessions/manager.js';
import { claudeNameFor, claudeWorkingSince } from '../sessions/claude-registry.js';
import { defaultAccount } from '../accounts.js';
import { accountWarningFor } from '../sessions/account-watch.js';
import { reviveRefusal } from '../sessions/revivable.js';
import { moveBlockedReason } from '../sessions/account-move.js';
import { alertsBlockedReason } from '../alerts/eligible.js';
import { createLogger } from '../utils/logger.js';
import { notificationService } from '../notifications/service.js';
import type { TailscaleIdentity } from '../auth/tailscale.js';
import { TerminalOutput } from './terminal-output.js';

export const logger = createLogger('websocket');

export interface ClientConnection {
  id: string;
  ws: WebSocket;
  identity: TailscaleIdentity | null;
  attachedSession: string | null;
  /** The attached session's output to this socket (terminal-output.ts); null when detached. */
  output?: TerminalOutput | null;
  dataUnsubscribe: (() => void) | null;
  exitUnsubscribe: (() => void) | null;
  /** The Android app's install id (`/ws?device=`), for push; absent for a browser. */
  deviceId?: string;
  /** Set by the app's `app.state`; a device in the foreground gets no push. */
  foreground?: boolean;
  /** When the socket last carried anything from the client: a message or a ping frame. */
  lastSeenMs?: number;
}

/**
 * A foreground socket silent for longer than this is presumed dead. The app's OkHttp pings
 * every 20 s, and the server never pings, so a phone that dropped off the tailnet while on
 * screen would otherwise look "foreground" until TCP gives up, and every push is skipped.
 */
export const FOREGROUND_STALE_MS = 45_000;

/** Whether that app install is open on screen right now (docs/android-app.md). */
export function isDeviceForeground(deviceId: string, nowMs: number = Date.now()): boolean {
  for (const conn of connections.values()) {
    if (
      conn.deviceId === deviceId &&
      conn.foreground &&
      conn.ws.readyState === WS_OPEN &&
      nowMs - (conn.lastSeenMs ?? 0) < FOREGROUND_STALE_MS
    ) {
      return true;
    }
  }
  return false;
}

export const connections = new Map<string, ClientConnection>();

/**
 * Subscribes the connection to a session's output and exit. Detaches it from whatever it was
 * attached to first, here rather than in each caller: a listener left on the old session
 * sends its output to this socket too, and keystrokes then arrive twice.
 *
 * Returns the connection's output, so an attach can `hold()` it while its snapshot is made.
 */
export function attachToSession(connection: ClientConnection, sessionId: string): TerminalOutput {
  detachFromSession(connection);
  connection.attachedSession = sessionId;
  sessionManager.addClient(sessionId, connection.id);

  // Clear any pending notification for this session when user attaches
  notificationService.clearSessionNotification(sessionId);

  const output = new TerminalOutput({
    socket: connection.ws,
    openState: WS_OPEN,
    encode: (data) => createMessage('terminal.data', { sessionId, data }),
    snapshot: (fn) => sessionManager.withScrollback(sessionId, fn),
  });
  connection.output = output;
  connection.dataUnsubscribe = sessionManager.onData(sessionId, (data) => output.push(data));

  connection.exitUnsubscribe = sessionManager.onExit(sessionId, (exitCode) => {
    // The shell's last output goes before the exit.
    output.flush();
    if (connection.ws.readyState === WS_OPEN) {
      connection.ws.send(createMessage('terminal.exit', { sessionId, exitCode }));
    }
  });

  logger.debug({ clientId: connection.id, sessionId }, 'Client attached to session');
  return output;
}

export function detachFromSession(connection: ClientConnection): void {
  connection.output?.close();
  connection.output = null;
  if (!connection.attachedSession) return;

  const sessionId = connection.attachedSession;

  // Unsubscribe from events
  connection.dataUnsubscribe?.();
  connection.exitUnsubscribe?.();
  connection.dataUnsubscribe = null;
  connection.exitUnsubscribe = null;

  // Remove from session's client list
  sessionManager.removeClient(sessionId, connection.id);

  connection.attachedSession = null;

  logger.debug({ clientId: connection.id, sessionId }, 'Client detached from session');
}

/**
 * Tells every viewer of `sessionId` but `except` that its PTY is now `cols`x`rows`. Output
 * after this is drawn at that size; a viewer of another size lands it in the wrong cells, so
 * it re-attaches (replaying the ScreenMirror) when it is used again.
 */
export function notifyResized(sessionId: string, cols: number, rows: number, except: ClientConnection): void {
  for (const conn of connections.values()) {
    if (conn === except || conn.attachedSession !== sessionId || conn.ws.readyState !== WS_OPEN) continue;
    // Best effort: output already drawn at the old size goes first, unless it is held (an
    // attach waiting for its snapshot) or dropped (behind). The order is cosmetic: the
    // viewer only marks itself outsized and re-attaches on use, which replaces it all.
    conn.output?.flush();
    conn.ws.send(createMessage('terminal.resized', { sessionId, cols, rows }));
  }
}

/** How many browsers other than `except` are attached to any of `sessionIds`. */
export function viewersOf(sessionIds: string[], except: ClientConnection): number {
  const ids = new Set(sessionIds);
  let n = 0;
  for (const conn of connections.values()) {
    if (conn !== except && conn.attachedSession && ids.has(conn.attachedSession)) n++;
  }
  return n;
}

/**
 * Detach every browser from `sessionIds` before they are stopped, so none holds a listener
 * on a dead PTY or a `connectedClients` entry; each learns from the `session.updated` row.
 */
export function detachViewers(sessionIds: string[]): void {
  const ids = new Set(sessionIds);
  for (const conn of connections.values()) {
    if (conn.attachedSession && ids.has(conn.attachedSession)) detachFromSession(conn);
  }
}

export function broadcastSessionUpdate(sessionId: string, event: 'terminated' | 'deleted'): void {
  const messageType = event === 'terminated' ? 'session.terminated' : 'session.deleted';

  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage(messageType, { sessionId }));
    }
  }
}

/**
 * A session's row changed under every sidebar (its shell exited on its own, or another
 * client revived it, then `excludeClientId`): send each open
 * browser the row as the list would, so its status and play button are current. Not
 * `session.terminated`, which also closes the terminal of whoever is watching it.
 */
export function broadcastSessionRow(sessionId: string, excludeClientId?: string): void {
  const row = sessionManager.getSessionList().find((s) => s.id === sessionId);
  if (!row) return;
  const message = createMessage('session.updated', { session: sessionToInfo(row) });
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) conn.ws.send(message);
  }
}

/**
 * The fields a reply about one session (session.created, session.attached) takes from its
 * DB row rather than from the live session object, which lacks them. Every such reply goes
 * through this, so none of them drops one: a revived or resumed read-only peer that came
 * back without `access` lost its chip until the next list.
 */
export function storedSessionFields(row: {
  categoryId?: string | null;
  sortOrder?: number;
  isFork?: boolean;
  claudeSessionId?: string | null;
  agentKind?: AgentKind;
  codexSessionId?: string | null;
  spawnedBy?: string | null;
  permissionMode?: string | null;
  access?: string | null;
  role?: string | null;
  alerts?: boolean;
} | null): {
  categoryId: string | null;
  sortOrder: number;
  isFork: boolean;
  claudeSessionId: string | null;
  agentKind: AgentKind;
  codexSessionId: string | null;
  spawnedBy: string | null;
  permissionMode: string | null;
  access: string | null;
  role: string | null;
  alerts: boolean;
} {
  return {
    categoryId: row?.categoryId ?? null,
    sortOrder: row?.sortOrder ?? 0,
    isFork: row?.isFork ?? false,
    claudeSessionId: row?.claudeSessionId ?? null,
    agentKind: agentKindOf(row),
    codexSessionId: row?.codexSessionId ?? null,
    spawnedBy: row?.spawnedBy ?? null,
    permissionMode: row?.permissionMode ?? null,
    access: row?.access ?? null,
    role: row?.role ?? null,
    alerts: row?.alerts ?? false,
  };
}

export function sessionToInfo(session: { id: string; name: string; shell: string; cwd: string; createdAt: Date | string; lastAccessedAt: Date | string; status: string; cols: number; rows: number; attachable?: boolean; categoryId?: string | null; sortOrder?: number; isFork?: boolean; claudeSessionId?: string | null; agentKind?: AgentKind; codexSessionId?: string | null; spawnedBy?: string | null; permissionMode?: string | null; access?: string | null; account?: string; role?: string | null; alerts?: boolean }): SessionInfo {
  // A live session: attachable and not exited.
  const live = (session.attachable ?? true) && session.status !== 'terminated';
  return {
    id: session.id,
    name: session.name,
    shell: session.shell,
    cwd: session.cwd,
    createdAt: session.createdAt instanceof Date ? session.createdAt.toISOString() : session.createdAt,
    lastAccessedAt: session.lastAccessedAt instanceof Date ? session.lastAccessedAt.toISOString() : session.lastAccessedAt,
    status: session.status,
    cols: session.cols,
    rows: session.rows,
    attachable: session.attachable ?? true,
    categoryId: session.categoryId ?? null,
    sortOrder: session.sortOrder ?? 0,
    isFork: session.isFork ?? false,
    claudeSessionId: session.claudeSessionId ?? null,
    agentKind: agentKindOf(session),
    codexSessionId: session.codexSessionId ?? null,
    agentStatus: live && agentKindOf(session) === 'codex' ? codexStatusOf(session.id) : null,
    workingSince: live ? claudeWorkingSince(session.claudeSessionId) : null,
    spawnedBy: session.spawnedBy ?? null,
    permissionMode: session.permissionMode ?? null,
    access: session.access ?? null,
    claudeName: claudeNameFor(session.claudeSessionId),
    account: session.account ?? defaultAccount(),
    accountWarning: accountWarningFor(session.id),
    // A live session is refused before any transcript lookup,
    // so only exited and stale rows cost a filesystem check.
    revivable: reviveRefusal(session, live) === null,
    accountMoveBlocked: moveBlockedReason(session),
    role: session.role ?? null,
    alerts: session.alerts ?? false,
    alertsBlocked: alertsBlockedReason(session),
  };
}

export function broadcastClaudeNames(names: Record<string, string>): void {
  const payload: SessionClaudeNamesPayload = { names };
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.claudeNames', payload));
    }
  }
}

export function broadcastWorking(working: Record<string, string>): void {
  const payload: SessionWorkingPayload = { working };
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.working', payload));
    }
  }
}

/**
 * Delete the sessions of a worktree Land or Delete track just removed, and
 * drop them from every sidebar: a terminated row there points at a folder
 * that no longer exists, so it can neither attach nor revive.
 */
export async function removeWorktreeSessions(worktreePath: string): Promise<void> {
  for (const id of await sessionManager.deleteSessionsIn(worktreePath)) {
    broadcastSessionUpdate(id, 'deleted');
  }
}

/**
 * A session the receiving client did not ask for, so no `session.created` tells it:
 * one the server started on its own (the agent-sessions API, say), or another
 * client's New Session (`excludeClientId`). Every other open client lists it;
 * none attaches.
 */
export function broadcastSessionAdded(session: SessionInfo, excludeClientId?: string): void {
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.added', { session }));
    }
  }
}

/** A rename by one client, to the others; the one that asked gets the reply to its request. */
export function broadcastSessionRenamed(sessionId: string, name: string, excludeClientId?: string): void {
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.renamed', { sessionId, name }));
    }
  }
}

/**
 * A session-requested Land's outcome, to every open client. Not filtered by
 * notification preferences: those choose which session events alert, and
 * this is the only place the result of that Land is ever reported.
 */
export function broadcastLandResult(payload: LandNotificationPayload): void {
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('notification', payload));
    }
  }
}

export function broadcastAccountWarnings(warnings: Record<string, string>): void {
  const payload: SessionAccountWarningsPayload = { warnings };
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.accountWarnings', payload));
    }
  }
}

/** A Log in session exited: to every connection, so its retry survives a session switch. */
export function broadcastLoginEnded(payload: SessionLoginEndedPayload): void {
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.loginEnded', payload));
    }
  }
}

/** A running session's account changed login. Unfiltered, like a Land result: it is a warning about whose login runs it. */
export function broadcastAccountChanged(payload: AccountChangedNotificationPayload): void {
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('notification', payload));
    }
  }
}

/** A started session's prompt never arrived. Unfiltered, like a Land result: nothing else says so. */
export function broadcastPromptMissing(payload: PromptMissingNotificationPayload): void {
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('notification', payload));
    }
  }
}

/**
 * A project's board changed outside any client's own request (a session's
 * Update from main), so open boards fetch it again instead of showing the
 * track as still behind.
 */
export function broadcastProjectsChanged(projectCwd: string): void {
  for (const conn of connections.values()) {
    if (conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('projects.changed', { projectCwd }));
    }
  }
}

export function broadcastSessionKept(sessionId: string, excludeClientId?: string): void {
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.kept', { sessionId }));
    }
  }
}

export function categoryToInfo(category: { id: string; name: string; sortOrder: number; collapsed: boolean }): CategoryInfo {
  return {
    id: category.id,
    name: category.name,
    sortOrder: category.sortOrder,
    collapsed: category.collapsed,
  };
}

export function broadcastCategoryUpdate<E extends 'created' | 'renamed' | 'deleted' | 'reordered' | 'toggled'>(
  event: E,
  payload: ServerPayloads[`category.${E}`],
  excludeClientId?: string
): void {
  const messageType = `category.${event}` as `category.${E}`;

  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage(messageType, payload));
    }
  }
}

export function broadcastSessionMoved(sessionId: string, categoryId: string | null, sortOrder: number, excludeClientId?: string): void {
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.moved', { sessionId, categoryId, sortOrder }));
    }
  }
}

export function broadcastSessionReordered(sessions: { id: string; sortOrder: number }[], excludeClientId?: string): void {
  for (const conn of connections.values()) {
    if (conn.id !== excludeClientId && conn.ws.readyState === WS_OPEN) {
      conn.ws.send(createMessage('session.reordered', { sessions }));
    }
  }
}

export function getActiveConnections(): number {
  return connections.size;
}

export function closeAllConnections(): void {
  for (const conn of connections.values()) {
    conn.ws.close(1000, 'Server shutting down');
  }
  connections.clear();
}
