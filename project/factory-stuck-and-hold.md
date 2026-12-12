# Factory: stuck by file, reopen cancelled, Add work Depth and Hold

## Goal

The 11 Dec 2026 review found `stuck` = 0 on all 48 checks while the loop cap parked
units 3 times (`merge_queue.rs` collected 18 findings over 7 checks); $24.09 (13.2%)
went to cancelled units and three items were re-filed under new ids because a cancelled
item can't be reopened; Add work defaulted to the wrong project and its Size options
were unclear.

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  sections `p-add` (tab "Add work"), `p-settings` (stuck-by-file rule), and the
  "Stuck by file" card state on `p-board`.
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §2.4, §2.5, B5, B7, §4.5, §5 items 7 and 8.

## Design decisions (user-approved)

- **Stuck by file.** When one file collects findings in three check rounds running,
  park the unit as stuck with the file named, instead of looping to the fix cap. Card:
  "⟳ stuck · merge_queue.rs". The rule is a setting in Settings → Factory (on/off,
  rounds), plain label, help behind ⓘ.
- **Reopen cancelled.** A cancelled item can go back to Triage with its history
  (same feature id, runs and findings kept).
- **Add work** (`renderAdd`, `ADD_SIZES` in `factory-board.ts`):
  - defaults to the current project; duplicate project names show their path;
  - focus starts in the text box; the placeholder reads as an example ("e.g. …");
    the intro paragraph is removed; Track stays optional (placeholder "Inbox");
  - "Size: Auto (intake decides) / Small / Full" becomes **"Depth: Auto · Quick ·
    Thorough"** (Quick = today's small path, Thorough = every step); what each does is
    in its tooltip. CLI flags `--small`/`--full` keep working;
  - "Mockup first" stays;
  - **Hold**: one checkbox labelled "Hold", explained on hover only; held items are
    filed but not dispatched until released from the board (drawer "Release").
- No keyboard shortcuts.

## Planned changes

- Server: per-file finding tally across checks (`factory_check` data from
  `project/factory-run-telemetry.md`), stuck park reason; reopen route; held flag on
  items, skipped by the dispatcher.
- Payload fields in `src/shared/protocol.ts`, the fixture and `Protocol.kt`.
- Board: Add work form, stuck status, Reopen and Release in the drawer.

## Verification

- Unit tests: stuck after three rounds on one file; reopen keeps id and history; held
  items never dispatch until released.
- DOM tests: Add work defaults, Depth options, Hold.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.
