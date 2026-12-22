# The factory manager

One Claude session per server runs the code factory for the user, across every project. When
an item stops it reads why, acts with one command and a reason, and asks the user only what it
can't settle, as one question with its suggested answer. Spec and approved design decisions:
`project/factory-manager.md`. Code: `src/server/manager/`.

## The session (`lifecycle.ts`, `launch.ts`, `wire.ts`)

- A normal top-level session (`spawned_by` null) with `sessions.role = 'manager'`; a partial
  unique index on `role` keeps it to one row. It runs in `<dataDir>/manager/`, never in a
  project, so it never commits anything and no Land or Delete track touches its folder.
- **On** (Settings → Factory → Manager, `POST /api/factory/manager/power`) revives the row
  in place, or creates it; `factory.manager.enabled` is saved only after it starts, so a
  refused start (account not ready) saves nothing. **Off** saves first, then parks it as Stop
  does: a boot in between must not bring it back.
- **Every boot** (`installManager()`, after `configureSessionEnv()` and the Build & restart
  revive) rewrites its `CLAUDE.md` from `manager-instructions.md` when the source changed and,
  when it is on, revives it. Not only after Build & restart: a manager that stays down after a
  crash or a reboot leaves the factory unwatched. Isolated boots revive theirs too; they have
  their own database, so they only find their own.
