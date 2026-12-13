# Fuller factory status for agents

## Goal

An agent asked about a stopped factory item should see why it stopped and what can be done
about it from `cr factory status`, without opening the board. Today the command prints each
parked unit's raw reason text (or its shaping question) and nothing typed: no kind, no age,
no check results, build report or cost.

Build this before `project/factory-agent-commands.md`: its commands use the `actions` rule.

## Design decisions

- **The list stays short.** Agents pay for every line, so `factory status` gains only, per
  parked unit:
  - `kind`: the typed park (`FactoryParkKind`: `stuck`, `loop-cap`, `review-escalated`,
    `report-gate`, …), from `openParkOf()`, never re-derived from the reason text;
  - `file` for a `stuck` park, when it names one;
  - `since`: when it parked;
  - `actions`: the commands that would be accepted now (`release`, `approve`, `changes`,
    `retry`, `answer`). Empty when none would.
- **Fields are added, never renamed or dropped**: sessions already open parse today's shape.
- **A merge-queue park is listed as parked too**, with its entry's detail: its unit is handed
  off, so `retry` is its action, not `release`.
- **New `factory status <feature-id>|<track>`**: one unit in detail.
  - everything the list says about it, with the full reason;
  - checks per round: step, verdict, open findings (severity, title, file and line);
  - build report criteria still open;
  - cost, runs and tokens so far;
  - past parks: kind, step, start, end, how each ended;
  - worktree path, branch, last commit.
- **One rule for `actions`**, in one function the release, approve, changes, retry and answer
  checks also use. A second copy would list an action the server then refuses.
- The detail is read through the functions the board's drawer uses (`runMetricsForJob`,
  `listCheckResults`, `listBuildReports`, `parkHistory`). No new queries, no agent run.
- A unit the ledger can't price, or a failed ledger read, says so; it never prints `$0`.
- Reading stays open to every session of the project, started ones included, as today.

## Planned changes

- `src/server/factory/`: `unitActions()` (new small module); `factoryStatus()` in
  `factory-routes.ts` gains the fields; `GET /api/agent/factory/status/unit?target=…` (changed
  at review from `/status/:target`: a long track name in the path is a framework 404), its project
  from `agentCaller()` and its target from `resolveTarget()`, as `cancel`.
- `scripts/cr-session.mjs`: `status` takes one optional positional target.
- Skill and `docs/code-factory.md`: what the output holds.
- No `/ws` payload changes, so neither the protocol fixture nor the Android app changes.

## Verification

- Unit: `unitActions()` for every `FactoryParkKind`, a unit handed to the merge queue, a unit a
  session holds, and an open one.
- Routes: the list has the new fields and every old one; the detail of an item, a track and a
  lane's item; 404 for an unknown target; another project's `cwd` still 403.
- CLI: `factory status` with no target sends the same request as before.
- `npm run verify`.

## Out of scope

- Acting on items (`project/factory-agent-commands.md`).
- Status across projects, events and push: they belong to the Factory manager.
