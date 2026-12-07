# Factory track lanes

## Goal

A track sent to the factory runs as one agent working its features in order
(`project/code-factory.md`, "The unit of work"). When some of its features have nothing to do
with each other, they could run at the same time. Today they can't: the dispatcher claims every
open item of a track under one owner.

Split such a track into **lanes**, one agent each, that run in parallel and merge back into the
track's branch. Keep the factory as autonomous as it is today: the split happens on send, with
no approval step, and a chain of dependent features is never split. Also make every dispatch
limit a global setting rather than a constant.

Mock-up (approved direction): https://claude.ai/artifact/RUvG7cSfyHrfai5vFdPmf7, four views:
split on send, lanes running, Settings → Seats, ▶ and the CLI. It draws the lanes on the
six-column board with the overlay drawer, the layout the board is going back to.

## Design decisions

**A lane is an ordered group of a track's features, worked by one agent in its own worktree.**
Unit ids become one of: a loose item's feature id, `track:<name>`, or `lane:<track>:<n>`.
`factory_items.lane` holds the lane number; null means the track runs whole, as today.
`claimUnit()` claims the siblings that share the lead's lane, not those that share its track.

**Lanes split only groups with no link, and do so whenever there are two or more groups.**
Two open features of a track are *linked* when they share a spec file, one's spec names the
other (by id, by title, or with "after"), or both specs name the same file. Linked features go
in one lane, in plan order. Each group with no link to any other becomes its own lane. A single
group means one agent and no split. Links to features that are already done don't count, since
a dependency on finished work blocks nothing. Reading specs is plain text matching, with no
model call, so sending stays instant and free.

Worked examples from this repo's plan:
- *Claude accounts* (`f-iz7kym`, `f-fhrnu3`): separate specs, no shared file, and the rename's
  "after the accounts features" names only done work. Two lanes.
- *Self-improving agent runs*: all five features share `project/run-scoring.md` and each phase
  uses the one before. One group, one agent.

**No approval step.** ▶ splits and queues in one step. Lanes are units like any other: the
dispatcher claims them as seats free up, and Ready means only "waiting for a seat or a
blocker". Ways to keep a track whole: ▾ → *Send as one agent* for one send, Settings →
*Split into lanes: Never*, or `--one-agent` from a session.

**A planning session may declare lanes itself.** `cr factory send --lane f-a,f-b --lane f-c
--after f-c=f-a` sets the lanes and cross-lane `blocks` edges, and the automatic split doesn't
run. `--one-agent` keeps the track whole. Without either, the same automatic split as ▶ applies.

**A lane works its features strictly in its order** (added for f-gxnpus, 2026-12-07). The order
is stored as `blocks` edges, a lane is claimed whole or not at all, and send cuts a lane where a
feature after its first waits on another lane, refusing lanes that wait on each other in a loop.
An edge between lanes clears once its blocker has merged into the track. Details in
`docs/code-factory.md`, "Track lanes".

**Splitting by hand is optional and limited to Ready.** While none of a track's units has
started, the drawer can move a feature between lanes or hold it out of the send. It warns when
features that would run at the same time share a file (expect the resolver) or when one lane
uses another's work (it only waits). A held feature stays unticked in `PROJECT.md`.

**The track worktree only receives merges while lanes run.** Every lane, the first included,
gets its own worktree branched from the track branch (as a loose item of a branched track does
today in `prepareWorktree`). Lanes merge back through the merge queue's `item` kind, which
already merges into the track branch in the track worktree and re-verifies. No agent writes in
the track worktree meanwhile, so the queue never holds on another agent's edits. A session open
in the track worktree blocks lane merges, as a session holding a track blocks its siblings
today.

**Features are ticked at the merge into the track**, never inside a lane worktree: the lane's
copy of `PROJECT.md` is a branch the queue merges, and a tick there would conflict between
lanes.

**One review per lane, then one for the whole track.** Each lane is reviewed when it merges, as
a unit is today. Once every lane is in, a track review reads the combined diff, since each lane
was reviewed without seeing the others. It follows the review mode in Settings, so with the
reviewer agent it reaches you only on an escalation. Then the track goes to Land as usual.

**A lane runs on the strongest model any of its features asked for** (`--model`, or shaping's
tier for a loose item).

**Every dispatch limit is a global setting.** All of `FactoryLimits`: seats in total, seats one
project may use, pause while this many units wait for you, the 5-hour and weekly plan-usage
caps, and the runaway token guard. There are no per-project values. The constants in
`limits.ts` stay as defaults. Lowering a limit never stops a running unit. Seats one project
may use also caps how many lanes of one track run at once. (Since replaced by one global
Seats setting held only while an agent runs: project/factory-seats.md.)

## Planned changes

1. **Limits in Settings.** `review-settings.ts` reads and writes `FactoryLimits` in config
   (range-checked, same checks as the session limits). The dispatcher reads them on each pass,
   not once at construction, so a change applies without a restart. `factory-setting.ts`
   turns the read-only list into inputs, and adds *Split into lanes* (Automatically / Never)
   and *Review the whole track after its lanes merge* (Reviewer agent / Me / Skip).
2. **Lanes in the store and dispatcher.** Migration adding `factory_items.lane`.
   `unitIdFor()` and `unitKey()` learn `lane:`. `claimUnit()` groups by lane. Run state,
   summaries and `agent_runs` tags are per lane unit. `trackFactoryWork()` counts lanes, so
   Land and Update still refuse while any lane runs.
3. **Lane worktrees and merges.** `prepareWorktree` creates `factory/lane-<n>-<track>` from the
   track branch. A finished lane enters the merge queue as an `item` entry targeting the track
   branch. Ticks move to that merge. The track worktree is merge-only while lanes exist, and a
   session there holds lane merges.
4. **The split on send.** `send.ts` computes the groups (`lanes.ts`: link detection over the
   open features' spec text and named files), writes `lane` and cross-lane `blocks` edges, and
   honours the Settings switch, `--lane`/`--after`/`--one-agent`, and ▾ *Send as one agent*.
   CLI flags in `scripts/cr-session.mjs` and the claude-remote-sessions skill.
5. **Track review.** After the last lane merges, a review step on the track unit over
   `git diff <base>...track-branch`, then Land through the queue as today.
6. **Lanes on the board.** Lane cards ("Lane n/m", "split automatically") and one-agent track
   cards ("one agent: features linked") with the reason in the drawer. Split by hand in the
   drawer while in Ready, with its warnings.
7. **Protocol.** Lane fields on board units in `src/shared/protocol.ts`, the fixture
   (`tests/fixtures/protocol/messages.json`) and the Android app's `Protocol.kt`.

## Verification

- Unit: link detection (shared spec, named id/title, "after", shared file, done features
  ignored); grouping into lanes (the two worked examples above as fixtures); claim by lane;
  lane unit ids round-trip; limits range checks and dispatcher re-reading them.
- Integration on an isolated boot (`project/QA.md`, Flow 3), never port 4220: send a track with
  two unlinked features and see two lanes start at once, merge into the track branch, the
  features tick there, then the track review and Land. Send a linked track and see one agent.
  Lower seats one project may use to 1 and see the second lane wait in Ready, while a running
  unit keeps going. Open a session in the track worktree and see a lane merge hold.
- `npm test`, `npm run lint`, `npm run android:test` (protocol fixture).

## Out of scope

- Splitting a single feature across agents.
- Splitting loose Inbox items: each is already its own unit.
- Per-project or per-track limits.
- A model-based proposer. Revisit only if text matching misses real links.
