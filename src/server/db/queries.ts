import type Database from 'better-sqlite3';
import { getDatabase } from './schema.js';
import type { SessionMetadata, CategoryMetadata } from '../sessions/types.js';

// Prepared statement cache for performance
const stmtCache = new Map<string, Database.Statement>();

function getStatement(key: string, sql: string): Database.Statement {
  if (!stmtCache.has(key)) {
    stmtCache.set(key, getDatabase().prepare(sql));
  }
  return stmtCache.get(key)!;
}

/**
 * Execute a cached statement with automatic cache invalidation on error.
 * Clears the specific cache entry if the statement fails (e.g., schema changed).
 */
function executeStatement<T>(
  key: string,
  sql: string,
  executor: (stmt: Database.Statement) => T
): T {
  try {
    const stmt = getStatement(key, sql);
    return executor(stmt);
  } catch (error) {
    // Clear this specific cache entry on error - statement may be stale
    stmtCache.delete(key);
    throw error;
  }
}

// Clear cache when database is closed (call from schema.ts closeDatabase)
export function clearStatementCache(): void {
  stmtCache.clear();
}

export function insertSession(session: SessionMetadata): void {
  executeStatement('insertSession', `
    INSERT INTO sessions (id, name, shell, cwd, created_at, last_accessed_at, owner_id, status, cols, rows, tmux_session, category_id, sort_order, claude_session_id, is_fork, fork_jsonl_path, spawned_by, permission_mode, mcp_servers, account, access, role, agent_kind, codex_session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, (stmt) => stmt.run(
    session.id,
    session.name,
    session.shell,
    session.cwd,
    session.createdAt,
    session.lastAccessedAt,
    session.ownerId,
    session.status,
    session.cols,
    session.rows,
    session.tmuxSession,
    session.categoryId,
    session.sortOrder,
    session.claudeSessionId ?? null,
    session.isFork ? 1 : 0,
    session.forkJsonlPath ?? null,
    session.spawnedBy ?? null,
    session.permissionMode ?? null,
    session.mcpServers ? JSON.stringify(session.mcpServers) : null,
    session.account,
    session.access ?? null,
    session.role ?? null,
    session.agentKind ?? 'claude',
    session.codexSessionId ?? null,
  ));
}

export function updateSession(
  id: string,
  updates: Partial<Pick<SessionMetadata, 'name' | 'lastAccessedAt' | 'status' | 'cols' | 'rows'>>
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.name !== undefined) {
    fields.push('name = ?');
    values.push(updates.name);
  }
  if (updates.lastAccessedAt !== undefined) {
    fields.push('last_accessed_at = ?');
    values.push(updates.lastAccessedAt);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.cols !== undefined) {
    fields.push('cols = ?');
    values.push(updates.cols);
  }
  if (updates.rows !== undefined) {
    fields.push('rows = ?');
    values.push(updates.rows);
  }

  if (fields.length === 0) return;

  values.push(id);
  // Dynamic queries can't be cached, but updateSession is debounced so this is acceptable
  const stmt = getDatabase().prepare(`UPDATE sessions SET ${fields.join(', ')} WHERE id = ?`);
  stmt.run(...values);
}

/** The MCP servers a started session actually got, when its launch dropped some it asked for. */
export function setSessionMcpServers(id: string, servers: string[]): void {
  executeStatement('setSessionMcpServers', 'UPDATE sessions SET mcp_servers = ? WHERE id = ?', (stmt) =>
    stmt.run(JSON.stringify(servers), id)
  );
}

/**
 * The launch profile of the started session that ran this transcript, for a history Resume of
 * it (project/lean-started-sessions.md). Null when no row with a stored profile ran it — the
 * user's own sessions, or a started one since deleted.
 */
export function launchProfileForTranscript(
  claudeSessionId: string
): { permissionMode: string | null; mcpServers: string[]; access: string | null } | null {
  return executeStatement('launchProfileForTranscript', `
    SELECT permission_mode as permissionMode, mcp_servers as mcpServers, access FROM sessions
    WHERE claude_session_id = ? AND mcp_servers IS NOT NULL
    ORDER BY created_at DESC LIMIT 1
  `, (stmt) => {
    const row = stmt.get(claudeSessionId) as { permissionMode: string | null; mcpServers: string; access: string | null } | undefined;
    const mcpServers = row ? decodeMcpServers(row.mcpServers) : null;
    return row && mcpServers ? { permissionMode: row.permissionMode, mcpServers, access: row.access ?? null } : null;
  });
}

/**
 * The account of the newest session row that ran this transcript, for a history Resume
 * or Fork of it: a transcript can only be resumed from the folder it lives in. Null when
 * no row ran it (a session claude-remote never started).
 */
export function accountForTranscript(claudeSessionId: string): string | null {
  return executeStatement('accountForTranscript', `
    SELECT account FROM sessions WHERE claude_session_id = ?
    ORDER BY created_at DESC LIMIT 1
  `, (stmt) => (stmt.get(claudeSessionId) as { account: string } | undefined)?.account ?? null);
}

type RawRow = Omit<SessionMetadata, 'isFork' | 'mcpServers' | 'alerts'> & { isFork: number; mcpServers: string | null; alerts: number };

/** `mcp_servers` is JSON text; anything unreadable is the full roster, as before the column. */
function decodeMcpServers(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((n): n is string => typeof n === 'string') : null;
  } catch {
    return null;
  }
}

export function getSession(id: string): SessionMetadata | null {
  return executeStatement('getSession', `
    SELECT id, name, shell, cwd, created_at as createdAt, last_accessed_at as lastAccessedAt,
           owner_id as ownerId, status, cols, rows, tmux_session as tmuxSession, category_id as categoryId,
           sort_order as sortOrder, claude_session_id as claudeSessionId,
         agent_kind as agentKind, codex_session_id as codexSessionId, prompt_received_at as promptReceivedAt,
           is_fork as isFork, fork_jsonl_path as forkJsonlPath,
           spawned_by as spawnedBy, permission_mode as permissionMode, mcp_servers as mcpServers, access, role, alerts,
           account
    FROM sessions WHERE id = ?
  `, (stmt) => {
    const row = stmt.get(id) as RawRow | undefined;
    return row ? toSessionMetadata(row) : null;
  });
}

/** The account a session runs under (project/move-conversation-account.md). */
export function setSessionAccount(sessionId: string, account: string): void {
  executeStatement('setSessionAccount', 'UPDATE sessions SET account = ? WHERE id = ?', (stmt) =>
    stmt.run(account, sessionId)
  );
}

export function setClaudeSessionId(sessionId: string, claudeSessionId: string, cwd?: string): void {
  if (cwd) {
    executeStatement('setClaudeSessionIdAndCwd',
      'UPDATE sessions SET claude_session_id = ?, cwd = ? WHERE id = ?',
      (stmt) => stmt.run(claudeSessionId, cwd, sessionId)
    );
  } else {
    executeStatement('setClaudeSessionId',
      'UPDATE sessions SET claude_session_id = ? WHERE id = ?',
      (stmt) => stmt.run(claudeSessionId, sessionId)
    );
  }
}

/** A started Codex session got its opening prompt (agent/prompt-delivery.ts); the first time counts. */
export function setPromptReceived(sessionId: string, at: string): void {
  executeStatement('setPromptReceived', 'UPDATE sessions SET prompt_received_at = ? WHERE id = ? AND prompt_received_at IS NULL', (stmt) =>
    stmt.run(at, sessionId)
  );
}

/** Opt a session in to Carmille's alerts, or out. Kept through a revive: only this writes it. */
export function setSessionAlerts(sessionId: string, on: boolean): void {
  executeStatement('setSessionAlerts', 'UPDATE sessions SET alerts = ? WHERE id = ?', (stmt) => stmt.run(on ? 1 : 0, sessionId));
}

/** The Codex conversation in a Codex session (codex/status.ts), for its resume. */
export function setCodexSessionId(sessionId: string, codexSessionId: string): void {
  executeStatement('setCodexSessionId', "UPDATE sessions SET codex_session_id = ? WHERE id = ? AND agent_kind = 'codex'", (stmt) =>
    stmt.run(codexSessionId, sessionId)
  );
}

export function clearForkFlag(sessionId: string): void {
  executeStatement('clearForkFlag',
    'UPDATE sessions SET is_fork = 0, fork_jsonl_path = NULL WHERE id = ?',
    (stmt) => stmt.run(sessionId)
  );
}

/** Mark a session as handled by the project-log feature (skip or successful generation). */
export function stampSessionLogged(sessionId: string, loggedAt: string): void {
  executeStatement('stampSessionLogged',
    'UPDATE sessions SET logged_at = ? WHERE id = ?',
    (stmt) => stmt.run(loggedAt, sessionId)
  );
}

/**
 * Sessions that ended without ever being processed by the project-log feature —
 * used by the startup reconciliation sweep to cover crash/OS-shutdown. Only real
 * (non-fork) sessions with a known Claude session id are eligible.
 *
 * `status != 'idle'` matters: a graceful shutdown deliberately parks live
 * sessions as idle so they resume on the next boot. Without this filter the
 * sweep logged those still-running sessions as if they had ended, producing an
 * entry every single time the machine started.
 */
export function getUnloggedSessionsForLog(): {
  id: string;
  name: string;
  cwd: string;
  claudeSessionId: string;
  createdAt: string;
  account: string;
  access: string | null;
}[] {
  return executeStatement('getUnloggedSessionsForLog', `
    SELECT id, name, cwd, claude_session_id as claudeSessionId, created_at as createdAt, account, access
    FROM sessions
    WHERE logged_at IS NULL AND is_fork = 0 AND claude_session_id IS NOT NULL
      AND status != 'idle'
  `, (stmt) => stmt.all() as {
    id: string;
    name: string;
    cwd: string;
    claudeSessionId: string;
    createdAt: string;
    account: string;
    access: string | null;
  }[]);
}

const SESSION_SELECT = `
  SELECT id, name, shell, cwd, created_at as createdAt, last_accessed_at as lastAccessedAt,
         owner_id as ownerId, status, cols, rows, tmux_session as tmuxSession, category_id as categoryId,
         sort_order as sortOrder, claude_session_id as claudeSessionId,
         agent_kind as agentKind, codex_session_id as codexSessionId, prompt_received_at as promptReceivedAt,
         is_fork as isFork, fork_jsonl_path as forkJsonlPath,
         spawned_by as spawnedBy, permission_mode as permissionMode, mcp_servers as mcpServers, access, role, alerts,
           account
  FROM sessions
`;

function toSessionMetadata(row: RawRow): SessionMetadata {
  return { ...row, isFork: row.isFork === 1, alerts: row.alerts === 1, mcpServers: decodeMcpServers(row.mcpServers) };
}

/**
 * Distinct working directories from past sessions, most-recently-used first.
 * Used to suggest recent paths when creating a new session.
 */
export function getRecentCwds(limit = 50): { cwd: string; lastAccessedAt: string }[] {
  return executeStatement('getRecentCwds', `
    SELECT cwd, MAX(last_accessed_at) as lastAccessedAt
    FROM sessions
    WHERE cwd IS NOT NULL AND cwd != ''
    GROUP BY cwd
    ORDER BY lastAccessedAt DESC
    LIMIT ?
  `, (stmt) => stmt.all(limit) as { cwd: string; lastAccessedAt: string }[]);
}

export function getAllSessions(ownerId?: string): SessionMetadata[] {
  if (ownerId) {
    const stmt = getStatement('getAllSessionsByOwner',
      SESSION_SELECT + 'WHERE owner_id = ? OR owner_id IS NULL ORDER BY sort_order ASC'
    );
    return (stmt.all(ownerId) as RawRow[]).map(toSessionMetadata);
  } else {
    const stmt = getStatement('getAllSessions',
      SESSION_SELECT + 'ORDER BY sort_order ASC'
    );
    return (stmt.all() as RawRow[]).map(toSessionMetadata);
  }
}

/** The factory manager's row (sessions.role = 'manager'; at most one, by a unique index), or null. */
export function getManagerSession(): SessionMetadata | null {
  const stmt = getStatement('getManagerSession', SESSION_SELECT + "WHERE role = 'manager' LIMIT 1");
  const row = stmt.get() as RawRow | undefined;
  return row ? toSessionMetadata(row) : null;
}

export function getActiveSessions(): SessionMetadata[] {
  const stmt = getStatement('getActiveSessions',
    SESSION_SELECT + "WHERE status != 'terminated' ORDER BY sort_order ASC"
  );
  return (stmt.all() as RawRow[]).map(toSessionMetadata);
}

export function deleteSession(id: string): void {
  const stmt = getStatement('deleteSession', 'DELETE FROM sessions WHERE id = ?');
  stmt.run(id);
}

export function saveScrollback(sessionId: string, content: string): void {
  const deleteStmt = getStatement('deleteScrollback', 'DELETE FROM scrollback WHERE session_id = ?');
  const insertStmt = getStatement('insertScrollback', 'INSERT INTO scrollback (session_id, content) VALUES (?, ?)');
  deleteStmt.run(sessionId);
  insertStmt.run(sessionId, content);
}

export function getScrollback(sessionId: string): string | null {
  const stmt = getStatement('getScrollback', 'SELECT content FROM scrollback WHERE session_id = ? ORDER BY id DESC LIMIT 1');
  const row = stmt.get(sessionId) as { content: string } | undefined;
  return row?.content || null;
}

export function logSessionEvent(sessionId: string, eventType: string, details?: string): void {
  const stmt = getStatement('logSessionEvent', 'INSERT INTO session_logs (session_id, event_type, details) VALUES (?, ?, ?)');
  stmt.run(sessionId, eventType, details || null);
}

export function getSessionLogs(sessionId: string, limit = 100): { eventType: string; details: string | null; createdAt: string }[] {
  const stmt = getStatement('getSessionLogs', `
    SELECT event_type as eventType, details, created_at as createdAt
    FROM session_logs WHERE session_id = ?
    ORDER BY created_at DESC LIMIT ?
  `);
  return stmt.all(sessionId, limit) as { eventType: string; details: string | null; createdAt: string }[];
}

export function countActiveSessions(): number {
  return executeStatement('countActiveSessions',
    "SELECT COUNT(*) as count FROM sessions WHERE status != 'terminated'",
    (stmt) => {
      const row = stmt.get() as { count: number };
      return row.count;
    }
  );
}

// Category CRUD functions

export function insertCategory(category: CategoryMetadata): void {
  const stmt = getStatement('insertCategory', `
    INSERT INTO categories (id, name, sort_order, collapsed, owner_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    category.id,
    category.name,
    category.sortOrder,
    category.collapsed ? 1 : 0,
    category.ownerId,
    category.createdAt
  );
}

export function updateCategory(
  id: string,
  updates: Partial<Pick<CategoryMetadata, 'name' | 'sortOrder' | 'collapsed'>>
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.name !== undefined) {
    fields.push('name = ?');
    values.push(updates.name);
  }
  if (updates.sortOrder !== undefined) {
    fields.push('sort_order = ?');
    values.push(updates.sortOrder);
  }
  if (updates.collapsed !== undefined) {
    fields.push('collapsed = ?');
    values.push(updates.collapsed ? 1 : 0);
  }

  if (fields.length === 0) return;

  values.push(id);
  const stmt = getDatabase().prepare(`UPDATE categories SET ${fields.join(', ')} WHERE id = ?`);
  stmt.run(...values);
}

