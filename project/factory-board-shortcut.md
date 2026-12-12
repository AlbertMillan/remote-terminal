# Factory board shortcut

## Goal

Get from a session to the factory board, and back to the same session, with one key or one
click. Today the only route is: expand the factory overlay → footer "Open board →", and there
is none at all when the overlay is turned off.

## Design decisions

- **Alt+F toggles.** In a session (or the welcome screen) it opens the board; on the board it
  goes back to what was there before: the same session, still attached, terminal focused and
  fitted, or the welcome screen. It is a view switch, never a re-attach: use the existing
  `FactoryBoardView.show()` / `hide()` and `giveMainAreaToBoard()` / `returnFromBoard()`.
- **Both key paths.** Outside the terminal it goes through `bindGlobalShortcuts`
  (`global-shortcuts.ts`); inside it xterm's textarea has the focus, so `terminal.ts`'s
  `attachCustomKeyEventHandler` needs its own case and callback, as Alt+N and Alt+K have. Both
  must `preventDefault()`, or Edge opens its own "…" menu on Alt+F.
- **Cost, accepted by the user:** the shell and Claude's prompt lose Alt+F ("forward a word").
- **Nothing happens while a modal is open**, so the board never opens behind a dialog.
- **On the board it also works from a text field** (the Add work box, a drawer's answer). What
  was typed must still be there when the board is opened again; if the current `hide()` drops a
  draft, keep it.
- **A "Factory" button in the terminal header**, first in `.terminal-controls`, with the number
  of units that need the user (`FactorySummary.counts.needsYou`, the count the overlay uses).
  No badge at 0. It updates from the live summary push and does not depend on the overlay being
  enabled. Tooltip: "Factory board (Alt+F)". On a narrow phone header it must not push the
  existing controls off screen or cause sideways scrolling: icon and badge only there.
- **Opens on this session's item.** When the session holds or works on a factory unit, the board
  opens with that unit's drawer open (`show(unitKey)`); otherwise it opens as it was left. Use
  what the client already knows (`factory-claims.ts`, the summary's units); no new server field.
- **Client only.** No server, protocol or DB change.

## Planned changes

- `src/client/index.html`, `styles.css`: the header button.
- `src/client/global-shortcuts.ts`, `terminal.ts`, `shortcuts.ts` (`SHORTCUT_GROUPS`): Alt+F.
- `src/client/session-manager.ts`: the toggle, the button, the badge. Keep it thin; put logic
  with its own rules in a small module.

## Verification

- DOM tests: Alt+F opens the board and returns to the same session (no second
  `session.attach` sent); the terminal's handler consumes Alt+F and calls back; nothing happens
  with a modal open; the badge follows the summary and hides at 0; a session holding a unit
  opens the board on that unit; a typed Add work draft survives the round trip; the shortcut is
  in `SHORTCUT_GROUPS`.
- `npm test`, `npm run build`, `npm run lint`.
- In a browser against an isolated boot (`project/QA.md`, Flow 3): the toggle from inside a
  focused terminal, and the header at 390 px wide.
- The user checks the real key in Edge: scripted key events don't reach the browser's own menu.

## Out of scope

- The factory overlay itself; its "Open board →" stays.
- The bug reporter's Alt+R (`project/bug-reporter.md`, a separate track).
