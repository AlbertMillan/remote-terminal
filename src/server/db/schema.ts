import Database from 'better-sqlite3';
import { join } from 'path';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { clearStatementCache } from './queries.js';

const logger = createLogger('database');

let db: Database.Database | null = null;

export function getDatabase(): Database.Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDatabase() first.');
  }
  return db;
}

export function initDatabase(): Database.Database {
  const config = getConfig();
  const dbPath = join(config.persistence.dataDir, 'sessions.db');

  logger.info({ path: dbPath }, 'Initializing database');

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  runMigrations(db);

  return db;
}

export function closeDatabase(): void {
  if (db) {
    clearStatementCache();
    db.close();
    db = null;
    logger.info('Database closed');
  }
}

function runMigrations(database: Database.Database): void {
  // Create migrations table
  database.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const migrations: { name: string; sql: string }[] = [
    {
      name: '001_create_sessions',
      sql: `
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          shell TEXT NOT NULL,
          cwd TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_accessed_at TEXT NOT NULL,
          owner_id TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          cols INTEGER NOT NULL DEFAULT 80,
          rows INTEGER NOT NULL DEFAULT 24,
          tmux_session TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
      `,
    },
    {
      name: '002_create_scrollback',
      sql: `
        CREATE TABLE IF NOT EXISTS scrollback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_scrollback_session ON scrollback(session_id);
      `,
    },
    {
      name: '003_create_session_logs',
      sql: `
        CREATE TABLE IF NOT EXISTS session_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          details TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_session_logs_session ON session_logs(session_id);
      `,
    },
    {
      name: '004_create_categories',
      sql: `
        CREATE TABLE IF NOT EXISTS categories (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          collapsed INTEGER NOT NULL DEFAULT 0,
          owner_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_categories_owner ON categories(owner_id);
        ALTER TABLE sessions ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_sessions_category ON sessions(category_id);
      `,
    },
    {
      name: '005_create_notification_preferences',
      sql: `
        CREATE TABLE IF NOT EXISTS notification_preferences (
          user_id TEXT PRIMARY KEY,
          browser_enabled INTEGER NOT NULL DEFAULT 1,
          visual_enabled INTEGER NOT NULL DEFAULT 1,
          notify_on_input INTEGER NOT NULL DEFAULT 1,
          notify_on_completed INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `,
    },
    {
      name: '006_add_session_sort_order',
      sql: `
        ALTER TABLE sessions ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      name: '007_add_fork_columns',
      sql: `
        ALTER TABLE sessions ADD COLUMN claude_session_id TEXT;
        ALTER TABLE sessions ADD COLUMN is_fork INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE sessions ADD COLUMN fork_jsonl_path TEXT;
      `,
    },
    {
      name: '008_add_logged_at',
      sql: `
        ALTER TABLE sessions ADD COLUMN logged_at TEXT;
      `,
    },
    {
      // Pipeline jobs: one feature carried through design -> ... -> merge in an
      // isolated worktree, parking at gates for approval.
      name: '009_create_jobs',
      sql: `
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY,
          project_cwd TEXT NOT NULL,
          feature_id TEXT,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          stage TEXT,
          gate TEXT,
          park_reason TEXT,
          detail TEXT,
          worktree_path TEXT,
          branch TEXT,
          claude_session_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_cwd);
        CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);

        CREATE TABLE IF NOT EXISTS job_stages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id TEXT NOT NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          detail TEXT,
          started_at TEXT,
          finished_at TEXT,
          FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_job_stages_job ON job_stages(job_id);
      `,
    },
    {
      // Which gate the user has approved. Distinct from `gate` (the gate a job
      // is waiting AT) because the merge gate precedes its stage: without a
      // separate record, approving would clear the gate and the stage would
      // simply park again.
      name: '010_add_job_approved_gate',
      sql: `
        ALTER TABLE jobs ADD COLUMN approved_gate TEXT;
      `,
    },
    {
      // base_branch: the branch a job actually branched from, so later stages
      // compare and merge against that rather than whatever the project happens
      // to have checked out now.
      // pending_answer: the user's answer to a parked question. In memory it was
      // lost on restart, silently re-asking the same question.
      name: '011_add_job_base_branch_and_answer',
      sql: `
        ALTER TABLE jobs ADD COLUMN base_branch TEXT;
        ALTER TABLE jobs ADD COLUMN pending_answer TEXT;
      `,
    },
    {
      // What each stage's agent runs consumed, accumulated per run. Token
      // counts stay split because a single total is dominated by cache reads.
      // run_count distinguishes "this stage ran nothing" from "it ran and
      // reported zeros" — which matters for jobs that predate this migration:
      // their zeros are unknown, not free.
      name: '012_add_stage_token_usage',
      sql: `
        ALTER TABLE job_stages ADD COLUMN input_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE job_stages ADD COLUMN output_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE job_stages ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE job_stages ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE job_stages ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
        ALTER TABLE job_stages ADD COLUMN run_count INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      // When the stage's agent process actually started, as opposed to when the
      // stage was admitted (started_at). A stage waits in its project's run
      // queue first, and reporting that wait as execution is what made a job
      // behind another one look hung.
      //
      // Added rather than redefining started_at: every existing row would
      // otherwise claim it never ran, and the elapsed time a user reads on the
      // board would jump for jobs that are already finished.
      name: '013_add_stage_spawned_at',
      sql: `
        ALTER TABLE job_stages ADD COLUMN spawned_at TEXT;
      `,
    },
    {
      // A track's own branch and worktree, so everything implemented for the
      // track — by an interactive session or by jobs — can be told apart and
      // later landed or deleted as one unit. See docs/track-branches.md.
      //
      // Unique only among rows not yet landed: a landed row is kept for its
      // merge_sha (deleting the track later reverts it), and re-opening the
      // same track after a land starts a new row.
      //
      // jobs.merge_sha: the commit the merge stage created. The message alone
      // ("Merge job: <title>") is shared by any two jobs with the same title.
      name: '014_track_branches',
      sql: `
        CREATE TABLE IF NOT EXISTS track_branches (
          id TEXT PRIMARY KEY,
          project_cwd TEXT NOT NULL,
          project_key TEXT NOT NULL,
          track_name TEXT NOT NULL,
          branch TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          base_branch TEXT NOT NULL,
          created_at TEXT NOT NULL,
          landed_at TEXT,
          merge_sha TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_track_branches_active
          ON track_branches(project_key, track_name) WHERE landed_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_track_branches_project
          ON track_branches(project_key);
        ALTER TABLE jobs ADD COLUMN merge_sha TEXT;
      `,
    },
    {
      // The usage ledger: one row per API response read from Claude Code's own
      // transcripts, deduped by message id. It replaces 012's stage counters,
      // which only ever saw a run's final envelope — so a killed run recorded
      // nothing, a resumed run re-added the whole session, and Discard deleted
      // the history. See docs/token-usage-feature.md.
      //
      // agent_runs: every headless run, written BEFORE it spawns, so its
      // transcript is attributed to a job/stage/kind even if it is killed a
      // second later. A session can hold several runs (--resume keeps the id),
      // so a message belongs to the run whose [started_at, ended_at] holds it.
      //
      // None of these rows is deleted by Discard, Delete track or history
      // Delete: spend outlives the job that incurred it.
      name: '015_usage_ledger',
      sql: `
        CREATE TABLE IF NOT EXISTS usage_messages (
          message_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          job_id TEXT,
          track_id TEXT,
          model TEXT NOT NULL,
          speed TEXT,
          ts TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_usage_messages_project ON usage_messages(project_cwd, ts);
        CREATE INDEX IF NOT EXISTS idx_usage_messages_session ON usage_messages(session_id);
        CREATE INDEX IF NOT EXISTS idx_usage_messages_job ON usage_messages(job_id);

        CREATE TABLE IF NOT EXISTS usage_files (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          offset INTEGER NOT NULL,
          cwd TEXT,
          session_id TEXT NOT NULL,
          parent_session_id TEXT,
          project_cwd TEXT,
          job_id TEXT,
          track_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_usage_files_session ON usage_files(session_id);

        CREATE TABLE IF NOT EXISTS agent_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          kind TEXT NOT NULL,
          job_id TEXT,
          stage TEXT,
          started_at TEXT NOT NULL,
          ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_job ON agent_runs(job_id);

        ALTER TABLE job_stages DROP COLUMN input_tokens;
        ALTER TABLE job_stages DROP COLUMN output_tokens;
        ALTER TABLE job_stages DROP COLUMN cache_read_tokens;
        ALTER TABLE job_stages DROP COLUMN cache_creation_tokens;
        ALTER TABLE job_stages DROP COLUMN cost_usd;
        ALTER TABLE job_stages DROP COLUMN run_count;
      `,
    },
    {
      // Whether a track's plan already lives in its branch
      // (docs/track-branches.md). Rows from before plans moved default to 0:
      // the boot migration moves those once, main's lines winning, and sets
      // it. New rows are created with 1. Without it, the migration could not
      // tell an old track from a branched one whose section a session wrote on
      // main later — and moving that one with main winning reverts the
      // worktree's own edits on every restart.
      name: '016_track_plan_in_branch',
      sql: `
        ALTER TABLE track_branches ADD COLUMN plan_in_branch INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      // Sessions a main session started through the agent-sessions API
      // (docs/session-orchestration.md). spawned_by is the starting session's
      // id; it is kept after that session is deleted, and the sidebar then
      // shows the child as top-level. permission_mode is what `claude` was
      // started with, for the sidebar's chip.
      name: '017_session_spawned_by',
      sql: `
        ALTER TABLE sessions ADD COLUMN spawned_by TEXT;
        ALTER TABLE sessions ADD COLUMN permission_mode TEXT;
      `,
    },
    {
      // The MCP servers a started session was launched with, as a JSON array
      // (project/lean-started-sessions.md). NULL is the full roster — every
      // session the user opens; '[]' is none. Started sessions before this
      // column are given none, so a revive of one launches lean too.
      name: '018_session_mcp_servers',
      sql: `
        ALTER TABLE sessions ADD COLUMN mcp_servers TEXT;
        UPDATE sessions SET mcp_servers = '[]' WHERE spawned_by IS NOT NULL;
      `,
    },
    {
      // The Claude login every session runs under (docs/accounts.md). Every
      // row from before accounts becomes 'personal' (the DEFAULT backfills
      // them); new rows always write their account explicitly.
      name: '019_session_account',
      sql: `
        ALTER TABLE sessions ADD COLUMN account TEXT NOT NULL DEFAULT 'personal';
      `,
    },
    {
      // The login that ran each message (docs/token-usage-feature.md). Not the
      // folder its transcript lives in: transcripts moved into an account's
      // folder ran under the default folder's login. NULL is unattributed.
      // Older rows, and rows stored while their login was unknown, are backfilled
      // by every ledger pass (backfillMessageAccounts): it needs the accounts config
      // and each login's creation time, neither available to SQL.
      name: '020_usage_message_account',
      sql: `
        ALTER TABLE usage_messages ADD COLUMN account TEXT;
        CREATE INDEX IF NOT EXISTS idx_usage_messages_account ON usage_messages(account, ts);
      `,
    },
    {
      // What a started session may write (project/builder-critic-pairs.md):
      // NULL is write, 'read' a read-only peer beside its track's builder.
      // Every launch of its `claude` (start, revive, Resume) re-applies it.
      name: '021_session_access',
      sql: `
        ALTER TABLE sessions ADD COLUMN access TEXT;
      `,
    },
    {
      // Android app installs to push to (docs/android-app.md): the app's random install
      // id and its current FCM token. A token FCM reports unregistered is deleted.
      name: '022_push_devices',
      sql: `
        CREATE TABLE IF NOT EXISTS push_devices (
          device_id TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          name TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `,
    },
    {
      // The code factory's execution state (project/code-factory.md). An item
      // is a PROJECT.md feature, keyed by its existing id: PROJECT.md stays the
      // source of truth for what the feature is, these rows hold only what the
      // factory needs to run it (step, claim, lease). claim_kind is 'run' (a
      // headless agent, kept alive by heartbeat) or 'session' (a terminal,
      // whose liveness is the open terminal: no lease, never reclaimed).
      //
      // factory_deps: from_feature waits on to_feature. Dependencies live here
      // only, never in PROJECT.md; inferred ones are intake's scheduling hints
      // and are dropped once their blocker is done.
      name: '023_factory_items',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_items (
          project_key TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          feature_id TEXT NOT NULL,
          track_name TEXT NOT NULL,
          workflow TEXT NOT NULL,
          step TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          priority INTEGER NOT NULL DEFAULT 2,
          model_tier TEXT,
          claim_owner TEXT,
          claim_kind TEXT,
          lease_expires_at TEXT,
          heartbeat_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_key, feature_id)
        );
        CREATE INDEX IF NOT EXISTS idx_factory_items_status ON factory_items(project_key, status);
        CREATE INDEX IF NOT EXISTS idx_factory_items_lease ON factory_items(lease_expires_at)
          WHERE claim_owner IS NOT NULL;

        CREATE TABLE IF NOT EXISTS factory_deps (
          project_key TEXT NOT NULL,
          from_feature TEXT NOT NULL,
          to_feature TEXT NOT NULL,
          type TEXT NOT NULL,
          inferred INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_key, from_feature, to_feature, type),
          FOREIGN KEY (project_key, from_feature)
            REFERENCES factory_items(project_key, feature_id) ON DELETE CASCADE,
          FOREIGN KEY (project_key, to_feature)
            REFERENCES factory_items(project_key, feature_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_factory_deps_to ON factory_deps(project_key, to_feature);
      `,
    },
    {
      // The factory engine's progress per unit of work (factory/run-state.ts): a
      // loose item (unit_id = its feature id) or a whole track run as one agent
      // (unit_id = 'track:' + name). What a reclaimed or restarted run resumes
      // from: its worktree, the Claude session it continues, the step outcomes
      // and loop counts (progress, JSON), and the last commit. handed_off_at is
      // set once the unit is in the merge sink, so dispatch leaves it alone.
      name: '024_factory_runs',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_runs (
          project_key TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          unit_id TEXT NOT NULL,
          worktree_path TEXT,
          branch TEXT,
          base_branch TEXT,
          session_id TEXT,
          last_commit TEXT,
          progress TEXT NOT NULL DEFAULT '{}',
          park_reason TEXT,
          handed_off_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_key, unit_id)
        );
      `,
    },
    {
      // The factory's merge queue (src/server/factory/merge-queue.ts): one row
      // per entry, processed one at a time per project. merge_sha is the
      // merge commit, kept so Delete track can revert exactly it; a parked
      // entry keeps both sides of its conflict in conflict_json.
      name: '025_factory_merges',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_merges (
          id TEXT PRIMARY KEY,
          project_key TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          kind TEXT NOT NULL,
          branch TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          base_branch TEXT NOT NULL,
          feature_ids TEXT NOT NULL DEFAULT '[]',
          track_name TEXT,
          status TEXT NOT NULL DEFAULT 'queued',
          detail TEXT,
          merge_sha TEXT,
          conflict_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_merges_project ON factory_merges(project_key, status);
      `,
    },
    {
      // A track's (or item's) override of Settings → Factory's review
      // granularity: 'track' or 'feature', NULL for the server setting
      // (factory/review-settings.ts). Set when the work is sent, by the session
      // that planned it.
      name: '026_factory_review_granularity',
      sql: `ALTER TABLE factory_items ADD COLUMN review_granularity TEXT;`,
    },
    {
      // Loose work's intake and shaping (factory/intake-store.ts): what intake
      // read for a feature (its requirements, "mockup first", where it came
      // from) and what shaping made of it (the spec file, the files it expects
      // to touch for the overlap check, its assumptions, the tier), plus a
      // blocking question, its answer and the session that asked, which the
      // answer resumes. One row per factory item; it goes with the item.
      name: '027_factory_intake',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_intake (
          project_key TEXT NOT NULL,
          feature_id TEXT NOT NULL,
          source TEXT NOT NULL,
          requirements TEXT NOT NULL DEFAULT '[]',
          mockup_first INTEGER NOT NULL DEFAULT 0,
          detail TEXT,
          spec_path TEXT,
          files TEXT,
          assumptions TEXT NOT NULL DEFAULT '[]',
          question TEXT,
          answer TEXT,
          shape_session_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (project_key, feature_id),
          FOREIGN KEY (project_key, feature_id)
            REFERENCES factory_items(project_key, feature_id) ON DELETE CASCADE
        );
      `,
    },
    {
      // A terminal session's hold on a factory unit (factory/session-claims.ts):
      // one row per claim, from Take over (or a spawned session's start on the
      // track) to Return or Done. It is the RECORD of the session's work on the
      // unit (docs/change-provenance.md): the worktree, the commits it spans
      // (base_commit..end_commit) and the Claude transcripts the session ran,
      // so attribution reads it instead of guessing. Kept after the claim ends.
      name: '028_factory_session_claims',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_session_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_key TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          unit_id TEXT NOT NULL,
          track_name TEXT NOT NULL,
          feature_ids TEXT NOT NULL DEFAULT '[]',
          session_id TEXT NOT NULL,
          transcript_ids TEXT NOT NULL DEFAULT '[]',
          worktree_path TEXT,
          base_commit TEXT,
          end_commit TEXT,
          claimed_at TEXT NOT NULL,
          released_at TEXT,
          ended_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_factory_session_claims_project ON factory_session_claims(project_key, unit_id);
        CREATE INDEX IF NOT EXISTS idx_factory_session_claims_session ON factory_session_claims(session_id);
      `,
    },
    {
      // Images attached to Add work (factory/attachments.ts): a JSON array of
      // absolute paths under <dataDir>/factory/attachments, the same on every
      // feature one request filed. Shaping lists them in the spec.
      name: '029_factory_intake_attachments',
      sql: `ALTER TABLE factory_intake ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';`,
    },
    {
      // Track lanes (project/factory-track-lanes.md): the lane a track item runs in,
      // one agent per lane in its own worktree. NULL: the track runs whole, or the
      // item is loose.
      name: '030_factory_item_lane',
      sql: `ALTER TABLE factory_items ADD COLUMN lane INTEGER;`,
    },
    // --- Factory run telemetry (project/factory-run-telemetry.md) ---------------
    {
      // The feature a factory run works on (a track's per-feature build, every
      // run of a loose item); NULL for a run over the whole unit (a track's fix,
      // summary or review) and for every other kind of run.
      name: '031_telemetry_run_feature',
      sql: `ALTER TABLE agent_runs ADD COLUMN feature_id TEXT;`,
    },
    {
      // When a run asked for its seat (factory steps) or lane slot (everything
      // else): started_at is admission, so the gap is queue wait. And whether it resumed a session (1) or started fresh
      // (0). NULL on rows from before: the metrics infer a resume from an
      // earlier run in the same session.
      name: '032_telemetry_run_queue_resume',
      sql: `
        ALTER TABLE agent_runs ADD COLUMN queued_at TEXT;
        ALTER TABLE agent_runs ADD COLUMN resumed INTEGER;
      `,
    },
    {
      // Every self-review and review verdict as data (factory/check-results.ts):
      // findings JSON [{severity, title, file, line, detail}], the check's
      // agent run, round = fix passes finished before it (progress.fixRounds; equal: no fix
      // ran between two checks), and stuck = the runner parked on it (the same
      // finding came back after a fix). Never deleted, like the ledger; reads scope to a
      // run state by created_at.
      name: '033_telemetry_check_results',
      sql: `
        CREATE TABLE IF NOT EXISTS factory_check_results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_key TEXT NOT NULL,
          project_cwd TEXT NOT NULL,
          unit_id TEXT NOT NULL,
          step TEXT NOT NULL,
          feature_id TEXT,
          run_id INTEGER,
          verdict TEXT NOT NULL,
          findings TEXT NOT NULL DEFAULT '[]',
          round INTEGER NOT NULL DEFAULT 0,
          stuck INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_factory_check_results_unit ON factory_check_results(project_key, unit_id, id);
      `,
    },
    // --- end factory run telemetry ---------------------------------------------
  ];

  // --- Review follow-ups (project/review-follow-ups.md) ---------------------
  // Appended after the array rather than inside it: other tracks add their
  // migrations at the array's end, and two branches inserting at the same spot
  // conflict on every merge. Order still holds: these run after every entry above.
  migrations.push(
    {
      // Where a filed item came from (factory/intake-store.ts IntakeOrigin): the
      // Claude session of the run that reported it (agent_runs.session_id), the
      // unit and step it ran, or the terminal session that filed it; and, for a
      // review finding, its severity and the file and line it names. source_from:
      // the features it was found on as filed (JSON), kept even where no factory
      // item holds a `discovered-from` edge (a track built by hand). Old rows: null / [].
      name: '034_followups_intake_source',
      sql: `
        ALTER TABLE factory_intake ADD COLUMN source_from TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE factory_intake ADD COLUMN source_run_id TEXT;
        ALTER TABLE factory_intake ADD COLUMN source_unit_id TEXT;
        ALTER TABLE factory_intake ADD COLUMN source_stage TEXT;
        ALTER TABLE factory_intake ADD COLUMN source_session_id TEXT;
        ALTER TABLE factory_intake ADD COLUMN severity TEXT;
        ALTER TABLE factory_intake ADD COLUMN file TEXT;
        ALTER TABLE factory_intake ADD COLUMN line INTEGER;
      `,
    },
    {
      // Likely duplicates (factory/duplicates.ts): items reporting the same
      // problem share a dup_group (the feature id of the group's first item).
      // merged_sources: a JSON list of the reporters of duplicates merged into
      // this item (triage.ts mergeDuplicates), so who reported it survives.
      name: '035_followups_intake_dup_group',
      sql: `
        ALTER TABLE factory_intake ADD COLUMN dup_group TEXT;
        ALTER TABLE factory_intake ADD COLUMN merged_sources TEXT NOT NULL DEFAULT '[]';
      `,
    },
    {
      // Backlog keeps the record (triage.ts): a backlogged triage item stays
      // a (cancelled) factory item whose intake row says 'backlog', so the
      // board can list it and send it on later. NULL: not backlogged.
      name: '036_followups_intake_backlog',
      sql: `
        ALTER TABLE factory_intake ADD COLUMN status TEXT;
        ALTER TABLE factory_intake ADD COLUMN status_at TEXT;
      `,
    },
  );
  // --- end review follow-ups -------------------------------------------------

  // --- Factory context controls (project/factory-context-controls.md) --------
  migrations.push({
    // A build run's report parsed against its brief (factory/build-report.ts):
    // report = the parsed JSON (sections, criteria statuses, missing headings),
    // blocking = it stops the merge. One row per implement/features run, never
    // deleted; reads scope to a run state by created_at, as check results do.
    name: '045_context_build_reports',
    sql: `
      CREATE TABLE IF NOT EXISTS factory_build_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        project_cwd TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        step TEXT NOT NULL,
        feature_id TEXT,
        run_id INTEGER,
        report TEXT NOT NULL,
        blocking INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_factory_build_reports_unit ON factory_build_reports(project_key, unit_id, id);
    `,
  });
  // --- end factory context controls ------------------------------------------

  // --- Triage resolve (project/triage-resolve.md) ----------------------------
  migrations.push({
    // A triage item resolved as already done outside the factory (triage.ts):
    // the required note saying how ("fixed in 61d487e") and when. NULL: not resolved.
    name: '046_triage_resolve',
    sql: `
      ALTER TABLE factory_intake ADD COLUMN resolution_note TEXT;
      ALTER TABLE factory_intake ADD COLUMN resolved_at TEXT;
    `,
  });
  // --- end triage resolve ----------------------------------------------------

  // --- Small-item fast path (factory/small-item.ts) ----------------------------
  migrations.push({
    // An item's effective size, `small` or `normal` (intake's guess, or the sender's
    // --small/--full override). NULL, as every older row has: normal.
    name: '047_factory_intake_size',
    sql: `ALTER TABLE factory_intake ADD COLUMN size TEXT;`,
  });
  // --- end small-item fast path ------------------------------------------------

  // --- Factory verify retries (project/factory-verify-retries.md) -----------------
  migrations.push({
    // One row per verify command the merge queue ran (factory/verify-runs.ts): how
    // long it took and how it ended, so the next timeout is sized from the last
    // pass and the expected test count is known. `rerun` 1 is the re-run of failed
    // test files outside the diff; a passing one names its files in `files_json`
    // (the drawer's "Flaky · 7 days"). Never deleted: it is the history.
    name: '048_factory_verify_runs',
    sql: `
      CREATE TABLE IF NOT EXISTS factory_verify_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        merge_id TEXT NOT NULL,
        command TEXT NOT NULL,
        rerun INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        passed INTEGER,
        failed INTEGER,
        files_json TEXT NOT NULL DEFAULT '[]',
        duration_ms INTEGER NOT NULL,
        started_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_factory_verify_runs_command ON factory_verify_runs(project_key, command, rerun, status, id);
    `,
  });
  // --- end factory verify retries -------------------------------------------------

  // --- Factory park history and pause (project/factory-park-history.md) -------
  migrations.push({
    // factory_parks: one row per park of a unit (factory/parks.ts), never cleared:
    // its typed kind, the step, the reason, short failure words, when it began and
    // when it ended (released, resumed, cancelled). `factory_runs.park_reason` stays
    // the current park's text. factory_flags: factory-wide switches that survive a
    // restart (the board's Pause, factory/pause.ts).
    name: '049_factory_park_history',
    sql: `
      CREATE TABLE IF NOT EXISTS factory_parks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        project_cwd TEXT NOT NULL,
        unit_id TEXT NOT NULL,
        step TEXT,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT,
        run_id INTEGER,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        ended_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_factory_parks_unit ON factory_parks(project_key, unit_id, id);
      CREATE TABLE IF NOT EXISTS factory_flags (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  });
  // --- end factory park history and pause ---------------------------------------

  // --- Factory stuck and hold (project/factory-stuck-and-hold.md) ---------------
  migrations.push({
    // Filed with Add work's Hold: the item waits in triage until released. Only ever 1
    // on a `triage` item (store.ts clears it with the status), which no dispatch claims.
    name: '050_factory_held',
    sql: `ALTER TABLE factory_items ADD COLUMN held INTEGER NOT NULL DEFAULT 0;`,
  });
  // --- end factory stuck and hold -------------------------------------------------

  // --- Factory agent commands (project/factory-agent-commands.md) ----------------
  migrations.push({
    // Who ended a park and why: `actor` is a session id or 'board', `note` what they
    // wrote (a release note, the changes asked for, an answer). Written by release,
    // approve, changes, retry and answer; rows from before have neither (unknown).
    name: '051_factory_park_actor',
    sql: `
      ALTER TABLE factory_parks ADD COLUMN actor TEXT;
      ALTER TABLE factory_parks ADD COLUMN note TEXT;
    `,
  });
  // --- end factory agent commands -------------------------------------------------

  // --- Factory manager (project/factory-manager.md, docs/factory-manager.md) -----
  migrations.push({
    // `role` is 'manager' for the factory manager's session, NULL for every other.
    // At most one manager row: the server revives it at every boot and pins it.
    name: '052_session_role',
    sql: `
      ALTER TABLE sessions ADD COLUMN role TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_manager ON sessions(role) WHERE role = 'manager';
    `,
  });
  migrations.push({
    // What happened in the factory that the manager should look at (manager/events.ts):
    // written whether it is on or not, so they queue while it is off. `handled_at` is set
    // only by the manager (`factory events --handled`). Never deleted.
    name: '053_manager_events',
    sql: `
      CREATE TABLE IF NOT EXISTS manager_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_key TEXT NOT NULL,
        project_cwd TEXT NOT NULL,
        unit_id TEXT,
        feature_ids TEXT NOT NULL DEFAULT '[]',
        kind TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL,
        handled_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_manager_events_open ON manager_events(handled_at, id);
    `,
  });
  migrations.push({
    // Every action on factory work and who took it (manager/decisions.ts): the manager's
    // with its reason, the user's from the board, other sessions'. `kind` is `decided`, or
    // `asked` for an escalation to the user. Never deleted.
    name: '054_factory_decisions',
    sql: `
      CREATE TABLE IF NOT EXISTS factory_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        project_key TEXT NOT NULL,
        project_cwd TEXT NOT NULL,
        unit_id TEXT,
        feature_ids TEXT NOT NULL DEFAULT '[]',
        action TEXT NOT NULL,
        reason TEXT,
        note TEXT,
        kind TEXT NOT NULL DEFAULT 'decided',
        actor TEXT NOT NULL,
        session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_factory_decisions_unit ON factory_decisions(project_key, unit_id, id);
      CREATE INDEX IF NOT EXISTS idx_factory_decisions_actor ON factory_decisions(actor, id);
    `,
  });
  // An escalation (an `asked` decision) stays open until the user acts on its unit.
  migrations.push({
    name: '055_decision_answers',
    sql: `
      ALTER TABLE factory_decisions ADD COLUMN answered_at TEXT;
      ALTER TABLE factory_decisions ADD COLUMN answer TEXT;
    `,
  });
  // A discarded merge-queue entry keeps its row (status 'discarded') with who, why and when
  // (factory/merge-queue-store.ts discardMerge).
  migrations.push({
    name: '056_factory_merges_discarded',
    sql: `
      ALTER TABLE factory_merges ADD COLUMN discarded_by TEXT;
      ALTER TABLE factory_merges ADD COLUMN discarded_reason TEXT;
      ALTER TABLE factory_merges ADD COLUMN discarded_at TEXT;
    `,
  });
  // --- end factory manager ----------------------------------------------------------

  // Say It Right (say/words.ts): per project, what became of each vague word and the term last
  // chosen for it; and the one underline each session may show.
  migrations.push({
    name: '057_say_words',
    sql: `
      CREATE TABLE say_words (
        project_cwd TEXT NOT NULL,
        word TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        ignored INTEGER NOT NULL DEFAULT 0,
        last_term TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (project_cwd, word)
      );
      CREATE TABLE say_underlines (
        session_id TEXT PRIMARY KEY,
        word TEXT NOT NULL,
        shown_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `,
  });
  // Which session owns a short-path scratchpad (`claude\s\<number>`), read from its transcript
  // (usage/ledger.ts). Transcripts since 2026-11-01, before that form existed, are read once
  // more from the start to find the owners already passed; message ids keep the usage
  // from counting twice.
  migrations.push({
    name: '058_usage_scratchpads',
    sql: `
      CREATE TABLE usage_scratchpads (
        scratch_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        PRIMARY KEY (scratch_id, session_id)
      );
      UPDATE usage_files SET offset = 0
        WHERE project_cwd IS NOT NULL AND parent_session_id IS NULL
          AND mtime_ms >= CAST(strftime('%s', '2026-11-01') AS INTEGER) * 1000;
    `,
  });

  // Codex sessions (docs/codex-sessions.md). The Codex id has its own column: everything that
  // reads claude_session_id looks for Claude's files under it.
  migrations.push({
    name: '058_session_agent_kind',
    sql: `
      ALTER TABLE sessions ADD COLUMN agent_kind TEXT NOT NULL DEFAULT 'claude';
      ALTER TABLE sessions ADD COLUMN codex_session_id TEXT;
    `,
  });
  // Messages between a Codex session and any other (messages/store.ts). `text` is null for one
  // that went to Codex, which keeps it itself.
  migrations.push({
    name: '059_session_messages',
    sql: `
      CREATE TABLE session_messages (
        id TEXT PRIMARY KEY,
        from_session TEXT NOT NULL,
        from_name TEXT NOT NULL,
        from_agent TEXT NOT NULL,
        to_session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        to_name TEXT NOT NULL,
        text TEXT,
        state TEXT NOT NULL,
        announced_at TEXT,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX idx_session_messages_to ON session_messages(to_session, state);
      CREATE INDEX idx_session_messages_from ON session_messages(from_session, created_at);
      CREATE INDEX idx_session_messages_waiting ON session_messages(to_session, created_at) WHERE state = 'waiting';
    `,
  });

  // When a started Codex session's agent got its opening prompt, from its hook (codex/routes.ts).
  migrations.push({
    name: '060_session_prompt_received',
    sql: 'ALTER TABLE sessions ADD COLUMN prompt_received_at TEXT;',
  });

  // Opted in to Carmille's alerts (alerts/wire.ts). Off for every row, a fork's included.
  migrations.push({
    name: '061_session_alerts',
    sql: 'ALTER TABLE sessions ADD COLUMN alerts INTEGER NOT NULL DEFAULT 0;',
  });

  const appliedMigrations = database
    .prepare('SELECT name FROM migrations')
    .all()
    .map((row) => (row as { name: string }).name);

  for (const migration of migrations) {
    if (!appliedMigrations.includes(migration.name)) {
      logger.info({ migration: migration.name }, 'Running migration');
      // One transaction per migration, its record included. A multi-statement
      // migration that failed half-way would otherwise stay unrecorded with
      // half its statements applied, and the next boot would re-run the rest
      // against a schema it no longer matches (e.g. DROP COLUMN on a column
      // already gone) and refuse to start.
      database.transaction(() => {
        database.exec(migration.sql);
        database.prepare('INSERT INTO migrations (name) VALUES (?)').run(migration.name);
      })();
    }
  }
}
