# Factory seats

## Goal

One concurrency setting for the factory, **Seats**, that counts only running agents, so
units stop queueing behind each other in a project lane for over an hour (the cause of the
cold resumes: from 11:39 to 19:55 RustProjects ran 98 runs with zero overlap, lane busy
496/497 min, because `projectLog.maxConcurrent` = 1).

## Design decisions (user-approved)

- One setting named "Seats" replaces `factory.limits.seats`, `seatsPerProject` and the
  factory's use of `projectLog.maxConcurrent`. No per-project override.
- A unit holds a seat **only while its agent runs**. Verify, merge and queued time hold none.
- `projectLog.maxConcurrent` stays for non-factory runs (session-log generator and others on
  the default lane); the factory setting doesn't change them.
- `pauseWhenParked`, step timeout and plan windows stay as they are.
- Settings migration: existing configs map to Seats = old `seats` (keep reading old keys
  once, then write the new one). Settings → Factory shows it.
- Board payload: `seats {used, total, waiting:[unitId], holders:[unitId]}` and a `limits[]`
  list `{key, label, value, used, settingPath, limiting, waiters:[unitId]}` for the tooltip.
  Per unit `runState`: `working | queued | between | yourCall` and `queuePos`.
- Back-to-back (setting, default on): when a unit's step finishes and its next step needs an
  agent, it gets the next free seat ahead of units that haven't started, so its cache stays
  warm. Fairness: a unit may hold this priority for at most its current step chain.
- Agent-run admission lives in `agent/claude-run.ts` (lanes); keep factory runs queued per
  project for git safety where they share the main checkout (merge queue already serialises
  merges), but admission is by seat, not lane depth 1.

## Planned changes

- `f-11pkpu` Seats: settings, migration, dispatcher + `claude-run.ts` admission, seat
  accounting by running agent, board payload `seats`/`limits`/`runState`.
- `f-nd85b8` Back-to-back option.
- Protocol fields → fixture + `Protocol.kt`. Read `docs/code-factory.md` first.

## Verification

- Dispatcher tests: N seats → at most N agent runs at once across projects; verify/merge
  don't hold a seat; back-to-back ordering; old config migrates.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Board UI (factory-board-v2), fresh-session handoffs.
