import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { isInside } from '../utils/paths.js';
import { guardedRoutes, replyWithError, type StatusError } from '../utils/http-errors.js';
import { sessionManager } from '../sessions/manager.js';
import { sessionForToken } from '../sessions/session-env.js';
import { writePromptFile } from '../sessions/prompt-file.js';
import { claudeNameFor } from '../sessions/claude-registry.js';
import { claudeNameFlag, injectCommand } from '../sessions/session-open.js';
import {
  availableMcpServers,
  launchFlags,
  parseMcpServers,
  type LaunchFlags,
  type LaunchProfile,
} from '../sessions/launch-profile.js';
import { UNSAFE_IN_QUOTES, isSafeQuotedText } from '../utils/shell-quote.js';
import type { ActiveSession, SessionCreateOptions, SessionMetadata } from '../sessions/types.js';
import { getSession as getSessionFromDb, setSessionMcpServers } from '../db/queries.js';
import { getConfig } from '../config.js';
import {
  AccountRefusedError,
  accountNames,
  claudeJsonPath,
  isAccount,
  preflight,
  projectAccount,
  type PreflightResult,
} from '../accounts.js';
import { notificationService, type NotificationType } from '../notifications/service.js';
import { broadcastPromptMissing, broadcastSessionAdded, sessionToInfo } from '../websocket/connections.js';
import type { PromptMissingNotificationPayload, SessionInfo } from '../websocket/protocol.js';
import type { RegistryProject } from '../projects/registry.js';
import { readProjectPlan } from '../projects/project-plan.js';
import { ensureTrackBranch } from '../projects/track-branches.js';
import { listAllTrackBranches, type TrackBranch } from '../projects/track-store.js';
import { isTrackError } from '../projects/routes.js';
import { installDependencies, needsInstall, type InstallResult } from '../projects/project-deps.js';
import { ensureLocalClaudeSettings } from '../projects/local-claude-settings.js';
import { PROMPT_GRACE_MS, type PromptDelivery } from './prompt-delivery.js';
import { baseTakeoverDeps, claimTrackForSession, type TrackClaim } from '../factory/takeover.js';
import { AgentSessionError, authenticate, projectForCwd, refuseCrossAgent } from './agent-common.js';
import { agentKindOf, type AgentKind } from '../sessions/agent-kind.js';
import { agentFor } from '../sessions/agents.js';
import { codexStartCommand, startedCodexLaunch, type CodexLaunch } from '../sessions/codex-agent.js';
import { codexInstalled } from '../codex/install.js';
import { commitForCodex } from '../codex/commit.js';
import { peerHeader, startedHeader } from './prompt-header.js';
import { actionReason, callerProject, isManager, refuseForManager, refuseOtherAccount } from '../manager/caller.js';
import {
  defaultLandDeps,
  defaultUpdateDeps,
  dropAcceptedLand,
  requestLand,
  requestUpdate,
  runRequestedLand,
  type AcceptedLand,
  type AgentLandDeps,
  type AgentUpdateDeps,
  type TrackBody,
  type UpdateBody,
} from './track-actions.js';

// The agent API's whole surface stays importable from here (app.ts, tests, the CLI's docs).
export { AgentSessionError, authenticate, projectForCwd } from './agent-common.js';
export * from './track-actions.js';
export { peerHeader, startedHeader } from './prompt-header.js';

const logger = createLogger('agent-sessions');

/**
 * Sessions that start sessions (docs/session-orchestration.md).
 *
 * A main session's agent calls these through scripts/cr-session.mjs to start a
 * prompted session on one of its planned tracks, and to list the ones it
 * started; a track's session calls the land and update routes to land its own
 * track or merge main into it, and a parent to do either for a track one of
 * its started sessions worked in.
 * They start a shell and type into it, or close sessions, so unlike the rest of /api/*
 * they authenticate: the request must come from loopback AND carry the
 * calling session's in-memory token (sessionEnv()). Either alone is not
 * enough — the server listens on 0.0.0.0, and any local process can reach
 * loopback.
 */

/**
 * `bypassPermissions` is deliberately absent: the user would have to read the
 * flags to notice it. So is `dontAsk`: it denies whatever isn't pre-allowed, so
 * a session would fail quietly instead of asking. `auto` is the default — a
 * started session exists to run unattended, and auto still asks before risky
 * actions (project/unattended-started-sessions.md).
 */
