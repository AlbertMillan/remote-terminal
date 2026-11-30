# Factory run telemetry

## Goal

Record, per factory agent run, what it cost and how it used context, and store the
results of every check run (self-review, review) as data, so the board v2 (see
`project/factory-board-v2.md`) and the token-efficiency work (`project/factory-fresh-handoffs.md`)
can be measured and displayed. Source analysis: `~/.claude-remote/mockups/factory-board-v2/Factory Token Analysis.html`
(factory spend $119 / 79 runs; resumed steps 86%; carried context ~$31; cold resumes $15.60).

## Design decisions

- Attribution of ledger rows to a run: `usage_messages.session_id` = the run's session **and**
  `ts` inside `agent_runs [started_at, ended_at]`. This matched every row on 28–29 Nov
  (Projects 383/383, Device pairing 239/239). Usage stays read from the transcript ledger
  only (`src/server/usage/`), keyed by `message.id` — never the `claude -p` envelope.
- `sessionMode`: `fresh` (no `--resume`), `resumed`, or `cold` = resumed and the first call's
  `cache_read` < 50% of its context. Recorded, but the board shows it in a debug view only.
- `startContext` = first call's input+cache tokens; `peakContext` = max over the run's calls.
- Cost uses `prices.ts`. **Add `claude-haiku-5-5`** — today Haiku runs price as null and show $0.
- Every features run records the **feature id** it works on (today only "features").
- Check results: each self-review and review run stores `{verdict, findings[]}` where a
  finding is `{severity: 'critical'|'important'|'nice', title, file, line|null, detail}`.
  Today they live only in the run's transcript JSON / a unit note. The self-review prompt
  and parser gain `severity` and `title` like the reviewer's (`review-step.ts` `VERDICT_SHAPE`);
  missing severity parses as `important` (never throw on old shapes).
- Per step on a unit: `runCount` and `sentBackCount` (fix runs after a self-review,
  review-fix runs after a review).
- Loop check: a unit is "stuck" when the **same finding** (same file + similar title)
  comes back in consecutive rounds — not by counting rounds. Device pairing's 4 rounds were
  4 different problems and must not trip it. Keep `FIX_LOOP_MAX` as the outer bound.
- Nothing deletes ledger or `agent_runs` rows; writes outside `usage/` call `invalidateUsageCache()`.

## Planned changes

- `f-rkzy95`: `prices.ts` Haiku entry; record `feature_id` on agent runs for features steps
  (`steps.ts`/`runner.ts`, column on `agent_runs` or `factory_runs`, additive migration).
- `f-9mx9mi`: a run-metrics read model (`usage/` or `factory/`) giving per run
  `{runId, step, featureId, model, startedAt, durationMs, tokens, costUsd, startContext,
  peakContext, sessionMode, queuedMinutes}` and per unit totals `{cost, costInResumedSession,
  coldCost, peakContext}`; exposed on the board payload (`src/shared/protocol.ts`) for a unit
  when its drawer asks (don't bloat every board push).
- `f-48nozm`: check-result storage (table `factory_check_results` or JSON on the run),
  severity/title on self-review findings, `runCount`/`sentBackCount` per step, the
  repeated-finding loop check in `runner.ts`.
- Any `protocol.ts` field goes into `tests/fixtures/protocol/messages.json` and
  `android/…/protocol/Protocol.kt` (CLAUDE.md rule).

## Verification

- Unit tests for the attribution join, sessionMode classification, cost with Haiku, verdict
  parsing with and without severity, the loop check (same finding twice → stuck; four
  different findings → not stuck).
- `npm test`, `npm run lint`, `npm run build` green. Integration-heavy tests go in the
  `vitest.shared.ts` integration list.

## Out of scope

The board UI (factory-board-v2), changing how steps resume (factory-fresh-handoffs).
