import type { FastifyInstance, FastifyReply } from 'fastify';
import { createLogger } from '../utils/logger.js';
import { getWorkspaceBoard, findWorkspaceProject, listBoardCwds, type WorkspaceProject } from './workspace.js';
import { getRollup } from './rollup.js';
import { pathKey } from '../utils/paths.js';
import { resolveCwdInput } from '../sessions/folder-picker.js';
import {
  RegistryUnreadableError,
  addedNetworkPath,
  loadRegistry,
  normalizeRegistry,
  escapingDoc,
  saveRegistry,
  setFavorite,
  setProjectAccount,
  type RegistryProject,
} from './registry.js';
import { migrateProject } from './migrate.js';
import { generateQaDoc } from './qa-generate.js';
import { readQaDoc, qaDocRelPath } from '../qa/qa-doc.js';
import { ProjectStoreError, mutateProjectDoc, readSpec } from './project-store.js';
import {
  TrackBranchError,
  branchNow,
  ensureTrackBranch,
  getActiveTrackBranch,
  moveIntoBranch,
  readSpecForTrack,
} from './track-branches.js';
import { abortTrackMerge, addBehindMain } from './track-update.js';
import { allFeatureIds, planFileFor, readProjectPlan, type PlanCopy } from './project-plan.js';
import { attributionContext, guessTrackWork } from './track-attribution.js';
import { ProjectBusyError, withProjectLock } from './project-lock.js';
import { updateAndInstall } from './track-land.js';
import { kickMergeQueue, queueLand } from '../factory/merge-queue.js';
import { installDependencies, needsInstall } from './project-deps.js';
import { sessionManager } from '../sessions/manager.js';
import { broadcastLandResult, removeWorktreeSessions } from '../websocket/connections.js';
import { pushLandResult } from '../push/wire.js';
import { WorktreeError } from '../worktrees/worktree.js';
import { cancelRefusal, cancelUnit } from '../factory/cancel.js';
import { TrackDeleteError, executeTrackDelete, planTrackDelete } from './track-delete.js';
import {
  addFeature,
  removeFeature,
  reorderFeatures,
  updateFeature,
  type FeatureStatus,
} from './project-doc-format.js';
import { withProjectUsage } from '../usage/store.js';
import { GitStatusError } from '../utils/git.js';
import { replyWithError, type StatusError } from '../utils/http-errors.js';
import { isAccount } from '../accounts.js';
import { projectForCwd } from '../agent/agent-common.js';

const logger = createLogger('project-routes');

const STATUSES: FeatureStatus[] = ['pending', 'in_progress', 'done', 'blocked'];

/** Running sessions as Land, Delete and the board's `openSessions` all read them. */
function runningSessions(): { id: string; cwd: string }[] {
  return sessionManager.getRunningSessions().map((s) => ({ id: s.id, cwd: s.cwd }));
}

/** A queued board Land's result, sent as a session's Land result is. Never throws. */
function notifyLand(projectCwd: string, track: string, ok: boolean, detail: string): void {
  const payload = { kind: 'land' as const, projectCwd, track, ok, detail, timestamp: new Date().toISOString() };
  try {
    broadcastLandResult(payload);
    pushLandResult(payload);
  } catch (error) {
    logger.warn({ error }, 'could not send a queued land result');
  }
}

function isStatus(v: unknown): v is FeatureStatus {
  return typeof v === 'string' && (STATUSES as string[]).includes(v);
}

/** Priority is P0-P9 or explicitly cleared. */
function parsePriority(v: unknown): number | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 9 ? n : undefined;
}

/**
 * Routes for the project workspace.
 *
 * Every write resolves `cwd` through findWorkspaceProject() first, so a request
 * can only ever address a directory that is actually on the board — never an
 * arbitrary path. This mirrors the guard the existing resync endpoint applies
 * before running a write-capable agent anywhere.
 */
