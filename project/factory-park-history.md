# Factory park history, Retry for failure parks, Pause

## Goal

The board can't answer "is it stuck?". The 11 Dec 2026 review found `factory_runs.park_reason`
NULL on every row (254.6 h of parks had to be rebuilt from the log), cards with no live
phase, a unit parked 1.85 h because its review run crashed at launch at logoff
(0xC0000142, run 669) and was shown with review decision buttons, and no way to pause
the factory before a shutdown.

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  sections `p-board` (header Pause switch and pause bar, card status lines, the
  "card states" gallery) and `p-runs` (tab "Failed run → Retry", 4 steps).
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §2.0, §2.3, §2.6, B2, B3, B4, §4.2, §5 items 2, 3, 5.

## Design decisions (user-approved)

- **Park history.** Persist each park: reason (typed: failed launch, timeout, killed,
  verify failed, review escalated, waiting on blocker, …), start and end. A history,
  not a column cleared on release.
- **Card status line** (one line, icon + colour): running "● build · 12m" plus a step bar
  whose segment names show on hover only; waiting on another item "◷ after f-xzkuyw · 6d"
  with a sub-line only when the blocker isn't moving ("f-xzkuyw not started"); waiting on
  the user "● waiting on you · 8h"; failure park "✕ didn't start · 1h51m". Ages keep
  counting. No reason text, exit codes or buttons on the card.
- **Failure parks get Retry, not review decisions.** A unit parked by a failed launch,
  timeout or killed process: the drawer shows no Decision buttons until a verdict exists
  (`hasDecision()` in `factory-board.ts`). A run killed by shutdown/logoff
  (0xC0000142, 0x40010004) is requeued, not counted as a failure.
- **Drawer failure line** above the tabs, so it shows on every tab: neutral background,
  thin red left border, "✕ Review didn't start · killed at logoff (0xC0000142)" and a
  plain secondary "↻ Retry review" button. Not a red box with a blue button.
- **Stepper** says "didn't start" under the failed step instead of a red count.
- **Runs tab:** keep today's tab as it is (Cost / Agent time / Peak context tiles,
  Start | Step | Min | Tokens | Cost | Context in → peak bar). The failed row reads in a
  few words "✕ didn't start · 0xC0000142 ↗" with ↗ to the filtered log. No "your plan
  covers it" or similar explanatory text.
- **Pause switch** in the board header (Running / Paused). Paused stops dispatch, lets
  running steps finish, and a bar says "Paused. 3 running steps finish in about 12 min,
  then it's safe to shut down." then "Safe to shut down" once nothing runs. Resume picks
  up where it stopped. Persist the paused state across restarts.
- **No keyboard shortcuts** (the mockup's R key etc. are excluded by the user).

## Planned changes

- DB: park history table or rows (never drop old tables; `docs/code-factory.md`).
- Runner/steps: classify launch failures and shutdown kills; requeue those.
- Dispatcher: user pause flag beside the existing `paused` status (`dispatcher.ts`).
- Payload fields in `src/shared/protocol.ts`, the protocol fixture and `Protocol.kt`.
- Board: card status line, header switch + pause bar, drawer failure line, stepper,
  Runs failed row.

## Verification

- Unit tests: park history written on park and closed on release; launch-failure
  classification; shutdown kill requeues; pause stops dispatch and reports safe once idle.
- DOM tests: each card status form; failure line + Retry and no Decision tab for a
  failure park; Runs failed row.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Stuck-by-file (`project/factory-stuck-and-hold.md`); header layout trims
(`project/factory-board-trims.md`).
