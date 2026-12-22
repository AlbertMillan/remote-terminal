# Project workspace and the code factory

The **Projects** tab is a workspace over a canonical, per-project `PROJECT.md`, not a
view of `SESSION-LOG.md`. The factory executes planned work in git worktrees while
planning stays in sessions. The spec, with the design decisions, defaults and planned
changes, is `project/code-factory.md`; this doc holds the reasoning behind the rules
`CLAUDE.md` states and the gotchas found building them.

Code: `src/server/projects/` (registry, `PROJECT.md`, board, tracks),
`src/server/factory/` (store, dispatcher, runner, steps, review, merge queue, cancel,
takeover, board routes), `src/server/worktrees/` (worktree and path resolution),
`src/server/qa/`. Client: `project-workspace.ts`, `factory-board.ts`, `rollup-view.ts`.

## Canonical docs

In each project, committed:

```
PROJECT.md              frontmatter (name/status/verify) + "## Track:" feature lines
project/<slug>.md       one feature's spec
project/QA.md           driver + commands + flows = what "verified" means here
project/reviews/        per-run scratch (gitignored)
```

Feature lines are `- [x] \`f-ab12cd\` P1 Title → project/slug.md`. Ids are
server-generated and **stable**: factory state (SQLite, keyed by feature id), merge
trailers and old job history all reference them. `project-doc-format.ts` is the single
source of truth for the format; parsing never throws and unrecognized lines round-trip
verbatim.

**Reads are deterministic parsing; writes are plain server writes.** An agent authors
`PROJECT.md` exactly once, at migration (`migrate.ts`), converting whatever plan docs a
project already has (the factory's intake agent also files lines into the Inbox track,
through `planFileFor()`). Every UI write carries a content-hash `revision` and returns
**409** when the file changed underneath (the same staleness contract as
`history-delete.ts`).

**Registry**: `~/.claude-remote/projects.json` stores paths only. Roll-up rules fold
nested dirs into a parent, `splitChildren` roots keep their children separate. Discovery
also recovers projects whose transcripts were deleted, by decoding the
`~/.claude/projects` slug against the filesystem (`slug-decode.ts`). The roll-up
(`/api/projects/rollup`) is blocked features plus project summaries; factory state comes
from the factory board.

## Agent runs (`agent/claude-run.ts`)

Every headless `claude -p` (factory steps, intake, shaping, the merge resolver, the
session-log generator, the `PROJECT.md` migration) goes through `runClaude`. Measured
costs below are what the flags are for.

- **Runs queue per lane, not globally** (`runQueued(task, laneKey)`). One global queue
  made every step of every project serialise behind a single slot, so a step in project A
  sat for minutes while project B held it. Factory steps are not in a lane: they take a
  seat (below). The merge resolver has its own lane (`merge:<project>`) because it must
  not wait behind the project's other runs while its entry holds the merge slot; intake
  has one too. Runs
  with no lane (session-log generator, migration) share the default lane on purpose:
  background work should not multiply. Per-lane depth is `projectLog.maxConcurrent`
  (Settings → Sessions; default 1). A queued run starts against the depth in force when a
  slot frees, and a raise from Settings calls `refillLanes()`, so it starts every run it
  makes room for. Covered by `tests/run-queue.test.ts`.
- **Factory steps take a seat, not a lane slot** (`runSeated`, `RunOptions.seat`; spec
  `project/factory-seats.md`). Lane depth 1 per project made a project's units queue
  behind each other: one day RustProjects ran 98 runs with zero overlap, the lane busy
  496 of 497 minutes, and units waiting over an hour resumed with a cold cache. Seats
  (Settings → Factory, `factory.seats.total`, default 3) is how many factory agents run
  at once across every project, and a unit holds one **only while its agent runs**:
  verify, commits, the merge hand-off and queue time hold none. Seat runs are still
  serialised per run folder (the worktree), since two agents in one checkout would trip
  over each other's git state; units of one project in different worktrees run side by
  side. Every step's agent call goes through the runner's wrapped `deps.runClaude`, which
  adds the seat (holder = the board's unit key), so a new step handler gets one without
  asking. Intake, the merge resolver and the session log never take a seat.
- **The dispatcher claims by free seats**: a new unit while agents running + agents
  waiting + claimed units that have not asked for a seat yet (still preparing their
  worktree) is under Seats. Without that last term a unit installing dependencies looks
  like a free seat and a pass claims one more every tick. A seat freed mid-unit (the unit
  went on to verify) calls the dispatcher at once (`onSeatFreed`), not at its next
  15 s interval. A claim a dead run still holds takes no seat: seats are live processes,
  not claims. Old configs: `factory.limits.seats` is read until `migrateSeatSettings()`
  (factory boot) moves it to `factory.seats.total` and drops `seats`/`seatsPerProject`.
  Covered by `tests/factory-seats.test.ts` and the dispatcher tests in
  `tests/factory-engine.test.ts`.
- **Back-to-back** (`factory.seats.backToBack`, default on): once one agent call of a
  claim has finished, the unit's next call asks as `warm` and the pool admits warm
  waiters ahead of cold ones (each group in arrival order), so a unit coming back from
  verify resumes its session while the prompt cache still holds it instead of queueing
  behind units that have not started. The flag lives in that one `runUnit`, so the
  priority lasts one step chain: a park, requeue, hand-off or lost claim ends it, and the
  next claim's first call is cold. A whole track is one long chain on purpose (the spec's
  fairness bound); turning it off restores plain arrival order at the next free seat.
- **`spawned_at` vs `started_at`.** `started_at` is admission; `spawned_at` is when the
  process actually began. The gap is queue wait, and reporting it as execution made work
  behind another run look hung. The step timeout is armed at spawn, so queue time never
  counts against it. A re-run must clear `spawned_at` or it inherits the previous run's.
- **`--strict-mcp-config`.** Without it each run started every MCP server on the machine
  and carried all their tool definitions in its prompt: ~7.3k tokens per run. Enabling MCP
  for a step means scoping `--mcp-config` to one server or keeping `ToolSearch` in
  `--tools`, or every MCP tool loads eagerly.
- **`--disable-slash-commands`**: the skill listing is ~2.4k tokens of every prompt, which
  the run re-reads on every turn.
- **`--tools`** (`builtinToolsFor()`): decides which built-in definitions exist at all.
  `--allowedTools` changes none of the prompt; the definitions are always present.
- **A pass that asked a question is resumed, not redone.** An answer goes back into the
  session that asked (`--resume`); a fresh pass rediscovers the repository to apply a
  one-line answer (measured 23 turns and 1.45M cache-read tokens on a one-file feature).
  A failed resume falls back to the full prompt, so the worst case is the old behaviour,
  but a `RunAbortedError` is re-thrown or a cancel would be re-run at full cost
  (`factory/runner.ts`, shaping, mockup comments).
