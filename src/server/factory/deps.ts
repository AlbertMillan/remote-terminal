import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getConfig } from '../config.js';
import { factoryColdResumeMs, factoryStepTimeoutMs } from './limits.js';
import { factoryRunSettings } from './run-settings.js';
import { getDatabase } from '../db/schema.js';
import { createLogger } from '../utils/logger.js';
import { currentBranch, git, gitStatusEntries, isGitRepo, requireStatus, runGit } from '../utils/git.js';
import { pathKey } from '../utils/paths.js';
import { onFinished } from '../utils/child-exit.js';
import { killTree, runClaude } from '../agent/claude-run.js';
import { projectAccount } from '../accounts.js';
import { getSnapshot, type PlanUsageSnapshot } from '../usage/plan-limits.js';
import {
  branchExists,
  commitAll,
  createWorktree,
  fastForwardToBase,
  removeWorktree,
  worktreePathFor,
  type TeardownResult,
} from '../worktrees/worktree.js';
import { getRunState } from './run-state.js';
import { loadRegistry, type RegistryProject } from '../projects/registry.js';
import { readProjectPlan, worktreeProject } from '../projects/project-plan.js';
import { mutateProjectDoc, readProjectDoc } from '../projects/project-store.js';
import { featuresOf, findFeature, updateFeature } from '../projects/project-doc-format.js';
import { withProjectLock } from '../projects/project-lock.js';
import { LOCKFILES, installDependencies, markInstallStale, needsInstall } from '../projects/project-deps.js';
import { getActiveTrackBranch } from '../projects/track-store.js';
import { reattachIfMissing } from '../projects/track-branches.js';
import { getMergeSink, type MergeSink } from './merge-sink.js';
import { hasLaneBranchShape, isLaneBranchOf, laneBranchName, laneFolderName, laneKeyFeature } from './lanes.js';
import { getIntake, type IntakeOrigin } from './intake-store.js';
import { fileDiscovered, type DiscoveredWork } from './triage.js';
import { tickPlanLines, untickPlanLines, type TickedLine } from './plan-lines.js';

const logger = createLogger('factory');

/**
 * Everything the engine touches outside its own tables, behind one interface so
 * the runner and dispatcher are tested with fakes (no git, no claude, no plan).
 * `defaultEngineDeps()` wires the real modules.
 */

export interface UnitFeature {
  id: string;
  title: string;
  /** Spec path relative to the project (`project/x.md`), when the line links one. */
  spec: string | null;
}

/** Where a unit's work happens. */
export interface UnitWorktree {
  path: string;
  branch: string;
  baseBranch: string;
}

export interface UnitRef {
  projectCwd: string;
  unitId: string;
  trackName: string;
  isTrack: boolean;
  /** The track lane this unit is (project/factory-track-lanes.md); null or absent for a whole track or a loose item. */
  lane?: number | null;
  /** The unit's features in PROJECT.md order (a loose item has one). */
  featureIds: string[];
}

export type FactoryEvent =
  | { kind: 'parked'; projectCwd: string; unitId: string; reason: string }
  | { kind: 'runaway'; projectCwd: string; unitId: string; tokens: number }
  | { kind: 'handed-off'; projectCwd: string; unitId: string }
  /** Shaping closed the unit's items with no change needed (runner.ts resolve); `reason` is its note. */
  | { kind: 'resolved'; projectCwd: string; unitId: string; reason: string };

