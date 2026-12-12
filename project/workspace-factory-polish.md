# Project workspace: factory status and safer menus

## Goal

The project workspace hides open work under done tracks, shows the spend at 1.97:1
contrast, has no factory status per track, and puts Delete track and 171 bare × buttons
next to safe actions (11 Dec 2026 review, §4.6).

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  section `p-workspace` (tab "Workspace") and its "Changes" list.
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §4.6.

## Design decisions (user-approved)

- "Spent $1,218" labelled and readable (meet 4.5:1 contrast), with a link into the factory.
- Hide done tracks (a toggle, remembered per browser), so open work is at the top.
- Factory status per track and per feature (step, waiting, parked), linking to that unit's
  drawer on the factory board.
- "Send ▶" labelled; Delete track moves into a ⋯ menu below a separator.
- Per-feature ⋯ menus replace the bare × and the one-click status toggle.
- Short labels, no explanatory paragraphs. No keyboard shortcuts.

## Planned changes

`src/client/project-workspace.ts` and its CSS; read the factory state from the existing
board payload or `factory.summary` (`src/shared/protocol.ts`) rather than a new route if
possible. Every write still carries the content-hash `revision` (409 on stale).

## Verification

- DOM tests: done tracks hidden, ⋯ menus, factory status chip links to the unit.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.
