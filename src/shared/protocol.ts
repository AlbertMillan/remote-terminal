/**
 * The /ws wire format the server sends and the web client reads: one definition for both.
 *
 * Types only, and no imports: the client type-checks without Node's types, so anything
 * imported from here must not pull a server module into its program. The server checks
 * every send against `ServerPayloads` (`createMessage()` in websocket/protocol.ts), and the
 * client reads `ServerMessage`, so a payload that changes on one side and not the other
 * is a compile error rather than a silent `undefined` on screen.
 *
 * The message-type list itself (`SERVER_MESSAGE_TYPES`) stays in websocket/protocol.ts,
 * where the Android fixture test reads it; a type-level check there keeps it and
 * `ServerPayloads` naming the same messages. A field or message added here still goes into
 * tests/fixtures/protocol/messages.json and the Android app's Protocol.kt (docs/android-app.md).
 */

// --- Sessions and categories ----------------------------------------------

/**
 * What a Codex session's hooks last said (server codex/status.ts). `unknown`: none has run in
 * this terminal, usually because the user hasn't trusted them. `ended`: Codex exited.
 */
export type AgentStatus = 'unknown' | 'idle' | 'working' | 'ended';

export interface SessionInfo {
  id: string;
  name: string;
  shell: string;
  cwd: string;
  createdAt: string;
  lastAccessedAt: string;
  status: string;
  cols: number;
  rows: number;
  attachable: boolean;
  categoryId: string | null;
  sortOrder: number;
  isFork: boolean;
  /** The Claude conversation this session last reported, if any: reviving resumes it when
   *  set, and only respawns the shell when not. */
  claudeSessionId: string | null;
  /** The agent its terminal is for (docs/codex-sessions.md); `claude` for every plain shell. */
  agentKind: 'claude' | 'codex';
  /** The Codex conversation reviving resumes; always null on a `claude` session. */
  codexSessionId: string | null;
  /** A running Codex session's status; null for every other session. */
  agentStatus: AgentStatus | null;
  /** When the Claude running here started its current turn (ISO), or null when it is idle or
   *  none runs. Kept current by `session.working`. Codex says it in `agentStatus`. */
  workingSince: string | null;
  /** The session that started this one through the agent-sessions API; the sidebar nests it
   *  under that session while it is in the list. */
  spawnedBy: string | null;
  /** The `--permission-mode` a started session's `claude` runs with; a chip when not `default`. */
  permissionMode: string | null;
  /** `read` for a read-only peer beside its track's builder (project/builder-critic-pairs.md);
   *  null is write. The sidebar chips it and orders it after its builder. */
  access?: string | null;
  /** What Claude calls the conversation running here (`ListAgents`' name), or null when none
   *  runs. Kept current by `session.claudeNames`. */
  claudeName: string | null;
  /** The Claude login it runs under (server accounts.ts). */
  account: string;
  /** Why its account no longer holds the expected login (account-watch.ts), or null. Kept
   *  current by `session.accountWarnings`. */
  accountWarning: string | null;
  /** The sidebar's play button: `reviveRefusal()` (sessions/revivable.ts) found nothing against
   *  reviving it. The server decides, so the client never re-derives which rows come back. */
  revivable: boolean;
  /** Why the header's account chip can't move it (`moveBlockedReason()`), or null. */
  accountMoveBlocked: string | null;
  /** `manager` for the factory manager (pinned above every category), null otherwise. */
  role: string | null;
  /** The user opted it in to Carmille's alerts (docs/alerts.md): a bell on its row. */
  alerts: boolean;
  /** Why it can't be opted in (`alertsBlockedReason()`), or null. */
  alertsBlocked: string | null;
}

export interface CategoryInfo {
  id: string;
  name: string;
  sortOrder: number;
  collapsed: boolean;
}

// --- Accounts ---------------------------------------------------------------

/** Who a preflight found logged in. */
export interface AccountIdentity {
  accountUuid?: string;
  organizationUuid?: string;
  emailAddress?: string;
  organizationName?: string;
}

/** A launch the account preflight refused (server accounts.ts `PreflightRefusal`): offer Log in / Clean up. */
export interface AccountRefusal {
  ok: false;
  account: string;
  configDir: string;
  reason: 'no-expected-identity' | 'unreadable' | 'no-login' | 'mismatch' | 'org-settings';
  /** Who is logged in there, or null for nobody. */
  found: AccountIdentity | null;
  expected: { accountUuid?: string; organizationUuid?: string };
  /** For `org-settings`: the files an org login left behind (Clean up deletes them). */
  remoteSettings?: string[];
  message: string;
}

// --- Code factory (project/code-factory.md; server factory/board.ts builds these) ---------

/** The board's columns, left to right. `done` is today's (server-local midnight on). */
export type FactoryColumn = 'intake' | 'ready' | 'running' | 'review' | 'merging' | 'done';

/** A unit's state, from its items: parked if any waits for the user, then running, then done. */
export type FactoryUnitStatus = 'open' | 'in_progress' | 'parked' | 'done';

