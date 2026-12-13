# Factory manager

## Goal

One Claude session runs the code factory for the user. When an item stops, the manager reads
why, decides, and acts: it retries, releases with a note, approves or sends back a review,
merges duplicates in triage, or takes an item and starts a fixer session. The user hears only
what it can't settle, as one escalation with a specific question and its suggested answer.

The commands it acts with are built (`project/factory-agent-commands.md`,
`project/factory-status-detail.md`). This spec covers the rest, in five features built in
order; each needs the one before.

Mockup (approved 12 Dec 2026): https://claude.ai/artifact/CWsjApXk3egPgNeaaBpfrn. Its
screens: the pinned Manager session with its state and count, the Manager chip and
"manager on N" in the factory header, the decision log (All / Decided / Asked you), and a
Manager section in Settings → Factory. Its numbers are example data; where it disagrees with
this spec (it shows "Mockups: It approves" and a $15 budget), this spec wins.

## Design decisions (user-approved, 12–13 Dec 2026)

### Who it is

- **One manager per server**, across every registered project. It is a normal terminal session
  (a PTY running `claude`), never a `claude -p` run, so the user can talk to it like any other
  session, from the phone too.
- It is **top-level, never a started session** (`spawnedBy` null): started sessions are refused
  triage, cancel, take and the stop commands.
- It runs in `<dataDir>/manager/`, never in a repository, so `commitAll` and Land never see its
  files.