export function registerProjectRoutes(app: FastifyInstance): void {
  // --- Board -------------------------------------------------------------
  app.get('/api/projects', async () => {
    const board = await addBehindMain(getWorkspaceBoard({ runningSessions: runningSessions() }));
    return { projects: withProjectUsage(board) };
  });

  // Cross-project roll-up: what is in flight and what is waiting on you.
  app.get('/api/projects/rollup', async () => {
    return getRollup();
  });

  // One project's full detail, including the resolved spec of a named feature.
  app.get<{ Querystring: { cwd?: string; feature?: string } }>(
    '/api/projects/detail',
    async (request, reply) => {
      const { cwd, feature } = request.query;
      if (!cwd) return reply.status(400).send({ error: 'cwd required' });

      // Build the board once and reuse it for both the lookup and the payload.
      const allProjects = getWorkspaceBoard({ runningSessions: runningSessions() });
      const project = projectOr404(reply, cwd, allProjects);
      if (!project) return reply;

      const board = allProjects.find((p) => pathKey(p.cwd) === pathKey(project.cwd));
      if (board) await addBehindMain([board]);
      // Main's plan with each in-progress track's section from its worktree.
      const plan = readProjectPlan(project);
      const state = { revision: plan.main.revision, doc: plan.doc };
      const target = feature
        ? state.doc.tracks
            .flatMap((t) => t.items)
            .find((i) => i.kind === 'feature' && i.feature.id === feature)
        : undefined;
      // A spec revised during implementation lives on the track branch until
      // it lands, so the worktree's copy wins when there is one.
      const trackName = feature
        ? (state.doc.tracks.find((t) =>
            t.items.some((i) => i.kind === 'feature' && i.feature.id === feature)
          )?.name ?? null)
        : null;
      const spec =
        target && target.kind === 'feature'
          ? (readSpecForTrack(project, trackName, target.feature.spec) ??
            readSpec(project, target.feature.spec))
          : null;

      return { project: board ?? null, revision: state.revision, spec };
    }
  );

  // --- Registry ----------------------------------------------------------
  // `?for=<cwd>` also answers the project that folder belongs to, a track's worktree
  // included: what Add work opens on (factory-board.ts).
  app.get<{ Querystring: { for?: string } }>('/api/projects/registry', async (request) => {
    const folder = request.query.for;
    const current = typeof folder === 'string' && folder ? projectForCwd(folder) : null;
    return {
      registry: loadRegistry(),
      path: undefined,
      ...(current ? { current: { cwd: current.cwd, name: current.name } } : {}),
    };
  });

  // Replace the registry wholesale. It is a small, hand-editable file, so the
  // UI edits it as a document rather than patching individual entries.
  app.put<{ Body?: unknown }>('/api/projects/registry', async (request, reply) => {
    const outside = escapingDoc(request.body);
    if (outside !== null) {
      return reply.status(400).send({
        error: `doc "${outside}" must be a relative path to a file inside the project folder.`,
      });
    }
    const registry = normalizeRegistry(request.body);
    const network = addedNetworkPath(registry, loadRegistry());
    if (network !== null) {
      return reply.status(400).send({
        error: `${network} is a network path, which cannot be added here. Add it to projects.json by hand if you trust that host.`,
      });
    }
    try {
      saveRegistry(registry);
      return { registry, projects: getWorkspaceBoard() };
    } catch (error) {
      logger.error({ error }, 'registry: save failed');
      return reply.status(500).send({ error: 'Failed to save registry' });
    }
  });

  // Star or unstar one project. Its own endpoint rather than a registry PUT so
  // a toggle edits only `favorites` and leaves the rest of the hand-editable
  // file as written (see setFavorite).
  app.post<{ Body?: { cwd?: string; favorite?: unknown } }>(
    '/api/projects/favorite',
    async (request, reply) => {
      const { cwd, favorite } = request.body ?? {};
      if (typeof cwd !== 'string' || !cwd || typeof favorite !== 'boolean') {
        return reply.status(400).send({ error: 'cwd and favorite (boolean) required' });
      }
      // Registered projects are always among these, so this is the same guard
      // as findWorkspaceProject() without building the board to apply it.
      const boardCwds = listBoardCwds();
      const onBoard = new Set(boardCwds.map(pathKey));
      const target = boardCwds.find((c) => pathKey(c) === pathKey(cwd));
      if (!target) return reply.status(404).send({ error: 'Unknown project' });
      try {
        const favorites = setFavorite(target, favorite, (f) => onBoard.has(pathKey(f)));
        return { cwd: target, favorite, favorites };
      } catch (error) {
        if (error instanceof RegistryUnreadableError) {
          return reply.status(409).send({ error: error.message });
        }
        logger.error({ error }, 'registry: favourite save failed');
        return reply.status(500).send({ error: 'Failed to save favourite' });
      }
    }
  );

  // Set (or clear, `account: null`) the account a project's new sessions default
  // to and its jobs run under. In place, like a favourite: only this entry changes.
  app.post<{ Body?: { cwd?: string; account?: unknown } }>(
    '/api/projects/account',
    async (request, reply) => {
      const { cwd, account } = request.body ?? {};
      if (typeof cwd !== 'string' || !cwd || (account !== null && !isAccount(account))) {
        return reply.status(400).send({ error: 'cwd and account (a configured account, or null) required' });
      }
      const target = listBoardCwds().find((c) => pathKey(c) === pathKey(cwd));
      if (!target) return reply.status(404).send({ error: 'Unknown project' });
      try {
        setProjectAccount(target, account);
        return { cwd: target, account };
      } catch (error) {
        if (error instanceof RegistryUnreadableError) {
          return reply.status(409).send({ error: error.message });
        }
        logger.error({ error }, 'registry: project account save failed');
        return reply.status(500).send({ error: 'Failed to save the project account' });
      }
    }
  );

  // --- Migration ---------------------------------------------------------
  // Convert a project's existing plan docs into a canonical PROJECT.md. This is
  // the only endpoint that lets an agent author the index.
  app.post<{ Body?: { cwd?: string } }>('/api/projects/migrate', async (request, reply) => {
    const cwd = request.body?.cwd;
    if (!cwd || typeof cwd !== 'string') {
      return reply.status(400).send({ error: 'cwd required' });
    }
    const project = projectOr404(reply, cwd);
    if (!project) return reply;

    const result = await migrateProject(project);
    return result;
  });

  // --- QA contract -------------------------------------------------------
  // The per-project definition of "verified". Read it, or draft one to edit.

  app.get<{ Querystring: { cwd?: string } }>('/api/projects/qa', async (request, reply) => {
    const cwd = request.query?.cwd;
    if (!cwd) return reply.status(400).send({ error: 'cwd required' });
    const project = projectOr404(reply, cwd);
    if (!project) return reply;
    const doc = readQaDoc(project.cwd);
    return { path: qaDocRelPath(), doc };
  });

  app.post<{ Body?: { cwd?: string; force?: boolean } }>(
    '/api/projects/qa/generate',
    async (request, reply) => {
      const cwd = request.body?.cwd;
      if (!cwd) return reply.status(400).send({ error: 'cwd required' });
      const project = projectOr404(reply, cwd);
      if (!project) return reply;
      return generateQaDoc(project, { force: request.body?.force === true });
    }
  );

  // --- Feature mutations -------------------------------------------------
  // All take a `revision` echoed from the board and return 409 when the file
  // changed underneath, because the board is a poll snapshot and the file is
  // also written by hand and by pipeline stages. The file is the one that
  // holds the feature (planFileFor): an in-progress track's lines live in its
  // worktree's PROJECT.md, so the revision is that file's — the board gives
  // each branched track its own. Worktree writes stay uncommitted; Land and
  // the next job merge into the track commit them.

  app.post<{
    Body?: { cwd?: string; revision?: string; title?: string; track?: string; priority?: unknown };
  }>('/api/projects/feature', async (request, reply) => {
    const body = request.body || {};
    if (!body.cwd || !body.title?.trim()) {
      return reply.status(400).send({ error: 'cwd and title required' });
    }
    const project = projectOr404(reply, body.cwd);
    if (!project) return reply;

    return withErrors(reply, () => {
      const plan = readProjectPlan(project);
      const target = planFileFor(project, plan, { track: body.track });
      return writingTo(project, target, () => {
      const { state, result } = mutateProjectDoc(target.project, body.revision ?? null, (doc) =>
        addFeature(
          doc,
          {
            title: body.title as string,
            track: body.track,
            priority: parsePriority(body.priority) ?? null,
          },
          allFeatureIds(plan)
        )
      );
      return { feature: result, revision: state.revision };
      });
    });
  });

  app.patch<{
    Body?: {
      cwd?: string;
      revision?: string;
      id?: string;
      status?: unknown;
      title?: string;
      priority?: unknown;
      track?: string;
      spec?: string | null;
    };
  }>('/api/projects/feature', async (request, reply) => {
    const body = request.body || {};
    if (!body.cwd || !body.id) {
      return reply.status(400).send({ error: 'cwd and id required' });
    }
    if (body.status !== undefined && !isStatus(body.status)) {
      return reply.status(400).send({ error: `status must be one of ${STATUSES.join(', ')}` });
    }
    const project = projectOr404(reply, body.cwd);
    if (!project) return reply;

    return withErrors(reply, () => {
      const plan = readProjectPlan(project);
      const target = planFileFor(project, plan, { featureId: body.id });
      if (body.track !== undefined && planFileFor(project, plan, { track: body.track }).project.cwd !== target.project.cwd) {
        return reply.status(400).send({
          error: 'A feature can only move between tracks whose plans are in the same file — not into or out of a branched track',
        });
      }
      return writingTo(project, target, () => {
      const { state, result } = mutateProjectDoc(target.project, body.revision ?? null, (doc) =>
        updateFeature(doc, body.id as string, {
          ...(body.status !== undefined ? { status: body.status as FeatureStatus } : {}),
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(parsePriority(body.priority) !== undefined
            ? { priority: parsePriority(body.priority) as number | null }
            : {}),
          ...(body.track !== undefined ? { track: body.track } : {}),
          ...(body.spec !== undefined ? { spec: body.spec } : {}),
        })
      );
      if (!result) return reply.status(404).send({ error: 'Unknown feature id' });
      return { feature: result, revision: state.revision };
      });
    });
  });

  app.delete<{ Body?: { cwd?: string; revision?: string; id?: string } }>(
    '/api/projects/feature',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.id) {
        return reply.status(400).send({ error: 'cwd and id required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;

      return withErrors(reply, () => {
        const target = planFileFor(project, readProjectPlan(project), { featureId: body.id });
        return writingTo(project, target, () => {
        const { state, result } = mutateProjectDoc(target.project, body.revision ?? null, (doc) =>
          removeFeature(doc, body.id as string)
        );
        if (!result) return reply.status(404).send({ error: 'Unknown feature id' });
        return { removed: true, revision: state.revision };
        });
      });
    }
  );

  app.post<{ Body?: { cwd?: string; revision?: string; track?: string; ids?: string[] } }>(
    '/api/projects/feature/reorder',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track || !Array.isArray(body.ids)) {
        return reply.status(400).send({ error: 'cwd, track and ids required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;

      return withErrors(reply, () => {
        const target = planFileFor(project, readProjectPlan(project), { track: body.track });
        return writingTo(project, target, () => {
        const { state, result } = mutateProjectDoc(target.project, body.revision ?? null, (doc) =>
          reorderFeatures(doc, body.track as string, body.ids as string[])
        );
        if (!result) return reply.status(404).send({ error: 'Unknown track' });
        return { reordered: true, revision: state.revision };
        });
      });
    }
  );

  // --- Track branches ------------------------------------------------------
  // A track's own branch and worktree (docs/track-branches.md). Creating one is
  // idempotent, so the board, the new-session picker and dispatch can all ask.

  app.get<{ Querystring: { cwd?: string } }>('/api/projects/tracks', async (request, reply) => {
    const typed = request.query.cwd;
    if (!typed) return reply.status(400).send({ error: 'cwd required' });
    // As the New Session field means it: `~` and folders relative to the default one.
    const cwd = resolveCwdInput(typed);
    // One board build serves both the membership check and the answer: an
    // unregistered project otherwise builds it twice per keystroke-debounce.
    const allProjects = getWorkspaceBoard();
    const project = projectOr404(reply, cwd, allProjects);
    if (!project) return reply;
    const board = allProjects.find((p) => pathKey(p.cwd) === pathKey(project.cwd));
    return {
      cwd: project.cwd,
      canBranch: board?.vcs.canDispatch ?? false,
      tracks: (board?.tracks ?? []).map((t) => ({ name: t.name, branch: t.branch })),
    };
  });

  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/branch',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track?.trim()) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      return withErrors(reply, async () => {
        const branch = await ensureTrackBranch(project, body.track as string);
        // The caller opens a session there; it runs /track/install first when
        // this is true, so "Installing dependencies…" shows only when it happens.
        return { branch, needsInstall: needsInstall(branch.worktreePath) };
      });
    }
  );

  // A track worktree's own node_modules, installed before a session opens
  // there so no agent in it can start a second install into the same folder.
  // The path comes from the track's row, never from the browser. Never links
  // the main checkout's copy in (docs/track-branches.md, "Dependencies").
  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/install',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      const branch = getActiveTrackBranch(project.cwd, body.track.trim());
      if (!branch) return reply.status(404).send({ error: `"${body.track}" has no branch` });
      return { install: await installDependencies(branch.worktreePath) };
    }
  );

  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/land',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      const track = body.track;
      // Through the project's merge queue: a merge in progress queues the Land
      // instead of refusing it on the lock. Queued behind one, it answers 202
      // at once and reports like a session's Land (a notification), since the
      // merge ahead can take minutes; otherwise it answers with the result.
      return withErrors(reply, async () => {
        const queued = queueLand(project, track);
        if (queued.queuedBehind === null) return await queued.result;
        void queued.result.then(
          (landed) => notifyLand(project.cwd, track, true, landed.detail),
          (error: Error) => notifyLand(project.cwd, track, false, `Landing "${track}" failed: ${error.message}`)
        );
        return reply.code(202).send({
          queued: true,
          detail: `Queued behind ${queued.queuedBehind}. "${track}" lands at its turn; the result comes as a notification.`,
        });
      });
    }
  );

  // Merge the base into a branched track's worktree, putting its plan back
  // (main holds the commit that deleted it: docs/track-branches.md, "Update
  // from main"). Under the try lock, like Land; a reinstall after it.
  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/update',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      return withErrors(reply, () =>
        updateAndInstall(project, body.track as string)
      );
    }
  );

  // Undo a merge left in progress in a track's worktree (docs/track-branches.md,
  // "Abort merge"). A merge-queue entry holding on it re-checks at once.
  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/abort-merge',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      return withErrors(reply, async () => {
        const result = await withProjectLock(project.cwd, `aborting the merge in "${body.track}"`, () =>
          abortTrackMerge(project, body.track as string, runningSessions())
        );
        kickMergeQueue(project.cwd);
        return result;
      });
    }
  );

  // Lines main still has for a branched track ("both copies") go into its
  // worktree, the worktree's lines winning by id (docs/track-branches.md).
  app.post<{ Body?: { cwd?: string; track?: string } }>(
    '/api/projects/track/move-into-branch',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track) {
        return reply.status(400).send({ error: 'cwd and track required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      return withErrors(reply, async () => {
        const moved = await withProjectLock(project.cwd, `moving "${body.track}" lines into its branch`, () =>
          moveIntoBranch(project, body.track as string)
        );
        const kept = moved.specsKept.length
          ? ` Kept on main, because the branch has its own version: ${moved.specsKept.join(', ')}.`
          : '';
        return {
          ...moved,
          detail:
            (moved.mainCommit
              ? `Moved main’s lines for "${body.track}" into its branch (${moved.mainCommit.slice(0, 8)} on main, not pushed).`
              : `Moved main’s lines for "${body.track}" into its branch.`) + kept,
        };
      });
    }
  );

  // --- Work on main outside any branch -------------------------------------
  // A GUESS at what a track's sessions did on main (track-attribution.ts). The
  // board shows a count; Branch now moves only files the server itself
  // guessed, after the user confirms the list.

  app.get<{ Querystring: { cwd?: string } }>(
    '/api/projects/unbranched-work',
    async (request, reply) => {
      const { cwd } = request.query;
      if (!cwd) return reply.status(400).send({ error: 'cwd required' });
      const project = projectOr404(reply, cwd);
      if (!project) return reply;
      return withErrors(reply, async () => {
        const tracks: Record<string, { files: { path: string; status: string }[]; commits: number }> = {};
        // One context for every track: transcripts, status and the phase list
        // are the same for all of them, and this runs on each project render.
        const ctx = await attributionContext(project);
        for (const t of ctx.doc.tracks) {
          if (getActiveTrackBranch(project.cwd, t.name)) continue; // its work is attributable already
          const guess = await guessTrackWork(project, t.name, ctx);
          // Only uncommitted files: they are what Branch now can act on. Guessed
          // commits alone flag every track with history from before track
          // branches existed; Delete track still offers them, unticked.
          if (guess.files.length > 0) {
            tracks[t.name] = { files: guess.files, commits: guess.commits.length };
          }
        }
        return { tracks };
      });
    }
  );

  app.post<{ Body?: { cwd?: string; track?: string; files?: unknown } }>(
    '/api/projects/track/branch-now',
    async (request, reply) => {
      const body = request.body || {};
      if (!body.cwd || !body.track || !Array.isArray(body.files)) {
        return reply.status(400).send({ error: 'cwd, track and files required' });
      }
      const project = projectOr404(reply, body.cwd);
      if (!project) return reply;
      const files = body.files.filter((x): x is string => typeof x === 'string');
      return withErrors(reply, () =>
        withProjectLock(project.cwd, `moving "${body.track}" off main`, () =>
          branchNow(project, body.track as string, files)
        )
      );
    }
  );

  // --- Delete track ------------------------------------------------------
  // A plan first, then the delete, echoing the plan's token so anything that
  // moved in between is a 409 rather than a surprise (docs/track-branches.md).

  app.get<{ Querystring: { cwd?: string; track?: string } }>(
    '/api/projects/track/delete-plan',
    async (request, reply) => {
      const { cwd, track } = request.query;
      if (!cwd || !track) return reply.status(400).send({ error: 'cwd and track required' });
      const project = projectOr404(reply, cwd);
      if (!project) return reply;
      return withErrors(reply, async () => ({ plan: await planTrackDelete(project, track, runningSessions()) }));
    }
  );

  app.delete<{
    Body?: {
      cwd?: string;
      track?: string;
      token?: string;
      revert?: unknown;
      deleteSpecs?: unknown;
      restoreFiles?: unknown;
      revertGuessed?: unknown;
    };
  }>('/api/projects/track', async (request, reply) => {
    const body = request.body || {};
    if (!body.cwd || !body.track || !body.token) {
      return reply.status(400).send({ error: 'cwd, track and token required' });
    }
    const project = projectOr404(reply, body.cwd);
    if (!project) return reply;
    const strings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

    return withErrors(reply, () =>
      withProjectLock(project.cwd, `deleting "${body.track}"`, () => executeTrackDelete(
        project,
        body.track as string,
        {
          token: body.token as string,
          revert: strings(body.revert),
          deleteSpecs: strings(body.deleteSpecs),
          restoreFiles: strings(body.restoreFiles),
          revertGuessed: strings(body.revertGuessed),
        },
        {
          liveSessions: runningSessions,
          terminateSession: (id) => sessionManager.terminateSession(id),
          removeSessions: removeWorktreeSessions,
          factoryCancelRefusal: (cwd, featureId) => cancelRefusal(cwd, featureId)?.message ?? null,
          cancelFactoryUnit: (cwd, featureId) => cancelUnit(cwd, featureId),
        }
      ))
    );
  });

  logger.info('Project workspace routes registered');
}

