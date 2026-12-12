# Factory triage list

## Goal

25 triage items made the Triage column unreadable: one card appeared twice, four cards
shared one 4-id duplicate group, and f-nq6tvr listed itself as a duplicate
(11 Dec 2026 review, §4.1, §4.2, §5 item 10).

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  section `p-triage` (tab "Triage", a 3–4 step flow from the board) and the Triage column
  on `p-board`.
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §4.1, §4.2, §5 item 10.

## Design decisions (user-approved)

- **Column folds into counts by source**: "Review of Code factory 9", "Code factory
  lane 2 7", …, a "2 important / 23 nice" line, and "Open list →". No "25 items · 4
  groups" (the column header already counts), no "duplicate sets" chip.
- **Triage list view** grouped by source ("Review of …" headings), filter All /
  Important / ×N. Duplicates fold into one row with the ×N badge (ids on hover); an item
  never lists itself as its own duplicate.
- **Triage drawer**: step through items with ‹ › without closing it. No status chip
  ("your call" / "Needs triage"); the time has a date. The finding's body is shown. The
  ×2 block lists only the other item, with Merge as a secondary action. One primary
  button "Accept"; Backlog secondary; Dismiss alone in danger styling with an undo toast
  instead of an explanation line.
- Keep ×2/×4 wording; never "similar", "Possible duplicate" or other filler words.
- **No keyboard shortcuts** (J/K, A/B/D/C are excluded by the user).

## Planned changes

Client: `factory-board.ts` triage column and drawer, a list view. Server only if the
grouping needs data the payload lacks (`f-qccgol` duplicate groups already exist; fix
the self-listing there).

## Verification

- Unit test: duplicate groups never include the item itself.
- DOM tests: folded column counts, list grouping and filters, drawer ‹ ›, Dismiss undo.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.
