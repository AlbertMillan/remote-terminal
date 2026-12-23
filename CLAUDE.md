# CLAUDE.md

Loaded into every agent run here, every turn: it holds **rules**. The reasoning (the bug
each came from, alternatives, measurements) is in the `docs/` file linked from each group.
**Before changing a subsystem, read its doc.**

Claude Remote: a self-hosted remote terminal (xterm.js over Tailscale) with session
persistence (tmux on Linux/macOS, a SQLite-persisted scrollback on Windows/ConPTY), a
project workspace over `PROJECT.md`, and a code factory running planned features in git worktrees.

## Commands and environment

`npm run dev` (tsx watch) · `npm run build` · `npm start` · `npm test` (vitest) · `npm run lint` ·
`npm run verify` (all of them side by side, ~20 s, needs Node 26: run this before reporting done)

- `npm test` is the **fast** set; the git- and process-heavy suites listed in
  `vitest.shared.ts` run only via `npm run test:integration`. **Never run that (or the
  full suite) unless the user asks**: it takes ~1.5 min of the whole machine.
  A test file that starts over 100 processes fails in the fast set: test the logic without git,
  share one repo between tests that only read it, or add the file to that list; don't raise
  the limit, or the suite grows back.
- Tests make repositories with `testRepo()` (`tests/helpers/test-repo.ts`), never their own
  `git init`: it copies a ready-made one, where each `init`…`commit` starts six processes. A test
  that only needs a branched track uses `branchedTrack()` (28 starts less each). They
  wait by polling with a deadline, never a fixed sleep, which adds its whole length to every run.
  `npm run verify` ends with the five slowest files. → `docs/verify-speed.md`
- `leaveEfficiencyMode()` stays before anything the server spawns at boot: a process started
  earlier stays on Windows' slow cores with all it starts, so every build and test in that
  session runs ~10x slower. → `docs/verify-speed.md`
- No formatter. **Never run prettier**: with no `.prettierrc` it rewrites the tree to double
  quotes. Match the surrounding style by hand.
- Port **4220** is the user's live server. In a track or factory worktree, **never ask for a
  restart to test your code**: 4220 runs main's `dist/`, so it loads none of it and closes
  every terminal. Use the isolated boot (`project/QA.md`, Flow 3).
- ESM, `@server/*`/`@client/*` aliases, Node 22.12+ (runs on 26 LTS), esbuild for
  production. Data and the live log: `~/.claude-remote/` (`logs/server.log`, JSON; read
  with `npx pino-pretty`). Tests write no log; an isolated boot logs next to its
  `CLAUDE_REMOTE_CONFIG`.

## Map