export interface EngineDeps {
  runClaude: typeof runClaude;
  /**
   * The unit's worktree: created for a loose item and for a lane (from the track
   * branch), the track's own for a whole track. Throws when there is none.
   */
  prepareWorktree(unit: UnitRef, title: string, signal: AbortSignal): Promise<UnitWorktree>;
  /** Paths git reports changed or untracked in the folder (ignored files excluded). */
  dirtyFiles(worktreePath: string): Promise<string[]>;
  commit(worktreePath: string, message: string): Promise<boolean>;
  headCommit(worktreePath: string): Promise<string | null>;
  /** Titles and specs of these features, from the plan (a track's worktree copy included), in plan order. */
  features(projectCwd: string, featureIds: string[]): UnitFeature[];
  /** The `verify:` commands of the PROJECT.md in this folder. */
  verifyCommands(worktreePath: string): string[];
  /** `code`: the exit code when the command exited (null killed, absent when unknown). */
  runCommand(cwd: string, command: string, opts: { timeoutMs: number; signal: AbortSignal }): Promise<{ ok: boolean; output: string; code?: number | null }>;
  /**
   * Tick a feature done in the track worktree's PROJECT.md (the commit is the
   * caller's). Throws ProjectBusyError, never waits, when the project lock is held.
   */
  tickFeature(projectCwd: string, worktreePath: string, featureId: string): Promise<void>;
  /** Tokens the unit's runs have spent so far, from the usage ledger (see unitTokens). */
  tokensUsed(jobId: string): number;
  /** The newest session one of these steps ran in, recorded before its spawn; `since` (ISO) leaves out older runs. */
  lastSessionOf(jobId: string, steps: string[], since?: string): string | null;
  writeSummary(projectCwd: string, unitId: string, markdown: string): string;
  /**
   * `git diff --stat <base>...HEAD` in the worktree, for a fresh session's handoff
   * (handoff.ts). Optional: without it the handoff says nothing changed.
   */
  diffStat?(worktreePath: string, base: string): Promise<string>;
  /**
   * A file of the unit's own under `<dataDir>/prompts/<unit>/` (handoffs, the notes
   * each feature leaves): never the worktree, which `commitAll` commits whole.
   * Optional: without them no notes are kept.
   */
  readUnitFile?(projectCwd: string, unitId: string, name: string): string | null;
  writeUnitFile?(projectCwd: string, unitId: string, name: string, content: string): string;
  /**
   * When the newest run of this session (in this unit) ended, in ms, or null when
   * none is recorded: the cold-resume check (runner.ts). A run that never recorded
   * its end counts from its start. Optional: without it every resume is warm.
   */
  lastRunEndedAt?(jobId: string, sessionId: string): number | null;
  /**
   * The cold-resume threshold in force, in ms (0 = never), read on every resume.
   * Optional: without it the runner uses the limits it was launched with.
   */
  coldResumeMs?(): number;
  /**
   * How many times a work run killed at the step timeout is continued at once
   * (run-settings.ts), read per kill. Optional: without it a kill parks the unit.
   */
  timeoutContinuations?(): number;
  planUsage(projectCwd: string): PlanUsageSnapshot | null;
  mergeSink(): MergeSink;
  /**
   * File work a step found outside its scope as triage items found on
   * `fromFeature` (triage.ts). Never throws. Optional: without it, discovered
   * work is dropped (the engine's tests run without a plan to write to).
   */
  fileDiscovered?(projectCwd: string, fromFeature: string, work: DiscoveredWork[], origin?: Partial<IntakeOrigin>): Promise<string[]>;
  /**
   * Tick these features' PROJECT.md lines wherever the plan holds them (plan-lines.ts
   * tickPlanLines; a missing line is no error). Throws ProjectBusyError, never waits.
   * Optional: without it a resolved item's line is left as it is (the engine's tests).
   */
  tickPlanLines?(projectCwd: string, featureIds: string[], message: string): Promise<TickedLine[]>;
  /**
   * Take back the ticks `tickPlanLines` returned (each line gets its earlier status),
   * when the close that followed them was refused (a cancel landed during the tick).
   * Throws ProjectBusyError, never waits.
   */
  untickPlanLines?(projectCwd: string, ticked: TickedLine[], message: string): Promise<string[]>;
  /**
   * Remove a loose item's `factory-<id>` worktree and branch (removeWorktree), once
   * the item closed without a merge (a shaping resolution). Optional: without it the
   * folder stays.
   */
  removeWorktree?(projectCwd: string, featureId: string, opts: { path: string; branch: string | null }): Promise<TeardownResult>;
  notify(event: FactoryEvent): void;
  stepTimeoutMs(): number;
  now(): number;
}

export const projectHash = (projectCwd: string) => createHash('sha1').update(pathKey(projectCwd)).digest('hex').slice(0, 8);

/**
 * The id a unit's runs are tagged with in `agent_runs.job_id`, which is what
 * the usage ledger groups spend by. Project-qualified: feature ids are only
 * unique within a project.
 */
export function unitJobId(projectCwd: string, unitId: string): string {
  return `factory:${projectHash(projectCwd)}:${unitId}`;
}

const fileSafe = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, '-');

/**
 * A unit's own folder for the files the factory hands its sessions (handoff.ts):
 * `<dataDir>/prompts/<unit>/`, beside the started sessions' prompt folders and,
 * like them, never inside a worktree.
 */
export function unitPromptDir(projectCwd: string, unitId: string): string {
  return join(getConfig().persistence.dataDir, 'prompts', `factory-${projectHash(projectCwd)}-${fileSafe(unitId)}`);
}