export type FactoryMergeStatus = 'queued' | 'holding' | 'running' | 'merged' | 'parked';

/** One feature of a track unit, in plan order. */
export interface FactoryFeatureProgress {
  id: string;
  title: string;
  state: 'done' | 'now' | 'todo';
}

/**
 * One unit of factory work: a loose item, or a whole track worked by one agent. A card in
 * the Factory overlay and on the board.
 */
export interface FactoryUnitSummary {
  /** Stable per project and unit, for the DOM; never parsed. */
  key: string;
  projectCwd: string;
  projectName: string;
  /** The feature id of a loose item, `track:<name>` for a track, `lane:<track>:<n>` for one lane of it. */
  unitId: string;
  isTrack: boolean;
  trackName: string;
  title: string;
  /** Its items' feature ids, in plan order. Actions address the first. */
  featureIds: string[];
  column: FactoryColumn;
  status: FactoryUnitStatus;
  /** The step running, or parked at; null before the first run. */
  step: string | null;
  needsYou: boolean;
  /** In the review column: the reviewer agent is at it, or it waits for you. */
  reviewer: 'agent' | 'you' | null;
  /** Parked by the reviewer's escalation rules (review-step.ts). */
  escalated: boolean;
  /** Filed by an agent (`discovered-from`) and waiting for accept / backlog / dismiss. */
  triage: boolean;
  /** One line on why it stops or waits: its park reason, merge detail or blocker. */
  reason: string | null;
  /** A track's features; empty for a loose item. */
  features: FactoryFeatureProgress[];
  /** Feature ids whose open `blocks` edge holds it back. */
  waitsFor: string[];
  mergeId: string | null;
  mergeStatus: FactoryMergeStatus | null;
  /** Ledger tokens its runs spent (input, output and cache writes, as the runaway guard counts). */
  tokens: number;
  modelTier: string | null;
  /** Why it looks stuck (no heartbeat; ready and unclaimed while a seat is free), or null. */
  stalled: string | null;
  heartbeatAt: string | null;
  updatedAt: string;
  /** A terminal session holds it (Take over, or a session started on its track); null otherwise. */
  claim: FactoryUnitClaim | null;
  /** The lane of its track this unit is (project/factory-track-lanes.md); null for a whole track or a loose item. */
  lane: number | null;
  /** How its track was sent: split into lanes or kept one agent, and why; null for a loose item. */
  split: FactoryTrackSplit | null;
  /** Review follow-ups: where a triage item came from and its likely duplicates; null for every other unit. */
  filed: FactoryFiled | null;
  /** A triage item resolved as already done outside the factory: the note saying how; null otherwise. */
  resolution: string | null;
  /** The factory manager's open question on it (`factory escalate`), until you act on it; null otherwise. */
  managerAsks: FactoryManagerAsk | null;

  // --- Factory seats (project/factory-seats.md) ---------------------------------
  /** Where it is with its seat; null once done. See FactoryRunState. */
  runState: FactoryRunState | null;
  /** 1-based place in line for a seat (agents waiting first, then unclaimed ready units in dispatch order); null when not queued. */
  queuePos: number | null;
  // --- end Factory seats ---------------------------------------------------------
}

/** An escalation (project/factory-manager.md, feature 5): one question and its suggested answer. */
export interface FactoryManagerAsk {
  /** The decision's id; answering closes it. */
  id: number;
  question: string;
  suggestion: string | null;
  at: string;
}

// --- Review follow-ups (project/review-follow-ups.md) ------------------------

/** How a filed item came in: intake of free text, discovered by an agent or session, a review's follow-up, or a bug reported from the page. */
export type FactoryFiledSource = 'intake' | 'discovered' | 'review' | 'bug';

/** A review finding's weight (critical blocks an approve). */
export type FactoryFindingSeverity = 'critical' | 'important' | 'nice';

/** One report of a filed item. Every id may be null (an old row, or a path without one). */
export interface FactoryReporter {
  /** The item that report was filed as: the item itself, or a duplicate merged into it. */
  featureId: string;
  source: FactoryFiledSource;
  /** The features it was found on (`discovered-from`). */
  fromFeatures: string[];
  /** The factory unit and step whose run reported it. */
  unitId: string | null;
  stage: string | null;
  /** The Claude session id of that run (the usage ledger's `agent_runs.session_id`). */
  runId: string | null;
  /** The terminal session that filed it (`cr factory …`), and its name while it exists. */
  sessionId: string | null;
  sessionName: string | null;
  /** When it was filed, ISO; empty when unknown. */
  at: string;
}

export interface FactoryFiled {
  source: FactoryFiledSource;
  severity: FactoryFindingSeverity | null;
  /** The repo-relative file (and line) it names. */
  file: string | null;
  line: number | null;
  /** Its own report first, then those of the duplicates merged into it. */
  reporters: FactoryReporter[];
  /** The other items waiting in triage in that group: the card shows ×(n + 1). */
  duplicates: string[];
}

/**
 * A triage item kept for later (Backlog). Its line stays a pending feature;
 * `POST /api/factory/backlog/:featureId {cwd, action: 'send' | 'triage'}`
 * sends it to the factory or back to triage.
 */
