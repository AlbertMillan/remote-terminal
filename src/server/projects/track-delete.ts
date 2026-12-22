import { createHash } from 'crypto';
import { sweepParkedLands } from '../factory/merge-sweep.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { COMMIT_IDENTITY, git, gitStatusEntries, isGitRepo, requireStatus } from '../utils/git.js';
import { sessionsInWorktree } from '../utils/paths.js';
import { removeWorktree } from '../worktrees/worktree.js';
import { linkedFolders, passesThroughLink } from '../worktrees/resolve.js';
import { MERGE_LOG_FORMAT, parseMergeLog, type MergeCommit } from './merge-trailers.js';
import { listJobHistory, type JobHistoryRow } from './job-history.js';
import { parsePhasesBlock, removePhaseGroup } from '../sessions/session-log-format.js';
import type { RegistryProject } from './registry.js';
import { mutateProjectDoc, resolveSpecForDelete, resolveSpecPath, specFile } from './project-store.js';
import {
  featuresOf,
  findFeature,
  parseProjectDoc,
  removeTrack,
  type FeatureStatus,
  type ProjectDoc,
} from './project-doc-format.js';
import { deleteTrackBranchRows, listTrackBranches, type TrackBranch } from './track-store.js';
import { readProjectPlan } from './project-plan.js';
import { isInstalling } from './project-deps.js';
import { mergeInProgress, mergeInProgressMessage } from './track-plan.js';
import { guessTrackWork, type GuessedCommit, type GuessedFile, type RecordedClaim } from './track-attribution.js';
import { deletePeerNotes } from '../sessions/prompt-file.js';
import { listItems } from '../factory/store.js';
import { isTrackWorkflow } from '../factory/templates.js';
import { unitIdFor } from '../factory/run-state.js';
import { CLOSED_STATUSES } from '../factory/types.js';

const logger = createLogger('track-delete');

/**
 * Delete track: remove a track's plan and its code as one action.
 *
 * Two calls. `planTrackDelete` works out everything a delete would do and is
 * what the confirm dialog shows; `executeTrackDelete` re-plans, refuses if
 * anything moved since (409), and carries out only the parts the user ticked.
 * The step order in executeTrackDelete is what makes a failure harmless — see
 * the comment there and docs/track-branches.md.
 *
 * Two kinds of attribution, kept apart. RECORDS — the track's branch rows,
 * its jobs, merges found by their exact pipeline message — are ticked by
 * default. GUESSES — files and commits the track's sessions made on main
 * (track-attribution.ts) — are offered UNTICKED, always: a guess reverted by
 * default would destroy unrelated work.
 */

export class TrackDeleteError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly conflicts: string[] = []
  ) {
    super(message);
    this.name = 'TrackDeleteError';
  }
}

export interface PlannedUnit {
  /** The unit's first live feature: what factory/cancel.ts is called with. */
  featureId: string;
  unitId: string;
  title: string;
  status: string;
}

export interface PlannedMerge {
  sha: string;
  subject: string;
  /**
   * How it was found: a track's recorded land, a job's recorded merge, the
   * job or feature id in the merge's trailers, or its exact message.
   */
  via: 'track' | 'job' | 'trailer' | 'message';
  baseBranch: string;
}

export interface UnresolvedMerge {
  title: string;
  reason: string;
}

/**
 * - `committed`: tracked and clean — deleting is recoverable from git.
 * - `draft`: never committed, and neither were the track's lines — the whole plan is a draft.
 * - `late-draft`: never committed, but the lines were — written after them, maybe right now.
 * - `edited`: committed, with uncommitted edits that deleting would lose.
 */
export type SpecState = 'committed' | 'draft' | 'late-draft' | 'edited';

export interface PlannedSpec {
  /** As the track's lines write it. */
  path: string;
  /** The file it names (`specFile`): what is checked, deleted and committed. */
  file: string;
  state: SpecState;
  /** Ticked by default. */
  defaultDelete: boolean;
  /** False while something outside the track still references it. */
  offered: boolean;
  note: string;
  referencedBy: string[];
}

export interface TrackDeletePlan {
  /** Echoed back on execute; a mismatch means the plan is stale (409). */
  token: string;
  track: string;
  /** Main's PROJECT.md has a section for the track (a backlog track, or "both copies"). */
  inDoc: boolean;
  /** Feature lines in main's section; an in-progress track's own lines go with its branch. */
  mainLines: number;
  features: { id: string; title: string; status: FeatureStatus }[];
  /** The track's live factory units, cancelled before the revert (one per unit: its first feature). */
  cancel: PlannedUnit[];
  /** The track's unlanded branch, removed with its worktree and uncommitted edits. */
  branch: {
    /** The track branch row's id: its peers' notes folder is keyed by it. */
    id: string;
    name: string;
    worktreePath: string;
    /** Null when they could not be read: a half-removed worktree must stay deletable. */
    uncommittedFiles: number | null;
    sessionsToClose: number;
  } | null;
  currentBranch: string | null;
  /** Merges already on the current branch, newest first. Ticked by default. */
  merges: PlannedMerge[];
  unresolved: UnresolvedMerge[];
  specs: PlannedSpec[];
  sessionLogGroup: boolean;
  /** Uncommitted paths in the main checkout. Reverting requires none. */
  mainDirty: string[];
  /** Uncommitted files on main this track's sessions wrote. A guess: offered unticked. */
  guessedFiles: GuessedFile[];
  /** Commits on main this track's sessions made. A guess: offered unticked. */
  guessedCommits: GuessedCommit[];
  /**
   * Terminal sessions that held the track's factory work (Take over, or started on the
   * track). A RECORD, not a guess: their transcripts are kept out of the guesses above,
   * and their commits are on the track's branch (removed with it) or inside a factory
   * merge listed in `merges` (reverted with it, found by its `Feature:` trailers).
   */
  recordedClaims: RecordedClaim[];
  /**
   * The track never had a branch, so any other code written for it on main
   * cannot be told apart from anything else, and this delete leaves it alone.
   */
  unattributed: { dirtyFiles: number } | null;
}

