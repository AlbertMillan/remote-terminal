# Triage from the CLI, and Resolve

## Goal

Agent sessions can settle factory triage through `cr-session.mjs`, and a new triage
action, **resolve**, closes items whose work was already done outside the factory
(a session's own commit, or earlier work). Today the only ways out of triage are
accept (runs it), backlog (lists it as pending) and dismiss (deletes the PROJECT.md
line, erasing a tick); only the merge queue sets `done`.

## Design decisions

- **resolve** goes through `triageItem` (`src/server/factory/triage.ts`), beside accept,
  backlog, dismiss and merge, with the same refusals: 404 not an item of this project,
  409 not in triage, 400 a bad action.
- Effect: the item becomes `status: 'done'`, `step: null`, claim and lease cleared (as
  merge-queue `setItems` leaves a merged item). Its PROJECT.md line is **kept**, and ticked
  (`[x]`) if it isn't already, wherever the plan holds it: `readProjectPlan` +
  `planFileFor`, under the project lock for a worktree copy, exactly as `removePlanLine`
  does (add `tickPlanLines` beside it in `plan-lines.ts`). A missing line is not an error
  (the item still closes).
- A **note** is required (non-empty after trim, one line, at most 500 chars; 400
  otherwise), e.g. "fixed in 61d487e" or "already fixed by f-lcysg1". Store it on the
  intake row: new columns `resolution_note`, `resolved_at` (migration in
  `db/schema.ts`; insert a bare intake row if the item has none, as backlog does). The
  intake status stays null.
- **Several ids per call**: the route body takes `others: [ids]` for resolve too (the
  path id plus `others`). Every refusal for every id is checked **before any write**, so
  a call resolves all or none. One plan commit for the batch.
- The DB updates and intake writes for the batch run in one transaction, after the plan
  tick succeeds (a busy project, 409, writes nothing).
- **Agent route** (`POST /api/agent/factory/triage/:featureId`, `factory-routes.ts`): a
  started session (`caller.session.spawnedBy` set) gets **403** for every triage action,
  the same rule and wording style as `factory cancel` (`session-routes.ts:235`):
  agents must not close another agent's work. The board route is unchanged apart from
  accepting resolve and the note.
- **Board**: the triage drawer (`factory-board.ts`, beside Accept / Backlog / Dismiss)
  gets **Resolve…**, which asks for the note inline (a text field, not `prompt()`), and
  refuses an empty note client-side. A resolved item shows in the Done column, and its
  card/drawer says "Resolved: <note>" so it reads how it was closed. Add the note to the
  board payload in `src/shared/protocol.ts` (and, since it is a factory field, to
  `tests/fixtures/protocol/messages.json` and the Android `Protocol.kt` — see CLAUDE.md).
- **CLI** (`scripts/cr-session.mjs`), all via the triage route:
  - `factory resolve <id>... --note "..."` (one call, path id + `others`)
  - `factory accept <id>`, `factory backlog <id>`, `factory dismiss <id>`
  - `factory merge <survivor> [--others <id>,...]`
  Update the usage text and the header comment.
- **Skill** (`skills/claude-remote-sessions/SKILL.md`, "The code factory"): document the
  subcommands; say resolve is for work already fixed outside the factory and needs a note,
  that dismiss **deletes** the PROJECT.md line, and that started sessions are refused.
  Only when the user asks, as for cancel.

## Planned changes

`factory/triage.ts`, `factory/plan-lines.ts`, `factory/intake-store.ts`, `db/schema.ts`,
`factory/factory-routes.ts`, `factory/filed-info.ts` / `board.ts` (note to the board),
`shared/protocol.ts`, `client/factory-board.ts`, `scripts/cr-session.mjs`,
`skills/claude-remote-sessions/SKILL.md`, the protocol fixture and `Protocol.kt`, tests.

## Verification

Tests through the agent route (`tests/factory-routes.test.ts`, temp PROJECT.md):
- resolve keeps the line, ticks it, sets the item `done` and stores the note; an
  already-ticked line stays ticked;
- several ids in one call; one bad id (404 / 409) refuses the whole call, nothing changed;
- the note is required (400 with none / blank);
- a started session gets 403 (resolve and the other actions);
- a non-triage item gets 409;
- the board route accepts resolve too; existing accept/backlog/dismiss/merge tests still pass.
A DOM test for the Resolve button and note field in the board test that covers triage.
`npm test`, `npm run lint`, `npm run build` green.

## Out of scope

- Resolving the 16 claude-remote v2 items (the user or that repo's session does it once this lands).
- Un-resolving an item.
