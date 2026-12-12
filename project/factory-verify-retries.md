# Factory merge verify: retries, sized timeout, live test counts

## Goal

A failed merge verify should not park a merge for hours. The 11 Dec 2026 review found 15
verify failures on 6 of 8 merges, 113 h parked waiting for a manual Retry, and the Clients
merge took 7 attempts. Most failures were flaky tests outside the diff, or timeouts.
Also: while verify runs, nothing shows progress. Show test counts live.

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  section `p-merge` (tab "Merge verify") and the merging card on `p-board`. It is static
  HTML; read it as text or open it in a browser.
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §2.3, §2.6, B1, §5 item 1.

## Design decisions (user-approved)

- **Retry outside the diff.** When merge verify fails and every failing test file is
  outside the diff's changed files, re-run only those files once. If that re-run passes,
  verify passes (record it as a flaky pass). If it fails, park as today. A failure inside
  the diff parks immediately, and so does a run that stopped before its end (a bail, an
  unhandled error, `cargo test` without `--no-fail-fast`): its other tests may not have run.
- **Timeout sized from history.** The verify timeout is the project's last passing verify
  run ×2 (mockup: "20m = last pass (9m 40s) ×2"), with the existing setting as the floor,
  history or not; no limit (0) stays no limit. Settings → Factory gets the verify timeout and retry settings
  (on/off for the retry; multiplier). Plain labels, help behind ⓘ.
- **Live test counts.** `runCommand` (`src/server/qa/run-command.ts`) buffers output today
  and keeps only the last 64 KB; the result is the exit code. Stream stdout/stderr as it
  arrives and count: `cargo test` prints `running N tests` per binary, then
  `test … ok` / `test … FAILED`; vitest prints a line per finished file with its count.
  The expected total comes from the last passing run of the same command. Unknown runners
  show elapsed time only (no counts, never invented).
- **Push.** Add the counts (passed, failed, expected, file running now, first failure
  name) to the merge entry and fire the existing factory change event at most every ~2 s;
  `factory.summary` is already pushed on factory writes (`websocket/handler.ts`).
- **Card (Merging column):** status line "npm test · 4m", a thin progress bar, then
  `✓ 452` green, `✕ 1` red, `∑ 1,190` grey. Icons, no words.
- **Merge drawer:** chips "npm test · 4m 12s" and "⏱ 20m"; a Tests block with the big
  ✓/✕/∑ counts, the file running now, and each failure named as it happens (copy button,
  Output link). Steps list: each verify command with result, counts and time; the re-run
  of a failure outside the diff comes last. Timeout line "20m = last pass (9m 40s) ×2".
  "Flaky · 7 days": test files that failed then passed on re-run in the last 7 days,
  with counts.
- GitHub CI is out of scope (the factory merges locally).
- **No keyboard shortcuts.** The user excluded them from this work.

## Planned changes

- Streaming in `run-command.ts` (keep the 64 KB tail for the log), parsers per runner in
  a small module with unit tests on real output samples.
- Merge queue (`factory/merge-queue.ts`, `verifyDeclaredChecks`): retry-outside-diff,
  sized timeout, recording of verify runs (duration, result, flaky re-runs) so history
  exists. Read `docs/track-branches.md` "The merge queue" first: the queue never merges
  code it changed without re-verifying.
- Payload fields in `src/shared/protocol.ts`; mirror any `/ws` field in
  `tests/fixtures/protocol/messages.json` and `android/…/protocol/Protocol.kt`.
- Board: merging card counts, merge drawer section, settings fields.

## Verification

- Unit tests: cargo and vitest parsers on captured output; retry decision (inside vs
  outside diff); timeout sizing with and without history.
- A merge-queue test where an outside-diff failure passes on re-run and merges, and an
  inside-diff failure parks.
- DOM test for the merging card counts and the drawer Tests block.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

GitHub CI polling; fixing the flaky tests themselves (`f-7zspo2`, `f-gz8se3`).