export interface TrackDeleteChoices {
  token: string;
  /** Shas from plan.merges to revert. */
  revert: string[];
  /** Paths from plan.specs to delete. */
  deleteSpecs: string[];
  /** Paths from plan.guessedFiles to restore to HEAD (or delete, if untracked). */
  restoreFiles?: string[];
  /** Shas from plan.guessedCommits to revert. */
  revertGuessed?: string[];
}

export interface TrackDeleteDeps {
  liveSessions: () => { id: string; cwd: string }[];
  terminateSession: (id: string) => Promise<unknown>;
  /** Delete the worktree's session rows once it is removed (`removeWorktreeSessions`). */
  removeSessions: (worktreePath: string) => Promise<unknown>;
  /** Why the factory would refuse to cancel the unit (factory/cancel.ts), or null. */
  factoryCancelRefusal: (cwd: string, featureId: string) => string | null;
  cancelFactoryUnit: (cwd: string, featureId: string) => Promise<unknown>;
}

export interface TrackDeleteResult {
  committed: string | null;
  reverted: string[];
  /** Factory units cancelled. */
  cancelled: number;
  branchRemoved: boolean;
  /** A track worktree that could not be removed; its row is kept so Delete can retry. */
  leftover: string | null;
  specsDeleted: string[];
  /** The ticked guessed files that were restored; `detail` names any that were not. */
  restored: string[];
  detail: string;
}

// --- Plan --------------------------------------------------------------