export interface FactoryBacklogItem {
  projectCwd: string;
  projectName: string;
  featureId: string;
  title: string;
  trackName: string;
  /** When it was backlogged, ISO. */
  backloggedAt: string;
  /** `duplicates` counts the triage items of its group. */
  filed: FactoryFiled;
}

/**
 * Why a track runs as it does: `split` (groups with no link, one lane each),
 * `declared` (the planning session's --lane flags), `linked` (every feature linked
 * to another), `one-agent` (sent that way), `never` (Settings: never split),
 * `by-hand` (split in the board's drawer while in Ready).
 */
export type FactorySplitReason = 'split' | 'declared' | 'linked' | 'one-agent' | 'never' | 'by-hand';

export interface FactoryTrackSplit {
  reason: FactorySplitReason;
  /** Lanes it was sent in; 0 when it runs whole. */
  lanes: number;
}

/** Why two of a track's features were kept in one lane (factory/lanes.ts). */
export interface FactoryLaneLink {
  kind: 'spec' | 'names' | 'after' | 'file' | 'no-spec';
  from: string;
  to: string;
  detail: string;
}

/**
 * A terminal session's hold on a unit. No heartbeat: liveness is the open terminal, so a
 * closed one leaves the unit paused and still claimed by you until Return to factory.
 */
export interface FactoryUnitClaim {
  sessionId: string;
  /** Null once the session's row is gone (deleted); the claim stays until returned. */
  sessionName: string | null;
  /** Its terminal is open. False: paused, claimed by you. */
  live: boolean;
}

/** One merge-queue entry, a session's Land included. */
export interface FactoryMergeSummary {
  id: string;
  projectCwd: string;
  projectName: string;
  kind: 'item' | 'track' | 'session-land';
  title: string;
  branch: string;
  featureIds: string[];
  status: FactoryMergeStatus;
  /** The resolver's progress, why it holds, or why it parked. */
  detail: string | null;
  /** For a parked conflict: the files it could not settle. */
  conflictPaths: string[];
  mergeSha: string | null;
  updatedAt: string;
  /** Its verify commands, live while they run; kept after a park. Null before any ran in this server. */
  verify: FactoryVerifyProgress | null;
  /**
   * Parked on a failed verify, its unit can go back to the builder with a note
   * (POST /api/factory/merges/:id/send-back). Absent or false: it cannot.
   */
  sendBack?: boolean;
}

// --- Factory verify retries (project/factory-verify-retries.md) ------------------

/** One verify command of a merge entry, or the re-run of its failed tests outside the diff. */
export interface FactoryVerifyStep {
  command: string;
  /** A re-run: the test files it runs again. Null for a declared command. */
  rerunFiles: string[] | null;
  status: 'pending' | 'running' | 'passed' | 'failed';
  /** Null: the runner's output gives no counts. */
  passed: number | null;
  failed: number | null;
  startedAt: string | null;
  durationMs: number | null;
}

export interface FactoryVerifyFailure {
  /** The test file (or cargo test target); null when the output did not say. */
  file: string | null;
  name: string;
  /** Outside the merge's changed files; null until the command ends. */
  outsideDiff: boolean | null;
}

/** A merge entry's verify, pushed at most every ~2 s while a command runs. */
export interface FactoryVerifyProgress {
  /** The command running now, or the last one run. */
  command: string;
  running: boolean;
  /** When that command started, ISO. */
  startedAt: string;
  /** Its timeout in ms; 0 is none. */
  timeoutMs: number;
  /** The last pass the timeout was sized from (ms) and the multiplier; null when it is the fixed setting. */
  timeoutLastPassMs: number | null;
  timeoutMultiplier: number | null;
  /** Counts of the command now; null for a runner whose output is not understood (elapsed time only). */
  passed: number | null;
  failed: number | null;
  /** Tests in its last passing run; null with no history or no counts. */
  expected: number | null;
  /** The file or test binary running now, when the runner says. */
  runningFile: string | null;
  /** Each failing test, named as it fails. */
  failures: FactoryVerifyFailure[];
  /** The end of a failed command's output. */
  output: string | null;
  steps: FactoryVerifyStep[];
  /** Test files that failed then passed on their re-run in the last 7 days, with counts. */
  flaky: { file: string; count: number }[];
}
// --- end factory verify retries ----------------------------------------------------

export interface FactoryCounts {
  /** Intake, ready and running units that do not wait for you. */
  running: number;
  /** In review with the reviewer agent. */
  reviewing: number;
  needsYou: number;
  merging: number;
  done: number;
}

export interface FactoryDispatchState {
  /** The dispatcher runs in this server. */
  started: boolean;
  /** Why nothing new starts at all, or null. */
  paused: string | null;
  /** Projects held back by plan usage, by cwd → why. */
  capped: Record<string, string>;
  seats: number;
  running: number;
}

/**
 * The factory feed behind the overlay (`factory.summary`), pushed on every factory write
 * and once per client after auth. Built from the store, never by parsing PROJECT.md per
 * event (titles come from a cache).
 */