export const PERMISSION_MODES = ['auto', 'manual', 'acceptEdits', 'plan'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

/** Older names still sent by a skill copy installed before `manual` existed. */
const MODE_ALIASES: Record<string, PermissionMode> = { default: 'manual' };

/**
 * The typed command. `flags` is the launch profile's (`launchFlags()`): the
 * permission mode — `manual` passes none, since Claude Code has renamed its
 * default (it lists `manual`, no longer `default`) and leaving the flag out gets
 * the default under either name — then `--strict-mcp-config` and any scoped
 * `--mcp-config`, so the session loads only the MCP servers its start named
 * (project/lean-started-sessions.md). `--add-dir` is the session's own
 * prompt folder only, so it reads its prompt without asking and no other's.
 * `--` before the prompt is required: `--add-dir` takes several directories,
 * and without it the prompt is read as one more, so the session starts idle.
 * `--name` makes the session show in `ListAgents` under its claude-remote name.
 */
export function startCommand(flags: string, promptDir: string, promptPath: string, name?: string): string {
  return `claude ${flags}--add-dir "${promptDir}"${claudeNameFlag(name)} -- "Read ${promptPath} and follow it."`;
}

export const MAX_PROMPT_BYTES = 100 * 1024;
const MAX_NAME_LENGTH = 100;

export interface AgentSessionDeps {
  sessionForToken(token: string): string | null;
  getSession(id: string): SessionMetadata | null;
  listSessions(): (SessionMetadata & { attachable: boolean })[];
  projectForCwd(cwd: string): RegistryProject | null;
  trackExists(project: RegistryProject, track: string): boolean;
  /** Every track branch, read once per request to name each child's track. */
  trackBranches(): Pick<TrackBranch, 'worktreePath' | 'trackName'>[];
  ensureTrackBranch(project: RegistryProject, track: string): Promise<Pick<TrackBranch, 'worktreePath' | 'id'>>;
  needsInstall(path: string): boolean;
  installDependencies(path: string): Promise<InstallResult>;
  ensureLocalClaudeSettings(projectCwd: string, worktreePath: string): Promise<unknown>;
  createSession(options: SessionCreateOptions): Promise<ActiveSession>;
  deleteSession(id: string): Promise<unknown>;
  writePromptFile(sessionId: string, prompt: string): string;
  /** MCP servers a session in `cwd` can be given by name (launch-profile.ts). */
  /** The MCP servers `account`'s config defines that a session in `cwd` can be given. */
  mcpServersFor(cwd: string, account: string): string[];
  /** What `ListAgents` calls a session's running Claude (claude-registry.ts), or null. */
  claudeName(claudeSessionId: string | null): string | null;
  /** The profile's flags for a launch; writes the scoped MCP config (launch-profile.ts). */
  launchFlags(sessionId: string, cwd: string, profile: LaunchProfile, account: string): LaunchFlags;
  /** Is the account's expected login in its folder (accounts.ts preflight)? */
  preflight(account: string): PreflightResult;
  /** The Claude login of a session a Codex one starts: it has none of its own to pass on. */
  projectAccount(projectCwd: string): string;
  /** The user's setting: a session may start one of the other agent (agent-common.ts refuseCrossAgent). */
  crossAgent(): boolean;
  codexInstalled(): boolean;
  /** A Codex session's sandbox for its access; throws when a peer's can't be set up (codex-agent.ts). */
  codexLaunch(row: { cwd: string; access: string | null }): Promise<CodexLaunch>;
  /** Record the MCP servers a session actually got, when its launch dropped some. */
  setMcpServers(id: string, servers: string[]): void;
  injectCommand(session: ActiveSession, line: string): void;
  lastNotification(id: string): { type: NotificationType; timestamp: Date } | undefined;
  broadcastAdded(session: SessionInfo): void;
  maxPerParent(): number;
  /** Whether a started session's agent got its prompt (agent/prompt-delivery.ts). */
  promptDelivery(session: SessionMetadata): PromptDelivery;
  notifyPromptMissing(payload: PromptMissingNotificationPayload): void;
  /** Run `fn` once after `ms`; never keeps the process alive. */
  schedule(fn: () => void, ms: number): void;
  /**
   * A builder started on a track claims the track's factory items, so the dispatcher
   * skips them (factory/takeover.ts claimTrackForSession). Never throws. Optional: a
   * deps object without it claims nothing.
   */
  claimTrack?(projectCwd: string, track: string, sessionId: string, worktreePath: string): Promise<TrackClaim>;
}

/** Still running: a PTY exists and its shell has not exited. */
function isLive(s: { attachable: boolean; status: string }): boolean {
  return s.attachable && s.status !== 'terminated';
}

function trackOf(branches: Pick<TrackBranch, 'worktreePath' | 'trackName'>[], cwd: string): string | null {
  return branches.find((b) => isInside(b.worktreePath, cwd))?.trackName ?? null;
}

export const defaultDeps: AgentSessionDeps = {
  sessionForToken,
  getSession: getSessionFromDb,
  listSessions: () => sessionManager.getSessionList(),
  projectForCwd,
  trackExists: (project, track) => readProjectPlan(project).doc.tracks.some((t) => t.name === track),
  trackBranches: listAllTrackBranches,
  ensureTrackBranch,
  needsInstall,
  installDependencies: (path) => installDependencies(path),
  ensureLocalClaudeSettings,
  createSession: (options) => sessionManager.createSession(options),
  deleteSession: (id) => sessionManager.deleteSession(id),
  writePromptFile,
  mcpServersFor: (cwd, account) => [...availableMcpServers(cwd, claudeJsonPath(account)).keys()],
  claudeName: (claudeSessionId) => claudeNameFor(claudeSessionId),
  launchFlags: (sessionId, cwd, profile, account) => launchFlags(sessionId, cwd, profile, claudeJsonPath(account)),
  preflight: (account) => preflight(account),
  projectAccount,
  crossAgent: () => getConfig().agentSessions.crossAgent === true,
  codexInstalled: () => codexInstalled(),
  codexLaunch: (row) => startedCodexLaunch(row),
  setMcpServers: setSessionMcpServers,
  injectCommand,
  lastNotification: (id) => notificationService.getSessionNotification(id),
  broadcastAdded: broadcastSessionAdded,
  maxPerParent: () => getConfig().agentSessions.maxPerParent,
  promptDelivery: (session) => agentFor(session).promptDelivery(session, () => sessionManager.screenOf(session.id)),
  notifyPromptMissing: broadcastPromptMissing,
  schedule: (fn, ms) => {
    setTimeout(fn, ms).unref();
  },
  claimTrack: (projectCwd, track, sessionId, worktreePath) =>
    claimTrackForSession(projectCwd, track, sessionId, worktreePath, baseTakeoverDeps()),
};


export interface StartBody {
  track?: unknown;
  prompt?: unknown;
  name?: unknown;
  permissionMode?: unknown;
  mcpServers?: unknown;
  /** `claude` or `codex`; the caller's own when left out, so nothing crosses by accident. */
  agent?: unknown;
  /** Always the caller's Claude login (a Codex caller: the project's); naming any other is refused (403). */
  account?: unknown;
  /** `read` for a read-only peer beside the track's builder; `write` (the default) is the builder. */
  access?: unknown;
  /** The project, by name or path: the factory manager's only; any other session's own or 403. */
  project?: unknown;
  /** Why: required of the factory manager (manager/caller.ts actionReason). */
  reason?: unknown;
}

export interface StartResult {
  sessionId: string;
  name: string;
  agent: AgentKind;
  /** The Claude login it runs under; absent for Codex, which runs on the user's one Codex login. */
  account?: string;
  worktreePath: string;
  install: InstallResult;
  /** The MCP servers it got; `ok` false when the launch couldn't give it every one asked for. */
  mcp: { ok: boolean; servers: string[]; detail?: string };
  /** `read` for a read-only peer, `write` for the track's builder. */
  access: Access;
  /** A peer's notes folder (forward slashes), shared by the track's peers; the parent can read it. Absent when the launch couldn't grant one. */
  notesPath?: string;
  /** A builder on a track with factory work: the items it now holds, or why it holds none. */
  factory?: TrackClaim;
}

export type Access = 'read' | 'write';

/** Read-only peers per caller and track: more reviewers add agreement, not insight. */
export const MAX_PEERS = 2;

type ChildRow = SessionMetadata & { attachable: boolean };

/** A name `--name` can carry, made from `base`: an unquotable character dropped rather than the flag. */
function addressableName(base: string): string {
  const cleaned = [...base].filter((c) => isSafeQuotedText(c)).join('').trim();
  return cleaned || 'peer';
}

/**
 * The slot a start takes on its track (project/builder-critic-pairs.md), or the
 * refusal: one writer and at most MAX_PEERS read-only peers per caller and track,
 * a peer only beside a live writer, and a name no other live session of the caller
 * has, since agents address each other by name. A peer's default name and mode come
 * from its writer. Synchronous: the caller books the slot before it next awaits.
 */
export function claimTrackSlot(o: {
  access: Access;
  track: string;
  /** The caller's live children: their names must stay distinct. */
  children: ChildRow[];
  /** Those on this track. */
  onTrack: ChildRow[];
  pending: Record<Access, number>;
  /** The name the start asked for, or null for the default. */
  name: string | null;
  /** The mode the start asked for, or null for the default. */
  mode: PermissionMode | null;
  /** What `ListAgents` calls a session, for the header and the default peer name. */
  agentName(session: ChildRow): string;
}): { name: string; mode: PermissionMode; writer: ChildRow | null; writerName: string | null } {
  const { access, track, onTrack, pending } = o;
  const writer = onTrack.find((s) => s.access !== 'read') ?? null;
  const peers = onTrack.filter((s) => s.access === 'read');
  const taken = new Set(o.children.map((s) => s.name));
  const refuseTaken = (name: string) => {
    if (taken.has(name)) {
      throw new AgentSessionError(409, `This session already has a live session named "${name}"; agents message each other by name, so pick another`);
    }
  };

  if (access === 'write') {
    if (pending.write > 0 || writer) {
      throw new AgentSessionError(
        409,
        writer
          ? `This session already started "${writer.name}" (${writer.id}) on "${track}"; run list`
          : `A start on "${track}" from this session is still in progress; run list in a minute`
      );
    }
    const name = o.name ?? track;
    refuseTaken(name);
    return { name, mode: o.mode ?? DEFAULT_PERMISSION_MODE, writer: null, writerName: null };
  }

  if (!writer) {
    throw new AgentSessionError(
      409,
      pending.write > 0
        ? `The builder's start on "${track}" is still in progress; start the peer once list shows it`
        : `No session this one started is writing on "${track}": start the builder first, then its peers`
    );
  }
  if (peers.length + pending.read >= MAX_PEERS) {
    throw new AgentSessionError(
      409,
      `"${track}" already has ${MAX_PEERS} read-only peers from this session` +
        (peers.length ? ` (${peers.map((p) => `"${p.name}"`).join(', ')})` : '') +
        '; more add agreement, not insight'
    );
  }
  const writerName = o.agentName(writer);
  let name = o.name;
  if (name !== null) {
    // The builder messages it by this name: a name `--name` can't carry leaves it unreachable.
    if (!isSafeQuotedText(name)) {
      throw new AgentSessionError(400, 'A read-only peer\'s name must not contain ", %, $, `, ! or a backslash: its builder messages it by name');
    }
    refuseTaken(name);
  } else {
    // `<builder> peer`, then `<builder> peer 2`, so the builder's brief can name both before
    // either exists. The skill has the parent name each by its job instead.
    const base = addressableName(writerName);
    for (let n = peers.length + pending.read + 1; name === null || taken.has(name); n++) {
      name = `${base} peer${n > 1 ? ` ${n}` : ''}`.slice(0, MAX_NAME_LENGTH);
    }
  }
  // A peer messages its builder: the same mode unless the start names one. Messages pass
  // between modes (checked 2026-11-04), so this is only the least surprising default.
  let mode = o.mode;
  if (mode === null) {
    const stored = writer.permissionMode ? (MODE_ALIASES[writer.permissionMode] ?? writer.permissionMode) : null;
    mode = (PERMISSION_MODES as readonly string[]).includes(stored ?? '') ? (stored as PermissionMode) : DEFAULT_PERMISSION_MODE;
  }
  return { name, mode, writer, writerName };
}

// Starts that have passed the limit check but not yet created their session
// (an install can take minutes). Counted toward the limit, or two concurrent
// starts would both pass it.
const pendingStarts = new Map<string, number>();
// The same, by caller and track, split by access: a start the agent gave up on
// (its Bash call timed out) keeps running here, and a retry must not start a
// second writer, or a third peer.
const pendingTracks = new Map<string, Record<Access, number>>();

/** What a start on Codex can't have, each named, so nothing asked for is silently dropped. */
function refuseForCodex(deps: AgentSessionDeps, caller: SessionMetadata, body: StartBody): void {
  if (isManager(caller)) throw new AgentSessionError(403, 'The factory manager starts Claude sessions only');
  if (body.permissionMode !== undefined) throw new AgentSessionError(400, "--mode is Claude's: a started Codex session always works in its own sandbox, and asks before it leaves it");
  if (Array.isArray(body.mcpServers) ? body.mcpServers.length > 0 : body.mcpServers !== undefined) {
    throw new AgentSessionError(
      400,
      body.access === 'read'
        ? "--mcp is Claude's: a read-only Codex session has no MCP servers"
        : "--mcp is Claude's: Codex loads the MCP servers of its own config"
    );
  }
  if (body.account !== undefined) throw new AgentSessionError(400, "--account is Claude's: a Codex session runs on the user's Codex login");
  if (!deps.codexInstalled()) throw new AgentSessionError(409, 'Codex is not installed on this machine (no `codex` on the server’s PATH)');
}

function liveChildren(deps: AgentSessionDeps, parentId: string) {
  return deps.listSessions().filter((s) => s.spawnedBy === parentId && isLive(s));
}

/** Who starts, which agent, and whether they may start one more. */
function checkCaller(deps: AgentSessionDeps, callerId: string, body: StartBody) {
  const caller = deps.getSession(callerId);
  if (!caller) throw new AgentSessionError(401, 'The calling session no longer exists');
  // One level only: keeps the sidebar to one level of nesting and stops a runaway chain.
  if (caller.spawnedBy) throw new AgentSessionError(403, 'A started session cannot start sessions');
  if (body.agent !== undefined && body.agent !== 'claude' && body.agent !== 'codex') {
    throw new AgentSessionError(400, 'agent must be "claude" or "codex"');
  }
  const agent: AgentKind = body.agent ?? agentKindOf(caller);
  refuseCrossAgent(caller, agent, deps.crossAgent());
  if (agent === 'codex') refuseForCodex(deps, caller, body);

  const children = liveChildren(deps, callerId);
  const limit = deps.maxPerParent();
  const running = children.length + (pendingStarts.get(callerId) ?? 0);
  if (running >= limit) {
    // The limit is the user's (Settings), and may have been lowered below `running`: name
    // both, and where it is set, so the agent can tell the user what to change.
    throw new AgentSessionError(
      429,
      limit === 0
        ? 'Starting sessions is turned off (Settings → Sessions → Started sessions per session)'
        : `This session has ${running} started sessions and the limit is ${limit} (Settings → Sessions → Started sessions per session)`
    );
  }
  return { caller, agent, children };
}

/** What the body asks for, each part checked on its own. */
function parseStartBody(body: StartBody) {
  const track = typeof body.track === 'string' ? body.track.trim() : '';
  if (!track) throw new AgentSessionError(400, 'track is required');
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new AgentSessionError(400, 'prompt is required');
  }
  const prompt = body.prompt;
  if (Buffer.byteLength(prompt, 'utf-8') > MAX_PROMPT_BYTES) {
    throw new AgentSessionError(413, `prompt is over ${MAX_PROMPT_BYTES / 1024} KB`);
  }
  if (body.access !== undefined && body.access !== 'read' && body.access !== 'write') {
    throw new AgentSessionError(400, 'access must be "read" or "write"');
  }
  const access: Access = body.access === 'read' ? 'read' : 'write';
  // A peer with no mode named takes its builder's, below.
  let permissionMode: PermissionMode | null = null;
  if (body.permissionMode !== undefined || access === 'write') {
    const asked = body.permissionMode === undefined ? DEFAULT_PERMISSION_MODE : body.permissionMode;
    const mode = typeof asked === 'string' ? (MODE_ALIASES[asked] ?? asked) : asked;
    if (typeof mode !== 'string' || !(PERMISSION_MODES as readonly string[]).includes(mode)) {
      throw new AgentSessionError(400, `permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`);
    }
    permissionMode = mode as PermissionMode;
  }
  // No name: the track's, or for a peer its builder's (claimTrackSlot).
  let name: string | null = null;
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new AgentSessionError(400, 'name must be a non-empty string');
    name = body.name.trim().slice(0, MAX_NAME_LENGTH);
  }
  const mcpServers = parseMcpServers(body.mcpServers);
  if (typeof mcpServers === 'string') throw new AgentSessionError(400, mcpServers);

  if (body.account !== undefined && !isAccount(body.account)) {
    throw new AgentSessionError(400, `account must be one of: ${accountNames().join(', ')}`);
  }
  return { track, prompt, access, permissionMode, name, mcpServers };
}