export function registryProject(projectCwd: string): RegistryProject {
  try {
    const key = pathKey(projectCwd);
    const found = loadRegistry().projects.find((p) => pathKey(p.cwd) === key);
    if (found) return found;
  } catch {
    // No registry yet: the project is addressed by its folder alone.
  }
  return { cwd: projectCwd };
}

const slug = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'feature';

/**
 * Which of `branches` an earlier claim of a loose item left behind: the saved one
 * while it exists, else the only one named for the item (the title, and so the slug,
 * may have changed). A lane's branch ends in a feature id too, and is never an
 * item's. An item titled "Lane 2 fix" has a branch named like one, so such a branch
 * is the item's only when it is the saved one (a loose item's run state is keyed by
 * its feature id, so it never holds a lane's branch, whatever the name), or `named`
 * (what the current title gives) while that is not what a lane of `trackName` is
 * called. Several are never guessed between: the name reported is later merged and
 * deleted with `branch -D`.
 */
export function chooseItemBranch(
  branches: string[],
  featureId: string,
  saved: string | null,
  trackName: string,
  named: string
): string | null {
  const own = branches.filter(
    (b) =>
      b.startsWith('factory/') &&
      b.endsWith(`-${featureId}`) &&
      (!hasLaneBranchShape(b) || b === saved || (b === named && !isLaneBranchOf(b, trackName, featureId)))
  );
  if (saved && own.includes(saved)) return saved;
  if (own.length > 1) {
    throw new Error(`Several branches could be this item's (${own.join(', ')}); delete or rename all but the one to continue on and retry`);
  }
  return own[0] ?? null;
}

async function survivingItemBranch(
  projectCwd: string,
  featureId: string,
  saved: string | null,
  trackName: string,
  named: string
): Promise<string | null> {
  const listed = await runGit(projectCwd, ['for-each-ref', '--format=%(refname)', 'refs/heads/factory/']);
  if (!listed.ok) {
    // A project with no repository yet has no branches: createWorktree makes it.
    if (!(await isGitRepo(projectCwd))) return null;
    throw new Error(`The branches of ${projectCwd} could not be read: ${listed.stderr}`);
  }
  const branches = listed.stdout.split('\n').map((ref) => ref.trim().slice('refs/heads/'.length));
  return chooseItemBranch(branches, featureId, saved, trackName, named);
}

const OUTPUT_TAIL = 4000;

function runCommand(
  cwd: string,
  command: string,
  opts: { timeoutMs: number; signal: AbortSignal }
): Promise<{ ok: boolean; output: string; code?: number | null }> {
  return new Promise((resolve) => {
    if (opts.signal.aborted) return resolve({ ok: false, output: 'aborted' });
    // The exit code, for the runner to tell a logoff's kill from a failing check.
    let code: number | null | undefined;
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const keep = (d: unknown) => {
      output = (output + String(d)).slice(-OUTPUT_TAIL);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    let settled = false;
    const finish = (ok: boolean, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      resolve({ ok, output: (output + extra).slice(-OUTPUT_TAIL), ...(code !== undefined ? { code } : {}) });
    };
    const onAbort = () => {
      void killTree(child);
      finish(false, '\n[aborted]');
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });
    // 0 is Settings → Factory's "no time limit": a 0 ms timer would kill the
    // command the moment it spawned and fail every verify step.
    const timer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            void killTree(child);
            finish(false, `\n[timed out after ${Math.round(opts.timeoutMs / 1000)}s]`);
          }, opts.timeoutMs)
        : undefined;
    child.on('error', (err) => finish(false, `\n${err.message}`));
    // On exit, not on the output closing: a process the command leaves behind (a
    // Gradle daemon) can hold the output until this step's timeout.
    onFinished(child, (exit) => {
      code = exit;
      finish(exit === 0);
    });
  });
}

/**
 * What the runaway guard counts: input, output and cache writes. Cache READS
 * are left out on purpose: a resumed session re-reads its whole context on
 * every turn, so they grow with the conversation's length rather than with
 * the work, and would trip the guard on almost any track.
 */
export function unitTokens(jobId: string): number {
  try {
    const row = getDatabase()
      .prepare(
        `SELECT COALESCE(SUM(input_tokens + output_tokens + cache_write_5m_tokens + cache_write_1h_tokens), 0)
                AS tokens
           FROM usage_messages WHERE job_id = ?`
      )
      .get(jobId) as { tokens: number };
    return row.tokens;
  } catch (error) {
    logger.warn({ error, jobId }, 'factory: could not read the ledger');
    return 0;
  }
}