export interface FactorySummary {
  units: FactoryUnitSummary[];
  /** Unfinished and parked entries, plus those merged today. */
  merges: FactoryMergeSummary[];
  counts: FactoryCounts;
  dispatch: FactoryDispatchState;
  /** Ledger tokens of factory runs (and merge resolvers) since `since`. */
  tokensToday: number;
  /** Start of "today" on the server, ISO. */
  since: string;
  /** Review follow-ups: triage items kept in the backlog, oldest first. */
  backlog: FactoryBacklogItem[];

  // --- Factory seats (project/factory-seats.md) ---------------------------------
  seats: FactorySeats;
  /** Every limit that can hold work back, for the board's tooltip. */
  limits: FactoryLimitInfo[];
  // --- end Factory seats ---------------------------------------------------------
}

// --- Factory seats (project/factory-seats.md) -----------------------------------

/**
 * `working`: its agent holds a seat. `queued`: waiting for a seat (claimed, its agent
 * asked for one) or ready for dispatch. `between`: claimed between agent runs (worktree
 * set-up, verify, commit), merging, or held back by a blocker or a terminal session.
 * `yourCall`: parked or in triage, waiting for you.
 */
export type FactoryRunState = 'working' | 'queued' | 'between' | 'yourCall';

/** Settings → Factory → Seats: agents running at once, every project together. Ids are unit `key`s. */
export interface FactorySeats {
  used: number;
  total: number;
  /** Units whose agent waits for a seat, in the order they get one. */
  waiting: string[];
  /** Units whose agent holds a seat now. */
  holders: string[];
}

/** One limit that can hold factory work back (the tooltip's rows). */
export interface FactoryLimitInfo {
  key: 'seats' | 'pauseWhenParked' | 'fiveHourCapPct' | 'weeklyCapPct';
  label: string;
  value: number;
  /** What it is measured against now (seats in use, units parked, the highest usage %); null when unknown. */
  used: number | null;
  /** The config.json path that sets it (Settings → Factory). */
  settingPath: string;
  /** It holds work back now. */
  limiting: boolean;
}

// --- end Factory seats -----------------------------------------------------------

/** A shaping question (JSON from the shaping pass): options and the default it would take. */
export interface FactoryQuestion {
  id: string;
  question: string;
  options: string[];
  default: string | null;
}

/** What the board's drawer shows beyond the card (GET /api/factory/board only). */
export interface FactoryUnitDetail {
  /** The whole park reason. */
  parkReason: string | null;
  /** The reviewer's last verdict, as formatted for the fix step. */
  verdict: string | null;
  questions: FactoryQuestion[];
  /** A summary page exists (GET /api/factory/summary). */
  hasSummary: boolean;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  lastCommit: string | null;
  /** The links that kept features of its track together when it was sent (an automatic split). */
  links: FactoryLaneLink[];
}

export interface FactoryBoardUnit extends FactoryUnitSummary {
  detail: FactoryUnitDetail;
}

/** GET /api/factory/board: the summary with every card's drawer detail. */
export interface FactoryBoard extends Omit<FactorySummary, 'units'> {
  units: FactoryBoardUnit[];
  /** Cancelled loose items that can be reopened into triage, newest first. */
  cancelled: FactoryCancelledItem[];
}

/** A cancelled item whose plan line is still pending: Reopen puts it back in triage, its history kept. */
export interface FactoryCancelledItem {
  projectCwd: string;
  projectName: string;
  featureId: string;
  title: string;
  trackName: string;
  /** When it was cancelled, ISO. */
  cancelledAt: string;
}

/** GET /api/factory/report?since=: what happened while you were away. */
export interface FactoryReport {
  since: string;
  /** Merge entries merged since then, newest first. */
  landed: FactoryMergeSummary[];
  /** Units that look stuck now. */
  stalls: FactoryUnitSummary[];
  /** Tokens per unit (and merge resolver) since then, most first. */
  tokens: { projectName: string; title: string; tokens: number }[];
  totalTokens: number;
}