/** The project it starts in and the Claude login it runs under, with that login, the track and the MCP servers checked. */
function checkPlace(
  deps: AgentSessionDeps,
  caller: SessionMetadata,
  agent: AgentKind,
  body: StartBody,
  { track, mcpServers }: { track: string; mcpServers: string[] }
): { project: RegistryProject; account: string } {
  // The factory manager runs in no project: it names one (`--project`), only on its own
  // account. Any other session starts in its own, and naming another is 403 (manager/caller.ts).
  let project: RegistryProject | null;
  actionReason(caller, body);
  if (isManager(caller) || (body.project !== undefined && body.project !== null && body.project !== '')) {
    project = callerProject(caller, { project: body.project }, deps);
    refuseOtherAccount(caller, project, 'start');
  } else {
    project = deps.projectForCwd(caller.cwd);
  }
  if (!project) throw new AgentSessionError(400, `${caller.cwd} is not in a workspace project`);
  // A started session runs under its caller's login, never another: one token
  // must not reach a second account (personal work on the org's collector, or
  // the reverse). Naming the caller's own account is allowed, any other refused.
  // A Codex caller has no Claude login, so its Claude gets the project's, as New Session would.
  const fromCodex = agent === 'claude' && agentKindOf(caller) === 'codex';
  const account = fromCodex ? deps.projectAccount(project.cwd) : caller.account;
  if (body.account !== undefined && body.account !== account) {
    throw new AgentSessionError(
      403,
      fromCodex
        ? `Claude sessions in this project run under account "${account}", not "${body.account}"`
        : `This session runs under account "${account}"; the sessions it starts run under it too, not "${body.account}"`
    );
  }
  // Before the branch, worktree and install: a start on the wrong login creates nothing.
  // The message names who is logged in and who is expected. Codex runs on no Claude login.
  if (agent === 'claude') {
    const ready = deps.preflight(account);
    if (!ready.ok) throw new AccountRefusedError(ready);
  }
  // The agent can only start work on a track somebody planned, never invent one.
  if (!deps.trackExists(project, track)) {
    throw new AgentSessionError(404, `No track "${track}" in ${project.cwd}'s PROJECT.md`);
  }
  if (mcpServers.length > 0) {
    // Before anything is created: a session missing the server its task needs
    // would fail halfway through. Looked up from the project, where its worktree
    // will be; plugin servers and claude.ai connectors can't be scoped.
    const available = deps.mcpServersFor(project.cwd, account);
    const unknown = mcpServers.filter((n) => !available.includes(n));
    if (unknown.length > 0) {
      throw new AgentSessionError(
        400,
        `No MCP server ${unknown.map((n) => `"${n}"`).join(', ')} in your Claude config. ` +
          (available.length ? `Servers you can pass: ${available.join(', ')}` : 'It defines none that can be passed.')
      );
    }
  }
  return { project, account };
}