/**
 * Run a board write against the file `target` names. A worktree copy is
 * written holding the project lock (try-only, so a busy project is a 409):
 * Land reads that file and then resets it to its merge-base, and a tick
 * written in between would be overwritten without a trace. Main's file needs
 * no lock — Land leaves backlog edits on main alone.
 */
function writingTo<T>(project: RegistryProject, target: { copy: PlanCopy | null }, fn: () => T): T | Promise<T> {
  if (!target.copy) return fn();
  return withProjectLock(project.cwd, `editing "${target.copy.branch.trackName}"`, async () => fn());
}

/**
 * Run a route body and map the errors it may throw onto the reply. One
 * wrapper for every workspace and track route, sync or async, so each error
 * type answers the same way wherever it is thrown:
 *  - ProjectStoreError: its status, with `conflict` set on the 409 staleness
 *    case (the client reloads and says so);
 *  - TrackDeleteError: its status, with the conflicting files of a failed revert;
 *  - TrackBranchError, ProjectBusyError, WorktreeError: their status and message;
 *  - anything else: 500, logged.
 */
/**
 * The board project for `cwd`, or null once a 404 has gone out (the route
 * then returns `reply`). Every route resolves its cwd here, so a request can
 * never point the store at a folder that isn't on the board.
 */
function projectOr404(reply: FastifyReply, cwd: string, board?: WorkspaceProject[]): RegistryProject | null {
  const project = findWorkspaceProject(cwd, board);
  if (!project) reply.status(404).send({ error: 'Unknown project' });
  return project;
}

async function withErrors<T>(
  reply: { status: (code: number) => { send: (body: unknown) => unknown } },
  fn: () => T | Promise<T>
): Promise<T | unknown> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ProjectStoreError) {
      return reply.status(error.status).send({ error: error.message, conflict: error.status === 409 });
    }
    if (error instanceof TrackDeleteError) {
      return reply.status(error.status).send({ error: error.message, conflicts: error.conflicts });
    }
    return replyWithError(reply, error, { known: isTrackError, logger, message: 'project route failed' });
  }
}

/**
 * The track-branch and plan-file errors that carry their own status, for any route that
 * starts track work or writes a plan.
 */
export function isTrackError(error: unknown): error is StatusError {
  return (
    error instanceof ProjectStoreError ||
    error instanceof TrackBranchError ||
    error instanceof ProjectBusyError ||
    error instanceof WorktreeError ||
    error instanceof GitStatusError
  );
}
