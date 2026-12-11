# Factory escalation brief

## Goal

An escalated review should open on a one-screen brief, not a 30k-line diff. The
11 Dec 2026 review: 11 escalated parks totalled 187.3 h, every landed unit escalated, and
the user asked an agent to summarise 30k-line units twice ("hard to digest in the UI").

Sources (read both before starting):
- Mockup: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-mockups.html`,
  section `p-digest` (tab "Escalated review").
- Review: `~/.claude-remote/mockups/factory-review-2026-12-11/factory-review-2026-12-11.md`,
  B6, §5 item 4.

## Design decisions (user-approved)

- **No new agent run.** Everything comes from data the factory already has: the review
  run's verdict and findings, the escalation reasons (`escalationReasons()` in
  `factory-board.ts`), and `git diff --numstat` of the unit's branch.
- The Decision tab of an escalated unit leads with:
  1. a `.why` line: the escalation rule and how long it waited, e.g.
     "Diff over 600 lines | waiting 8h 12m";
  2. **Reviewer**: the verdict first ("Approve"), then only the open findings;
  3. **Changed**: changes grouped by area (top-level folder / module) with line counts;
     the raw diff is one tab or button away;
  4. one primary action (Approve), "Send back…" secondary, and "Ask an agent", which
     opens a session that already has the brief (prompt file under
     `<dataDir>/prompts/…`, never the worktree).
- Keep what the Decision tab already has (findings with File follow-up, File all
  non-critical, worker summary) below the brief. Short headings, no explanatory
  paragraphs.
- **No keyboard shortcuts** (the mockup's Y/S/D keys are excluded by the user).

## Planned changes

- Server: a per-unit "changes by area" from numstat on the board payload or a drawer
  route (`src/shared/protocol.ts`, fixture, `Protocol.kt` if it is a `/ws` field).
- Board: brief block in the Decision tab; Ask an agent action (reuse the session start
  path used by Take/Hand to a session; check `docs/session-orchestration.md`).

## Verification

- Unit test: grouping numstat by area.
- DOM test: an escalated unit's Decision tab shows why, verdict, open findings only,
  areas, one primary button.
- Visual check on an isolated boot (`project/QA.md`, Flow 3), never port 4220.
- `npm test`, `npm run lint`, `npm run build` green.
