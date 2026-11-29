# Factory board: back to columns

## Goal

Undo the Factory page redesign (`project/factory-page-redesign.md`, track merge `ce0eff0`) and go
back to the board it replaced: six columns (Intake, Ready, Running, Review, Merging, Done
today), cards, and a drawer over the board. That layout is simpler and is the one the lanes
work (`project/factory-track-lanes.md`) is drawn on. Then fix the one thing that was poor about
it on a phone: header and drawer buttons sized for a desktop.

Phone mock (old board replayed from its own CSS, plus the proposed tuning):
https://claude.ai/artifact/MsM2t9a87qxF8c4at71F67

## Design decisions

**Revert, don't rebuild.** Nothing from the redesign is kept: not the Needs you strip, the
stage picker, the docked pane, Undo on decisions, the Flow view, the phone tabs, nor Start now.
`git revert -m 1 ce0eff0` restores the old code exactly, which a hand rebuild would only
approximate.

**What goes with it:**
- `033c1d5` (opening the board on a unit selects its stage): reverted. It fixes the stage
  picker, which no longer exists. Opening the board on a unit must still open its drawer, as
  it did before the redesign.
- Start now: `POST /api/factory/items/:featureId/start` in `board-routes.ts` and
  `Dispatcher.startNow()` go, with their tests.
- `factory-decisions.ts`, `factory-board-{needs,pipeline,side,pane,flow,phone}.ts`,
  `tests/factory-decisions.test.ts` and `tests/helpers/fake-clock.ts` go. Nothing else
  uses them.
- The `Factory page redesign` track and its spec stay in `PROJECT.md` as history: its
  features were done and are now reverted, which the revert commit records.

**What survives:** image attachments in Add work (`4e252ba`, after the redesign). Its server
side is untouched by the revert. Its client part (`factory-add-attachments.ts` and the Add
work wiring in `factory-board.ts`) is re-applied to the old Add work modal, with its DOM tests.

**Phone tuning, only at ≤640px; desktop unchanged.** The old header kept desktop
`.btn-secondary`/`.btn-primary` (12px × 24px padding, 14px text), so three buttons crowded out
the title. Under the existing `@media (max-width: 640px)` block:
- the header wraps, with 12px × 14px padding;
- header and drawer buttons are 36px tall, with 6px × 12px padding, 13px text and an 8px radius;
- Refresh becomes a ↻ icon button (with `aria-label="Refresh"`);
- the status chips (seats, tokens today) move to their own line under the title and buttons.

The columns keep scrolling sideways and the drawer keeps filling the screen. Those were
not the complaint.

## Planned changes

1. On a track branch: `git revert -m 1 ce0eff0` and `git revert 033c1d5`, resolving conflicts
   with `4e252ba` in `factory-board.ts`, `styles.css` and `tests/factory-board-dom.test.ts`.
2. Re-apply `4e252ba`'s Add work client changes to the old modal.
3. `styles.css`: the phone rules above. `index.html`/`factory-board.ts`: the Refresh button
   gets the icon form on phones (a class toggled by CSS, not a second button).

## Verification

- `npm test`, `npm run lint`, `npm run build`.
- Isolated boot (`project/QA.md`, Flow 3), never port 4220: board shows six columns. Opening
  the board on a unit from the Factory overlay opens its drawer. Approve, Answer, Build it,
  Send back and triage act at once (no Undo toast). Add work attaches an image and the filed
  feature lists it.
- DevTools 390×844: header fits on one row of buttons with the title readable and the chips
  below; drawer buttons 36px tall. At 1280px wide the header looks as before.

## Out of scope

- Any new phone layout beyond the button tuning.
- The Android app's `FactoryScreen.kt` (the redesign never touched it).
- The Factory overlay over the terminal (`factory-overlay.ts`).
