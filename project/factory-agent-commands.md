# Factory agent commands

## Goal

A session the user works in can act on a stopped factory item when the user asks, instead of
sending them to the board. Every release also leaves a record of who did it and why.

Needs `project/factory-status-detail.md` first: both use its `unitActions()`.

## Design decisions (user-approved, 12 Dec 2026)

### The commands

| Command | Does |
|---|---|
| `factory release <id> [--note "…"]` | another round for `stuck`, `loop-cap`, `runaway`; merges past a `report-gate` |
| `factory approve <id>` | approves a waiting review or mockup |
| `factory changes <id> --note "…"` | sends a review back with findings, or comments on a mockup |
| `factory retry <id>` | runs a failed step again, or requeues a parked merge |
| `factory answer <id> "<text>"` | answers a shaping question |

- `<id>` is a feature id or a track name, as for `cancel`.
- A command that doesn't fit is refused and names the one that does ("f-ab12cd waits on a
  mockup: approve it, or send changes"), from `unitActions()`.
- **One implementation.** The checks and writes in the board's `release`, `mockup/comment` and
  `merges/:id/retry` routes move into functions both callers use, or the board and the
  commands drift apart. Every refusal stays before any write. The board's behaviour is unchanged.
- **Any session the user opens may use them, approvals included.** The skill says "only when
  the user asks", as for `take` and `cancel`, and keeps its rule not to answer a shaping
  question for the user.

### Parent and child sessions

The sessions skill is in use for parents that start children. What must hold:

- **A started session (`spawnedBy`), read-only peers included, is refused all five commands**
  with 403 "ask the session that started it", as `cancel`, `take` and triage are.
- The existing `POST /api/agent/factory/items/:id/answer` has no such guard today: add it. No
  CLI command uses the route, so nothing documented breaks.
- **A unit a session holds can't be released**: a claim marks it `in_progress`, and only a
  parked unit is released. Keep that check, or the factory starts an agent in the worktree a
  child is editing.
- `start`, `list`, `land`, `update`, `take`, `return`, `done`, `cancel` and the triage
  commands keep their syntax, requests and refusals.
- A session acts only on its own project (`agentCaller()`).

### The note reaches the next agent

- Today a note works only with "changes" on a review; a released `stuck` item restarts with
  no guidance.
- `release --note` hands the note to the unit's next agent run, whichever step that is, as
  `factory return` does (`HANDBACK_NOTE`, read once in `runner.ts`). A handback note already
  waiting is kept and the release note added to it.
- Where no agent runs next (a `report-gate` release, a merge retry) the note is only recorded.
  Left in the progress, it would reach an unrelated later step.
- The board's **Release** gets an optional note field, sent the same way.
- *Changed at review (13 Dec 2026):* the release note is for the builder side only. It
  waits in its own progress note and reaches the next run that works on the code (a work
  step, fix or review-fix, shaping, the mockup), never a review or check; dropped, kept on
  the park row, if none follows. `factory return`/`done`'s handback is unchanged.
- *Changed at review:* the target goes in the body (`POST /api/agent/factory/answer`), not the
  path: a path segment over 100 characters is a framework 404. The path route stays.

### Who ended a stop, and why

- `factory_parks` gains the actor (a session id, or the board) and the note, written by the
  release, approve, changes, retry and answer paths when they close the park.
- Rows from before have neither and show as unknown, never as the board.
- Shown in `factory status <id>`'s past parks. No new board view.

### The skill

`SKILL.md` is about 27 KB, and every session that uses it loads all of it.

- The factory section moves to `skills/claude-remote-sessions/factory.md`, with the new
  commands. `SKILL.md` keeps a few lines: what the factory is, when to open the file, and the
  rules that must hold without opening it (only when the user asks; never from a started session).
- `install-skill.mjs` already copies the folder whole.
- `SKILL.md` ends up smaller than it is today.

## Planned changes

- `src/server/factory/`: shared release, approve, changes, retry and answer functions, called
  by `board-routes.ts`, `mockup-routes.ts` and the new agent routes; `parks.ts` `closePark()`
  takes the actor and note; the next migration adds their two columns.
- `scripts/cr-session.mjs`: five subcommands and their usage errors.
- `src/client/factory-board.ts`: the note field on Release.
- Skill split, `docs/code-factory.md`, `docs/session-orchestration.md`.

## Verification

- Routes: each command accepted for its kinds and refused for the others, the refusal naming
  the right command; nothing written on a refusal.
- **A started session and a read-only peer get 403 on all five.**
- **A unit held by a child session: release is 409 and no run starts.**
- A release note reaches the next agent prompt exactly once; a `report-gate` release leaves
  none behind; an earlier handback note survives.
- The park row holds the actor and note from the board and from a session; the migration runs
  on a database with existing parks.
- CLI: the existing commands send the same requests as before.
- The install test copies `factory.md` too. By hand: a session with only the skill loaded can
  open `factory.md` without a permission prompt.
- The board's Approve, Send back, Retry and mockup comment tests pass unchanged.
- `npm run verify`, and the isolated boot (`project/QA.md`, Flow 3), since there is a migration.

## Rollout

The CLI runs from the main checkout, so it changes when this lands; the server changes at
Build & restart. In between the new commands get a 404 from the old server: the CLI says the
server needs a Build & restart, rather than passing on "not found". Open sessions keep the
skill text they loaded, and the old commands keep working for them.

## Out of scope

- Commands across projects, an event inbox, spending and intervention limits, and a decision
  log view: the Factory manager, which is on hold.