- **Full autopilot**, with these exceptions:
  - **Always the user's:** Land, Delete track, changing settings, removing a project. The agent
    routes refuse these for the manager.
  - **Mockups:** by default it asks the user, with its opinion. A setting lets it approve.
  - **Shaping questions:** by default it asks the user, with its suggested answer ("is it 11 or
    12 columns? I'd go with 12"). A setting lets it answer.
  - **Projects on another Claude account:** it may retry, release with a note, send back and
    approve. It never takes an item or starts a session there, because a session runs under
    its caller's account.
- **Every action carries a reason**, logged and shown on the item. Its actions are records,
  never inferences (`docs/change-provenance.md`).
- **No spending limit for now.** Its rerun spend is recorded per day and shown; whether a cap
  is needed is decided later.

### Known limit, stated, not solved here

The manager's PTY runs on loopback, and the access gate admits loopback callers to the
non-agent `/api/*` routes, as for every session today. "Always the user's" is therefore
enforced on the agent routes and in its instructions, not against a session that calls the
board's HTTP routes directly with curl. The instructions forbid it. Closing that for all
sessions is separate work.

## Features

### 1. The manager session

- **Role.** The `sessions` table gains a role column (null, or `manager`); at most one live
  `manager` row (unique partial index). Created from Settings → Factory → Manager → "Start
  the manager", or the factory header's chip when none exists. Turning it off parks the
  session (`idle`); turning it on revives it in place (`docs/session-revive.md`).
- **Revived at every boot**, not only after Build & restart: after `configureSessionEnv()`,
  as `reviveSessionsFromRestart` does, through the same in-place revive, so it keeps its
  id, name, scrollback and conversation (Resume of its Claude session). An isolated boot revives
  only the manager in its own database, which is the normal case since its data dir is separate.
- **Launch profile** (`launchFlags()`): mode `auto`, `--strict-mcp-config` with no MCP servers,
  and auto-compaction with the hooks factory runs use (`contextControls()` pattern), so a
  months-long session stays bounded. It runs under the account chosen in Settings (default
  `personal`), through `accountEnv()` and `preflight()`.
- **Its instructions are not a global skill.** A skill is listed in every session of every
  account. Instead the server writes `<dataDir>/manager/CLAUDE.md`, which loads in the manager
  only, from a source file in the repo (`src/server/manager/manager-instructions.md`, copied when
  its content changed). It holds:
  - the rules above;
  - the playbook, one entry per stop kind: `stuck`, `loop-cap`, `verify-failed`, `runaway`,
    `report-gate`, `review-escalated`, `review-waiting`, `mockup`, `question`, merge conflict,
    `dirty-worktree`, failure kinds, triage (duplicates, bug reports);
  - how to escalate, and what makes a good escalation: one question, its suggestion, the
    evidence;
  - its notes file, `<dataDir>/manager/notes.md`, which it keeps current so a compaction or a
    revive loses nothing.
  It also loads the `claude-remote-sessions` skill like any session, for the CLI.
- **Sidebar.** The manager is pinned above every category, with its own icon, a state word
  (watching, acting, paused, off) and a badge counting open escalations. It can't be dragged,
  renamed into a category or deleted from history while it is the manager.

### 2. Every project

- Factory agent routes take an optional project (`--project <name|path>` on the CLI), **for the
  manager session only**; for every other session they stay limited to the caller's own project,
  with the existing same-project `cwd` check (403).
- `factory status --all` lists every project's open, parked and merging work, grouped by project,
  with each project's account.
- Account rule: on a project whose registry account differs from the manager's, `take` and
  `start` are refused (403, naming the account); `release`, `approve`, `changes`, `retry`,
  `answer`, `cancel` and the triage commands are allowed.

### 3. Events and waking it

- **Typed events in a table** (`manager_events`: id, project, unit, feature ids, kind, detail,
  created, handled). Sources, from records rather than diffing the board:
  - a park opened (`openPark`, which every stop goes through, merge-queue parks included);
  - work filed into triage (intake, followups, bug reports);
  - an item merged or a unit done;
  - an escalation answered by the user (the board or the phone).
  Events are written whether the manager is on or not; while it is off they queue.
- **`cr factory events`** lists unhandled events with what each needs; `cr factory events
  --handled <id>…` marks them. Only the manager may mark them.
- **Waking.** The server types one line into the manager's terminal, for example
  `3 factory events: node "$CLAUDE_REMOTE_CLI" factory events`, batched, and only when:
  - the manager is idle: a new idle tracker built on the session hooks (`Stop` → idle,
    `UserPromptSubmit` → busy). The notification state can't serve: it is cleared whenever the
    user opens the session;
  - and the user has not typed into it in the last 30 s (keystrokes over `/ws`), so it never
    types over the user.
  `injectCommand()` today only waits for the first output to settle; the wake-up needs the new
  check, then types through the same path.

### 4. Decision log and UI

- **Reasons required.** Every factory agent command the manager sends needs `--reason`
  (400 without); other sessions' calls are unchanged.
- **`factory_decisions`** table: time, project, unit, feature ids, action, reason, note,
  kind (`decided` or `asked`), actor. Written by the shared command functions, so the board's
  actions are logged as the user's.
- **Drawer.** An item's drawer shows the manager's decisions on it: "Manager: released (loop cap)
  — <reason>".
- **Decision log view** in the factory overlay, reached from the chip: newest first, filter All /
  Decided / Asked you, each row time, feature id, action, reason (mockup screen 7).
- **Manager chip** in the factory header: state (watching, acting, paused, off) and open
  escalations; the summary line gains "manager on N" (items it is working on).
- **Daily spend, recorded only.** Tokens and estimated cost of the agent runs that follow a
  manager action on a unit (from the action until the unit next stops), from the usage ledger,
  summed per day. Shown in the chip's popover and in `factory status` for the manager. No cap.

### 5. Limits and escalation

- **Intervention cap per item**, default 2 (Settings). Past it, the manager's actions on that item
  are refused (409, "escalate instead"); `escalate` always works. A user action on the item
  resets its count.
- **`cr factory escalate <id> "<question>" [--suggest "<answer>"]`**: records an `asked`
  decision, puts the item in the board's "needs you" with the question and suggestion, and
  sends a push. The user answers on the board or the phone; the answer is an event back to the
  manager.
- **Pushes.** While the manager is on, the factory's own "needs you" pushes are suppressed for
  items it handles; escalations push instead. Off or paused, pushes are as today. Session
  pushes (`needs-input`, `completed`) are unchanged, except the manager's own `completed` push,
  which would fire after every event it handles.
- **Pause.** The chip's and Settings' switch: events keep queueing, its factory actions are
  refused (409 "the manager is paused"), no wake-up lines are typed. The user can still talk to it.
- **Settings → Factory → Manager**: on/off, account, interventions per item, mockups (asks you /
  it approves), shaping questions (asks you / it answers), today's spend (read-only). Stored in
  `config.json` under `factory.manager` through `setFactoryConfig()`. The manager can't change
  these: settings are always the user's.

## Planned changes

- `src/server/db/schema.ts`: migrations for the session role, `manager_events`,
  `factory_decisions`.
- `src/server/manager/` (new): role and lifecycle (create, park, revive at boot), instructions
  copy, idle tracker, events, wake-up, decisions, daily spend, limits.
- `src/server/factory/factory-routes.ts`, `session-routes.ts`, `unit-commands.ts`: project
  override, reasons, caps, pause, decisions; `escalate` and `events` routes.
- `src/server/push/wire.ts`, `push/push.ts`: suppression and the escalation push.
- `scripts/cr-session.mjs`: `--project`, `--reason`, `status --all`, `events`, `escalate`.
- `skills/claude-remote-sessions/factory.md`: the manager-only options, briefly; the
  playbook lives in the manager's instructions, not the skill.
- Client: pinned sidebar entry (`session-list-model.ts`, `session-list-view.ts`), chip and
  decision log (`factory-overlay.ts`, `factory-board.ts`), drawer line, Settings section
  (`factory-setting.ts`).
- `src/shared/protocol.ts` for any new `/ws` field, with `tests/fixtures/protocol/messages.json`
  and the Android app's `Protocol.kt` (CLAUDE.md, Android).
- Docs: `docs/factory-manager.md` (new), `docs/code-factory.md`, `docs/session-orchestration.md`,
  `docs/session-revive.md`.

## Verification

1. Session: only one manager; created, parked and revived in place, also at a plain boot;
   launched with its profile and account; `CLAUDE.md` written to its folder and refreshed when
   the source changes; pinned in the sidebar.
2. Every project: the manager acts on another project; any other session's project override is
   403 as before; `take` on another account's project 403; `status --all` groups by project.
3. Events: each source writes one event; `events` lists and marks; only the manager marks. The
   wake-up types one batched line only when idle and not typed into for 30 s, never while busy;
   events queue while off.
4. Decisions: a manager command without `--reason` is 400; each action writes one decision;
   board actions are logged as the user's; the drawer and the log view show them; daily spend
   sums the runs after its actions.
5. Limits: the third action on an item is 409 and `escalate` still works; a user action resets
   it; pause refuses actions and stops wake-ups; pushes suppressed while on, escalations push,
   pushes as before when off.
6. The always-the-user's list (Land, Delete track, settings, removing a project) is refused for
   the manager on every agent route that could do it.
7. `npm run verify`; the isolated boot (`project/QA.md`, Flow 3) with a manager session revived
   at boot, an event woken into it, and the sidebar, chip, log and Settings checked in a browser
   at desktop and phone width.

## Out of scope

- A spending cap (recorded only, for now).
- Stall detection for a unit that runs but makes no progress, unless an existing signal gives it
  for free.
- Closing the loopback route to non-agent `/api/*` for all sessions.
- One manager per account.
- Native Android screens beyond what the protocol fields need.