// --- Factory board v2 (project/factory-board-v2.md) ----------------------------------
// Declaration merging: these add fields to the interfaces above, kept apart so the
// tracks that extend the same payloads don't edit the same lines.

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactoryUnitSummary {
  /** Its workflow's step ids in order, from the server's template (factory/templates.ts); empty for an unknown workflow. */
  workflowSteps: string[];
  /**
   * The model its current step runs on when that is not `modelTier`: the summary on
   * Settings → Factory's summary model, the review on the reviewer's (run-settings.ts
   * `stepModel()`). Null otherwise; the model chip falls back to `modelTier`.
   */
  runModel: string | null;
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's fields to the interface above
export interface FactoryUnitDetail {
  /** A feature's newest build report in this run state is blocking (factory/build-report.ts): the card's marker. */
  reportBlocking: boolean;
  /** Parked at merge on blocking build reports (steps.ts `reportGate()`): their ids. Empty otherwise. */
  reportGate: number[];
  /**
   * When its run state began: the gate and `reportBlocking` read only reports since then,
   * and the drawer does too, so an earlier send's report never shows as holding it. Null with no run state.
   */
  reportsSince: string | null;
}

/** Ledger tokens one model spent today in factory runs and merge resolvers. */
export interface FactoryModelTokens {
  /** The model id as the ledger records it (`claude-opus-5-5`). */
  model: string;
  tokens: number;
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactorySummary {
  /** `tokensToday` per model, most first; the same query and the same sum. */
  tokensTodayByModel: FactoryModelTokens[];
}

// --- end factory board v2 -------------------------------------------------------------

// --- Small-item fast path (server factory/small-item.ts) ------------------------------

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's fields to the interface above
export interface FactoryUnitSummary {
  /** A loose item on the small-item path (shape, self-review and summary skipped); false for a track or lane. */
  small: boolean;
  /** A small item whose real diff got it self-review and summary back: why. Null otherwise. */
  smallFullChecks: string | null;
}

// --- end small-item fast path ---------------------------------------------------------

// --- Factory park history and pause (project/factory-park-history.md) -----------------

/**
 * Why a unit parked, typed (server factory/parks.ts). The first four are failures:
 * the agent never started, ran out of time, its process died, or a step threw.
 * They get Retry, never review decisions. `blocker` is a wait on another item
 * (a requeue, not a park of the item store); the rest wait for you.
 */
export type FactoryParkKind =
  | 'failed-launch'
  | 'timeout'
  | 'killed'
  | 'step-failed'
  | 'verify-failed'
  | 'review-escalated'
  | 'review-waiting'
  | 'loop-cap'
  | 'stuck'
  | 'runaway'
  | 'report-gate'
  | 'question'
  | 'mockup'
  | 'dirty-worktree'
  | 'blocker'
  | 'cancelled'
  | 'other';

/** The unit's open park, from its park history. */
export interface FactoryParkInfo {
  kind: FactoryParkKind;
  /** A failed launch, timeout, killed process or failed step: Retry, not a decision. */
  failure: boolean;
  /** The step it parked at; null before the first step (setup). */
  step: string | null;
  /** A failure in a few words ("killed at logoff (0xC0000142)"); null otherwise. */
  detail: string | null;
  /** `stuck` only: the file that keeps getting findings ("⟳ stuck · merge_queue.rs"); null otherwise, or when the finding named none. */
  file: string | null;
  /** When it parked, ISO. */
  since: string;
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's fields to the interface above
export interface FactoryUnitSummary {
  /** Its open park while it is parked; null otherwise. */
  park: FactoryParkInfo | null;
  /**
   * When what the card shows began, ISO: the running step's start, the park, or the
   * wait on another item. Null when unknown. The card's age counts from it.
   */
  since: string | null;
  /** Waiting on another item that isn't moving: "f-xzkuyw not started". Null otherwise. */
  blockerNote: string | null;
}

// --- Factory stuck and hold (project/factory-stuck-and-hold.md) -----------------
// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactoryUnitSummary {
  /** In triage because it was added with Hold: nothing runs until you release it, and it doesn't count as needing you. */
  held: boolean;
}
// --- end Factory stuck and hold -----------------------------------------------

/** The board's Pause switch (server factory/pause.ts): no new work starts; running steps finish. */
export interface FactoryPauseState {
  /** When it was paused, ISO. */
  since: string;
  /** Units still finishing their step here, and merge entries running. */
  running: number;
  /** When the last of them should be done, ISO, from each step's typical run time; null when unknown. */
  finishBy: string | null;
  /** Nothing runs: safe to shut down. */
  safe: boolean;
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactoryDispatchState {
  /** Paused from the board: what still runs; null while running. */
  pause: FactoryPauseState | null;
}

// FactoryRunMetrics' `failure` is added after the run telemetry block, below.

// --- end factory park history and pause -------------------------------------------------

// --- Factory escalation brief (project/factory-escalation-brief.md) -------------------
// HTTP only (GET /api/factory/areas, asked for by the Decision tab), never on `/ws`.

/** One area of a unit's diff: a folder's changed lines (factory/diff-areas.ts). */
export interface FactoryDiffArea {
  /** A folder path, `(root)`, or "n other areas" when `other`. */
  area: string;
  /** Added plus deleted lines (binary files count 0). */
  lines: number;
  files: number;
  /** The smallest areas folded into one row. */
  other: boolean;
}

/** GET /api/factory/areas?cwd=&unit=: `git diff --numstat` of the unit's branch, grouped by area. */
export interface FactoryDiffAreas {
  range: string;
  areas: FactoryDiffArea[];
  totalLines: number;
  totalFiles: number;
}

// --- end factory escalation brief -----------------------------------------------------

// --- Factory triage list (project/factory-triage-list.md) -----------------------------
// HTTP only (GET /api/factory/board's drawer detail), never on `/ws`.

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactoryUnitDetail {
  /** A triage item's body as filed (what was seen, where), as short markdown; null when it has none. */
  filedDetail: string | null;
}

// --- end factory triage list ----------------------------------------------------------

// --- Bug reports (project/bug-reporter.md) ---------------------------------------------
// HTTP only: POST /api/factory/report, and GET /api/factory/board's drawer detail.

/** One thing the page knew when a bug was reported: "Window", "1360 × 816". */
export interface FactoryReportContext {
  label: string;
  value: string;
}

/** The images one duplicate brought when it was merged into a triage item. */
export interface FactoryMergedImages {
  /** The item the duplicate was filed as, and its title then. */
  featureId: string;
  title: string;
  /** Read as `filedImages` are, under the survivor's feature id. */
  images: string[];
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's fields to the interface above
export interface FactoryUnitDetail {
  /** A bug report's context; empty for any other item (its `filedDetail` is then the description as written). */
  filedContext: FactoryReportContext[];
  /** The item's own images, whatever its source, each read at GET /api/factory/items/:featureId/images/:image?cwd=. */
  filedImages: string[];
  /** Images of the duplicates merged into the item, whatever its source, by duplicate. */
  filedMergedImages: FactoryMergedImages[];
}

// --- end bug reports -------------------------------------------------------------------

// --- Factory run telemetry (project/factory-run-telemetry.md) -------------------------
// HTTP only (GET /api/factory/metrics, asked for by a unit's drawer), never on `/ws`, so
// no board push carries it and the Android app has no copy. Built by usage/run-metrics.ts.

/** `fresh` (no --resume), `resumed`, or `cold`: resumed, and its first call read under half its context from cache. */
export type FactorySessionMode = 'fresh' | 'resumed' | 'cold';

/** A run's tokens, split; never summed (cache traffic dwarfs the work). */
export interface FactoryRunTokens {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute and 1-hour writes together. */
  cacheWrite: number;
}

/** One agent run of a unit, from the transcript ledger. */
export interface FactoryRunMetrics {
  /** agent_runs.id. */
  runId: number;
  /** The template step it ran for (`implement`, `features`, `self-review`, …). */
  step: string | null;
  /** The feature it worked on; null for a run over a whole track. */
  featureId: string | null;
  /** The model most of its calls used; null before any call reached the ledger. */
  model: string | null;
  startedAt: string;
  endedAt: string | null;
  /** To its end, or to now while it runs. */
  durationMs: number;
  running: boolean;
  /** Model calls in its window. */
  calls: number;
  tokens: FactoryRunTokens;
  /** Estimate at API list price, as everywhere in the ledger. */
  costUsd: number;
  /** Some calls were on a model with no known price (not counted in costUsd). */
  unpriced: boolean;
  /** Its first call's input + cache tokens; null with no calls. */
  startContext: number | null;
  /** The largest call's input + cache tokens. */
  peakContext: number | null;
  /** Debug view only on the board. */
  sessionMode: FactorySessionMode;
  /** Waited for a lane slot before it started; null on runs from before this was recorded. */
  queuedMinutes: number | null;
}

/** A unit's totals over its runs. */
export interface FactoryUnitRunTotals {
  runs: number;
  costUsd: number;
  /** Spent by runs that resumed a session (cold ones included): the carried context. */
  costInResumedSessionUsd: number;
  coldCostUsd: number;
  peakContext: number | null;
  unpriced: boolean;
}

/** How much a check finding matters. A finding given without one reads as `important`. */
export type FactoryCheckSeverity = 'critical' | 'important' | 'nice';

/** One finding of a self-review or review run (factory/check-results.ts). */
export interface FactoryCheckFinding {
  severity: FactoryCheckSeverity;
  title: string;
  /** Null for an old-shape self-review finding (a bare string). */
  file: string | null;
  line: number | null;
  detail: string;
}

/** A check run's verdict as data: self-review `pass`/`changes`, the reviewer `approve`/`changes`. */
export interface FactoryCheckResult {
  id: number;
  /** The template step that ran the check (`self-review`, `review`, `track-review`). */
  step: string;
  /** The feature it checked; null for a check over a whole track. */
  featureId: string | null;
  /** agent_runs.id of the check's run, when found. */
  runId: number | null;
  verdict: 'pass' | 'approve' | 'changes';
  findings: FactoryCheckFinding[];
  /** Fix passes (fix, review-fix) the unit had finished when it ran; never reset within a run state. */
  round: number;
  /** The runner parked the unit on it: a finding came back unchanged after a fix. */
  stuck: boolean;
  createdAt: string;
}

/** Per step: runs it made, and how often it sent the work back (a check's `changes`). */
export interface FactoryStepCounts {
  step: string;
  runCount: number;
  sentBackCount: number;
}

/** GET /api/factory/metrics?cwd=&unit=: every run of one unit, oldest first. */
export interface FactoryUnitMetrics {
  unitId: string;
  runs: FactoryRunMetrics[];
  totals: FactoryUnitRunTotals;
  /** Every check result of the unit, oldest first. */
  checks: FactoryCheckResult[];
  steps: FactoryStepCounts[];
  /** Every build report of the unit (factory/build-report.ts), oldest first. */
  reports: FactoryBuildReport[];
}

/** Where a build report placed one criterion of its brief; `unanswered`: nowhere, which blocks. */
export type FactoryCriterionStatus = 'closed' | 'open-blocking' | 'unverified' | 'open-note' | 'unanswered';

/** One line of a build report section; `criterion` (`C2`) when it names one of the brief's. */
export interface FactoryReportItem {
  text: string;
  criterion: string | null;
}

/**
 * A build run's report, parsed against its brief (project/factory-context-controls.md):
 * the fixed headings' items and each criterion's status. Blocking (an Open·blocking
 * item, an unanswered criterion, a missing heading) parks the unit before its merge.
 */
export interface FactoryBuildReport {
  id: number;
  /** `implement` or `features`. */
  step: string;
  featureId: string | null;
  /** agent_runs.id of the build run, when found. */
  runId: number | null;
  createdAt: string;
  summary: string;
  closed: FactoryReportItem[];
  openBlocking: FactoryReportItem[];
  unverified: FactoryReportItem[];
  openNote: FactoryReportItem[];
  toReview: FactoryReportItem[];
  /** The brief's criteria C1..Cn in order. */
  criteria: { id: string; text: string; status: FactoryCriterionStatus }[];
  /** Fixed headings the reply left out. */
  missingHeadings: string[];
  blocking: boolean;
}

// --- end factory run telemetry --------------------------------------------------------

// --- Factory park history: the Runs tab's failed row (project/factory-park-history.md) ---

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactoryRunMetrics {
  /** It failed (the unit parked on it): the failure in a few words, from the park history. Null otherwise. */
  failure: { kind: FactoryParkKind; detail: string | null } | null;
}

// --- end factory park history: the Runs tab's failed row --------------------------------

// --- Factory manager (project/factory-manager.md, server src/server/manager/) -----------

/**
 * `watching`: on, idle, waiting for events. `acting`: on and working (its last hook said
 * busy). `paused`: on, but its factory actions are refused and nothing wakes it. `off`: no
 * manager, or parked.
 */
export type FactoryManagerState = 'watching' | 'acting' | 'paused' | 'off';

/** The manager as the sidebar and the factory header show it. */
export interface FactoryManagerInfo {
  /** Its session, when one exists (running or parked). */
  sessionId: string | null;
  state: FactoryManagerState;
  /** Its escalations the user has not answered yet. */
  escalations: number;
  /** Items it acted on that have not stopped again or finished yet ("manager on N"). */
  workingOn: number;
}

// eslint-disable-next-line no-redeclare -- declaration merging: adds this block's field to the interface above
export interface FactorySummary {
  /** The factory manager; null when this server has none set up. */
  manager: FactoryManagerInfo | null;
}

// --- end factory manager ----------------------------------------------------------------

// --- Payloads -----------------------------------------------------------------

export interface AuthSuccessPayload {
  userId: string;
  loginName: string;
  displayName: string;
}

export interface MessagePayload {
  message: string;
}

export interface SessionIdPayload {
  sessionId: string;
}

export interface SessionPayload {
  session: SessionInfo;
}

/** `session.created`; a revive answers with the same id, and with its replayed screen. */
export interface SessionCreatedPayload {
  session: SessionInfo;
  scrollback?: string;
}

export interface SessionAttachedPayload {
  session: SessionInfo;
  scrollback: string;
}

export interface SessionListPayload {
  sessions: SessionInfo[];
}

export interface SessionRenamedPayload {
  sessionId: string;
  name: string;
}

export interface SessionMovedPayload {
  sessionId: string;
  categoryId: string | null;
  sortOrder: number;
}

export interface SessionReorderedPayload {
  sessions: { id: string; sortOrder: number }[];
}

/** The requester's answer to session.stop: every id stopped, children first. */
export interface SessionStoppedPayload {
  sessionIds: string[];
}

/** The requester's answer to session.changeAccount (project/move-conversation-account.md); `resume`: revive it. */
export interface SessionAccountChangedPayload {
  sessionId: string;
  account: string;
  resume: boolean;
}

/** Every session with a running Claude, by session id → Claude's name; the full set each time. */
export interface SessionClaudeNamesPayload {
  names: Record<string, string>;
}

/** Every session whose Claude is mid-turn, by session id → since when (ISO); the full set each time. */
export interface SessionWorkingPayload {
  working: Record<string, string>;
}

/** Every running session whose account is on the wrong login, by id → why. */
export interface SessionAccountWarningsPayload {
  warnings: Record<string, string>;
}

/**
 * A Log in session's process exited: the client that opened it retries the launch it was
 * opened for. Sent to every connection, not just attached ones (unlike `terminal.exit`).
 */
export interface SessionLoginEndedPayload {
  sessionId: string;
  exitCode: number;
}

/** `error` and `session.error`. */
export interface ErrorPayload {
  message: string;
  /**
   * 'viewers': session.stop or session.changeAccount refused because another browser is
   * viewing (resend with force). 'stopped': session.changeAccount failed after stopping the
   * session, which still has its old account (revive it).
   */
  code?: string;
  /** A launch refused by the account preflight. */
  refusal?: AccountRefusal;
}

export interface TerminalDataPayload {
  sessionId: string;
  data: string;
}

export interface TerminalExitPayload {
  sessionId: string;
  exitCode: number;
}

/**
 * Another viewer resized the session's PTY. Output from now on is drawn at this size, so a
 * viewer of another size must re-attach (replaying the server's screen) before it takes the
 * size back, or its scrollback keeps text drawn for the other width.
 */
/**
 * RIS (full reset, scrollback included). A `terminal.data` starting with it is the server's
 * catch-up for a socket that fell behind (`terminal-output.ts`): the session's screen as a
 * snapshot drawn at the PTY's size, which a viewer of another size replays at that size.
 */
export const CATCH_UP_RESET = '\x1bc';

export interface TerminalResizedPayload {
  sessionId: string;
  cols: number;
  rows: number;
}

export interface CategoryCreatedPayload {
  category: CategoryInfo;
}

export interface CategoryRenamedPayload {
  categoryId: string;
  name: string;
}

export interface CategoryDeletedPayload {
  categoryId: string;
}

export interface CategoryReorderedPayload {
  categories: { id: string; sortOrder: number }[];
}

export interface CategoryToggledPayload {
  categoryId: string;
  collapsed: boolean;
}

export interface CategoryListPayload {
  categories: CategoryInfo[];
}

export interface NotificationPreferencesPayload {
  browserEnabled: boolean;
  visualEnabled: boolean;
  notifyOnInput: boolean;
  notifyOnCompleted: boolean;
}

export interface NotificationPayload {
  sessionId: string;
  type: 'needs-input' | 'completed';
  timestamp: string;
}

/**
 * The outcome of a Land a session asked for (POST /api/agent/land), sent once it has run.
 * Same `notification` message, told apart by `kind`: the session that asked is closed by
 * then, so it can't key a session notification.
 */
export interface LandNotificationPayload {
  kind: 'land';
  projectCwd: string;
  track: string;
  ok: boolean;
  /** Land's detail (with the build and restart hint), or why it failed. */
  detail: string;
  timestamp: string;
}

/**
 * A started session's prompt never reached its agent (agent/prompt-delivery.ts). A toast,
 * never a badge: an idle session badged would read as "needs input".
 */
export interface PromptMissingNotificationPayload {
  kind: 'prompt-missing';
  sessionId: string;
  name: string;
  detail: string;
  timestamp: string;
}

/** A running session's account changed login under it (account-watch.ts). */
export interface AccountChangedNotificationPayload {
  kind: 'account-changed';
  sessionId: string;
  name: string;
  detail: string;
  timestamp: string;
}

export type AnyNotificationPayload =
  | NotificationPayload
  | LandNotificationPayload
  | PromptMissingNotificationPayload
  | AccountChangedNotificationPayload;

// --- Messages -------------------------------------------------------------------

/** Every server → client message type and the payload it carries. */
export interface ServerPayloads {
  'auth.success': AuthSuccessPayload;
  'auth.failure': MessagePayload;
  'session.created': SessionCreatedPayload;
  /** A session the server started on its own (a main session's agent did): listed, never attached. */
  'session.added': SessionPayload;
  /** A row changed server-side (its shell exited): refreshed in place. */
  'session.updated': SessionPayload;
  'session.attached': SessionAttachedPayload;
  'session.detached': Record<string, never>;
  'session.terminated': SessionIdPayload;
  'session.deleted': SessionIdPayload;
  'session.renamed': SessionRenamedPayload;
  'session.moved': SessionMovedPayload;
  'session.reordered': SessionReorderedPayload;
  'session.list': SessionListPayload;
  'session.forked': SessionPayload;
  'session.kept': SessionIdPayload;
  'session.stopped': SessionStoppedPayload;
  'session.accountChanged': SessionAccountChangedPayload;
  'session.claudeNames': SessionClaudeNamesPayload;
  'session.working': SessionWorkingPayload;
  'session.accountWarnings': SessionAccountWarningsPayload;
  'session.loginEnded': SessionLoginEndedPayload;
  'session.error': ErrorPayload;
  'terminal.data': TerminalDataPayload;
  'terminal.exit': TerminalExitPayload;
  'terminal.resized': TerminalResizedPayload;
  'category.created': CategoryCreatedPayload;
  'category.renamed': CategoryRenamedPayload;
  'category.deleted': CategoryDeletedPayload;
  'category.reordered': CategoryReorderedPayload;
  'category.toggled': CategoryToggledPayload;
  'category.list': CategoryListPayload;
  'notification.preferences': NotificationPreferencesPayload;
  'notification.preferences.updated': NotificationPreferencesPayload;
  'notification': AnyNotificationPayload;
  'factory.summary': FactorySummary;
  'projects.changed': { projectCwd: string };
  'error': ErrorPayload;
  'pong': undefined;
}

/** A message as the client receives it: its `type` decides its `payload`. */
export type ServerMessage = {
  [K in keyof ServerPayloads]: { type: K; id?: string; payload: ServerPayloads[K] };
}[keyof ServerPayloads];