- **Fresh sessions with handoffs, not one growing conversation**
  (`project/factory-fresh-handoffs.md`). Resuming one session from step to step grew a
  track's context from 21k to 282k tokens, and a Rust fix to 531–586k, re-read on every
  turn. So each track feature after the first starts fresh (`AgentRequest.fresh`) with a
  handoff (`factory/handoff.ts`): the track's other specs by path, `git diff --stat` since
  the base, and the notes the previous feature left. Notes are a `## Notes for the next
  feature` section of the reply, parsed by the factory and kept with the handoff under
  `<dataDir>/prompts/<unit>/`: never a file the agent writes in the worktree, which
  `commitAll` commits whole. A feature cut short still resumes its own session (the
  `session-feature` note names whose it is): its work in progress is there.
- **Fix and review-fix run fresh** (`runFix()` in `steps.ts`): the specs by path, the
  diff stat since the base and the findings, read from the check's stored result
  (`latestCheckResult()` for this run state and feature, `formatFinding()` lines with
  severity, file and line), falling back to the step's note when none is stored; verify's
  failure stays `progress.notes.verify`. By then the build's conversation held every
  feature (531–586k tokens measured on one fix). The fix's session becomes the working
  one; a fix cut short resumes it (`session-fix` = `<step>:<fixRounds>`).
- **Cold resume.** A resume whose session's last run (`agent_runs.ended_at`, else
  `started_at`) ended more than `factory.limits.coldResumeAfterMinutes` ago (default 55,
  0 = always resume) runs the step's full prompt fresh instead: the prompt cache has
  expired, so the resume pays full price for the whole conversation (nine cold resumes
  cost $15.60 in the token analysis). The threshold is read on every resume
  (`factoryColdResumeMs()`), not from the limits a unit was launched with: a track runs
  for hours, and a Settings change must reach it as the step timeout's does.
- **The summary runs fresh** on `factory.runs.summaryModel` (Settings → Factory, Sonnet by
  default), from the diff, the specs, the checks' outcomes and each build's notes and
  assumptions (implement keeps its `## Assumptions` too). It is not in the runner's
  `WORK_HANDLERS`: `lastSessionOf` would take its session for the working one, and the
  next fix or a Take over would resume the summary instead of the build.