export function deleteCategory(id: string): void {
  const stmt = getStatement('deleteCategory', 'DELETE FROM categories WHERE id = ?');
  stmt.run(id);
}

export function getCategory(id: string): CategoryMetadata | null {
  const stmt = getStatement('getCategory', `
    SELECT id, name, sort_order as sortOrder, collapsed, owner_id as ownerId, created_at as createdAt
    FROM categories WHERE id = ?
  `);
  const row = stmt.get(id) as { id: string; name: string; sortOrder: number; collapsed: number; ownerId: string | null; createdAt: string } | undefined;
  if (!row) return null;
  return { ...row, collapsed: row.collapsed === 1 };
}

// Categories are shared by every caller, never filtered by owner_id: the one user reaches
// the server as `local` on loopback and as their Tailscale login elsewhere (and as
// `anonymous` with auth off), so an owner filter shows each device a different set.
// owner_id is kept only as a record of who created the row. → docs/auth.md
export function getAllCategories(): CategoryMetadata[] {
  const stmt = getStatement('getAllCategories', `
    SELECT id, name, sort_order as sortOrder, collapsed, owner_id as ownerId, created_at as createdAt
    FROM categories
    ORDER BY sort_order ASC
  `);
  const rows = stmt.all() as { id: string; name: string; sortOrder: number; collapsed: number; ownerId: string | null; createdAt: string }[];
  return rows.map(row => ({ ...row, collapsed: row.collapsed === 1 }));
}

