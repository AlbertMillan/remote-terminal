# Factory board v2

## Goal

Rebuild the factory board to the user-approved design 13 ("Board5"). The mockup is
interactive HTML: `~/.claude-remote/mockups/factory-board-v2/Board5.dc.html` (open it in a
browser; boards 6–12 there are superseded where they differ). The palette is
claude-remote's own (Tokyo Night, `src/client/styles.css`).

## Design decisions (user-approved)

- Layout: free columns Triage, Ready, In progress, Review, Merging, Done with plain
  uppercase headers and counts. No column panels, no Needs-you strip. Details open in a
  floating right-hand drawer. Settings is a window opened from the header (existing modal).
- Header: seat meter, one dot per seat (filled = in use, hollow = free, dashed red =
  waiting), text "Seats used/total · N waiting"; tooltip lists who waits behind whom and the
  other limits; clicking opens Settings. Next to it today's tokens per model (Opus/Haiku/Sonnet).
- Cards: status dot (green working, blue hollow queued, grey verify, amber your call — no
  "Your call" prefix), short status ("Queued #1 · summary"), step segment bar, only the
  current step's model, copy-id icon bottom-right (no id text; item → feature id, track/lane
  → unit id plus feature ids). No cache/warmth anywhere (debug only).
- Triage cards: individual cards with context on the issue (source: "From review of X:
  Important, file:line"), amber ×N tag for a duplicate group plus who reported it.
  "Open backlog (N) →" link at the right of the Triage column header opens backlogged items
  with "Send to factory" and "Back to triage".
- Drawer · Overview: stepper (circles: ✓ done, N = run count, red ×N = sent back, green
  now, amber your call); feature ids, each copyable; "Fix rounds": every self-review and
  review newest first, verdict (red if it sent the unit back), finding count, what followed
  ("→ fix 12m · $7.92" / "you sent it back → review-fix"), expandable findings.
- Drawer · Runs: Start | Step (feature id for features runs) | Time (min) | Tokens | Cost |
  Context in → peak bar (red line at 300k). "55m waiting" rows between runs. No
  model/session-mode column (debug only).
- Drawer · Decision: findings by severity Critical / Important / Nice, "File follow-up" per
  finding and "File all non-critical" (→ triage via `/api/factory/followups`), worker report
  sections, assumptions, actions (approve, send back, request changes).
- Fix `renderMarkdown()` in `factory-board.ts` (inline `**`/backticks render literally today).
- Escalation shown as typed reasons, not the packed `parkReason` string.

## Depends on (land first)

- `project/factory-run-telemetry.md` — runs, costs, context, check results, step counts.
- `project/review-follow-ups.md` — sources, duplicate groups, backlog list, followups route.
- `project/factory-seats.md` — `seats`, `limits[]`, `runState`, `queuePos`.
Consume their payload fields from `src/shared/protocol.ts`; don't re-declare them.

## Planned changes

- `f-af4613` header: seat meter + tooltip, tokens per model, Settings window entry.
- `f-vl5hz6` columns and cards (status dot, status line, step bar, model, copy id).
- `f-5mqmzl` drawer: Overview (stepper, ids, fix rounds), Runs, Decision.
- `f-s021nd` triage column: source context, ×N duplicates, merge duplicates, backlog panel.
- Phone layout keeps working (≤640px rules from `project/factory-board-columns.md`).

## Verification

- DOM tests (happy-dom) for cards, header meter, drawer tabs, backlog panel.
- Visual check against Board5 on an isolated boot (`project/QA.md`, Flow 3) — never
  restart port 4220.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Server changes beyond wiring (they belong to the tracks above).
