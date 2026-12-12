# Factory board trims: header, cards, drawer, Settings, phone

## Goal

Make the board quieter and the drawer the one place for actions, per the user-approved
mockups of 11 Dec 2026.

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  sections `p-board`, `p-runs` (drawer Overview), `p-settings`, `p-phone`. Each section
  ends with a numbered "Changes" list matching the yellow pins.
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  §4.1, §4.2, §4.4, §4.8.

## Design decisions (user-approved)

**Header**
- "3/15" chip (agents running / at most, title "Agents running / at most") replaces
  "Seats 0/15" and its circles (`renderSeats` area of `factory-board.ts`).
- The per-model token chip stays exactly as today ("Opus 5.5 · 178k"); its tooltip drops
  the UTC time (`renderTokensToday`): "Factory tokens today: 178k".
- "Since yesterday · N" reopens the summary panel.
- "+ Add work" is the primary button; Back becomes ✕; Settings and Backlog move into ⋯.
- A needs bar: "2 need you | 25 to triage" and a "Next" button that opens the next unit
  that needs the user. Decisions and triage are counted apart.

**Cards** (no interactive buttons on cards; all actions live in the drawer)
- Remove Open brief, findings, Retry step, Log, Hand to a session, etc. from cards.
- Top line shows the id only ("f-g7vzag", not "f-g7vzag · build"); track cards show
  "track", not "track:Clients" (the title already says it).
- Remove: model chip when it is the default model (show only when not the default),
  "review escalated" in the Review column, "✓ merged" in Done, the step-name text under
  the step bar (names go on segment hover), exit codes and reasons, long sub-lines.
- Keep the ⧉ copy button and the project name on every card.
- (Status-line content comes from `project/factory-park-history.md`; test counts from
  `project/factory-verify-retries.md`. Don't build those here.)

**Drawer · Overview**
- Single chip "$2.35 · 3 runs"; drop "Opus · 1 agent, own worktree" and any parked chip
  that repeats the failure line.
- Features as an aligned list: state dot, id with ⧉ inline (no wrapping), title.
- The Live block stays; add copy for path, branch and sha, open-a-terminal-here, and a
  filtered log link.

**Settings → Factory**
- Modal about 780 px wide, not 300; a dot marks tabs with unsaved changes.
- Plain names ("Agents at once"); help text behind ⓘ, not under every field. Drop
  helper texts like "Formerly seats", "≈ 3M".
- The line limit nested under its checkbox.
- No "Model per step" group (the user rejected per-step model tiers).

**Phone (≤640 px)**
- One column at a time with a switcher instead of the 1040 px sideways scroll;
  "Needs you" is a column of its own.
- The terminal key bar is hidden while the board is open.
- 44 px touch targets; Settings and Backlog in ⋯ so nothing drops out of view.
- Drawer full screen with ← back; the hamburger no longer overlaps it.
- Decision buttons stacked at full width.

**No keyboard shortcuts.** The mockup's footer key bar, Alt+… keys, J/K and letter keys
are excluded by the user. Don't add `SHORTCUT_GROUPS` entries.

## Planned changes

Client only where possible: `factory-board.ts`, `factory-*.ts`, `styles.css`, the
Settings modal. Other tracks edit the same files in parallel (park history, verify
counts, escalation brief): keep changes local, don't reformat or move unrelated code.

## Verification

- DOM tests (happy-dom): header chip/tooltip, cards without buttons, drawer features
  list and Live copy controls, Settings modal without Model per step, phone switcher.
- Visual check against the mockup on an isolated boot (`project/QA.md`, Flow 3), at
  1440 and 390 px; never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Triage list/drawer (`project/factory-triage-list.md`); Add work form
(`project/factory-stuck-and-hold.md`); keyboard shortcuts.
