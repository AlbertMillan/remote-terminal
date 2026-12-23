import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { getConfig, loadConfig } from './config.js';
import {
  accountNames,
  accountProblems,
  accountSetupMissing,
  accountsSummary,
  defaultAccount,
  projectDefaultAccount,
} from './accounts.js';
import { createLogger } from './utils/logger.js';
import { initDatabase, closeDatabase } from './db/schema.js';
import { handleConnection, closeAllConnections } from './websocket/handler.js';
import { isAllowedWebSocketOrigin } from './websocket/origin.js';
import { sessionManager } from './sessions/manager.js';
import { startClaudeRegistryWatch, stopClaudeRegistryWatch } from './sessions/claude-registry.js';
import { broadcastAccountChanged, broadcastAccountWarnings, broadcastClaudeNames, broadcastSessionRow, broadcastWorking, isDeviceForeground } from './websocket/connections.js';
import { recheckAccounts, startAccountWatch, stopAccountWatch } from './sessions/account-watch.js';
import { getTailscaleCertPaths, getTailscaleStatus } from './auth/tailscale.js';
import { registerAccessGate } from './auth/access-gate.js';
import { notificationService, type NotificationType } from './notifications/service.js';
import { setClaudeSessionId, getSession as getSessionFromDb, getAllSessions as getAllSessionsFromDb } from './db/queries.js';
import { cleanupOrphanedForkFiles, sweepUnloggedSessions } from './sessions/manager.js';
import { reviveListed, reviveSessionsFromRestart } from './sessions/revive-on-boot.js';
import { generateSessionLogForced, generateProjectBackfill, resyncProjectPhases } from './sessions/project-log.js';
import { discoverProjects, findProjectByCwd, getProjectBoard } from './projects/project-discovery.js';
import { hookCwdToStore, pathKey } from './utils/paths.js';
import { deleteHistoryEntry, HistoryDeleteError } from './sessions/history-delete.js';
import { getRecentPaths } from './sessions/recent-paths.js';
import { completeFolder, resolveCwdInput } from './sessions/folder-picker.js';
import { registerProjectRoutes } from './projects/routes.js';
import { migrateBranchedPlans } from './projects/track-branches.js';
import { projectCwdFor } from './projects/worktree-owner.js';
import { sweepLeftoverWorktrees } from './worktrees/worktree.js';
import { registerPlanUsageRoutes } from './usage/plan-routes.js';
import { registerCodexRoutes } from './codex/routes.js';
import { registerMessageRoutes } from './messages/routes.js';
import { usesClaudeLogin } from './sessions/agent-kind.js';
import { registerServerRestartRoutes } from './server-restart.js';
import { registerServerSettingsRoutes } from './server-settings.js';
import { registerFactorySettingsRoutes } from './factory/review-settings.js';
import { registerFactoryBoardRoutes } from './factory/board-routes.js';
import { defaultFactoryRouteDeps, registerFactoryRoutes } from './factory/factory-routes.js';
import { registerAttachmentRoutes, sweepAttachments } from './factory/attachments.js';
import { referencedAttachments } from './factory/intake-store.js';
import { registerFactorySessionRoutes } from './factory/session-routes.js';
import { installSessionLiveness } from './factory/session-claims.js';
import { stopFactory } from './factory/dispatcher.js';
import { registerAgentSessionRoutes } from './agent/sessions-api.js';
import { registerSayRoutes } from './say/routes.js';
import { registerPushRoutes, startPush } from './push/wire.js';
import { registerAlertRoutes } from './alerts/routes.js';
import { alertService, stopAlerts } from './alerts/wire.js';
import { registerUploadRoutes, sweepUploads } from './sessions/uploads.js';
import { registerSessionFileRoutes } from './sessions/session-files.js';
import { agentFor } from './sessions/agents.js';
import { configureSessionEnv, loopbackUrl } from './sessions/session-env.js';
import { installManager, isManagerSessionId, liveManagerDeps, managerHandling } from './manager/wire.js';
import { registerManagerRoutes } from './manager/routes.js';
import { registerManagerAgentRoutes } from './manager/agent-routes.js';
import { loadSnapshot as loadPlanUsage } from './usage/plan-limits.js';
import { scheduleIngest, startUsageLedger, stopUsageLedger } from './usage/ledger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const logger = createLogger('app');