- Server: `index.ts` · `app.ts` · `sessions/` (`manager.ts`, `session-open.ts`,
  `boot-sweep.ts`, `pty-handler.ts`, `session-env.ts`) · `websocket/` (`handler.ts`,
  `connections.ts`, `handlers/`, `protocol.ts`, `validation.ts`, `origin.ts`) · `db/` ·
  `auth/tailscale.ts` · `projects/` (registry, `PROJECT.md`, board, tracks,
  `merge-trailers.ts`, `job-history.ts`) · `factory/` (code factory, spec
  `project/code-factory.md`: `store.ts`, `intake.ts`/`send.ts`/`triage.ts` in,
  `dispatcher.ts` + `runner.ts` + `steps.ts` (`mockup-step.ts`, `review-step.ts`) run,
  `merge-queue.ts` out, `takeover.ts`/`session-claims.ts` for sessions holding units,
  `cancel.ts`, `track-work.ts`, `factory-boot.ts`) · `manager/` (the factory manager
  session: lifecycle, events, wake, decisions, limits) · `worktrees/` · `qa/` ·
  `say/` (Alt+W's terms, drawings and word counts) · `codex/` (Codex's hooks, limits and queue) ·
  `messages/` (to and from Codex sessions) · `alerts/` (Carmille's alerts, port 4391) ·
  `agent/claude-run.ts` (every headless `claude -p`) · `agent/sessions-api.ts` (agent
  routes; CLI `scripts/cr-session.mjs`, skill `skills/claude-remote-sessions/`).
- Client: `terminal.ts` · `session-manager.ts` (+ its `*-view.ts`/`*-modal.ts`) ·
  `say-*.ts` + `prompt-box.ts` (Alt+W, Say It Right) ·
  `project-workspace.ts` · `factory-*.ts` (overlay, board, mockup drawer, claims, settings).

## WebSocket (`/ws`; message types in `protocol.ts`)

- Server → client payloads live in `src/shared/protocol.ts` (`ServerPayloads`), read by the
  client and checked on every `createMessage()`. It imports nothing, or the client's
  type-check pulls in server modules; never re-declare a payload on either side.
- Whether terminal input is something the user did comes only from `terminalInputKind()`
  (`shared/terminal-input.ts`, copied in the app's `TerminalInput.kt`), never a local pattern,
  or a query reply or mouse hover counts as typing in one place and not another.
- `cols`/`rows` from **any** message pass `websocket/validation.ts` before reaching a PTY.
- `attachToSession()` detaches first; keep it there, or the old session's listener leaks
  and keystrokes arrive twice. Output goes only through the connection's `TerminalOutput`
  (`terminal-output.ts`), never a bare `ws.send`, or a slow client buffers without limit.
- Every `/api/*` and `/ws` request passes the access gate (`auth/access-gate.ts`, registered
  before any route): Host, Origin on writes, then loopback or a Tailscale identity. It judges
  the **matched route**, never the raw URL (`/%61pi/…` runs `/api/…`). Without it the LAN
  gets a shell. `auth.enabled` defaults on; a missing `tailscale` refuses, never admits.
  A dotted name the user really uses goes in `server.allowedHosts`, never a wildcard.
  → `docs/auth.md`
- Terminal-path routes (`sessions/session-files.ts`) check containment **lexically before
  any filesystem call**: a UNC path reaching `realpath` sends the user's NTLM hash to that host.

## Two authors of change → `docs/change-provenance.md`

- Anything that reads, moves, reverts or attributes changes handles **both** factory-built
  edits (recorded; old job merges too) and session-built edits (inferred), or it breaks
  for one way of working.
- Act on records by default; show inferences as **unticked** guesses, or unrelated work
  is reverted or moved.

## Sessions → `docs/session-revive.md`, `session-fork.md`, `session-history-delete.md`, `session-orchestration.md`

- `attachable` = a live PTY in memory, so every row is stale after a restart. `shutdown()`
  parks sessions `idle`, never `terminated`, so they can revive.
- Revive is **in place** (same id, name, order) and seeds from `restoreScrollbackRaw(id)`,
  or the persisted scrollback is dropped. No `maxSessions` check there.
- Only Build & restart writes `revive-on-boot.json` (parking first, since the restart is a
  hard kill); boot revives it after `configureSessionEnv()`, or the PTYs lack the CLI.
- A rejected `session.attach` clears the client's `attachingSessionId`, or that session
  never gets a terminal again.
- History delete unlinks a transcript only if **no surviving entry** references it (index
  re-parsed server-side, 409 on mismatch); a transcript id must be a plain UUID inside
  `~/.claude/projects`, or nothing is unlinked.
- Fork, Resume, revive and started sessions all type through `injectCommand()`.
- A started session's `claude` is launched with its stored profile (`launchFlags()`:
  mode, `--strict-mcp-config`, opted-in servers) at start, revive **and** history Resume,
  or it reloads the full MCP roster (~21k tokens) on every turn. Its MCP config lives in
  `<dataDir>/mcp/`, never the worktree (`commitAll`) or the prompt folder (`--add-dir`
  lets the session read its keys).
- A read-only peer (`sessions.access = 'read'`) gets its `--settings` deny rule from
  `launchFlags()` on every launch, written as `Edit(//c/…/**)` (`permissionRulePath()`):
  Claude Code ignores `Write(path)` rules and `//C:/…` paths without a word, so a rule in
  another form lets the peer edit the builder's worktree. → `docs/session-orchestration.md`
- **Every PTY gets its env from `sessionEnv(id)`**, or its agent can't use the CLI.
- **Every `claude` claude-remote launches (PTY or `runClaude`) gets its account's
  `accountEnv()` and passes `preflight()`**, or it runs under whatever login `~/.claude`
  (or an inherited token) has, and personal work reports to the org's collector. Every
  Claude Code path goes through `accounts.ts`, never `join(homedir(), '.claude', …)`.
  → `docs/accounts.md`
- `/api/agent/*` needs loopback **and** a session token (`authenticate()`, the one guard);
  the gate admits every tailnet caller to the rest of `/api/*`, so dropping either lets any
  tailnet device act as a session. Tokens live only in `session-env.ts`'s Map, never the DB, logs or scrollback.
- A started session runs under its **caller's** account (another is refused, 403), or one
  login's session orchestrates work on another's.
- A session changes account only through `changeSessionAccount()`, every refusal and the
  target's `preflight()` **before** it parks the session, or a refused move costs the user
  a running terminal. → `docs/accounts.md`
- Cross-account registry copies (`registry-mirror.ts`) replace or delete a file only while
  it holds the manifest's hash, and never run on an isolated boot or under vitest, or they
  overwrite a live Claude's entry or empty the live server's copies. → `docs/accounts.md`
- Started sessions (`spawned_by`) can't start sessions. Prompt files live under
  `<dataDir>/prompts/<id>/`, never in a worktree, or `commitAll` commits them.
- Worktrees get a **copy** of `.claude/settings.local.json` (`ensureLocalClaudeSettings`),
  never a link, never over an existing copy, and only once git ignores the path.
- `POST /api/agent/land` lands the **caller's** worktree's track, or a named one only if a
  session the caller started (`spawned_by`) works in it; never any other, or one token lands
  the whole project. It lands from `onResponse`, after the `202`: it may close the caller,
  whose agent needs its answer first. Never hold the project lock across that reply.
- `utils/claude-env.ts` strips inherited `CLAUDE_CODE_*` session markers with a
  **denylist**, never a `CLAUDE_*` wildcard (that kills the user's settings). Without it no
  PTY saves its transcript, breaking Fork, resume and SESSION-LOG.
- The server installs `skills/` into `~/.claude/skills` at boot (`installSkillsAtBoot`),
  never on an isolated boot, which would install an unlanded skill.

## Codex sessions → `docs/codex-sessions.md`

- A Codex id goes only in `codex_session_id`, never `claude_session_id`, or transcript, history,
  ledger and SESSION-LOG code looks for Claude files under it. Per-agent behaviour goes in
  `sessions/claude-agent.ts` / `codex-agent.ts`, never an `if (codex)` at the call site.
- Every `codex` typed gets `--no-daemon`, or its commands may run with another process's env and
  lose the token. Never pass `--dangerously-bypass-hook-trust` or answer its trust screens.
- A message's text (`src/server/messages/`) is another agent's: never typed, logged or passed
  through a shell, or it runs as the user's own words. Only `NOTICE_LINE` is typed, and only into
  an empty prompt box (`holdReason()`), or it answers an open question. `codexPrompt()`'s first line
  and `codex-hook.mjs` change together, or no message ever reads as delivered.
- Only the user changes `~/.codex` (`scripts/install-codex-hooks.mjs`), never the server or a
  test: the Codex desktop app shares it. No test starts the real `codex`.
- Never read `auth.json`, nor log or return the email, ids or plan name `account/read` gives.
- No part of a repository's `.git` is ever made writable for a Codex sandbox (`--add-dir`), or what it
  writes there picks programs the server's own git calls run as the user. A started Codex commits
  through `codex/commit.ts`. Its sandbox is no security boundary: never rely on it as one.
- A Codex peer's flags come from `startedCodexLaunch()` by the row's `access`, on start and revive; with no
  notes folder, or an MCP server it can't turn off, it throws. Any fallback lets a read-only peer write the
  worktree. Revive rows through `reviveChecked()`, or a started Codex session is refused.
- Starting the other agent goes through `refuseCrossAgent()`, or it spends the user's other
  subscription without their setting.
- Codex limits stay out of `usage/plan-limits.ts` and the factory, or they pass for a Claude
  login's. Name a window by `windowDurationMins`, never by position.

## Code factory → `docs/code-factory.md` (spec: `project/code-factory.md`)

- An agent route that acts on factory work calls `actionReason()` and, on a unit,
  `refuseOverCap()` before acting, and records `recordDecision()` after, or the factory
  manager acts there unlogged, uncapped and while paused. → `docs/factory-manager.md`
- The manager never gets a route to Land, Delete track, settings or removing a project
  (`refuseForManager()`): those are always the user's.

- **Cancel** (`cancel.ts`): refusals → mark `cancelled` → abort and **await** the run →
  drop a parked merge → tear down a loose item's worktree. Marking first keeps the run from
  reopening the items; awaiting keeps `git worktree remove` off a dying process's files.
- Factory steps and the resolver time out by `factoryStepTimeoutMs()` (Settings → Factory;
  0 = none, so `runClaude` sets no timer), never `projectLog.timeoutMs`, which kills them.
- Usage comes only from the transcript ledger (`src/server/usage/`), keyed by `message.id`,
  never the `claude -p` envelope. Every `runClaude` passes a `tag`, recorded in
  `agent_runs` **before** the spawn. Nothing deletes ledger or `agent_runs` rows; writes
  outside `usage/` call `invalidateUsageCache()`. → `docs/token-usage-feature.md`
- The retired pipeline's `jobs`/`job_stages` tables stay, never dropped and never written:
  `projects/job-history.ts` reads them so Delete track still finds old job merges.
- Non-git projects are `git init`ed and never pushed; Plastic workspaces are refused.
- `removeWorktree`'s steps are **independent** (a busy folder must not skip `branch -D`);
  a failed `createWorktree` deletes only the branch it created; track folders use 8 id
  chars (git refuses paths past ~210 on Windows).
- **Never link `node_modules` (or anything) into a worktree**: `git worktree remove`
  deletes through a junction. Install with the lockfile (`project-deps.ts`).
  `removeWorktree` unlinks every link before git runs and skips git while one remains.
- `resolveInWorktree()` resolves symlinks before its containment check, for a path that does
  not exist yet too (its deepest existing part). Never return such a path on `!existsSync`, or a
  write lands outside the worktree through a link.

### Agent runs — `agent/claude-run.ts`

- Runs queue **per project lane**; lane-less runs share the default lane. Factory step
  runs take a **seat** instead (`RunOptions.seat`, added by the runner's wrapped
  `deps.runClaude`), held only while the agent runs and serialised per worktree; a step
  that calls `runClaude` around the runner gets no seat and runs unbounded.
- `spawned_at` = process start, `started_at` = admission; the gap is queue wait, not work.
- Every run passes `--tools` (from `builtinToolsFor()`), `--strict-mcp-config` and
  `--disable-slash-commands`. Enabling MCP for a stage: scope `--mcp-config` to one server
  or keep `ToolSearch` in `--tools`, or every MCP tool loads eagerly.
- A work step **resumes the unit's session**; a failed resume re-runs fresh, but
  `RunAbortedError` is re-thrown so a cancel never re-runs. Fresh instead: each track
  feature after the first (handoff, `factory/handoff.ts`), fix and review-fix (stored
  findings + diff, `runFix()`; a step cut short resumes its own), a session idle past
  `coldResumeAfterMinutes`, and the summary, which is no work handler, or its session
  becomes the one the next step resumes. Handoffs and notes live under
  `<dataDir>/prompts/<unit>/`, never the worktree (`commitAll`). → `docs/code-factory.md`
- Factory step runs get `contextControls()` (`--autocompact` + `--settings` compaction
  hooks in the unit's prompt folder); the hook script always exits 0, or a PreCompact
  exit 2 blocks the compaction and the run grows unbounded.
- Build runs end with a report parsed by `build-report.ts`; a blocking one (an unanswered
  criterion, a missing heading) parks the merge step. Fake build replies in tests use
  `passingReport()`, or they park at merge. → `docs/code-factory.md`
- Prompt scoping is advisory; the post-run revert outside the allowed globs enforces it.
  Keep both.

### Project docs

`PROJECT.md` · `project/<slug>.md` (spec) · `project/QA.md` · `project/reviews/` (gitignored)

- Feature ids `f-xxxxxx` are server-generated and **stable**: never renumber, reuse or
  rewrite one.
- `project-doc-format.ts` owns the format; parsing never throws, unknown lines round-trip.
- Every UI write carries a content-hash `revision`; a stale one gets **409**.

### Track branches → `docs/track-branches.md`

- Main's `PROJECT.md` owns backlog and landed tracks; a branched track's **worktree** owns
  its section and specs. Read via `readProjectPlan()`, write via `planFileFor()`, or the
  board and the factory miss branched tracks. Never write `## Track:` on main for one.
  Worktree-file writes take the project lock.
- A move deletes a spec from main only if the worktree holds main's exact content.
- Land copies the section back to main **before** merging and resets the branch's copy to
  its merge-base. Merging main into a track branch must restore the track's section and
  specs (`updateTrackFromMain`): main holds the commit that deleted them.
- Ask git about many paths in one call (`entriesAt`), never one per path in a loop: each costs
  tens of ms on Windows. It throws when the read failed, which is never "not there".
- Plan commits on main use a **temporary index** (`commitOnHead`), never `git add`, or the
  user's staged work rides along. Land refuses staged files and uncommitted code, naming them.
- A merge into a track branch happens **in the track worktree**, never pushes.
- Every factory merge and Land records `merge_sha`; factory merges carry `Job-Id`/`Feature`
  trailers (`projects/merge-trailers.ts`), as old job merges did.
- Both Lands and factory merges go through the per-project merge queue
  (`factory/merge-queue.ts`), one entry at a time; a new merge path that bypasses it
  interleaves with a queued one. It takes the lock only around shared-checkout git (never
  across a resolver or verify run), holds on a dirty main, never merges code it changed
  (update, resolution) without re-verifying, nor a file still holding a conflict marker.
  → `docs/track-branches.md`
- Land and Update refuse while the track's factory work runs (`trackFactoryWork()`; the
  queue passes its own entry as `ownMerge`), or they remove a worktree an agent writes in.
- `track_branches` is unique only among **unlanded** rows (partial index).
- Worktree sessions are session-logged into main (`worktreeOwner()`), run there too, or the
  entry dies with the folder and the run holds it open (`EBUSY`).
- Land closes the worktree's running sessions **after** every refusal, awaiting each.
  Land, Delete and the board read `getRunningSessions()` (an exited shell holds nothing).
- Delete track reverts only merges tied by sha, trailer, or a **unique** `Merge job:
  <title>` subject, reading `--first-parent` merges only. Its order: preflight → cancel
  the track's factory units (all refusals checked first) → revert `--no-commit` (conflict:
  abort + `reset --hard`) → teardown → edits → one commit.
- Land, Delete, Branch now and merges into a track share a **try** lock
  (`project-lock.ts`); never make it wait, or Delete deadlocks against a merge.
- `track-attribution.ts` is a guess (unticked in Delete); match files with
  `gitStatusEntries(cwd, { allUntracked: true })`.
- `gitStatusEntries()` returning null is "could not read", never "clean": before changing or
  deleting files on it use `requireStatus()`, never `?? []`, or Delete track resets over the
  user's uncommitted work. Read status only with `--no-optional-locks`, or two at once fail on
  Windows. → `docs/track-branches.md`

## Carmille alerts (`alerts/`) → `docs/alerts.md`

- The alerts' listener (4391) answers `POST /mcp` only and shares no router with 4220; the tunnel
  never points at 4220, which trusts loopback: either one hands the internet a shell.
- An alert holds exactly `event.ts`'s five fields, `session_id` being `sessions.id`; another field
  sends the user's work to ChatGPT.
- The token, tunnel key and subscriptions are files in `<dataDir>/alerts/`, passed as `file:`; never
  in the DB, a log, a command line or an API answer, or whoever reads those can act as either side.
- An isolated boot or test opens no tunnel and only its own `alerts.port`, or it takes the live
  server's events. Point its callback at a mock receiver, never at ChatGPT.

## Android app (`android/`) → `docs/android-app.md`

- A `/ws` type or session/category/factory field added to `protocol.ts` or `shared/protocol.ts`
  goes into `tests/fixtures/protocol/messages.json` and the app's `protocol/Protocol.kt` too,
  or `npm test` and `npm run android:test` fail.
- Build only through `scripts/android.mjs` (`npm run android:*`): the PATH `java` is 1.8.
- Push stays optional: a send never throws into its caller; `google-services.json` and the
  service-account key never enter the repo.

## Say It Right (Alt+W) → `project/say-it-right.md`

- Everything that depends on how Claude Code draws its prompt stays in `prompt-box.ts`, checked
  against recorded screens; unsure means write nothing and say why, or a term lands mid-word.
- User input reaches a session only through `sendTerminalData()`, which holds it during an
  insert; a path around it puts the user's letters inside the prompt.
- A drawn picture is untrusted markup: shown only through `<img>`, never inlined.

## Elsewhere

Shortcuts: register in `SHORTCUT_GROUPS` (`src/client/shortcuts.ts`) only. Hooks:
`docs/notifications.md`, `docs/session-fork.md`. Auto-start: `docs/windows-auto-start.md`.
Session logs: `docs/session-log-feature.md`. Plan usage chip: `docs/plan-usage.md`
(`scripts/statusline.mjs` prints first and never waits on the server).