export async function planTrackDelete(
  project: RegistryProject,
  trackName: string,
  /** Running sessions only (`getRunningSessions`). */
  liveSessions: { cwd: string }[]
): Promise<TrackDeletePlan> {
  const cwd = project.cwd;
  const docRel = project.doc || 'PROJECT.md';
  // An in-progress track's lines live in its worktree; main may also hold
  // some ("both copies"). Jobs and merges are found by either; only main's
  // lines and specs are edited on main — the rest goes with the branch.
  const plan = readProjectPlan(project);
  const state = plan.main;
  const mainTrack = state.doc.tracks.find((t) => t.name === trackName) ?? null;
  const track = plan.doc.tracks.find((t) => t.name === trackName) ?? mainTrack;
  const mainFeatures = mainTrack ? featuresOf(mainTrack) : [];
  const features = [
    ...(track ? featuresOf(track) : []),
    ...mainFeatures.filter((f) => !(track ? featuresOf(track) : []).some((g) => g.id === f.id)),
  ];
  const featureIds = new Set(features.map((f) => f.id));

  const rows = listTrackBranches(cwd).filter((r) => r.trackName === trackName);
  if (!track && rows.length === 0) {
    throw new TrackDeleteError(`There is no track named "${trackName}"`, 404);
  }
  const active = rows.find((r) => r.landedAt === null) ?? null;
  const trackBranches = new Set(rows.map((r) => r.branch));

  // The retired pipeline's rows, read-only: only to find the merges old jobs made.
  const jobs = listJobHistory(cwd).filter(
    (j) =>
      (j.featureId !== null && featureIds.has(j.featureId)) ||
      (j.baseBranch !== null && trackBranches.has(j.baseBranch))
  );

  const units = liveFactoryUnits(cwd, trackName, new Map(features.map((f) => [f.id, f.title])));

  const repo = await isGitRepo(cwd);
  const headSha = repo ? ((await git(cwd, ['rev-parse', 'HEAD']))?.trim() ?? null) : null;
  const currentBranch = repo
    ? ((await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim() ?? null)
    : null;
  // Unreadable refuses the delete: read as "none" it passes preflight()'s clean-checkout
  // check, and a revert that conflicts then resets over the user's uncommitted work.
  const mainDirty = repo
    ? requireStatus(await gitStatusEntries(cwd, { allUntracked: true }), cwd).map((e) => e.path)
    : [];

  const { merges, unresolved } =
    repo && headSha && currentBranch
      ? await findMerges({ cwd, rows, jobs, features, trackBranches, currentBranch })
      : { merges: [], unresolved: [] };

  const specs = repo
    ? await planSpecs({
        project,
        docRel,
        features: mainFeatures,
        featureIds,
        trackName,
        others: plan.doc,
      })
    : [];

  let branch: TrackDeletePlan['branch'] = null;
  if (active) {
    const entries = existsSync(active.worktreePath) ? await gitStatusEntries(active.worktreePath, { allUntracked: true }) : [];
    branch = {
      id: active.id,
      name: active.branch,
      worktreePath: active.worktreePath,
      uncommittedFiles: entries?.length ?? null,
      sessionsToClose: sessionsInWorktree(liveSessions, active.worktreePath).length,
    };
  }

  const sessionLogGroup = hasSessionLogGroup(cwd, trackName, docRel);

  const guess = repo ? await guessTrackWork(project, trackName) : { files: [], commits: [], recorded: [] };
  const recorded = new Set(merges.map((m) => m.sha));
  const guessedFiles = guess.files;
  const guessedCommits = guess.commits.filter((c) => !recorded.has(c.sha));

  const ours = new Set([
    docRel,
    ...specs.map((s) => s.file),
    ...guessedFiles.map((g) => g.path),
    getConfig().projectLog.fileName,
  ]);
  const unattributed =
    rows.length === 0 ? { dirtyFiles: mainDirty.filter((p) => !ours.has(p)).length } : null;

  const token = createHash('sha1')
    .update(
      JSON.stringify({
        revision: state.revision,
        specFiles: specs.map((s) => [s.path, s.file]),
        copies: plan.copies.map((c) => c.state.revision),
        headSha,
        rows: rows.map((r) => [r.id, r.landedAt]),
        units: units.map((u) => [u.unitId, u.status]),
        guessedFiles: guessedFiles.map((g) => [g.path, g.status]),
        guessedCommits: guessedCommits.map((c) => c.sha),
        recordedClaims: guess.recorded.map((c) => [c.sessionId, c.unitId, c.endCommit]),
      })
    )
    .digest('hex');

  return {
    token,
    track: trackName,
    inDoc: mainTrack !== null,
    mainLines: mainFeatures.length,
    features: features.map((f) => ({ id: f.id, title: f.title, status: f.status })),
    cancel: units,
    branch,
    currentBranch,
    merges,
    unresolved,
    specs,
    sessionLogGroup,
    mainDirty,
    guessedFiles,
    guessedCommits,
    recordedClaims: guess.recorded,
    unattributed,
  };
}

/**
 * Merges this track put on the current branch, newest first.
 *
 * Recorded shas win: a landed track's `merge_sha`, a job's `merge_sha`. A job
 * discarded since, which deletes its row and the record with it, is found by
 * the `Job-Id` / `Feature` trailers its merge carries (merge-trailers.ts). A
 * merge from before trailers existed falls back to its exact pipeline subject
 * `Merge job: <title>`, and only when exactly one trailer-less commit carries
 * it. Anything else is reported for a revert by hand, never guessed at.
 *
 * Jobs that merged into one of the track's own branches are skipped: a landed
 * track's merge covers them, and an unlanded branch goes with the branch. So
 * the trailer and subject lookups see only the current branch's first-parent
 * merges: a job merged into a track branch is reachable from main once the
 * track lands, and reverting it on top of the land would revert it twice.
 */
async function findMerges(opts: {
  cwd: string;
  rows: TrackBranch[];
  jobs: JobHistoryRow[];
  features: { id: string; title: string }[];
  trackBranches: Set<string>;
  currentBranch: string;
}): Promise<{ merges: PlannedMerge[]; unresolved: UnresolvedMerge[] }> {
  const { cwd, rows, jobs, features, trackBranches, currentBranch } = opts;
  const found = new Map<string, PlannedMerge>();
  const unresolved: UnresolvedMerge[] = [];

  const onCurrent = async (sha: string): Promise<boolean> =>
    (await git(cwd, ['merge-base', '--is-ancestor', sha, 'HEAD'])) !== null;
  const subjectOf = async (sha: string): Promise<string> =>
    (await git(cwd, ['log', '-1', '--format=%s', sha]))?.trim() ?? '';

  const consider = async (sha: string, via: PlannedMerge['via'], base: string, title: string) => {
    if (found.has(sha)) return;
    if (base !== currentBranch) {
      unresolved.push({
        title,
        reason: `merged into ${base}, but the project is on ${currentBranch} — switch to ${base} to revert it`,
      });
      return;
    }
    if (!(await onCurrent(sha))) {
      unresolved.push({ title, reason: `its merge ${sha.slice(0, 8)} is not on ${currentBranch}` });
      return;
    }
    found.set(sha, { sha, subject: await subjectOf(sha), via, baseBranch: base });
  };

  for (const row of rows) {
    if (row.landedAt && row.mergeSha) {
      await consider(row.mergeSha, 'track', row.baseBranch, `track branch ${row.branch}`);
    }
  }

  // The current branch's own merges, read once. A merge that carries a
  // trailer is recorded as some job's, so it is never matched by subject:
  // the record beats the title.
  let mergeLog: MergeCommit[] | null = null;
  const branchMerges = async (): Promise<MergeCommit[]> =>
    (mergeLog ??= parseMergeLog(
      (await git(cwd, ['log', 'HEAD', '--first-parent', '--merges', `--format=${MERGE_LOG_FORMAT}`])) ?? ''
    ));
  const withJobId = async (id: string) => (await branchMerges()).filter((m) => m.jobId === id).map((m) => m.sha);
  const withFeature = async (id: string) =>
    (await branchMerges()).filter((m) => m.featureIds.includes(id)).map((m) => m.sha);
  const withSubject = async (subject: string) =>
    (await branchMerges()).filter((m) => !m.jobId && m.subject === subject).map((m) => m.sha);
  const byMessage = async (title: string, base: string, mustExist: boolean) => {
    const shas = await withSubject(`Merge job: ${title}`);
    if (shas.length === 1) return consider(shas[0], 'message', base, title);
    if (shas.length > 1) {
      unresolved.push({ title, reason: `${shas.length} merges share the message "Merge job: ${title}"` });
    } else if (mustExist) {
      unresolved.push({ title, reason: 'its merge commit could not be found' });
    }
  };

  for (const job of jobs) {
    if (!job.merged || !job.baseBranch || trackBranches.has(job.baseBranch)) continue;
    if (job.mergeSha) {
      await consider(job.mergeSha, 'job', job.baseBranch, job.title);
      continue;
    }
    const shas = await withJobId(job.id);
    if (shas.length === 1) await consider(shas[0], 'trailer', job.baseBranch, job.title);
    else if (shas.length > 1) unresolved.push({ title: job.title, reason: `${shas.length} merges carry its job id` });
    else await byMessage(job.title, job.baseBranch, true);
  }

  // Every merge recorded for one of the track's features: factory merges,
  // old jobs discarded since (the normal end of a job), and earlier runs of a
  // feature that has a job row. A feature id is unique, so every hit is the
  // track's. A feature with no job row and no trailer falls back to the exact
  // message an old job merge used.
  const withJobs = new Set(jobs.map((j) => j.featureId));
  for (const f of features) {
    const shas = await withFeature(f.id);
    for (const sha of shas) await consider(sha, 'trailer', currentBranch, f.title);
    if (shas.length === 0 && !withJobs.has(f.id)) await byMessage(f.title, currentBranch, false);
  }

  // Newest first, by position in the current branch's history.
  const order = ((await git(cwd, ['rev-list', '--topo-order', 'HEAD'])) ?? '').split('\n');
  const rank = new Map(order.map((sha, i) => [sha.trim(), i]));
  const merges = [...found.values()].sort(
    (a, b) => (rank.get(a.sha) ?? Infinity) - (rank.get(b.sha) ?? Infinity)
  );
  return { merges, unresolved };
}

async function planSpecs(opts: {
  project: RegistryProject;
  docRel: string;
  features: { id: string; spec: string | null }[];
  featureIds: Set<string>;
  trackName: string;
  /** Every section to check for other references: main's and each in-progress worktree's. */
  others: ProjectDoc;
}): Promise<PlannedSpec[]> {
  const { project, docRel, features, featureIds, trackName, others } = opts;
  const cwd = project.cwd;
  const paths = [...new Set(features.map((f) => f.spec).filter((s): s is string => !!s))];
  if (paths.length === 0) return [];

  // Were the track's lines in the last commit? Parsed, never grepped.
  const headDoc = await git(cwd, ['show', `HEAD:${docRel.replace(/\\/g, '/')}`]);
  const linesInHead =
    headDoc !== null && [...featureIds].some((id) => findFeature(parseProjectDoc(headDoc), id));

  const phaseSources = sessionLogGroups(cwd).filter((g) => g.group !== trackName);

  // `specFile` costs two realpath calls, and every spec below is checked against
  // every other link: resolve each link once per plan.
  const resolved = new Map<string, string>();
  const fileOf = (link: string): string => {
    let file = resolved.get(link);
    if (file === undefined) resolved.set(link, (file = specFile(project, link)));
    return file;
  };

  // One entry per file: two links can name the same one.
  const byFile = new Map<string, string[]>();
  for (const path of paths) {
    const file = fileOf(path);
    byFile.set(file, [...(byFile.get(file) ?? []), path]);
  }

  const out: PlannedSpec[] = [];
  for (const [file, listed] of byFile) {
    const path = listed[0];
    const names = [...new Set([file, ...listed])];
    const abs = resolveSpecPath(project, path);
    if (!abs || !existsSync(abs)) continue; // nothing on main to delete

    const tracked = (await git(cwd, ['ls-files', '--error-unmatch', '--', file])) !== null;
    // Unreadable counts as edited: never deleted by default.
    const dirty = (await git(cwd, ['--no-optional-locks', 'status', '--porcelain', '--', file]))?.trim() !== '';

    const referencedBy: string[] = [];
    for (const t of others.tracks) {
      if (t.name === trackName) continue;
      for (const f of featuresOf(t)) {
        if (f.spec && fileOf(f.spec) === file) referencedBy.push(`${f.id} in "${t.name}"`);
      }
    }
    const grep = await git(cwd, [
      'grep',
      '-l',
      '-F',
      ...names.flatMap((n) => ['-e', n]),
      '--',
      '.',
      `:(exclude)${docRel}`,
      `:(exclude)${file}`,
    ]);
    for (const hit of (grep ?? '').split('\n').map((l) => l.trim()).filter(Boolean)) {
      referencedBy.push(hit);
    }
    for (const g of phaseSources) {
      if (g.source && fileOf(g.source) === file) referencedBy.push(`SESSION-LOG group "${g.group}"`);
    }

    let state: SpecState;
    let defaultDelete: boolean;
    let note: string;
    if (tracked && !dirty) {
      [state, defaultDelete, note] = ['committed', true, 'recoverable from git'];
    } else if (!tracked && !linesInHead) {
      [state, defaultDelete, note] = ['draft', true, 'never committed — deleted permanently'];
    } else if (!tracked) {
      [state, defaultDelete, note] = [
        'late-draft',
        false,
        'never committed, and written after the track’s lines were — deleted permanently',
      ];
    } else {
      [state, defaultDelete, note] = ['edited', false, 'has uncommitted edits that would be lost'];
    }

    const outside = resolveSpecForDelete(project, path) === null;
    if (outside) note = 'kept — a linked folder puts it outside the project';
    else if (referencedBy.length > 0) note = `kept — still referenced by ${referencedBy.join(', ')}`;
    if (!outside && file !== path) note += ` (the file is ${file})`;
    const offered = !outside && referencedBy.length === 0;
    out.push({
      path,
      file,
      state,
      defaultDelete: offered && defaultDelete,
      offered,
      note,
      referencedBy,
    });
  }
  return out;
}

function sessionLogPath(cwd: string): string {
  return join(cwd, getConfig().projectLog.fileName);
}

function sessionLogGroups(cwd: string) {
  try {
    const path = sessionLogPath(cwd);
    return existsSync(path) ? parsePhasesBlock(readFileSync(path, 'utf-8')) : [];
  } catch {
    return [];
  }
}

function hasSessionLogGroup(cwd: string, trackName: string, docRel: string): boolean {
  return sessionLogGroups(cwd).some((g) => g.group === trackName && g.source === docRel);
}

/** The track's live factory units (the track unit and any loose items filed under it), one entry each. */
function liveFactoryUnits(cwd: string, trackName: string, titles: Map<string, string>): PlannedUnit[] {
  const units = new Map<string, PlannedUnit>();
  for (const item of listItems({ projectCwd: cwd })) {
    if (item.trackName !== trackName || CLOSED_STATUSES.includes(item.status) || item.status === 'triage') continue;
    const isTrack = isTrackWorkflow(item.workflow);
    const unitId = unitIdFor(item, isTrack);
    if (units.has(unitId)) continue;
    units.set(unitId, { featureId: item.featureId, unitId, title: isTrack ? trackName : (titles.get(item.featureId) ?? item.featureId), status: item.status });
  }
  return [...units.values()];
}

// --- Execute -----------------------------------------------------------

/**
 * Carry out a confirmed plan.
 *
 * The order makes a failure harmless — each step below is its own function,
 * called in this order and no other:
 *  1. re-plan and compare tokens — anything moved since the dialog opened is a 409;
 *  2. preflight: reverting needs a clean main checkout — apart from the guessed
 *     files the user ticked, which are snapshotted — and no linked folder it could write
 *     through, checked before anything is touched;
 *  3. cancel the track's live factory units (factory/cancel.ts: the run aborted
 *     and awaited, so no agent writes into the worktree being removed). Every
 *     unit is checked first (a session holding one, a merge under way) so a
 *     refusal cancels nothing; a cancelled unit stays cancelled if a later
 *     step fails, which loses no work (its commits stay on its branch), and
 *     the failed revert's 409 names it;
 *  4. restore the ticked guessed files, then revert with --no-commit, newest
 *     first; on a conflict abort, `reset --hard` to the preflight HEAD and
 *     write the snapshots back (safe: step 2 left no other uncommitted work);
 *  5. tear down: close sessions in the track worktree, remove the worktree and
 *     branch, forget the rows;
 *  6. edit PROJECT.md, specs, the SESSION-LOG group;
 *  7. commit, only if something was reverted — one commit, never pushed.
 * Tearing down before the revert would make a conflict unrecoverable.
 */
export async function executeTrackDelete(
  project: RegistryProject,
  trackName: string,
  choices: TrackDeleteChoices,
  deps: TrackDeleteDeps
): Promise<TrackDeleteResult> {
  const sessions = deps.liveSessions();

  const plan = await planTrackDelete(project, trackName, sessions); // 1.
  if (plan.token !== choices.token) {
    throw new TrackDeleteError('The track changed since this was opened — review it again', 409);
  }
  // Before anything is cancelled or reverted: the teardown would delete
  // node_modules under a running npm that keeps writing into the folder.
  if (plan.branch && isInstalling(plan.branch.worktreePath)) {
    throw new TrackDeleteError(
      'Dependencies are still installing in this track’s worktree — delete it once that has finished',
      409
    );
  }
  // A session resolving an Update from main's conflicts is working there.
  if (plan.branch && existsSync(plan.branch.worktreePath) && (await mergeInProgress(plan.branch.worktreePath))) {
    throw new TrackDeleteError(mergeInProgressMessage(plan.branch.worktreePath, 'be deleted'), 409);
  }
  const chosen = await choose(project.cwd, plan, choices);
  const pre = await preflight(project.cwd, plan, chosen); // 2.
  const cancelled = await cancelFactoryUnits(project.cwd, plan, deps); // 3.
  const restored = await restoreAndRevert(project.cwd, chosen, pre, plan.cancel); // 4.
  const torn = await tearDown(project.cwd, trackName, plan, sessions, deps); // 5.
  await sweepParkedLands(project.cwd); // its parked Lands go with it; never throws
  const deletedSpecs = applyEdits(project, trackName, plan, chosen.specs); // 6.
  const specsDeleted = deletedSpecs.map((s) => s.path);
  const committed = await commitDelete(project, trackName, chosen.reverts, deletedSpecs.map((s) => s.file)); // 7.

  const notRestored = chosen.restore.map((g) => g.path).filter((p) => !restored.includes(p));

  logger.info(
    {
      cwd: project.cwd,
      track: trackName,
      reverted: chosen.reverts.length,
      cancelled,
      branchRemoved: torn.branchRemoved,
      leftover: torn.leftover,
      specsDeleted,
      committed,
      notRestored,
    },
    'track deleted'
  );

  const leftover = torn.leftover
    ? ` Its worktree could not be fully removed (${torn.leftover}); it stays listed under ` +
      '“Branches with no matching track” so it can be deleted again.'
    : '';
  const skipped = notRestored.length
    ? ` These ticked files were not restored, so check them: ${notRestored.join(', ')}.`
    : '';
  return {
    committed,
    reverted: chosen.reverts.map((m) => m.sha),
    cancelled,
    branchRemoved: torn.branchRemoved,
    leftover: torn.leftover,
    specsDeleted,
    restored,
    detail:
      (committed
        ? `Deleted "${trackName}" and reverted ${chosen.reverts.length} commit(s) in one commit (${committed.slice(0, 8)}), not pushed.`
        : `Deleted "${trackName}". The changes are left uncommitted.`) +
      skipped +
      leftover,
  };
}

interface Chosen {
  specs: PlannedSpec[];
  restore: GuessedFile[];
  /** Recorded merges and guessed commits together, newest first. */
  reverts: { sha: string; subject: string }[];
}

/** What the user ticked, limited to what the plan offered. */
async function choose(cwd: string, plan: TrackDeletePlan, choices: TrackDeleteChoices): Promise<Chosen> {
  const specs = plan.specs.filter((s) => s.offered && choices.deleteSpecs.includes(s.path));
  const restore = plan.guessedFiles.filter((g) => (choices.restoreFiles ?? []).includes(g.path));
  const reverts: { sha: string; subject: string }[] = [
    ...plan.merges.filter((m) => choices.revert.includes(m.sha)),
    ...plan.guessedCommits.filter((c) => (choices.revertGuessed ?? []).includes(c.sha)),
  ];
  if (reverts.length > 1) {
    const order = ((await git(cwd, ['rev-list', '--topo-order', 'HEAD'])) ?? '').split('\n');
    const rank = new Map(order.map((sha, i) => [sha.trim(), i]));
    reverts.sort((a, b) => (rank.get(a.sha) ?? Infinity) - (rank.get(b.sha) ?? Infinity));
  }
  return { specs, restore, reverts };
}

interface Preflight {
  /** HEAD to reset to if a revert conflicts; null when nothing is reverted. */
  head: string | null;
  /** What the ticked guessed files hold now, to put back if a revert fails. */
  snapshots: { path: string; abs: string; content: Buffer | null }[];
}

async function preflight(cwd: string, plan: TrackDeletePlan, chosen: Chosen): Promise<Preflight> {
  let head: string | null = null;
  if (chosen.reverts.length > 0) {
    // Before the clean-checkout check: a link holding what HEAD holds reads as clean, and one
    // that does not is better named than listed as the files behind it.
    const folders = await linkedRevertFolders(cwd, chosen.reverts.map((r) => r.sha));
    if (folders.length > 0) {
      throw new TrackDeleteError(
        `These folders are links, so reverting could change files elsewhere: ${folders.join(', ')}. ` +
          'Remove the link, or untick the commits to revert, then delete the track again.',
        409
      );
    }
    const restoring = new Set(chosen.restore.map((g) => g.path));
    const blocking = plan.mainDirty.filter((p) => !restoring.has(p.replace(/\\/g, '/').replace(/\/$/, '')));
    if (blocking.length > 0) {
      throw new TrackDeleteError(
        `Reverting needs a clean checkout, and these files have uncommitted changes: ${blocking.join(', ')}`,
        409
      );
    }
    head = (await git(cwd, ['rev-parse', 'HEAD']))?.trim() ?? null;
    if (!head) throw new TrackDeleteError('Could not read the project’s HEAD', 500);
  }
  // Before any read: a snapshot, the restore and the rollback would all follow the link.
  const linked = chosen.restore.map((g) => g.path).filter((p) => passesThroughLink(cwd, p));
  if (linked.length > 0) {
    throw new TrackDeleteError(
      `These files are reached through a link, so restoring them would change files elsewhere: ${linked.join(', ')}. ` +
        'Untick them, or remove the link, then delete the track again.',
      409
    );
  }
  const snapshots = chosen.restore.map((g) => {
    const abs = join(cwd, g.path);
    return { path: g.path, abs, content: existsSync(abs) ? readFileSync(abs) : null };
  });
  return { head, snapshots };
}

/**
 * The linked folders that reverting `shas` could write into: those of every path in HEAD,
 * which a conflict's `reset --hard` rewrites, and of every path the commits changed, which
 * HEAD may no longer have. Relative to the repository's root, which can be above `cwd`.
 */
async function linkedRevertFolders(cwd: string, shas: string[]): Promise<string[]> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim();
  const tracked = await git(cwd, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD']);
  // A merge against its first parent, as `revert -m 1` undoes it. --no-renames lists a
  // rename's old path too.
  const changed = await git(
    cwd,
    [
      'diff-tree',
      '--stdin',
      '-r',
      '--root',
      '--diff-merges=first-parent',
      '--no-commit-id',
      '--no-renames',
      '--no-relative',
      '--name-only',
      '-z',
    ],
    { input: shas.map((sha) => `${sha}\n`).join('') }
  );
  // Unreadable is never "no links": the reverts would go ahead.
  if (!root || tracked === null || changed === null) {
    throw new TrackDeleteError('Could not read which files the reverts would change — try again', 503);
  }
  return linkedFolders(root, `${tracked}\0${changed}`.split('\0').filter(Boolean));
}

/** Step 3. Every unit's refusal before any cancel, so a refused delete changes nothing. */
async function cancelFactoryUnits(cwd: string, plan: TrackDeletePlan, deps: TrackDeleteDeps): Promise<number> {
  if (plan.cancel.length === 0) return 0;
  for (const unit of plan.cancel) {
    const refusal = deps.factoryCancelRefusal(cwd, unit.featureId);
    if (refusal) throw new TrackDeleteError(`Cannot delete the track: ${refusal}`, 409);
  }
  for (const unit of plan.cancel) await deps.cancelFactoryUnit(cwd, unit.featureId);
  return plan.cancel.length;
}

/**
 * Step 4. Returns the ticked files it really restored: one skipped behind a link, or that
 * git could not restore, is left out. When a revert fails, puts HEAD, index, tree and the
 * ticked files back, then throws, naming any it could not write back. `cancelled` (step 3)
 * stays cancelled, so the error names it too.
 */
async function restoreAndRevert(
  cwd: string,
  chosen: Chosen,
  pre: Preflight,
  cancelled: PlannedUnit[]
): Promise<string[]> {
  const restored: string[] = [];
  for (const g of chosen.restore) {
    // Asked again here and below: git can bring a tracked link back after preflight().
    if (passesThroughLink(cwd, g.path)) {
      logger.warn({ cwd, path: g.path }, 'track-delete: not restoring through a link');
      continue;
    }
    if (g.status === 'untracked') rmSync(join(cwd, g.path), { force: true });
    else if ((await git(cwd, ['restore', '--source=HEAD', '--staged', '--worktree', '--', g.path])) === null) {
      logger.warn({ cwd, path: g.path }, 'track-delete: git could not restore the file');
      continue;
    }
    restored.push(g.path);
  }
  for (const commit of chosen.reverts) {
    const parents =
      ((await git(cwd, ['rev-list', '--parents', '-n', '1', commit.sha])) ?? '').trim().split(/\s+/).length - 1;
    const args = ['revert', '--no-commit', ...(parents > 1 ? ['-m', '1'] : []), commit.sha];
    if ((await git(cwd, [...COMMIT_IDENTITY, ...args])) !== null) continue;

    const conflicts = ((await git(cwd, ['diff', '--name-only', '--diff-filter=U'])) ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    await git(cwd, ['revert', '--abort']);
    await git(cwd, ['reset', '--hard', pre.head as string]);
    const notWritten: string[] = [];
    for (const s of pre.snapshots) {
      if (passesThroughLink(cwd, s.path)) {
        notWritten.push(s.path);
        logger.warn({ cwd, path: s.path }, 'track-delete: not writing a snapshot back through a link');
      } else if (s.content === null) {
        rmSync(s.abs, { force: true });
      } else {
        mkdirSync(dirname(s.abs), { recursive: true });
        writeFileSync(s.abs, s.content);
      }
    }
    // A file behind a link was skipped, not failed by git: `notWritten` names it.
    const notRestored = chosen.restore
      .map((g) => g.path)
      .filter((p) => !restored.includes(p) && !notWritten.includes(p));
    throw new TrackDeleteError(
      revertFailure(commit.subject || commit.sha.slice(0, 8), { conflicts, notRestored, notWritten, cancelled }),
      409,
      conflicts
    );
  }
  return restored;
}

/**
 * What the 409 of a failed revert says. Only real conflicts are blamed on later work: a file
 * git could not restore stays uncommitted, and git then refuses the revert with none.
 * "Nothing was changed" only when every ticked file was put back and no unit was cancelled.
 */
function revertFailure(
  commit: string,
  outcome: { conflicts: string[]; notRestored: string[]; notWritten: string[]; cancelled: PlannedUnit[] }
): string {
  const { conflicts, notRestored, notWritten, cancelled } = outcome;
  let why = `Git could not revert ${commit}.`;
  let next = 'Revert it by hand, then delete the track again.';
  if (conflicts.length > 0) {
    why = `Reverting ${commit} conflicts with later work.`;
  } else if (notRestored.length > 0) {
    why = `Git could not restore ${notRestored.join(', ')}, and reverting ${commit} then failed.`;
    next = 'Check that no other git command is running and nothing holds the file open, then delete the track again.';
  }
  const left: string[] = [];
  if (notWritten.length > 0) {
    left.push(
      'these ticked files are now reached through a link and were not restored to what they held, ' +
        `so check them: ${notWritten.join(', ')}.`
    );
  }
  if (cancelled.length > 0) {
    left.push(
      'this factory work had already been cancelled and stays cancelled: ' +
        `${cancelled.map((u) => `"${u.title}" (${u.featureId})`).join(', ')}.`
    );
  }
  const state = left.length === 0 ? 'Nothing was changed.' : `The checkout was put back, but ${left.join(' Also, ')}`;
  return `${why} ${state} ${next}`;
}

/**
 * Step 5. The unlanded row is kept when the worktree or its branch could not
 * be removed (on Windows a held file handle is enough): dropping it would
 * leave a worktree and branch on disk that nothing records. Kept, it shows
 * under "Branches with no matching track" and Delete can be run again.
 */
async function tearDown(
  cwd: string,
  trackName: string,
  plan: TrackDeletePlan,
  sessions: { id: string; cwd: string }[],
  deps: TrackDeleteDeps
): Promise<{ branchRemoved: boolean; leftover: string | null }> {
  if (plan.branch) {
    for (const s of sessionsInWorktree(sessions, plan.branch.worktreePath)) await deps.terminateSession(s.id);
  }

  let branchRemoved = true;
  if (plan.branch) {
    const torn = await removeWorktree(cwd, 'track', {
      path: plan.branch.worktreePath,
      deleteBranch: plan.branch.name,
    });
    branchRemoved = torn.removed && torn.branchDeleted;
    // Its read-only peers' notes go with it, unless the track stays (keepUnlanded below).
    if (branchRemoved) deletePeerNotes(plan.branch.id);
    // Unless a link kept the worktree registered (its sessions can still
    // revive there); a busy folder is deregistered and retried, so it goes.
    if (torn.linksLeft.length === 0) {
      await deps.removeSessions(plan.branch.worktreePath).catch((error: Error) => {
        logger.warn({ track: trackName, error: error.message }, 'track-delete: removing worktree sessions failed');
      });
    }
  }
  deleteTrackBranchRows(cwd, trackName, { keepUnlanded: !branchRemoved });
  return {
    branchRemoved: Boolean(plan.branch) && branchRemoved,
    leftover: branchRemoved ? null : (plan.branch?.worktreePath ?? null),
  };
}

/** Step 6: PROJECT.md, the ticked specs, the SESSION-LOG group. Returns the specs deleted. */
function applyEdits(project: RegistryProject, trackName: string, plan: TrackDeletePlan, specs: PlannedSpec[]): PlannedSpec[] {
  const docRel = project.doc || 'PROJECT.md';
  if (plan.inDoc) mutateProjectDoc(project, null, (doc) => removeTrack(doc, trackName));
  const deleted: PlannedSpec[] = [];
  for (const spec of specs) {
    // Checked again: the teardown and the reverts since the plan can change the tree.
    // A listed path that now leads outside keeps the spec; otherwise what goes is the
    // file the plan checked, not wherever the link points by now.
    const abs = resolveSpecForDelete(project, spec.path) && resolveSpecForDelete(project, spec.file);
    if (abs && existsSync(abs)) {
      rmSync(abs, { force: true });
      deleted.push(spec);
    }
  }
  if (plan.sessionLogGroup) {
    const path = sessionLogPath(project.cwd);
    const next = removePhaseGroup(readFileSync(path, 'utf-8'), trackName, docRel);
    if (next !== null) writeFileSync(path, next);
  }
  return deleted;
}

/** Step 7: one commit holding the reverts and the file edits — only if anything was reverted. */
async function commitDelete(
  project: RegistryProject,
  trackName: string,
  reverts: { sha: string }[],
  specFiles: string[]
): Promise<string | null> {
  if (reverts.length === 0) return null;
  const cwd = project.cwd;
  // One path at a time: `git add` rejects the whole call when any pathspec
  // matches nothing, which a deleted never-committed spec does — and
  // PROJECT.md would silently drop out of the commit with it.
  for (const path of [project.doc || 'PROJECT.md', ...specFiles]) {
    await git(cwd, ['add', '-A', '--', path]);
  }
  const ok = await git(cwd, [
    ...COMMIT_IDENTITY,
    'commit',
    '-q',
    '-m',
    `Delete track: ${trackName}`,
    '-m',
    `Reverts ${reverts.map((m) => m.sha.slice(0, 8)).join(', ')}.`,
    '--no-verify',
  ]);
  return ok !== null ? ((await git(cwd, ['rev-parse', 'HEAD']))?.trim() ?? null) : null;
}