const trackKeyOf = (callerId: string, track: string) => `${callerId}\0${track}`;

/** Every refusal of a start, before it creates anything. Synchronous: bookStart() follows with no await between. */
function checkStart(deps: AgentSessionDeps, callerId: string, body: StartBody) {
  const { caller, agent, children } = checkCaller(deps, callerId, body);
  const { permissionMode, name, ...asked } = parseStartBody(body);
  const { access, track } = asked;
  const { project, account } = checkPlace(deps, caller, agent, body, asked);
  const branches = deps.trackBranches();
  const pending = pendingTracks.get(trackKeyOf(callerId, track)) ?? { read: 0, write: 0 };
  const slot = claimTrackSlot({
    access,
    track,
    children,
    onTrack: children.filter((s) => trackOf(branches, s.cwd) === track),
    pending,
    name,
    mode: permissionMode,
    agentName: (s) => deps.claudeName(s.claudeSessionId) ?? s.name,
  });
  return {
    ...asked,
    caller,
    agent,
    project,
    account,
    name: slot.name,
    mode: agent === 'codex' ? null : slot.mode,
    // What the row and every launch store: NULL is write.
    storedAccess: access === 'read' ? ('read' as const) : null,
    writer: slot.writer,
    writerName: slot.writerName,
  };
}

