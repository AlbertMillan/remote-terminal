# Factory fresh sessions with handoffs

## Goal

Stop carrying a unit's whole conversation from step to step. Per the token analysis
(`~/.claude-remote/mockups/factory-board-v2/Factory Token Analysis.html`): features $72.94
and fix $20.37 of $119, both resuming one session whose context grows run by run
(21k → 282k on "Factory page redesign", 531–586k on a Rust fix); nine cold resumes $15.60.

## Design decisions

- Each track **feature** starts a fresh session with a handoff: the feature's spec, the
  track's other specs by path, `git diff --stat` since the track base, and a short
  `notes.md` the previous feature wrote (decisions, gotchas, what's left). The handoff
  file lives under `<dataDir>/prompts/<unit>/`, never in the worktree (commitAll would commit it).
- **fix** and **review-fix** run fresh with the findings (structured, from the check
  result) plus the current diff, not the features conversation.
- Any step that would still resume checks how long ago the session's last run ended;
  past `factory.coldResumeAfterMinutes` (Settings → Factory, default 55) it starts fresh
  with the handoff instead.
- **summary** runs fresh from the diff + spec, with model `factory.summaryModel`
  (default Sonnet).
- The `RunAbortedError` re-throw and "failed resume re-runs fresh" rules stay.
- Steps are in `factory/steps.ts` (where `AgentRequest.work` / resume is set) and
  `templates.ts`. Read `docs/code-factory.md` first.

## Planned changes

- `f-6a2n92` fresh features with handoff + notes file written at the end of each feature.
- `f-0eoa5c` fix / review-fix fresh from findings + diff.
- `f-eougcx` cold-resume threshold setting.
- `f-nmv2og` (P3) summary fresh on a configurable model.

## Verification

- Step tests: features run N>1 gets no `--resume` and a handoff containing spec, diff
  stat and previous notes; fix gets findings + diff; a resume after the threshold starts
  fresh; summary uses the setting's model.
- After landing, compare `startContext`/cost per run with the telemetry from
  `project/factory-run-telemetry.md` on the next real track.
- `npm test`, `npm run lint`, `npm run build` green.

## Out of scope

Context caps and structured briefs (factory-context-controls).