- **Context cap** (`factory/context-cap.ts`, `project/factory-context-controls.md`). No
  factory session compacted on 28–29 Nov and one run peaked at 701k, so every step run
  passes `--autocompact <factory.runs.contextCap>` (Settings → Factory, default 300k, 0 =
  none; the CLI's floor is 100k) and `--settings <unit prompt folder>/compact-settings.json`
  holding two hooks: PreCompact, whose stdout the CLI uses as the summary's instructions
  (keep feature ids, paths, decisions and criteria verbatim), and SessionStart matcher
  `compact`, whose stdout is added after a compaction (the step, the feature, the specs and
  the run's task, clipped). Checked against CLI 2.1.332's `--help` and the hooks docs; a
  `--settings` hook's output reaching a `-p` run was tried for real. The
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env var beats the flag, so `spawnClaude` drops an
  inherited one. The hook script always exits 0: a PreCompact hook exiting 2 blocks the
  compaction. The hook files live in the prompt folder, never the worktree (`commitAll`).
- **Prompt scoping is advisory; the post-run revert outside the allowed globs enforces
  it.** A `read` step reverts every edit. Keep both.
- **Questions must be self-contained.** The agent reads the repo; the person answering
  sees one card. A real question cited "Question 2" of a `SPEC.md` the reader had never
  opened. Prompts require the cited line quoted, files named by path and any constant the
  answer turns on spelled out, within a length budget: unbounded, a design produced a
  154-line spec for a fold button, which a later step pastes into all of its turns.
  Questions are structured JSON (options and a default), never prose to be parsed: a
  prose parser degrades to a wrong match at best, and guessing which of two numbered
  lists a citation means answers confidently and wrongly.
- **Measured prompt decomposition** in this repo: ~29k harness (system prompt, tool
  definitions, global CLAUDE.md) + this repo's `CLAUDE.md` + ~1.4k git/env, re-read on
  every turn. `CLAUDE.md`'s size is a per-turn tax on every run.
- **Timeouts.** Steps and the merge resolver use Settings → Factory's step timeout
  (`factory.limits.stepTimeoutMinutes`, default 60, 0 = no time limit; read through
  `factoryStepTimeoutMs()` in `factory/limits.ts` when each run starts), **not**
  `projectLog.timeoutMs` (180 s, the session-log budget): borrowed, it killed steps with
  finished work in hand. It replaced the hidden `jobs.stageTimeoutMs` (20 min), which
  still killed long implement steps; with no time limit `runawayTokens` is the brake.
  **A kill is continued, not parked** (f-14iwci): a work step's run killed at the timeout
  (`RunTimedOutError`) is resumed at once in its own session (`lastSessionOf`, recorded
  before the spawn), told it was cut off, with the step's resume prompt and the whole
  timeout again, up to `factory.runs.timeoutContinuations` times (Settings → Factory,
  default 2, 0 parks at the first kill); then it parks as before. Parked, the release came
  hours later and the resume was cold: all five first Rust feature runs were killed at
  20:00 and resumed ~8 h later at 250k context. A timeout during a resume is not a failed
  resume, so it never falls back to a fresh run. Features per run are already capped at
  one: each track feature runs fresh from a handoff, and the context cap bounds what one
  piece carries into the next.
  Two more sit beside it: the merge queue's verify commands use
  `mergeVerifyTimeoutMinutes` (default 5, 0 = none; `factoryMergeVerifyTimeoutMs()`),
  passed to `qa/run-command.ts`, whose own 5 min stays the default for other callers; a
  timed-out command fails the merge, so a suite slower than it never merges. Intake uses
  `intakeTimeoutMinutes` (default 2, 1–60, no 0: an intake that never answers would hold
  the request open).

## Check results and the loop check (`factory/check-results.ts`)

Every self-review and review verdict is stored as data in `factory_check_results`
(spec `project/factory-run-telemetry.md`): `{verdict, findings[]}`, a finding being
`{severity: critical|important|nice, title, file, line, detail}`, with the check's
`agent_runs` id, the feature (`unitFeatureOf()`), `round` (`progress.fixRounds`: fix passes so far, never reset, unlike `loops`)
and `stuck`. Steps record through `ctx.recordCheck()`; the notes (`progress.notes`
`self-review`/`review`) still carry the formatted text the fix prompts read today.

- Parsing is lenient where it is old shapes: a bare-string self-review finding, or a
  finding with no or an unknown severity, reads as `important`; a missing title is the
  detail's first sentence. The reviewer's verdict is otherwise still strict.
- **Stuck, the same finding back after a fix**: the previous result
  of the same step and feature, in the same run state, also said `changes`, a fix ran
  between (`round` grew) and a non-`nice` finding has the same file and a title
  sharing ≥ 60% of its words. `FIX_LOOP_MAX` stays the outer bound.
  The runner parks on the check step and marks the row `stuck`, so a release re-runs
  the check without comparing it to the parked one before a fix tries.
- **Stuck by file** (`stuckFile()`, `project/factory-stuck-and-hold.md`): one file with
  non-`nice` findings, the same or not, in three check rounds running parks the unit too
  (one file once took 18 findings over 7 checks). A round is everything checked between
  two fixes, self-review and review together; a round with no check at all (the fix was for a
  failed verify) is no gap. Settings → Factory, `factory.runs.stuckByFile` and
  `stuckByFileRounds` (2–10), read on every check. Rounds of problems in different files
  are progress and don't trip it. A `stuck` row restarts the count, so a release gets the
  whole number again. When the reviewer escalates at its own cap in that same round, the
  park keeps the escalation's text (the drawer's brief reads the verdict from it) and is
  typed `stuck`.
- Either way the park row's `detail` holds the file; `parkInfo()` sends it as `park.file`
  and the card reads "⟳ stuck · merge_queue.rs".
- `GET /api/factory/metrics` returns the results (every send's) and per step `runCount`
  (agent_runs) and `sentBackCount` (`changes` verdicts) beside the run metrics.

## Build brief and report (`factory/build-report.ts`)

Spec `project/factory-context-controls.md` (f-8odgyi). Every implement and track-feature
run is briefed under fixed headings (What and why, Context, Criteria, Out of scope, How
to test, Constraints). Criteria `C1..Cn` are read from the spec in code: the feature's
own *Planned changes* line (the one naming its id), then the *Verification* (or
*Acceptance criteria*) bullets and a shaped spec's *Requirements (from the request)*; a
feature with no spec gets its request's requirements, or else its title. There are two
caps of 12: the planned-changes and Verification/Acceptance bullets share one, and the
spec's requirements have their own, because acceptance criteria usually restate the
requirements in other words and under a shared cap would push later requirements out of
the brief and the merge gate. A requirement that exactly repeats (ignoring case and
spacing) a kept criterion, another requirement or a design decision takes no slot. The
spec's design decisions follow as criteria of their own (`designDecisions()`:
*Assumptions (made while shaping)*, *Decided*, a planned spec's *Design decisions*),
outside both caps, so a build that leaves one unanswered parks at the merge. The
reviewer's prompt carries the same decisions and sends a departure back as `changes`; that
half is prompt only, the verdict parser does not look for it. A shaped spec lives under
`<dataDir>/factory/`: `readFeatureSpec()` reads that one absolute path (the intake's
`specPath`) and no other. The run must answer with a report under six fixed headings
(Summary, Closed, Open·blocking, Unverified, Open·note, To review), placing every
criterion by id.

- **Parsed, never trusted as prose.** Headings match by their letters only
  (`Open · Blocking:` is `Open·blocking`), and the last copy of a heading wins, so a reply
  that quotes the template first still parses. A criterion placed twice takes the worse
  status. A Closed entry closes every id listed before its colon (`C8 / C16: …`; separators
  `/`, `,`, `and`, `&`), since builders answer related criteria together; in any other
  section, and in prose, an entry places only the first id it names.
- **Blocking** = an Open·blocking item, a criterion in no section, or a missing heading.
  A reply with no report is blocking: nothing passes silently. Unverified and Open·note
  never block; they are for the reviewer and the drawer.
- **The gate is the merge step** (`reportGate()` in `steps.ts`): it parks on any feature
  whose newest report in this run state is blocking. A feature with no report (built by a
  terminal session, or before reports) is not held. A release lets those same reports pass
  (`report-gate` note = their ids), because the user has read them; a newer blocking
  report parks again. A lane is gated at its own merge; the track-review unit after it
  has no reports of its own.
- **A fix run closes a blocking report.** When a feature's newest report is blocking,
  `runFix()` (fix and review-fix) ends with a report scoped to the criteria that report
  left open (`fixReportInstruction()`; one `## Report for <id>` block per feature on a
  track). The answers are merged into the stored report (`mergeFixReport()`) and recorded
  as the feature's newest, so a closed item stops parking the merge; a still-open one
  parks it again with the new report id. Nothing is edited or deleted. A reply without an
  Open·blocking heading leaves the stored open-blocking items as they were, and a report
  that can't be assigned to a feature (marker missing or garbled) leaves it blocking.
- **Fallback.** A fix reply with no report heading at all is recorded blocking, with a
  `fix-unreported` note. At the merge step (verify runs after the fix), if
  `outcomes.verify` is `pass`, a non-blocking report is recorded for that feature
  (`applyVerifyFallback()`); failed or never-run checks leave it blocking.
- Stored in `factory_build_reports` (never deleted, scoped to a run state by time) and
  served as `reports` on `GET /api/factory/metrics` for the board's Decision drawer.
- Test fakes that stand in for a build run answer with `tests/helpers/build-report.ts`
  `passingReport(prompt)`, or every engine test parks at merge.

## Shaping's dependencies (`factory/shape-step.ts`, f-q5dwxy)

Two loose items naming the same file do **not** wait for each other: both run, and the
merge queue merges them one at a time, resolving and re-verifying a conflict. An item
waits only for code it builds on. (Shaping used to add a `blocks` edge for every shared
file, which serialised items that had nothing to do with each other but a common file.)

- The shaping prompt, and the prompt that resumes after an answered question, lists the
  project's other open loose items (id, title; expected files and spec path once shaped)
  and asks per item: depends on its changes, or only shares files. The spec folder is
  passed as `--add-dir`, since the specs live outside the worktree.
- The reply's `spec.depends` carries the verdicts. `dependsOn: true` on an open,
  non-triage loose item adds an inferred `blocks` edge and requeues the item; an unknown,
  own or closed id, or an edge that would close a cycle, adds nothing. Both verdicts go
  into the spec's "Other open items" section and the log.
- The edges are written **before** the spec path is recorded: a run cut short after it
  re-enters without the reply and reads its wait back from the edges.
- Track lane splitting (`lanes.ts`) still links features whose specs name the same file.

## Shaping resolves an item with no change (`factory/shape-step.ts`, f-1xazt5)

Shaping may reply `{"resolved": {"reason": "…"}, "discovered": […]}` when the code
already does what the item asks. A blank reason or a reply that also carries `spec` or
`question` is invalid (it parks like any unparseable reply); the reason is collapsed to
one line and cut to `MAX_RESOLUTION_NOTE`.

- The step returns the terminal `{ resolved }` StepResult (a mockup-first item too):
  no spec file, no dependency edges. The runner takes no further step and never enqueues a
  merge; it closes the items as a triage Resolve does: `tickPlanLines`, then triage.ts's
  `closeResolved()` (`done`, claim cleared, `setResolution`, out of its duplicate group),
  shared with triage so the two closes can't drift; the drawer shows `Resolved: <reason>`.
  RunEnd `resolved`.
- It emits `deps.notify({ kind: 'resolved', … reason })` and a `resolved` manager event
  (reason in `detail`), as a park does, so auto-closed work is seen and a wrong "no change
  needed" can be acted on.
- The reason goes on `progress.notes.resolved` (`RESOLVED_NOTE`) **before** the plan
  tick. A busy tick (ProjectBusyError → deferred) or a lost run re-enters the shape step,
  which finishes from the note without running shaping again.
- The tick is awaited, so a cancel or a Take over can land inside it: `closeResolved`
  is given the run's owner and writes nothing unless every item is still claimed by it
  (checked in its transaction). A refused close unticks the lines that tick made
  (`untickPlanLines`, which gives each line its earlier status back) and the run ends
  without an event or a teardown (f-ndxcjy). A triage Resolve has the same guard on
  `status = 'triage'`: an item dismissed or sent during its tick refuses the whole Resolve
  with a 409, and its ticks are taken back except on an item now `done` (f-zjwk6g).
- A tick is not taken back while another run holds the item **and** that run's unit still
  carries `RESOLVED_NOTE`: it will resolve too, and its own tick finds the line `[x]`. A
  holder without the note builds, so the line is reopened. The skipped tick is handed to
  the holder (runner.ts `handedTicks`), which takes it back if it ends without closing
  the item, or nothing would: its tick returned no line (f-rv19qt). The hand-over is in
  memory only; losing it to a restart is accepted (f-gtb4p2): it takes a lease expiry
  during the tick plus a restart during the holder's run, the holder's saved note makes
  the next claim resolve again, and its own progress saves would overwrite a hand-over
  stored on its run state. The holder is judged by its own in-memory progress while it
  runs, never the saved state (f-nxt0n0).
- A run writes nothing more for its unit once another run claims one of its items (its
  lease expired; the next heartbeat may be a minute away): runner.ts `supplanted()` is the
  one rule, and `saveState()`, `park()`, the agent calls, commits, check results, the step
  and the hand-off all go through it (f-4pzvd4). The run ends as lost, with no park row
  and no notification, or it would replace the holder's saved state (RESOLVED_NOTE
  included), park its items or queue its branch. A write added to `runUnit` after an
  `await` calls `stopIfSupplanted()` first. A session's claim and a cancel are not this
  case: they abort the run and wait for it, and its finished step is kept.
- A Take over and a return drop `RESOLVED_NOTE` (takeover.ts; on a Take over only after
  the displaced run unwound, or it saves over that): finished under a later claim, the
  old resolution would remove the worktree and branch with the session's commits.
- The `factory-<id>` worktree and branch go last, through `deps.removeWorktree`; a
  failed teardown is logged and the item stays done.

## Small items (`factory/small-item.ts`, f-8tqq2i)

A loose item stored `small` (`factory_intake.size`, migration 047; NULL reads as
normal) starts its run state with `skip` = shape, self-review, summary
(`startRunState()`, called by the runner in place of a bare `ensureRunState`), and is
marked with the `small-item` note.

- **Size is decided at filing, re-checked at run start.** Intake's guess, then the
  sender's override (`size: small|normal`; the CLI's `--small`/`--full`), forced normal
  for mockup-first or when Settings → Factory's *Small items* is off. Follow-ups and
  discovered work are filed without intake, so `fileWork()` guesses theirs with one Haiku
  run per filing (`size-guess.ts`, intake's rule text; a failed guess is normal), and a
  triage accept may set it (`size`, stored before the item opens). `initialSkip()`
  checks the switch and the mockup flag again when the run state is made, so an item
  filed small before the switch went off runs the full path.
- **No spec, so the brief is the request.** `implement` passes the intake requirements
  to `buildBrief()` as criteria (and the attached images as context) when the item has
  no spec. The model is the item's tier, else `SMALL_ITEM_MODEL` (Sonnet).
- **The diff decides, once.** After `implement` the runner calls `checkSmallDiff()`,
  which measures the branch against its base through review-step's probe and the rules
  in `diff-rules.ts` (the same counter and sensitive-path list the reviewer's
  escalation uses). Over `smallItemLines` or a sensitive path (or a failed measurement)
  removes self-review and summary from `skip` and records why in the `small-item-full`
  note, which the board shows (`FactoryUnitSummary.small`/`smallFullChecks`).
- Review is never skipped: it gates the merge and escalates as for any item.
- `diff-rules.ts` exists because `review-step.ts` registers handlers on import:
  `steps.ts` importing it would be a cycle that runs `registerStepHandler` too early.

## Park history, Retry and Pause (`factory/parks.ts`, `pause.ts`, `live-status.ts`)

Spec `project/factory-park-history.md`. The 11 Dec 2026 review found `park_reason` NULL on
every row (nulled on release), so 254 h of parks had to be rebuilt from the log.

- **Every park is a row** in `factory_parks` (migration 049): typed `kind`, step, reason,
  failure `detail`, the failed `agent_runs` id, start and end. The runner's `park()`
  opens it (kind passed where the runner knows it, else `parkKindOf(reason)`); opening one
  closes any still open (`replaced`). It ends on release and Take over
  (`clearParkedProgress`, `released`/`taken`), on cancel, and when `runUnit` claims the unit
  again (`resumed`). A shaping requeue opens a `blocker` row, the wait's start. The merge
  queue opens one too, at step `merge` (`verify-failed`, else `other`), ended by Retry merge.
  `factory_runs.park_reason` stays the current park's text.
- **Failures are classified, not guessed from the step.** `classifyRunFailure()`:
  `RunTimedOutError` → timeout; `RunExitError` (claude-run.ts, with the exit code and how
  long it ran) → failed launch under `LAUNCH_WINDOW_MS`, else killed; a spawn error →
  failed launch; anything else → step failed. These four are failure kinds: the board
  offers Retry (release with no outcome) and no Decision tab (`hasDecision()`), since no
  verdict exists. A park from before the table is read from its `<step> failed: …` text.
- **A logoff or shutdown kill is requeued**, not parked: exit 0xC0000142 or 0x40010004
  from the agent, or from a verify command (`ShutdownKillError`, so verify's outcome is
  not recorded `fail` and no fix runs). `current` stays set; the count is the
  `shutdown-kills` note, reset when a step records an outcome; past `SHUTDOWN_REQUEUES` (2)
  it parks, so a machine that keeps failing launches doesn't spin. A resumed run killed this
  way never falls back to a fresh one: its empty session would be the one resumed next.
- **Pause** is a row in `factory_flags`, so a restart keeps it. Paused, the dispatcher
  claims nothing and each runner stops at the top of its step loop (claim released,
  progress kept: `{kind: 'paused'}`), so the step it was in finishes. A step that would start
  another agent run checks too and throws `FactoryPausedError`: the next feature of a track
  (one step for all of them), the continuation of a timed-out run. The merge queue is
  not paused (a Land is the user's own request) but counts as running until its entry
  ends, and so does a queued entry, unless one held by the checkout is ahead of it. `pauseState()` estimates the finish from each step's median recent run
  (`typicalStepMs`) less the time since `step-at`; a step with no history leaves it unknown.
  The dispatcher pushes once more after a run ends while paused, or the bar never says safe.
- Card ages count from `since` (`live-status.ts`): the `step-at` note while a step runs,
  the open park, or the wait (its `blocker` row, else the `blocks` edge's creation). A
  merge parked before its parks had rows: its items' last update, since the run state's is the hand-off.
  The brief's "waiting 8h", Ask an agent's and Next's order count from the park too.

## Status for agents (`factory-routes.ts`, `unit-actions.ts`, spec `project/factory-status-detail.md`)

`cr factory status` (`GET /api/agent/factory/status`) is what a session sees of the factory.
Agents pay for every line, so the list only gained, per parked unit: `kind` (the open park
row's, `null` for a park from before the park history; never re-read from the reason text),
`file` (a `stuck` park's), `since` (the park row's start, else `null`) and `actions`.
Fields are only ever added: sessions already running parse the old shape. A merge-queue park
is listed as parked too, its `reason` being the entry's detail.

- **`actions` is one rule** (`unitActions()` in `unit-actions.ts`), and the agent commands
  check it before acting, so the list never names an action the server then refuses. It
  reads the open park row and the run state: a failure kind takes `retry`; a review
  `approve` and `changes` (a `stuck` review `release` too); a mockup `approve`, and
  `changes` while revisions are left, or `release` when no page was written; a shaping
  question `answer`; a unit the merge queue parked `retry`; stuck, loop caps, runaways,
  report gates, a dirty worktree and anything else parked `release`. Nothing for a unit a
  session holds, one running, or one still merging.
- The board's routes accept a little more than the rule lists (a release with no outcome
  on any parked unit, an approval of any park at `review`), as they always did. They share
  `takesOutcome()` with it.
- `cr factory status <feature-id>|<track>` (`GET /api/agent/factory/status/unit?target=…`, the
  target resolved as for `cancel`: a track name means its first live unit, with lanes the
  first lane's) adds the full reason, the checks of this run state with their findings,
  the criteria each feature's newest build report leaves open, cost, every past park, and
  the worktree, branch and last commit. It reads only what the drawer reads
  (`runMetricsForJob`, `listCheckResults`, `listBuildReports`, `parkHistory`). Cost is
  `costUsd: null` with a `note` when the ledger can't be read, has no run or call for it
  yet, or can't price its model: never `$0`.
- Reading is open to every session of the project, started ones included; a `cwd` naming
  another project is 403. A route the server doesn't have yet (the CLI changes when this
  lands, the server at Build & restart) makes the CLI say the server needs a restart.

## Acting on stopped units from a session (`unit-commands.ts`, spec `project/factory-agent-commands.md`)

`cr factory release <id> [--note]`, `approve <id>`, `changes <id> --note`, `retry <id>` and
`answer <id> "<text>"` (`POST /api/agent/factory/{release,approve,changes,retry,answer}`;
the older `…/items/:id/answer` still answers, with the same checks) do what the board's
buttons do. `<id>` is a feature id or a track name, as for `cancel`.

- **The target never goes in the URL path** (the body, or `?target=` for status): Fastify
  404s a path segment over 100 characters as a missing route, which the CLI reads as a
  server needing a Build & restart. Status detail has a path of its own rather than
  `?target=` on the list's route, so an old server answers 404 instead of the whole list.

- **One implementation.** The board's release, mockup comment and merge retry routes call
  `releaseUnit()`, `commentOnMockup()` and `retryMerge()` in `unit-commands.ts`, with the
  checks they always had; the agent routes call the same ones after `unitActions()`
  accepted the command. A command the unit doesn't take is 409 naming the ones it does
  (`actionRefusal()`: "f-ab12cd waits on a mockup: approve it, or send changes"). Every
  refusal is thrown before any write: a refused `changes` leaves no note behind for the step.
- **Discard a parked merge entry** (`discardParkedMerge()` in `unit-commands.ts`; board
  `POST /api/factory/merges/:id/discard`, CLI `factory drop-merge <mq-id> --reason`). The row
  stays as `discarded` (migration 056: who, reason, time), written by one
  `UPDATE … WHERE status = 'parked'`. `listMerges()` and `latestMergeFor()` skip it, so a later
  merge of the branch is a new entry; `discardedMergeIds()` keeps its resolver tokens counted.
  Refused 409 for any other status and for the current entry of a live handed-off unit
  (Cancel drops that one). The reason is required (400) for every caller.
- **Started sessions never act** (`spawnedBy`, read-only peers included): 403 "ask the
  session that started it" on all five, the answer route too (it had no guard). As for
  cancel, take and triage, the parent or the board decides. The skill tells a session to
  use them only when the user asks.
- **A unit a session holds is never released**: `unitActions()` is empty for it, so every
  command is 409 naming the holder, and no run starts under the session working in it.
- **A release note reaches the next builder run, once.** It waits in its own
  `release-note` progress note (`RELEASE_NOTE`, appended to one still waiting) and the
  runner prefixes it to the next run of a step that works on the code: the work steps, fix
  and review-fix (through `agent()`), shaping and the mockup (which call claude themselves,
  through the runner's wrapped `deps.runClaude`). Never a check: released on a stuck review,
  the review re-runs first and must not be briefed by it. When the walk reaches the merge
  step (the review approved) or ends with no builder run, the runner drops it, so it can't
  reach an unrelated later step; the park row keeps it. A report-gate release writes none.
- **The `handback` note is not that.** `factory return`/`done` leave it for whichever run
  comes next, checks included (`done`'s tells the self-review the building is finished), and
  it reaches the steps that call claude themselves too. A waiting handback reads before a
  release note.
- **Changes reach review-fix beside the reviewer's findings.** `changes` (and the board's
  Send back) also writes the `asked-changes` note; review-fix sends it first and the
  reviewer's last stored findings after. Before, review-fix preferred the stored result,
  so a note sent after an escalation at the loop cap (a stored `changes` verdict) never
  reached the fix. Once used, review-fix also clears the `review` note if it still holds
  the "You asked for changes" copy (the board shows that note as the verdict); a `review`
  note the reviewer wrote stays.
- **A Send back gives the fix loops back**, `fix`'s and `review-fix`'s. Each review-fix pass
  counts against `FIX_LOOP_MAX`, the ones a person asked for too, so without the reset a
  third Send back parked at the cap before its changes were applied. review-fix goes back
  to verify, so without `fix`'s reset a requested change that breaks verify parked at the
  cap of loops earlier rounds spent. Both get their full loops again after it.
- **Later reviewers see those changes.** When review-fix has used the `asked-changes` note
  it appends the text to `asked-changes-kept` (a JSON array, a repeated request moved to
  the end), and every later reviewer prompt of the unit lists them, past `next-feature`
  too. Without it a reviewer sends back a departure from the spec the user asked for. A
  second key, because keeping `asked-changes` would make the next review-fix treat it as
  a new request.
- **Who ended a park.** `factory_parks` gained `actor` (a session id, or `board`) and
  `note` (migration 051), written by release, approve, changes, retry and answer when they
  close it. Rows from before, and ends by the factory itself, have neither: `status <id>`
  shows them as `unknown`, never `board`.
- The board's Release (another round, and to merge) has an optional note field; left
  empty, the request is the one it always sent.

## Track lanes (`factory/lanes.ts`, spec `project/factory-track-lanes.md`)

- **Split on send, no approval.** `send.ts` groups the open features: linked ones (a
  shared spec, one spec naming the other by id, headline or spec path, "after" the
  other's headline, both specs naming the same file outside `PROJECT.md`/`CLAUDE.md`)
  share a lane in plan order; each group with no link to another is its own lane. A
  feature with no readable spec counts as linked to all: nothing shows it independent,
  and splitting a hidden chain costs a resolver run or a broken lane. One group is one
  agent (`lane` stays null). Plain text matching, never a model call, so ▶ stays
  instant and free. Done features are not in the input, so a link to finished work
  never ties anything.
- Keeping a track whole: `oneAgent` (▾ *Send as one agent*, `--one-agent`), or
  Settings → *Split into lanes: Never*. A session's `--lane` flags declare the lanes
  (every open feature in exactly one) and `--after` adds cross-lane `blocks` edges;
  then nothing is split automatically.
- **A lane works its features strictly in its order** (f-gxnpus). The order is stored
  as `blocks` edges, each feature waiting on the one before it (`chainEdges`, marked
  `inferred` so a split by hand can tell them from `--after` edges); the runner works a
  lane in that order (`orderByBlocks`), never the plan's. The dispatcher claims a lane
  **whole or not at all** (`claimLane`): only when every open feature of it is open,
  unclaimed and blocked by nothing outside the lane (`blockedOutside`), led by its
  first. A lane claimed in part merges and hands off with the rest left in it, and
  dispatch never claims a handed-off unit again: they'd never run, and `lanesLeft()`
  would hold the track review forever (seen 2026-12-06: v2 lanes started their 2nd
  and 3rd features while the 1st waited).
- **Send cuts a lane where it waits** (`cutLanes`): a feature after a lane's first that
  waits on another lane starts a new lane, its order edge to the feature before it
  now an edge between lanes. Without the cut, the wait would hold the lane's earlier
  features too. Lanes still waiting on each other in a loop are refused (400,
  `laneLoop`, naming them). A split by hand cuts and refuses the same way.
- **An edge clears when its blocker merges into the track**, not only when it is done
  (`SATISFIED_SQL` in `store.ts`): a merged lane's items stay `open` in the track
  review until Land, which waits for every lane, so an edge between lanes would
  otherwise never clear. Only for a waiter of the same track: anything else waits for
  the code on main.
- **Track review.** A lane's merge does not close its items: the queue
  (`handLaneToTrackReview`) moves them to the track's review unit (`track:<name>`,
  workflow `track-review`, lane null), and the dispatcher claims that unit only once
  `lanesLeft()` is empty. It verifies and reviews the combined diff in the track
  worktree under Settings → *Review the whole track after its lanes merge* (reviewer
  agent under the review mode, me, or skip), then hands off as a `track` entry, which
  lands and marks them done. Released or reclaimed, those items stay the review unit:
  they never become lanes again, so a release cannot rerun a lane.
- **On the board** (`src/client/factory-lanes.ts`): lane cards read "Lane n/m" and say how
  the track was sent (`split` on the unit, kept on the track unit's state as the
  `split` note by send.ts), the drawer lists the links. *Split by hand* is offered only
  while every unit of the track is in Ready and unstarted; `POST /api/factory/tracks/lanes`
  (`relaneTrack`) checks that again, renumbers lanes in plan order, deletes held items
  (their lines stay unticked), drops `blocks` edges now inside one lane and every old
  order edge, makes each new lane's order again, and turns cross-lane
  `names`/`after` links into `blocks` edges, so a lane that uses another's work waits.
- A send deletes the run state of the track unit **and** every `lane:<track>:<n>`:
  a lane left handed off from an earlier send is never claimed again otherwise.

## Triage and review follow-ups (spec `project/review-follow-ups.md`)

- **Every filing records its source** on the intake row: the kind (`intake`,
  `discovered`, `review`), the Claude session of the run that listed it
  (`agent_runs.session_id`, so the ledger finds the run), the unit and step, the
  terminal session for `cr factory …`, and a finding's severity, file and line.
  Sources used to be matched by time, which nothing could do reliably.
- **Follow-ups skip intake** (`POST /api/agent/factory/followups`, the board's
  `/api/factory/followups`, `cr factory followup`): a review's findings are
  already one line each, so the model would only split, merge or drop them. They
  are checked strictly (a session can fix and resend), capped at 5 like a step's
  discovered list, and always land in triage: the user decides, never the reviewer.
- **An approve files its leftovers** (`approvedFollowups()` in `review-step.ts`): the
  non-critical findings of an outright approve go to triage as `review` work (important
  first, capped at 5), since after the merge nobody reads the verdict note. Only an
  outright approve: an escalated one parks with its verdict in front of the user.
- **Only the reviewer's material assumptions escalate** (`materialAssumptions()` in
  `review-step.ts`). Every build and summary is asked to list its assumptions, so reading
  the summary's `## Assumptions` would park nearly every approval. The reviewer reads that
  list and returns the ones the user would want to decide; there is no fallback to the page.
- **An escalated review opens on a brief, built with no agent run**
  (`project/factory-escalation-brief.md`). The Decision tab leads with the escalation
  rules and the wait (`escalationReasons()`, the unit's `updatedAt`), the reviewer's
  verdict and only the findings not yet filed, then `git diff --numstat` grouped by
  folder (`diff-areas.ts`, `GET /api/factory/areas`, HTTP only), and one primary action.
  Adding an agent to summarise would cost a run per escalation, and 30k-line units
  were where the user asked for one by hand. *Ask an agent*
  (`POST /api/factory/items/:id/ask`, `ask-agent.ts`) opens a terminal session with the
  same brief in its prompt file (`<dataDir>/prompts/<session>/`, never the worktree). It
  claims nothing: the board's Approve / Send back still decide. It runs in the project
  checkout with the worktree as an `--add-dir`, since a shell sitting in the worktree
  would hold it open when the merge tears it down. Edit, Write and NotebookEdit are
  disallowed on that launch only; a later Resume of the session loses that, and Bash is
  fenced only by the brief's words.
- **Duplicates are grouped, never dismissed automatically** (`duplicates.ts`).
  Real duplicates had different titles, so exact-title dedupe caught none; the
  test is deterministic (id named, shared file plus a shared word, or enough
  shared title words) and is checked against every Inbox item of a real factory
  (`tests/fixtures/followups/duplicates.json`). Loosen it only against that
  fixture: a false group costs the user a wrong merge suggestion on every card.
  *Merge* dismisses the others and moves their reports and found-on edges to the
  survivor, so who reported a problem survives the merge.
  *Not a duplicate* (`separate`) takes the open item out of its group and leaves it waiting.
- **The board folds triage** (`src/client/factory-triage.ts`, spec
  `project/factory-triage-list.md`): the column is counts by source, the list one row per
  duplicate group, and the drawer's ‹ › walks the list's rows in its order, filter
  included. A folded group counts under its most severe member's source, so the counts
  still add up to the column's header. The finding's body is `detail.filedDetail`, on
  `GET /api/factory/board` only: the pushed feed leaves it out.
- **Accept, Backlog and Dismiss wait for their Undo** (`TriageSettler`): the item is hidden
  at once and the request goes out 10 s later, or when the next item is settled, the board
  closes or the page is hidden. Undoing after the request could not restore what was
  there: a dismiss commits the line's removal and drops the duplicate group, an accept may
  start an agent within seconds. Merge and *Not a duplicate* flush it first, or an item
  just dismissed would be merged.
- **Backlog keeps the record.** It used to delete the item, so the board lost it
  while its line sat in the Inbox. Now the item is `cancelled` (closed: never
  claimed, blocks nothing) with its intake row `backlog`, listed in the feed's
  `backlog`; *Send to factory* reopens it, *Back to triage* re-triages it. A
  track send that picks its line up deletes and recreates the item as for any
  closed one, which drops the record with it.

- **Hold files work without starting it** (`project/factory-stuck-and-hold.md`). A held
  item is a `triage` item with `held = 1` (migration 050), not a status of its own: no
  dispatch path claims `triage`, so holding needed no second check that a new claim path
  could forget. *Release* is the triage `accept`; any status other than `triage` clears
  the flag (`updateItem`). It doesn't count as needing you, and new reports are never
  grouped with it, or they would wait unseen behind your own hold. On the board it is a
  card above the folded triage and in none of its counts, groups, filters or ‹ › steps;
  *Release* is sent at once, while its Backlog and Dismiss wait for their Undo like any other.
- **Reopen puts a cancelled loose item back in triage** (`reopenItem()`, board ⋯ →
  Cancelled, `cr factory reopen`) under the same id. Runs, findings, reports and parks are
  keyed by that id and were never deleted, so the history needs no copying. The run state
  starts over, since the cancel removed the worktree: the runner resumes only sessions
  started after that state was created (an older one would take its lost commits for done)
  and sets `tokenBase` to what was already spent, or the runaway guard parks it at once.
  Refused for a track's feature, a backlogged item, a ticked or deleted plan line, and
  while the cancelled run is unwinding or its worktree still exists.

## Bug reports (`factory/report.ts`, spec `project/bug-reporter.md`)

F2 or the sidebar's bug button opens the page's reporter (`src/client/bug-report.ts`).
`POST /api/factory/report` files what it sends as **one** item through intake's own path
(`fileReport()` in `intake.ts`), with `source: 'bug'`.

- It always goes to the project of the folder the server runs from (`app.ts`'s
  `projectRoot`), whatever project was on screen. That folder must be in the registry. It
  is never mapped from a worktree to its main checkout: a server booted from a worktree to
  test it would write test reports into the real `PROJECT.md`. To test filing, boot from a
  clone registered in its own data dir.
- Intake never refuses a report. An unusable or failed reply files it with the description's
  first line as its title; several features in a reply become one.
- It lands in `triage` without duplicate grouping, so the user finds what they just filed.
  Start now files it `open` instead. Neither the overlay's toast nor a push announces it:
  the reporter's own toast does.
- `factory_intake.detail` is the description as written, then the page's context under a
  marker line (`reportDetail()`). Shaping reads it, and a small item's implement step too,
  since that item has no shaped spec. `detailBlock()` fences it as data: page errors and
  labels in it are not instructions.
- The context (`src/client/bug-context.ts`) goes to agents and into the DB, so it never holds
  typed text, a field's value or terminal contents. A click is a kind of control and its
  label; a list row is its class name, because a suggestion row repeats what was typed; of a
  console error only the fixed first string and error messages are kept, without what they
  quote. A new thing in it needs the same care: `tests/bug-report-dom.test.ts` plants secrets.
- A recording (`screen-recorder.ts`) is JPEGs in memory, two a second for at most a minute, of
  which `frame-choice.ts` keeps at most 8. Its "Changed" compares the background colour of the
  screen's cells, not their pixels: output streaming in a terminal changes more pixels than
  leaving the board does. `CHANGED_SHARE` carries the measurement; measure again on real
  captures before moving it. A kept frame's file name says when and why (`frame-4.5s-click.jpg`),
  which is all an agent is told beside the picture.
- Highlight and Hide are painted into the pixels in the browser (`image-marks.ts`), before
  anything is uploaded. Never send a mark beside the original, and never fall back to the
  original when painting fails: what the user hid would reach the disk and the agents. Every
  path that adds a capture goes through `addShot()`, which gives it what is hidden everywhere
  and flags it "Check"; File bug waits until each flagged one has been on the stage.
- The drawer reads the two halves back apart (`splitReportDetail()`), and its images from
  `GET /api/factory/items/:featureId/images/:image`, which only picks among the item's own
  recorded paths and never builds one from the request.

## Usage accounting

Token and cost figures come only from Claude Code's own transcripts, into a ledger
(`src/server/usage/`), never from a run's `claude -p` envelope. Every `runClaude` passes a
`tag` (factory runs: `kind: 'factory'`, `jobId` = the unit's id, `stage` = the step),
written to `agent_runs` **before** the process spawns, so a run killed at its timeout
still counts. Envelope counters missed killed and failed runs and re-added a whole
session on every `--resume`. The runaway guard reads the ledger by unit id and counts
input, output and cache writes, not cache reads (those grow with conversation length, not
work). Cancel never deletes ledger rows; writes outside `usage/` call
`invalidateUsageCache()`. → `docs/token-usage-feature.md`.

## Worktrees and teardown (`worktrees/worktree.ts`)

- A loose item runs in `factory-<featureId>` under `~/.claude-remote/worktrees/`, branch
  `factory/<slug>-<featureId>`; an item of a branched track starts from and merges into
  that track's branch. A track runs in its track worktree.
- A loose item's **reused** worktree is fast-forwarded to its base before its first step
  (`fastForwardToBase`), or an item requeued behind a blocker shapes its mockup and builds
  against code without the blocker. Only a clean tree (an unreadable status is not clean)
  whose branch has no commits of its own moves; anything else is left as it is, and the
  merge queue updates it. The base is the track's branch, else the one saved at the first
  claim. A lockfile change marks the install stale **before** the move, or a run that dies
  before reinstalling verifies against the old `node_modules`.
- A track **lane** (`project/factory-track-lanes.md`) runs in its own worktree,
  `factory-lane-<n>-<smallest feature id>`, branch `factory/lane-<n>-<track slug>-<that id>` (never reused: the queue is idempotent per branch), made from the
  track branch, and merges back as an `item` entry into the track worktree. Nothing
  writes in the track worktree while lanes run, so the queue never holds on another
  agent's edits; it does hold a lane's merge while a terminal session is open there
  (`laneSessionHold`). A lane ticks nothing in its own `PROJECT.md`: two lanes' ticks
  would conflict at their merges, so the merge ticks them in the track's copy. A
  cancelled lane's worktree is torn down like a loose item's.
- Non-git projects are `git init`ed (`ensureGitRepo`) and never pushed; Plastic
  workspaces are refused.
- Each worktree installs its own dependencies from its lockfile (checked on every run:
  a failed install leaves `needsInstall()` true, and a resume must not verify against
  half a folder). Never a `node_modules` link: `git worktree remove` deletes through a
  junction and empties the target. Details and measurements: `docs/track-branches.md`,
  Dependencies.
- `removeWorktree`'s steps are **independent**: a busy folder must not skip `branch -D`.
  It unlinks every link before git runs and skips git while one remains (it reports
  `linksLeft`; `describeLinksLeft()` words it). A failed `createWorktree` deletes only the
  branch it created. Track folders use 8 id chars (git refuses paths past ~210 chars on
  Windows).
- A unit's diff base is its recorded base branch, never the project's current branch: a
  unit parked while the user switched branches would otherwise be diffed against
  whatever they were on.

## Verification

The factory's verify step and the merge queue's re-verify run the project's declared
**commands** (QA.md `commands:` and `PROJECT.md` `verify:`), in order, and the first
failure is a failure: a red result never merges. The QA **flows** and the driver
availability check (`checkDriver()` in `qa/qa-doc.ts`) have no caller any more; the old
QA stage's precedence (failed > skipped > passed, so a trivial pass cannot mask a driver
that never ran) applies again only if a step starts running flows. Nothing declared is
not a failure.

Both read the commands through `declaredCommands()` (`qa/declared-commands.ts`). The step
used to read `PROJECT.md` alone, so a project declaring its checks in QA.md, this one
included, had every unit marked `verify: pass` in about a second with nothing run, and the
summary told the reviewer the project declares no checks.

**A plan commit doesn't void a passed verify** (`onlyPlanMoved()` in `merge-queue.ts`).
Filing and settling triage commit `PROJECT.md` to main, and every such commit during a
verify used to start it again: on 2026-12-21/22, 12 finished rounds over 13 merges, half of
all merge-check time, with four items on their last allowed round. The item now merges on
the checks it passed when the plan doc is all that moved. It is verified again when anything
else moved, when the plan's `verify:` commands changed, or when the item's branch edits the
plan too: that merge can conflict, and only a new round's update has the resolver.

**Merge verify retries and live counts** (spec `project/factory-verify-retries.md`).
`runCommand` streams each output line to `onLine` while still keeping only the 64 KB
tail; `qa/test-progress.ts` reads `cargo test` and vitest lines into counts and named
failures (samples in `tests/fixtures/test-output/`). Anything else is an unknown runner:
no counts, elapsed time only, never invented. vitest 4 under an AI agent (`CLAUDECODE`
and the like in the server's environment) picks its `agent` reporter, which prints only
failing files: the count then jumps at the end instead of climbing. The merge queue
keeps the counts per entry in memory (`factory/verify-progress.ts`) and fires the factory
change event at most every 2 s (plus a 10 s heartbeat for a silent command); a restart
forgets them, the row's detail still says why it parked. Every command run is a row in
`factory_verify_runs` (migration 048): the last full pass sizes the next timeout and gives
the expected total; passing re-runs are the drawer's "Flaky · 7 days".

An entry parked on red checks runs again by itself when a later queue merge into the
same base changes one of the files its newest failed full run named
(`verifyParksFixedBy`, from `drain` after a merge; the park ends with no actor). A Retry
by hand only re-runs the same checks on the same code, so on 2026-12-16 it failed again
17 s later, and the item waited 30 min for someone to notice that another item's merge
had fixed the test. A commit to the base made outside the queue triggers nothing.

## Reading and writing files in a worktree

`resolveInWorktree()` (`worktrees/resolve.ts`) resolves a caller-supplied path inside a
checkout, for a read or a write. The path is untrusted: absolute paths and NULs are
refused, and symlinks are resolved **before** the containment check, so a link inside the
worktree cannot read or write the rest of the disk.

A path that does not exist yet is not a containment failure (the caller reports it as
missing, or creates it), but it is not returned unchecked either. The deepest part of it
that is there is resolved and the missing tail is kept. It is refused when that part is a
link leaving the worktree, or a link whose target is missing. Never short-cut this with
`if (!existsSync(abs)) return abs`: a new file under a linked folder then passes and a
write lands outside the worktree, and `existsSync` follows a link with no target as
"missing", so a write creates the target. Only when the worktree itself is not there is
the lexical path returned, there being no link to follow.

Writes: `track-plan.ts` copies a track's specs into its worktree through the result,
usually to a file that does not exist yet. Reads and checks: the project spec viewer
(`project-store.ts`), track branches (`track-branches.ts`), `track-plan.ts`,
`track-update.ts` and `build-report.ts`.

## Cancel (`factory/cancel.ts`)

Cancel stops a unit's work. Offered in every parked drawer (mockup revision cap
included) and on running units; not on claimed, triage, done or merging units. Surfaces:
board drawer "Cancel item/track" with a confirm view, `POST /api/factory/items/:id/cancel
{cwd}`, `cr factory cancel <id|track>` → `POST /api/agent/factory/cancel {target}`. A started
session (a builder or a read-only peer) is refused there (403), as for `take`: cancelling
deletes a loose item's worktree, so its parent or the board decides.

Order is load-bearing:

1. **Refusals first**, so a refused cancel changes nothing: a terminal session holds the
   unit (409 naming the session; Return to factory first), or its merge entry is
   `queued`/`holding`/`running` (409).
2. **Items marked `cancelled` first.** That clears their claims, so the run's heartbeat
   and owner-checked release touch nothing, dispatch never reclaims them, and a session
   can no longer take them. Marking after the abort lets the unwinding run write over the
   cancellation.
3. **Abort the run and await it unwinding.** On Windows `git worktree remove` fails
   against files a dying `claude` still holds open.
4. **A parked merge entry is deleted**, or Retry merge would land cancelled work.
5. **A loose item's worktree and branch are torn down** with `removeWorktree`. If a link
   is left, the run-state row is kept (parked `cancelled`) and the result says why, so the
   folder stays findable. A track's worktree stays: Land or Delete retires it. A
   cancelled track's progress is only marked; sending it again starts over.

`PROJECT.md` lines stay unticked (ticking is the merge's job). A track keeps every commit
on its branch; a loose item's work goes with its worktree and branch, which is why the
board asks first. Delete track cancels every live unit of the track
through the same function, checking every unit's `cancelRefusal()` before cancelling any.

## The factory manager (`src/server/manager/`, spec `project/factory-manager.md`)

One session per server acts on what stops, across every project: `docs/factory-manager.md`.
What it changes here:

- Every agent route that acts calls `actionReason()` first (the manager's `--reason`, 400
  without; 409 while it is paused) and, for an action on a unit, `refuseOverCap()` (409
  "escalate instead" past its interventions). Add both to a new acting route, or the manager
  acts there unlogged and uncapped.
- Every action writes one row to `factory_decisions` (`recordDecision()`), the board's as the
  user's. A user decision on a unit closes the manager's open escalation on it.
- `openPark()`, triage intake and the merge queue write `manager_events`; never diff the board
  for them.

## Old job history (`projects/job-history.ts`)

The retired job pipeline wrote `jobs` and `job_stages`; nothing writes them now and they
are **never dropped**. `listJobHistory(cwd)` reads them read-only for one reason: Delete
track must still recognise a merge an old job made, by the recorded `merge_sha`, the
`Job-Id` trailer, or a *unique* `Merge job: <title>` subject (see `track-branches.md`,
Delete track). Dropping the tables would leave those merges unrevertable by Delete. Old
job merges carry the same `Job-Id`/`Feature` trailers the factory's merges do
(`projects/merge-trailers.ts`), so `Feature:` finds both. Nothing else reads the tables:
no UI, no route, no discard.