/** Revive one parked session in place; throws its refusal (sessions/revivable.ts). */
async function reviveById(id: string): Promise<void> {
  await sessionManager.reviveChecked({ id });
}

/** Whether its revive waits on another program (sessions/agents.ts slowToResume). */
function isSlowToRevive(id: string): boolean {
  const row = getSessionFromDb(id);
  return !!row && agentFor(row).slowToResume?.(row) === true;
}

export async function createApp(): Promise<FastifyInstance> {
  // Load configuration
  loadConfig();
  for (const problem of accountProblems()) {
    logger.error({ problem }, 'Invalid account configuration (docs/accounts.md)');
  }
  for (const account of accountNames()) {
    try {
      const missing = accountSetupMissing(account);
      if (missing.length > 0) {
        logger.warn({ account, missing }, 'Account settings lack claude-remote setup: run scripts/install-account-setup.mjs (docs/accounts.md)');
      }
    } catch {
      // An unknown account: accountProblems() already said so.
    }
  }
  const config = getConfig();

  // Initialize database
  initDatabase();
  cleanupOrphanedForkFiles();
  // Uploads of deleted sessions, and any older than 30 days (sessions/uploads.ts).
  sweepUploads(new Set(getAllSessionsFromDb().map((s) => s.id)));
  // Add work's images that no filed item names, once a day old (factory/attachments.ts).
  sweepAttachments(referencedAttachments());
  // Retroactively log sessions that ended via crash/OS-shutdown (no-op if disabled)
  sweepUnloggedSessions();
  // Tracks branched before plans moved into track branches still have their
  // section on main: move each once (docs/track-branches.md). In the
  // background — it is git work per track, and a failure only logs.
  void migrateBranchedPlans();
  // Folders a teardown could not delete (a session-log run held them open)
  // and that hold nothing but its stub: no longer worktrees, so nothing else
  // would ever remove them.
  sweepLeftoverWorktrees(config.projectLog.fileName);
  // The last plan-usage reading, so a restart does not blank the chip.
  loadPlanUsage();
  // Import transcript usage (all history on first boot), then keep up. Runs in
  // the background; the board shows what has been read so far.
  startUsageLedger();
  // Claude's own name for each running conversation and whether it is working, for the sidebar.
  startClaudeRegistryWatch(() => sessionManager.getSessionList(), broadcastClaudeNames, broadcastWorking);
  // A shell that exits on its own may now be revivable: refresh that row in every sidebar.
  sessionManager.onAnyExit(broadcastSessionRow);
  // A factory unit a session holds shows paused while its terminal is closed (factory/session-claims.ts).
  installSessionLiveness(
    { isRunning: (id) => sessionManager.isRunning(id), nameOf: (id) => getSessionFromDb(id)?.name ?? null },
    (listener) => sessionManager.onAnyLiveChange(listener)
  );
  startAccountWatch(
    // A Codex session doesn't run on its account's Claude login: never flagged for it.
    () => sessionManager.getRunningSessions().filter(usesClaudeLogin),
    broadcastAccountWarnings,
    (s) => broadcastAccountChanged({ kind: 'account-changed', sessionId: s.id, name: s.name, detail: s.detail, timestamp: new Date().toISOString() })
  );

  // Push to the Android app; off (and logged once) without a Firebase service account.
  startPush({
    isForeground: isDeviceForeground,
    session: (id) => sessionManager.getSessionList().find((s) => s.id === id),
    manager: { handling: managerHandling, isManager: isManagerSessionId },
  });

  // Determine TLS configuration
  let httpsOptions: { key: Buffer; cert: Buffer } | undefined;

  if (config.tls.enabled) {
    if (config.tls.certPath && config.tls.keyPath) {
      // Use configured cert paths
      try {
        httpsOptions = {
          key: readFileSync(config.tls.keyPath),
          cert: readFileSync(config.tls.certPath),
        };
        logger.info('Using configured TLS certificates');
      } catch (error) {
        logger.error({ error }, 'Failed to load TLS certificates');
      }
    } else {
      // Try to get Tailscale certs
      const tailscaleCerts = await getTailscaleCertPaths();
      if (tailscaleCerts) {
        try {
          httpsOptions = {
            key: readFileSync(tailscaleCerts.keyPath),
            cert: readFileSync(tailscaleCerts.certPath),
          };
          logger.info({ certPath: tailscaleCerts.certPath }, 'Using Tailscale TLS certificates');
        } catch (error) {
          logger.warn({ error }, 'Failed to load Tailscale certificates, falling back to HTTP');
        }
      }
    }
  }

  // Create Fastify instance. When TLS is off, `https` must be OMITTED rather than
  // passed as undefined: a literal `https: undefined` matches none of Fastify's
  // overloads, so it falls back to inferring the HTTP/2 signature and every route
  // handler downstream then mismatches on Http2ServerRequest vs IncomingMessage.
  // The TLS branch really does produce FastifyInstance<https.Server>, which is not
  // assignable to the http default, hence the narrow cast — only the raw-server
  // generic differs; the instance is identical at runtime.
  const app: FastifyInstance = httpsOptions
    ? (Fastify({ logger: false, https: httpsOptions }) as unknown as FastifyInstance)
    : Fastify({ logger: false });

  // Register WebSocket plugin
  await app.register(fastifyWebsocket);

  // Host, Origin and identity for every /api/* and /ws request (auth/access-gate.ts,
  // docs/auth.md). Before any route, so every route and plugin scope below inherits it.
  registerAccessGate(app, {
    hosts: () => {
      const { hostname, allowedHosts } = getConfig().server;
      return [hostname, ...(allowedHosts ?? [])];
    },
  });

  // Determine static files path
  // In dev mode, __dirname is src/server, so we need to go up to project root
  // In production, __dirname is dist/server
  const projectRoot = join(__dirname, '..', '..');
  const clientDistPath = join(projectRoot, 'dist', 'client');
  const clientSrcPath = join(projectRoot, 'src', 'client');

  // Use dist/client if it exists (has built JS files), otherwise fall back to src/client
  const staticPath = existsSync(join(clientDistPath, 'terminal.js')) ? clientDistPath : clientSrcPath;

  // Every session PTY learns where this server and its CLI are
  // (docs/session-orchestration.md). The protocol is what was actually set up:
  // TLS enabled with no usable certificate falls back to HTTP above.
  configureSessionEnv({
    url: loopbackUrl(httpsOptions ? 'https' : 'http', config.server.host, config.server.port),
    cliPath: join(projectRoot, 'scripts', 'cr-session.mjs'),
  });

  // Sessions the last Build & restart parked come back before the server listens, so the
  // browser's reload finds them live (project/revive-after-build-restart.md). After
  // configureSessionEnv, or every revived PTY lacks the server URL and its CLI.
  // Those that wait on another program come after, each shown to the browsers as it is back.
  const slowToRevive = await reviveSessionsFromRestart(config.persistence.dataDir, reviveById, isSlowToRevive);
  if (slowToRevive.length > 0) {
    app.addHook('onListen', async () => {
      // Not awaited: listen() waits for this hook.
      void reviveListed(slowToRevive, async (id) => {
        await reviveById(id);
        broadcastSessionRow(id);
      });
    });
  }
  // The factory manager comes back at every boot, not only after Build & restart, and after
  // configureSessionEnv for the same reason (project/factory-manager.md).
  const managerInstructions = join(projectRoot, 'src', 'server', 'manager', 'manager-instructions.md');
  await installManager(managerInstructions);

  logger.debug({ staticPath }, 'Serving static files from');

  // Register static file serving
  await app.register(fastifyStatic, {
    root: staticPath,
    prefix: '/',
  });

  // Health check endpoint
  app.get('/health', async () => {
    const tailscaleStatus = await getTailscaleStatus();
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      sessions: sessionManager.getAllSessions().length,
      tailscale: tailscaleStatus,
    };
  });

  // API endpoints
  app.get('/api/sessions', async () => {
    return { sessions: sessionManager.getSessionList() };
  });

  // Recent working directories (for the new-session path dropdown)
  // The accounts a new session can run under, for the New Session picker. Readiness only:
  // who is logged in where is said by a refusal, to the client that asked to launch.
  app.get('/api/accounts', async () => accountsSummary());
  // What "Default" means for a new session in `cwd`: its project's account, else the
  // configured one. A name only, like the route above.
  app.get<{ Querystring: { cwd?: string } }>('/api/accounts/resolve', async (request) => {
    const fromProject = projectDefaultAccount(projectCwdFor(request.query?.cwd ? resolveCwdInput(request.query.cwd) : undefined));
    return fromProject
      ? { account: fromProject, source: 'project' as const }
      : { account: defaultAccount(), source: 'default' as const };
  });

  app.get('/api/recent-paths', async () => {
    return { paths: getRecentPaths().map((p) => p.cwd) };
  });

  // The New Session folder field: completions, project search and the verdict on what is
  // typed. Read-only; creating happens in session.create (sessions/folder-picker.ts).
  app.get<{ Querystring: { q?: string } }>('/api/paths/complete', async (request) => {
    const q = typeof request.query?.q === 'string' ? request.query.q : '';
    return completeFolder(q);
  });

  // Project workspace: canonical PROJECT.md board, registry and feature edits.
  registerProjectRoutes(app);
  // Files dropped, pasted or shared into a session from another device (sessions/uploads.ts).
  registerUploadRoutes(app);
  // File paths printed in a terminal, opened from the browser (sessions/session-files.ts).
  registerSessionFileRoutes(app);
  registerPlanUsageRoutes(app, { runningSessions: () => sessionManager.getRunningSessions().filter(usesClaudeLogin) });
  // Codex sessions: their hooks, and the sidebar's Codex limits (docs/codex-sessions.md).
  registerCodexRoutes(app);
  // Messages between Codex sessions and any other: loopback and a session token, as below.
  registerMessageRoutes(app);
  registerServerRestartRoutes(app, {
    projectRoot,
    port: config.server.port,
    sessions: {
      dataDir: config.persistence.dataDir,
      targets: () => sessionManager.restartTargets(),
      park: (ids) => sessionManager.parkForRestart(ids),
      // A session that failed to park is still running: skip it, or its revive is refused.
      revive: async (ids) => {
        const parked = ids.filter((id) => !sessionManager.isRunning(id));
        for (const id of await reviveListed(parked, reviveById)) broadcastSessionRow(id);
      },
    },
  });
  registerServerSettingsRoutes(app);
  registerFactorySettingsRoutes(app);
  // Settings → Factory → Manager: its settings and on/off, the user's only (manager/routes.ts).
  registerManagerRoutes(app, { lifecycle: () => liveManagerDeps(managerInstructions) });
  registerManagerAgentRoutes(app);
  registerFactoryBoardRoutes(app);
  // Add, send, status, answer, triage; /api/agent/factory/* authenticate like the routes below.
  registerFactoryRoutes(app, { ...defaultFactoryRouteDeps, reportFolder: projectRoot });
  // Images for Add work, uploaded before the add names them (factory/attachments.ts).
  registerAttachmentRoutes(app);
  // Take over / Return to factory / Done: the board's and sessions' (`cr factory take|return|done`).
  registerFactorySessionRoutes(app);
  // Sessions that start sessions: loopback + per-session token, unlike the rest of /api/*.
  registerAgentSessionRoutes(app);
  registerPushRoutes(app);
  // Settings → Alerts and each session's bell (docs/alerts.md). The alerts' own listener is
  // another server on another port: nothing of this one may be reachable through it.
  registerAlertRoutes(app, { service: alertService });
  // Alt+W: the professional term for a vague word in the prompt (project/say-it-right.md).
  registerSayRoutes(app);

  // Project logs: cross-project board (discovery + parsed SESSION-LOG.md entries)
  app.get('/api/project-logs', async () => {
    return { projects: getProjectBoard() };
  });

  // Backfill SESSION-LOG.md for specific projects without one. Body REQUIRES
  // { cwds: string[] } — there is intentionally no "all projects" mode, so a
  // single request can't quietly queue a paid claude run for every repo on disk.
  // Jobs fire into the bounded generation queue; the request returns 202 and
  // progress is observable via GET /api/project-logs as each `hasLog` flips.
  // Projects with an existing log are never overwritten.
  app.post<{ Body?: { cwds?: string[] } }>('/api/project-logs/backfill', async (request, reply) => {
    const body = (request.body || {}) as { cwds?: string[] };
    if (!Array.isArray(body.cwds) || body.cwds.length === 0) {
      return reply.status(400).send({ error: 'cwds required (per-project backfill only)' });
    }
    const wanted = new Set(body.cwds.map(pathKey));
    const targets = discoverProjects().filter((p) => !p.hasLog && wanted.has(pathKey(p.cwd)));

    // Fire-and-forget: generateProjectBackfill is queue-bounded and never throws.
    for (const p of targets) {
      void generateProjectBackfill({ cwd: p.cwd, transcriptPaths: p.transcriptPaths });
    }
    logger.info({ accepted: targets.length }, 'project-log: backfill accepted');
    return reply.status(202).send({ accepted: targets.length, cwds: targets.map((p) => p.cwd) });
  });

  // Re-sync a single project's phases manifest from its current plan docs (no
  // session entry written). Synchronous: the client awaits and reloads the board.
  app.post<{ Body?: { cwd?: string } }>('/api/project-logs/resync', async (request, reply) => {
    const cwd = (request.body as { cwd?: string } | undefined)?.cwd;
    if (!cwd || typeof cwd !== 'string') {
      return reply.status(400).send({ error: 'cwd required' });
    }
    // Only run the write-capable agent in a directory we actually discovered —
    // never an arbitrary path supplied by the request.
    const project = findProjectByCwd(cwd);
    if (!project) {
      return reply.status(404).send({ error: 'Unknown project' });
    }
    const outcome = await resyncProjectPhases(project.cwd);
    return { cwd: project.cwd, outcome };
  });

  // Delete one session-history entry from a project's SESSION-LOG.md, and the
  // backing Claude transcript with it. The transcript is only unlinked once no
  // surviving entry references it (several entries can share one conversation),
  // so pass scope: 'conversation' to clear every entry for that session id at once.
  app.post<{
    Body?: { cwd?: string; entryIndex?: number; claudeSessionId?: string | null; scope?: string };
  }>('/api/project-logs/entry/delete', async (request, reply) => {
    const body = (request.body || {}) as {
      cwd?: string;
      entryIndex?: number;
      claudeSessionId?: string | null;
      scope?: string;
    };
    if (!body.cwd || typeof body.cwd !== 'string') {
      return reply.status(400).send({ error: 'cwd required' });
    }
    if (typeof body.entryIndex !== 'number' || !Number.isInteger(body.entryIndex) || body.entryIndex < 0) {
      return reply.status(400).send({ error: 'entryIndex required (non-negative integer)' });
    }
    try {
      return deleteHistoryEntry({
        cwd: body.cwd,
        entryIndex: body.entryIndex,
        expectedClaudeSessionId: body.claudeSessionId ?? null,
        scope: body.scope === 'conversation' ? 'conversation' : 'entry',
      });
    } catch (error) {
      if (error instanceof HistoryDeleteError) {
        return reply.status(error.status).send({ error: error.message });
      }
      logger.error({ error }, 'project-log: entry delete failed');
      return reply.status(500).send({ error: error instanceof Error ? error.message : 'Delete failed' });
    }
  });

  // Claude session ID registration (called by the Stop hook)
  app.post<{
    Params: { sessionId: string };
    Body: { claudeSessionId: string; cwd?: string };
  }>('/api/session/:sessionId/claude-session', async (request, reply) => {
    const { sessionId } = request.params;
    const body = request.body as { claudeSessionId?: string; cwd?: string };
    const claudeSessionId = body?.claudeSessionId;

    if (!claudeSessionId || typeof claudeSessionId !== 'string') {
      return reply.status(400).send({ error: 'claudeSessionId required' });
    }

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidPattern.test(claudeSessionId)) {
      return reply.status(400).send({ error: 'Invalid claudeSessionId format' });
    }

    // C2: Validate session exists to prevent arbitrary ID poisoning
    const dbSession = getSessionFromDb(sessionId);
    if (!sessionManager.getSession(sessionId) && !dbSession) {
      return reply.status(404).send({ error: 'Session not found' });
    }

    // A `claude` run inside a Codex session's terminal: the row resumes its Codex conversation,
    // and a Claude id on it would bring Claude's transcript and log code to that row.
    if (!usesClaudeLogin(dbSession)) return { success: false, ignored: 'a Codex session' };

    let cwd = typeof body?.cwd === 'string' && body.cwd.length > 0 ? body.cwd : undefined;
    // Convert MSYS/Git Bash Unix-style paths to Windows paths (e.g. /c/Users/... → C:\Users\...).
    // Uppercase the drive letter: Git Bash emits a lowercase /c/, but Windows convention (and
    // claude --resume's case-sensitive cwd matching) expects C:\. Preserving the lowercase here
    // previously seeded lowercase cwds into the DB, hiding sessions from the resume picker.
    if (cwd && process.platform === 'win32') {
      cwd = cwd.replace(/^\/([a-zA-Z])\//, (_, d) => `${d.toUpperCase()}:\\`).replace(/\//g, '\\');
    }
    // A subfolder of the stored cwd is Claude's `cd`, not a new project (hookCwdToStore).
    setClaudeSessionId(sessionId, claudeSessionId, hookCwdToStore(dbSession?.cwd, cwd));
    // A Claude just started or stopped here, possibly right after a `/login`.
    recheckAccounts();
    return { success: true };
  });

  // Notification webhook endpoint
  app.post<{
    Params: { sessionId: string; type: string };
  }>('/api/notify/:sessionId/:type', async (request, reply) => {
    const { sessionId, type } = request.params;

    // Validate notification type
    if (type !== 'needs-input' && type !== 'completed') {
      return reply.status(400).send({ error: 'Invalid notification type. Use "needs-input" or "completed".' });
    }

    // Validate session exists
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      // Session might not be active but still valid - allow notification
      logger.debug({ sessionId, type }, 'Notification for inactive session');
    }

    // Trigger notification
    notificationService.notify(sessionId, type as NotificationType);
    // A finished turn has just written its usage to the transcript.
    if (type === 'completed') scheduleIngest();

    return { success: true, sessionId, type };
  });

  // Dev-only: smoke-test the project-log generator against an existing session.
  // Registered only when CLAUDE_REMOTE_DEV=1 so it never exists in production.
  // Runs even if projectLog.enabled is false, so you can test without flipping
  // the global config. Example:
  //   curl -X POST http://localhost:4220/api/dev/project-log/<sessionId>
  if (process.env.CLAUDE_REMOTE_DEV === '1') {
    app.post<{ Params: { sessionId: string } }>(
      '/api/dev/project-log/:sessionId',
      async (request, reply) => {
        const { sessionId } = request.params;
        const session = getSessionFromDb(sessionId);
        if (!session) {
          return reply.status(404).send({ error: 'Session not found' });
        }
        if (!session.claudeSessionId) {
          return reply.status(400).send({
            error: 'Session has no claudeSessionId — ensure the claude-session hook ran for it.',
          });
        }
        logger.info({ sessionId }, 'Dev endpoint: forcing project-log generation');
        const outcome = await generateSessionLogForced({
          sessionId: session.id,
          name: session.name,
          cwd: session.cwd,
          claudeSessionId: session.claudeSessionId,
          createdAt: session.createdAt,
          account: session.account,
        });
        return { sessionId, outcome, cwd: session.cwd, fileName: getConfig().projectLog.fileName };
      }
    );
    logger.warn('Dev endpoint enabled: POST /api/dev/project-log/:sessionId');
  }

  // WebSocket endpoint. The origin check runs in preValidation so a cross-site socket is
  // refused with a 403 before the upgrade, never reaching the Tailscale identity check —
  // which would otherwise authenticate it as whichever user's browser opened it.
  app.get('/ws', {
    websocket: true,
    preValidation: async (request, reply) => {
      const origin = request.headers.origin;
      if (!isAllowedWebSocketOrigin(origin, request.headers.host)) {
        logger.warn({ origin, host: request.headers.host }, 'WebSocket rejected: cross-origin');
        await reply.code(403).send('Forbidden');
      }
    },
  }, (socket, request) => {
    handleConnection(socket, request);
  });

  // Graceful shutdown handler
  const shutdown = async () => {
    logger.info('Shutting down...');

    // Close all WebSocket connections
    closeAllConnections();

    // Before the sessions: their parking is not a wait.
    await stopAlerts();

    // Shutdown session manager
    await sessionManager.shutdown();

    stopUsageLedger();
    stopClaudeRegistryWatch();
    stopAccountWatch();

    // Factory runs give their claims back (to resume at the next boot) while the
    // database is still open; bounded, so a run slow to die never holds shutdown.
    await Promise.race([stopFactory(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);

    // Close database
    closeDatabase();

    // Close server
    await app.close();

    logger.info('Shutdown complete');
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  return app;
}