type CheckedStart = ReturnType<typeof checkStart>;

/** Counts the start toward its caller's limit and its track's slots; returns what ends that. */
function bookStart(callerId: string, track: string, access: Access): () => void {
  const trackKey = trackKeyOf(callerId, track);
  const pending = pendingTracks.get(trackKey) ?? { read: 0, write: 0 };
  pendingStarts.set(callerId, (pendingStarts.get(callerId) ?? 0) + 1);
  pendingTracks.set(trackKey, { ...pending, [access]: pending[access] + 1 });
  return () => {
    const left = (pendingStarts.get(callerId) ?? 1) - 1;
    if (left > 0) pendingStarts.set(callerId, left);
    else pendingStarts.delete(callerId);
    const slots = pendingTracks.get(trackKey);
    if (slots) {
      slots[access] = Math.max(0, slots[access] - 1);
      if (slots.read + slots.write === 0) pendingTracks.delete(trackKey);
    }
  };
}

export async function startAgentSession(deps: AgentSessionDeps, callerId: string, body: StartBody): Promise<StartResult> {
  // Nothing between the limit check and the booking awaits, so concurrent starts cannot
  // both get past it.
  const start = checkStart(deps, callerId, body);
  const release = bookStart(callerId, start.track, start.access);
  try {
    return await launchStart(deps, start);
  } finally {
    release();
  }
}