- Launched by `launchFlags()` with `role: 'manager'` (`managerLaunchFlags()`): mode `auto`,
  `--strict-mcp-config` with no servers, `--settings` pointing at `<dataDir>/manager/hooks/
  settings.json` (the factory's compaction hooks plus the activity hooks below) and the
  `--autocompact` cap. Under the account Settings names; changing it moves the conversation
  through `changeSessionAccount()`, every refusal checked before anything parks.
- Its notes file (`notes.md`) is its memory across compactions and relaunches; the
  instructions tell it to read it first and keep it short.
- The idle timeout never parks it. The sidebar pins it in its own section (no drag, no rename,
  no delete while it is on); the row and the factory header read `FactoryManagerInfo`
  (`watching`, `acting`, `paused`, `off`, open escalations, items it works on) from
  `factory.summary`.

## Every project (`caller.ts`)

- `callerProject()`: the manager names the project on every factory command (`--project`,
  400 without, 404 unknown, 409 ambiguous name). Any other session stays on its own project;
  naming another is 403, as before.
- It never takes an item or starts a session on a project of another account
  (`refuseOtherAccount()`, 403): that session would run under the manager's login.
- `refuseForManager()`: Land is refused (403 "always the user's"). Delete track, settings and
  removing a project have no agent route, so there is nothing else to refuse; a new agent route
  that could do one of them must call it.
- `GET /api/agent/factory/status/all` (`factory status --all`): every project with open work,
  plus today's spend. Manager only.

## Events and waking it (`events.ts`, `activity.ts`, `wake.ts`)

- `manager_events` rows are written from records, never from diffing the board: `openPark()`
  (`parked`), `createItem()` into triage (`triage`), the merge queue (`merged`,
  `recordMergedEvent()`; a session's Land is not factory work), and an escalation the user
  answered (`answered`). Written whether the manager is on or not; while off they queue.
  `recordManagerEvent()` never throws into the action that caused it.
- `factory events` lists the unhandled ones with what each needs **now** (`eventNeeds()`,
  read from the factory as it stands, so an event someone already settled says so);
  `--handled <ids>` marks them, all or none, manager only.
- **Waking** types one line, `N factory events: node "$CLAUDE_REMOTE_CLI" factory events`,
  only when all hold:
  - it is on, running and not paused (`awakeId()`);
  - its Claude is idle: the hooks post `busy` on `UserPromptSubmit`, `idle` on `Stop` and
    `SessionStart`, and `ended` on `SessionEnd` (`activity.mjs`, always exits 0). The
    notification state can't serve: it clears whenever the user opens the session;
  - nobody typed into it for 30 s (`noteKeystroke()` from `/ws` input; focus reports and
    terminal replies don't count), so it never types over the user;
  - there are events newer than the last line it typed (`wokenUpTo`), batched over a 2 s
    settle. A relaunch resets that mark, so what queued while it was off wakes it once.
  The text and the Enter go 200 ms apart, so a TUI that is still drawing doesn't take the
  Enter as part of a paste.
- **Its Claude exited** (`/exit`, a crash: `SessionEnd`, activity `unknown`): the terminal is a
  bare shell. Nothing is typed into it, the chip says off, and the factory's pushes go out as if
  it were off. Only an idle or busy activity is a live Claude (`awakeId()`). When a Claude starts
  there again (`SessionStart`, unknown → idle), what queued meanwhile wakes it once.
- **A line that never submits** (it landed in a dialog): the wake-up sets `busy` as it types;
  if no hook reports within `SUBMIT_TIMEOUT_MS` (30 s), it goes back to idle, so the next new
  event can try again. The same events never re-wake it, or such a line would loop.
- Keystroke times are kept per live session and dropped when a session stops.

## Decisions (`decisions.ts`, `spend.ts`)

- `factory_decisions`: every action on factory work, by whoever took it. Written by the shared
  functions (`releaseUnit`, `commentOnMockup`, `retryMerge`, `answerItem`, `triageItem`) and
  at route level for cancel, take, return, done, backlog, reopen, add, send and followup.
  `actorOf(by)`: the board (`BOARD_ACTOR`) or nothing is the user, the manager's id the
  manager, any other id a session. Records, never inferences.
- The manager gives a reason for every action (`--reason`, `actionReason()`, 400 without,
  before anything changes). Other sessions may give one; none is needed.
- `GET /api/factory/decisions` feeds the decision log (from the Manager chip: All, Decided,
  Asked you) and an item's drawer ("Manager: released — <reason>").
- **Spend, recorded only:** the runs that follow a manager action on a unit, from the action
  until the unit next parks, from the usage ledger (never the `claude -p` envelope), summed
  per local day. Shown in the log, in Settings and in `factory status` for the manager. No cap.
- **Earlier days:** `node "$CLAUDE_REMOTE_CLI" factory spend [--from YYYY-MM-DD] [--to
  YYYY-MM-DD]` (`GET /api/agent/factory/spend`, `managerSpendDays()`), open to every session:
  one row per local day (default the last 7, at most 92), runs, tokens, estimated cost. A day
  it did nothing is 0 runs, $0; an unreadable ledger or unpriced runs give a null cost and a
  note, never a made-up 0. Computed from the decisions and the ledger; nothing new is stored.

## Limits and escalation (`limits.ts`)

- **Interventions per item** (Settings, default 2): its `decided` actions on a unit since the
  user's newest decision on it; add, send and followup are new work and don't count, and
  neither does triage (accept, backlog, dismiss, merge, separate, resolve, reopen, `backlog-*`):
  it happens before the unit runs, and counting it spent the cap of 2 on an accept and one later
  release, so an item the manager could settle went to the user. Past the
  cap every acting agent route refuses it with 409 "escalate instead", before acting
  (`refuseOverCap()`). Any action of the user's on the item starts the count again.
- **Late follow-ups** (`refuseChained()`, `factory/follow-up-chain.ts`): each review files what
  it noticed nearby, and accepted one by one those never end (2026-12-22: one unchecked link
  path became six items in a row, one more place each). From the third follow-up in a row,
  counted back along `discovered-from`, the manager's `accept` is 409 without `--sweep` or
  `--one-off`; `factory events` says so first. `--sweep` sizes the item normal, so it is
  shaped, and adds "find and fix every such place" to its requirements, which its build report
  must answer. A chain takes one sweep; more of the same goes to the backlog. Whether two
  problems are the same kind is the manager's judgement, so `--one-off` always passes and its
  reason is in the log. Other sessions and the board are never refused.
- **`factory escalate <id> "<question>" [--suggest "<answer>"]`**: an `asked` decision on the
  unit. Manager only; never capped; allowed while paused (it is talking, not acting). It puts
  the unit in the board's needs-you (`FactoryUnitSummary.managerAsks`, card "manager asks
  you", drawer question + suggestion + answer box) and pushes.
- An escalation closes when the user next acts on its unit: the answer box (`POST
  /api/factory/manager/answer`, a `reply` decision) or releasing, approving, cancelling it
  themselves. Closing writes an `answered` event ("question → answer") back to the manager.
- **Pushes** (`push/wire.ts`): while the manager handles what stops (on, running, not
  paused), the factory's own wait pushes are dropped but still recorded as seen, so turning it
  off doesn't announce old waits; escalations push instead (`event: 'escalated'`). Its own
  `completed` never pushes (it would after every event). Off or paused: as before.
- **Mockups and shaping questions** (Settings): unless set to "it approves" / "it answers",
  the agent routes refuse the manager (409, "escalate instead") `approve` and `changes` on a
  unit waiting on a mockup, and `answer` on both answer routes (`refuseUserCall()`). Other
  sessions and the board are unchanged.
- **Pause** (`POST /api/factory/manager/pause`; the decision log's and Settings' switch):
  events keep queueing, its actions get 409 "the manager is paused" (checked in
  `actionReason()`), no wake-up lines. The user can still talk to it.

## Settings (`settings.ts`, `routes.ts`, client `manager-setting.ts`)

`config.json` → `factory.manager`: `enabled`, `account`, `interventionsPerItem`, `mockups`
(`ask` | `approve`), `questions` (`ask` | `answer`), `paused`. The routes check Origin and the
Tailscale identity as Settings → Factory does; there is no agent route to any of them: the
settings are always the user's.

## Known limits

- It acts on what stops. A unit that runs but makes no progress is caught only by the existing
  stall signals.
- The cap counts actions, not their cost; spend is shown, never capped.