export function updateSessionCategory(sessionId: string, categoryId: string | null): void {
  const newSortOrder = getMaxSessionSortOrder(categoryId) + 1;
  executeStatement('updateSessionCategory',
    'UPDATE sessions SET category_id = ?, sort_order = ? WHERE id = ?',
    (stmt) => stmt.run(categoryId, newSortOrder, sessionId)
  );
}

export function getMaxSessionSortOrder(categoryId: string | null): number {
  if (categoryId) {
    return executeStatement('getMaxSessionSortOrderCat',
      'SELECT MAX(sort_order) as maxOrder FROM sessions WHERE category_id = ?',
      (stmt) => (stmt.get(categoryId) as { maxOrder: number | null })?.maxOrder ?? -1
    );
  }
  return executeStatement('getMaxSessionSortOrderNull',
    'SELECT MAX(sort_order) as maxOrder FROM sessions WHERE category_id IS NULL',
    (stmt) => (stmt.get() as { maxOrder: number | null })?.maxOrder ?? -1
  );
}

export function reorderSessions(sessions: { id: string; sortOrder: number }[]): void {
  const stmt = getStatement('reorderSession', 'UPDATE sessions SET sort_order = ? WHERE id = ?');
  const db = getDatabase();
  const transaction = db.transaction(() => {
    for (const s of sessions) {
      stmt.run(s.sortOrder, s.id);
    }
  });
  transaction();
}