/** The session's prompt file: the server's facts, then the parent's brief. Forward slashes, as it is typed. */
function writeStartPrompt(deps: AgentSessionDeps, start: CheckedStart, sessionId: string, worktreePath: string, notesPath: string | null): string {
  const { agent, caller, project, prompt, writer, writerName } = start;
  const parentIsCodex = agentKindOf(caller) === 'codex';
  const header =
    writerName !== null
      ? peerHeader({
          agent,
          worktreePath,
          mainCheckout: project.cwd,
          notesPath,
          writer: writerName,
          parent: deps.claudeName(caller.claudeSessionId) ?? caller.name,
          // By id for whoever SendMessage doesn't join: a Codex session at either end.
          messageWriterId: writer && (agent === 'codex' || agentKindOf(writer) === 'codex') ? writer.id : null,
          messageParentId: agent === 'codex' || parentIsCodex ? caller.id : null,
        })
      : agent === 'codex' || parentIsCodex
        ? startedHeader({ agent, parentName: caller.name, parentId: caller.id, parentAgent: agentKindOf(caller) })
        : '';
  // Forward slashes, so neither PowerShell nor bash reads a backslash as an escape.
  const promptPath = deps.writePromptFile(sessionId, header + prompt).replace(/\\/g, '/');
  if (UNSAFE_IN_QUOTES.test(promptPath)) {
    // A typed command that read the wrong file would fail silently.
    throw new AgentSessionError(500, `The prompt path ${promptPath} has a character no shell quotes safely`);
  }
  return promptPath;
}