export function defaultEngineDeps(): EngineDeps {
  return {
    runClaude,

    async prepareWorktree(unit, title, signal) {
      let worktree: UnitWorktree;
      if (unit.isTrack && unit.lane != null) {
        // A lane works in its own worktree branched from the track branch, and merges
        // back into it through the merge queue: no agent writes in the track worktree
        // while lanes run (project/factory-track-lanes.md).
        const track = getActiveTrackBranch(unit.projectCwd, unit.trackName);
        if (!track) throw new Error(`Track "${unit.trackName}" has no branch yet; branch it before sending it to the factory`);
        const created = await createWorktree(unit.projectCwd, unit.unitId, title, {
          path: worktreePathFor(laneFolderName(unit.lane, laneKeyFeature(unit.featureIds))),
          branch: laneBranchName(unit.trackName, unit.lane, laneKeyFeature(unit.featureIds)),
          base: track.branch,
        });
        worktree = { path: created.path, branch: created.branch, baseBranch: track.branch };
      } else if (unit.isTrack) {
        const track = getActiveTrackBranch(unit.projectCwd, unit.trackName);
        if (!track) throw new Error(`Track "${unit.trackName}" has no branch yet; branch it before sending it to the factory`);
        if (!existsSync(track.worktreePath)) await reattachIfMissing(registryProject(unit.projectCwd), track);
        worktree = { path: track.worktreePath, branch: track.branch, baseBranch: track.baseBranch };
      } else {
        const featureId = unit.featureIds[0];
        // An item of a branched track starts from (and merges into) its track's
        // branch, where its line lives: the merge queue ticks it there. Others
        // (the Inbox) start from the project's current branch.
        const trackBranch = getActiveTrackBranch(unit.projectCwd, unit.trackName);
        const path = worktreePathFor(`factory-${featureId}`);
        const folder = existsSync(path);
        const state = getRunState(unit.projectCwd, unit.unitId);
        const named = `factory/${slug(title)}-${featureId}`;
        // The branch can outlive its folder, and is then reused like the folder.
        const survivor = folder
          ? null
          : await survivingItemBranch(unit.projectCwd, featureId, state?.branch ?? null, unit.trackName, named);
        const reused = folder || survivor !== null;
        // A reused item keeps the base of its first claim: the main checkout
        // may be on another branch by now.
        let base = trackBranch?.branch ?? null;
        if (!base && reused) {
          const saved = state?.baseBranch;
          if (saved && (await branchExists(unit.projectCwd, saved))) base = saved;
        }
        let branch = survivor ?? named;
        // A folder deleted by hand is still registered with the branch checked out
        // in it, and `worktree add` refuses the branch until that is pruned.
        if (survivor) await git(unit.projectCwd, ['worktree', 'prune']);
        if (folder) {
          // The title may have changed since the first claim, so the name comes from
          // the checkout. Only this item's own branch: the name reported here is later
          // merged and deleted with `branch -D`.
          const checkedOut = await currentBranch(path);
          if (!checkedOut?.startsWith('factory/') || !checkedOut.endsWith(`-${featureId}`)) {
            const on = checkedOut ? `is on "${checkedOut}"` : 'is on no readable branch';
            throw new Error(`The worktree ${path} ${on}, not this item's factory/*-${featureId} branch; check that branch out there and retry`);
          }
          branch = checkedOut;
        }
        const created = await createWorktree(unit.projectCwd, featureId, title, {
          path,
          branch,
          ...(base ? { base } : {}),
        });
        worktree = { path: created.path, branch: created.branch, baseBranch: created.baseBranch };
        // An item requeued behind a blocker was branched before the blocker merged.
        if (reused) await fastForwardToBase(worktree.path, worktree.baseBranch, LOCKFILES, () => markInstallStale(worktree.path));
      }
      // The worktree's own dependencies, from its lockfile, so verify can run the
      // tests. Never a link to the main checkout's: `git worktree remove` deletes
      // through a junction. Checked on every run: a failed install leaves
      // needsInstall() true, and a resume must not verify against half a folder.
      if (needsInstall(worktree.path)) {
        const install = await installDependencies(worktree.path, signal);
        if (!install.ok) throw new Error(`Installing dependencies failed: ${install.detail}`);
      }
      return worktree;
    },

    async dirtyFiles(worktreePath) {
      return requireStatus(await gitStatusEntries(worktreePath, { allUntracked: true }), worktreePath).map((e) => e.path);
    },

    commit: commitAll,

    async headCommit(worktreePath) {
      return (await git(worktreePath, ['rev-parse', 'HEAD']))?.trim() || null;
    },

    features(projectCwd, featureIds) {
      const doc = readProjectPlan(registryProject(projectCwd)).doc;
      const wanted = new Set(featureIds);
      const inOrder = doc.tracks.flatMap(featuresOf).filter((f) => wanted.has(f.id));
      const found = new Set(inOrder.map((f) => f.id));
      // An item whose line is gone from the plan still runs under its id.
      const missing = featureIds.filter((id) => !found.has(id)).map((id) => ({ id, title: id, spec: null }));
      // A loose item's line links no spec: shaping's (shape-step.ts) is its spec.
      const spec = (f: { id: string; spec: string | null }) => f.spec ?? getIntake(projectCwd, f.id)?.specPath ?? null;
      return [...inOrder.map((f) => ({ id: f.id, title: f.title, spec: spec(f) })), ...missing];
    },

    verifyCommands(worktreePath) {
      const state = readProjectDoc({ cwd: worktreePath });
      return state.exists ? state.doc.frontmatter.verify : [];
    },

    runCommand,

    async tickFeature(projectCwd, worktreePath, featureId) {
      const wt = worktreeProject(registryProject(projectCwd), worktreePath);
      // Worktree-file writes take the project lock (docs/track-branches.md). It is a
      // try-lock and is never waited on: a ProjectBusyError goes to the runner,
      // which steps the unit aside and retries it after a cool-down.
      await withProjectLock(projectCwd, 'factory: ticking a feature', async () => {
        mutateProjectDoc(wt, null, (doc) => {
          if (findFeature(doc, featureId)) updateFeature(doc, featureId, { status: 'done' });
        });
      });
    },

    tokensUsed: unitTokens,

    lastSessionOf(jobId, steps, since = '') {
      if (steps.length === 0) return null;
      const row = getDatabase()
        .prepare(
          `SELECT session_id FROM agent_runs WHERE job_id = ? AND stage IN (${steps.map(() => '?').join(', ')}) AND started_at >= ?
            ORDER BY id DESC LIMIT 1`
        )
        .get(jobId, ...steps, since) as { session_id: string } | undefined;
      return row?.session_id ?? null;
    },

    writeSummary(projectCwd, unitId, markdown) {
      const dir = join(getConfig().persistence.dataDir, 'factory', projectHash(projectCwd), unitId.replace(/[^A-Za-z0-9_-]+/g, '-'));
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'summary.md');
      writeFileSync(path, markdown, 'utf-8');
      return path;
    },

    async diffStat(worktreePath, base) {
      return (await git(worktreePath, ['diff', '--stat', `${base}...HEAD`])) ?? '';
    },

    readUnitFile(projectCwd, unitId, name) {
      const path = join(unitPromptDir(projectCwd, unitId), name);
      try {
        return existsSync(path) ? readFileSync(path, 'utf-8') : null;
      } catch {
        return null;
      }
    },

    writeUnitFile(projectCwd, unitId, name, content) {
      const dir = unitPromptDir(projectCwd, unitId);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, name);
      writeFileSync(path, content, 'utf-8');
      return path;
    },

    lastRunEndedAt(jobId, sessionId) {
      const row = getDatabase()
        .prepare(
          `SELECT COALESCE(ended_at, started_at) AS at FROM agent_runs WHERE job_id = ? AND session_id = ?
            ORDER BY id DESC LIMIT 1`
        )
        .get(jobId, sessionId) as { at: string | null } | undefined;
      const ms = row?.at ? Date.parse(row.at) : NaN;
      return Number.isFinite(ms) ? ms : null;
    },

    planUsage(projectCwd) {
      return getSnapshot(projectAccount(projectCwd));
    },

    mergeSink: getMergeSink,

    fileDiscovered: (projectCwd, fromFeature, work, origin) => fileDiscovered(registryProject(projectCwd), fromFeature, work, origin),

    tickPlanLines: (projectCwd, featureIds, message) => tickPlanLines(registryProject(projectCwd), featureIds, message),
    untickPlanLines: (projectCwd, ticked, message) => untickPlanLines(registryProject(projectCwd), ticked, message),

    removeWorktree: (projectCwd, featureId, { path, branch }) =>
      removeWorktree(projectCwd, `factory-${featureId}`, { path, deleteBranch: branch }),

    notify(event) {
      logger.info({ ...event }, `factory: ${event.kind}`);
    },

    stepTimeoutMs: () => factoryStepTimeoutMs(),
    coldResumeMs: () => factoryColdResumeMs(),
    timeoutContinuations: () => factoryRunSettings().timeoutContinuations,
    now: () => Date.now(),
  };
}
