# Review follow-ups and triage

## Goal

Sessions (and the review step) can file follow-up tasks from a review straight into the
factory's triage, deterministically (no LLM intake), with their source recorded; triage
shows where each item came from, groups likely duplicates, and backlogged items stay
findable from the board.

## Today (checked)

- `cr factory add --from <id>` → `POST /api/agent/factory/add` → `addWork()` (intake.ts:211):
  LLM intake (Haiku), may split/merge, 20k cap, 422 on "no work".
- `fileDiscovered(project, fromFeature, work[])` (triage.ts:85): non-LLM, `{title ≤200, detail ≤2000}`,
  Inbox title dedupe, ≤5 per call (`MAX_DISCOVERED_PER_STEP`), never throws, lands in `triage`.
- `factory_intake` (intake-store.ts:24) has `source: 'intake'|'discovered'` and no run/unit
  link; the title lives only in PROJECT.md. Sources had to be matched by time.
- Triage Backlog deletes the factory item and leaves a plain `[ ]` Inbox line (triage.ts:~143),
  so it disappears from the board.
- Real duplicates have different titles: port race ×3 (f-6w9s3y, f-8eh29h, f-sb7mw4),
  migration numbering ×2 (f-dwmn07, f-klcqxh), Android SDK in worktrees ×2 (f-6cp86k, f-7c5xn5).

## Design decisions

- New source kind `'review'`; intake rows gain `source_run_id`, `source_unit_id`,
  `source_stage`, `severity`, `file`, `line` (additive migration; old rows null).
  `discovered` filings from steps also record run/unit/stage.
- Endpoint `POST /api/agent/factory/followups`, next to `/api/agent/factory/add`
  (factory-routes.ts). Body `{ from: [featureId…], unitId?, items: [{title, detail?, severity?, file?, line?, priority?}] }`
  (≤5). Returns `[{index, featureId, duplicateOf?}]`. Reuses `agentCaller()` (loopback +
  session token, caller's project only, 403 otherwise) and `checkDiscovered()`/`fileDiscovered()`
  (generalised to take source fields). Always lands in **triage**, never `open`.
  `from` ids validated `/^f-[a-z0-9]+$/` and must exist (404).
  A matching board route (`POST /api/factory/followups`) for the board's "File follow-up"
  buttons, behind the access gate like every `/api/*`.
- CLI `cr factory followup --from f-x [--severity …] [--file a.ts --line 12] --title "…"` with
  detail on stdin, or `--json` with a list on stdin. Usage text + a SKILL.md section
  (`skills/claude-remote-sessions/SKILL.md`, after "File loose work").
- Duplicate groups: a cheap deterministic similarity (shared file, or normalised title token
  overlap) assigns `dup_group`; the board shows ×N on triage cards plus who reported each.
  Triage gets a "merge duplicates" action (dismiss the others, keep their sources on the survivor).
- Backlog: Backlog keeps a record (intake row with status `backlog`) instead of losing the
  link. The board payload lists backlogged items; actions "Send to factory" (→ open) and
  "Back to triage". The PROJECT.md line stays as today.
- PROJECT.md writes go through `addPlanLines` (project lock, `planFileFor`); file only into
  Inbox or a backlog track, never write `## Track:` on main for a branched track.
- Optional (P3): the review step files the non-critical findings of an **approve** verdict
  automatically, capped, source `review`.

## Planned changes

- `f-l6g8m4` source columns + recording at every filing path.
- `f-ebhtrd` the endpoint(s), CLI subcommand, skill section.
- `f-qccgol` duplicate groups + merge-duplicates action (server).
- `f-3cchlk` backlog record + list in payload + re-file actions (server/API).
- `f-kioqfw` (P3) auto-file non-critical approve findings.
- Protocol fields → `tests/fixtures/protocol/messages.json` and `Protocol.kt`.

## Verification

- Route tests: auth (no token 401, other project 403), triage-only landing, cap of 5, dedupe,
  404 on unknown `from`. CLI parse tests. Duplicate grouping on the three real examples
  above (fixtures, not the live DB). Backlog → list → Send to factory / Back to triage.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

The board UI for triage/backlog (factory-board-v2 renders it).
