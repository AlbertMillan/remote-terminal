# Factory context controls

## Goal

Bound what a single factory run can grow to, and make step inputs and outputs structured
so nothing passes silently. Follows `project/factory-fresh-handoffs.md`.

## Design decisions

- Context cap: factory `runClaude` runs get `autoCompactWindow` (setting
  `factory.contextCap`, default 300k) and compaction instructions that keep feature ids,
  paths and decisions verbatim; after a compaction the unit's goal is re-injected.
  No factory session ever compacted on 28–29 Nov; one run peaked at 701k. Keep the per-run
  flags rules in CLAUDE.md (`--tools`, `--strict-mcp-config`, `--disable-slash-commands`).
- Structured brief for implement/features: What and why, Context, Criteria, Out of scope,
  How to test, Constraints. Structured report with fixed headings: Summary, Closed,
  Open·blocking, Unverified, Open·note, To review. Parsed in code; a criterion the report
  doesn't answer counts as blocking and stops the merge. The parsed report is stored per
  run for the board's Decision drawer.
- Split large features runs (cap features per run, or chain pieces) and size the step
  timeout so a kill can't strand a 250k session (all 5 first Rust feature runs were killed
  at exactly 20:00 and resumed ~8 h later cold). Follows commit 3dc66e7.

## Planned changes

- `f-6ec3bj` context cap + compaction instructions + re-injection (`agent/claude-run.ts`).
- `f-8odgyi` structured brief and parsed report; unanswered criteria block.
- `f-14iwci` split large features runs / timeout sizing.

## Verification

- Unit tests for the report parser (all headings, missing headings → blocking), the brief
  template, run flags include the cap. `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Board rendering of the report (factory-board-v2).

## As built

- `f-6ec3bj`: `claude -p --autocompact <tokens>` per run (CLI 2.1.332), setting
  `factory.runs.contextCap` (default 300000, 0 = none); a per-run `--settings` file in the
  unit's prompt folder holds a PreCompact hook (the summary's instructions) and a
  SessionStart `compact` hook (the goal re-stated). `factory/context-cap.ts`.
- `f-8odgyi`: `factory/build-report.ts`; criteria are the feature's Planned changes line
  plus the spec's Verification bullets; stored in `factory_build_reports`, served as
  `reports` on `GET /api/factory/metrics`; the merge step parks on a blocking report,
  and a release lets those same reports pass.
- `f-14iwci`: features per run were already one (fresh handoffs), so the split is in
  time: a run killed at the step timeout is continued at once in its own session, each
  piece with the whole timeout, up to `factory.runs.timeoutContinuations` (default 2).