async function launchStart(deps: AgentSessionDeps, start: CheckedStart): Promise<StartResult> {
  const { caller, agent, project, account, track, access, storedAccess, mode, mcpServers } = start;
  // Exactly what the Track picker does: branch, then the worktree's own install.
  const branch = await deps.ensureTrackBranch(project, track);
  const worktreePath = branch.worktreePath;
  let install: InstallResult = { ran: false, ok: true, detail: 'nothing to install' };
  if (deps.needsInstall(worktreePath)) {
    // A failed install still starts the session, as for a track session the
    // user opens; the response carries the failure for the agent to pass on.
    install = await deps.installDependencies(worktreePath);
  }
  // Before the session exists: Claude reads it at startup, and without it
  // the session asks again for every MCP server the user already approved.
  await deps.ensureLocalClaudeSettings(project.cwd, worktreePath);

  // Before the session exists. A Claude peer may go without its notes; a Codex peer's sandbox
  // is made of them, and it never gets another one.
  let codex: CodexLaunch | null = null;
  if (agent === 'codex') {
    try {
      codex = await deps.codexLaunch({ cwd: worktreePath, access: storedAccess });
    } catch (error) {
      throw new AgentSessionError(500, `Not started: its sandbox could not be set up. ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let session: ActiveSession;
  try {
    session = await deps.createSession({
      name: start.name,
      cwd: worktreePath,
      ownerId: caller.ownerId ?? undefined,
      spawnedBy: caller.id,
      permissionMode: mode ?? undefined,
      // Null for a Codex builder, which loads the servers of its own config; a peer has none (codex/mcp.ts).
      mcpServers: agent === 'codex' && access === 'write' ? null : mcpServers,
      access: storedAccess,
      account,
      agentKind: agent,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/maximum session limit/i.test(message)) throw new AgentSessionError(429, message);
    throw error;
  }

  // Before the prompt file: a peer's header names the notes folder this launch granted.
  const launch: LaunchFlags =
    codex
      ? { flags: codex.flags, mcpServers: null, notesDir: codex.notesDir }
      : deps.launchFlags(session.id, worktreePath, { permissionMode: mode, mcpServers, access: storedAccess }, account);
  const notesPath = access === 'read' ? (launch.notesDir ?? null) : null;

  let promptPath: string;
  try {
    promptPath = writeStartPrompt(deps, start, session.id, worktreePath, notesPath);
  } catch (error) {
    await deps.deleteSession(session.id).catch(() => {});
    throw error;
  }

  // A builder takes the track's factory work before its `claude` starts: a factory run
  // working the track is stopped first, so two agents never edit one worktree. A
  // read-only peer claims nothing; its builder holds the work.
  const factory = access === 'write' && deps.claimTrack ? await deps.claimTrack(project.cwd, track, session.id, worktreePath) : null;

  deps.injectCommand(session, agent === 'codex' ? codexStartCommand(promptPath, launch.flags) : startCommand(launch.flags, promptPath.slice(0, promptPath.lastIndexOf('/')), promptPath, session.name));
  // The check above passed, so this is a config edited since, or a file that couldn't be
  // written. Started anyway, like a failed install: the row and `list` say what it really
  // has, and the response tells the agent, which would otherwise count on the server.
  const loaded = launch.mcpServers ?? [];
  const missing = mcpServers.filter((n) => !loaded.includes(n));
  if (missing.length > 0) deps.setMcpServers(session.id, loaded);
  let mcp: StartResult['mcp'] = { ok: true, servers: loaded };
  if (agent === 'codex') {
    mcp.detail = access === 'read' ? 'A read-only Codex session has no MCP servers' : 'Codex loads the MCP servers of its own config';
  } else if (missing.length > 0) {
    mcp = { ok: false, servers: loaded, detail: `Started without ${missing.join(', ')}: see the server log` };
  }

  const metadata = deps.getSession(session.id);
  deps.broadcastAdded(
    sessionToInfo({
      ...session,
      ...(metadata ?? {}),
      attachable: true,
      spawnedBy: caller.id,
      permissionMode: mode,
      access: storedAccess,
    })
  );

  deps.schedule(() => checkPromptArrived(deps, session.id), PROMPT_GRACE_MS);

  logger.info({ callerId: caller.id, sessionId: session.id, agent, track, mode, mcpServers, account, access }, 'agent-sessions: started a session');
  return {
    sessionId: session.id,
    name: start.name,
    agent,
    ...(agent === 'claude' ? { account } : {}),
    worktreePath,
    install,
    mcp,
    access,
    ...(notesPath ? { notesPath } : {}),
    ...(factory && (factory.claimed.length > 0 || factory.note) ? { factory } : {}),
  };
}

/**
 * Once, a grace period after a start: tell the user when the prompt never
 * reached the agent. Its parent only learns through `list`, and a session
 * that never got its prompt looks just like one that is working. A session
 * already deleted or exited is left alone: somebody has dealt with it.
 */
export function checkPromptArrived(deps: AgentSessionDeps, sessionId: string): void {
  try {
    const session = deps.listSessions().find((s) => s.id === sessionId);
    if (!session || !isLive(session)) return;
    const delivery = deps.promptDelivery(session);
    if (delivery.state !== 'not-received') return;
    logger.warn({ sessionId, detail: delivery.detail }, 'agent-sessions: a started session never got its prompt');
    deps.notifyPromptMissing({
      kind: 'prompt-missing',
      sessionId,
      name: session.name,
      detail: delivery.detail ?? 'The prompt never reached it',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn({ error, sessionId }, 'agent-sessions: could not check whether a started session got its prompt');
  }
}

export interface StartedSessionState {
  id: string;
  name: string;
  track: string | null;
  status: string;
  attachable: boolean;
  agent: AgentKind;
  permissionMode: string | null;
  /** The MCP servers it loads: `[]` is none, null all of the user's own config (a Codex builder's: Codex's). */
  mcpServers: string[] | null;
  /** The Claude login it runs under; null for Codex. */
  account: string | null;
  /** `read` for a read-only peer, `write` for its track's builder. */
  access: Access;
  notification: { type: NotificationType; at: string } | null;
  /** `pending` until the grace period ends; `not-received` is a session that will never start on its own. */
  prompt: PromptDelivery;
}

export function listAgentSessions(deps: AgentSessionDeps, callerId: string): StartedSessionState[] {
  const branches = deps.trackBranches();
  return deps
    .listSessions()
    .filter((s) => s.spawnedBy === callerId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((s) => {
      const n = deps.lastNotification(s.id);
      return {
        id: s.id,
        name: s.name,
        track: trackOf(branches, s.cwd),
        status: s.status,
        // Live, not merely "has a PTY object": a shell that exited keeps its PTY
        // entry until the user deletes it, and that child is done.
        attachable: isLive(s),
        agent: agentKindOf(s),
        // Rows started before `manual` existed are stored as `default`.
        permissionMode: s.permissionMode ? (MODE_ALIASES[s.permissionMode] ?? s.permissionMode) : null,
        mcpServers: s.mcpServers ?? null,
        account: agentKindOf(s) === 'claude' ? s.account : null,
        access: s.access === 'read' ? 'read' : 'write',
        notification: n ? { type: n.type, at: n.timestamp.toISOString() } : null,
        prompt: deps.promptDelivery(s),
      };
    });
}


function isKnownError(error: unknown): error is StatusError {
  return error instanceof AgentSessionError || error instanceof AccountRefusedError || isTrackError(error);
}

function sendError(reply: FastifyReply, error: unknown): unknown {
  return replyWithError(reply, error, { known: isKnownError, logger, message: 'agent-sessions: request failed' });
}

export function registerAgentSessionRoutes(
  app: FastifyInstance,
  deps: AgentSessionDeps = defaultDeps,
  landDeps: AgentLandDeps = defaultLandDeps,
  updateDeps: AgentUpdateDeps = defaultUpdateDeps
): void {
  const api = guardedRoutes(app, sendError);

  // `{ continue: true }` finishes a merge an earlier update left in progress for the caller.
  api.post<{ Body?: UpdateBody }>('/api/agent/update', async (request) => {
    const callerId = authenticate(request, deps);
    return await requestUpdate(updateDeps, callerId, (request.body ?? {}) as UpdateBody);
  });

  // Phase 2 of each accepted Land, run once its 202 has been sent: the Land
  // closes the session that asked, and its agent must have its answer first.
  const acceptedLands = new WeakMap<FastifyRequest, AcceptedLand>();
  api.post<{ Body?: TrackBody }>(
    '/api/agent/land',
    {
      onResponse: async (request) => {
        const accepted = acceptedLands.get(request);
        if (!accepted) return;
        acceptedLands.delete(request);
        void runRequestedLand(landDeps, accepted);
      },
      // The agent went away before its answer: never land behind its back, and
      // don't leave the track marked as under way.
      onRequestAbort: async (request) => {
        const accepted = acceptedLands.get(request);
        if (!accepted) return;
        acceptedLands.delete(request);
        dropAcceptedLand(accepted);
      },
    },
    async (request, reply) => {
      const callerId = authenticate(request, deps);
      refuseForManager(deps.getSession(callerId), 'Land');
      const accepted = await requestLand(landDeps, callerId, (request.body ?? {}) as TrackBody);
      acceptedLands.set(request, accepted);
      const closing = accepted.closesCaller ? 'this session will close' : "the track's sessions will close";
      const queued = accepted.queuedBehind
        ? ` It is queued behind ${accepted.queuedBehind}; Land's checks run at its turn.`
        : '';
      return reply.code(202).send({
        accepted: true,
        track: accepted.track,
        closesCaller: accepted.closesCaller,
        queuedBehind: accepted.queuedBehind,
        detail: `Land of "${accepted.track}" accepted; ${closing}.${queued} The result is sent as a notification.`,
      });
    }
  );

  api.post<{ Body?: StartBody }>('/api/agent/sessions', async (request) => {
    const callerId = authenticate(request, deps);
    return await startAgentSession(deps, callerId, (request.body ?? {}) as StartBody);
  });

  // A started Codex session's commit, which its sandbox can't make (codex/commit.ts).
  api.post<{ Body?: { files?: unknown; message?: unknown } }>('/api/agent/commit', async (request) => {
    const callerId = authenticate(request, deps);
    return await commitForCodex({ getSession: deps.getSession, trackBranchFor: landDeps.trackBranchFor }, callerId, request.body ?? {});
  });

  api.get('/api/agent/sessions', async (request) => {
    const callerId = authenticate(request, deps);
    return { sessions: listAgentSessions(deps, callerId) };
  });
}