export function reorderCategories(categories: { id: string; sortOrder: number }[]): void {
  const stmt = getStatement('reorderCategory', 'UPDATE categories SET sort_order = ? WHERE id = ?');
  const db = getDatabase();
  const transaction = db.transaction(() => {
    for (const cat of categories) {
      stmt.run(cat.sortOrder, cat.id);
    }
  });
  transaction();
}

// Notification preferences

export interface NotificationPreferences {
  userId: string;
  browserEnabled: boolean;
  visualEnabled: boolean;
  notifyOnInput: boolean;
  notifyOnCompleted: boolean;
}

export function getNotificationPreferences(userId: string): NotificationPreferences {
  const stmt = getStatement('getNotificationPreferences', `
    SELECT user_id as userId, browser_enabled as browserEnabled, visual_enabled as visualEnabled,
           notify_on_input as notifyOnInput, notify_on_completed as notifyOnCompleted
    FROM notification_preferences WHERE user_id = ?
  `);
  const row = stmt.get(userId) as {
    userId: string;
    browserEnabled: number;
    visualEnabled: number;
    notifyOnInput: number;
    notifyOnCompleted: number;
  } | undefined;

  if (!row) {
    // Return defaults
    return {
      userId,
      browserEnabled: true,
      visualEnabled: true,
      notifyOnInput: true,
      notifyOnCompleted: true,
    };
  }

  return {
    userId: row.userId,
    browserEnabled: row.browserEnabled === 1,
    visualEnabled: row.visualEnabled === 1,
    notifyOnInput: row.notifyOnInput === 1,
    notifyOnCompleted: row.notifyOnCompleted === 1,
  };
}

export function setNotificationPreferences(prefs: NotificationPreferences): void {
  const stmt = getStatement('setNotificationPreferences', `
    INSERT INTO notification_preferences (user_id, browser_enabled, visual_enabled, notify_on_input, notify_on_completed, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      browser_enabled = excluded.browser_enabled,
      visual_enabled = excluded.visual_enabled,
      notify_on_input = excluded.notify_on_input,
      notify_on_completed = excluded.notify_on_completed,
      updated_at = datetime('now')
  `);
  stmt.run(
    prefs.userId,
    prefs.browserEnabled ? 1 : 0,
    prefs.visualEnabled ? 1 : 0,
    prefs.notifyOnInput ? 1 : 0,
    prefs.notifyOnCompleted ? 1 : 0
  );
}
