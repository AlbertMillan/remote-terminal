# The code factory, from a session

Part of the `claude-remote-sessions` skill: read when the user asks you to send work to
the factory, file work for it, see its state, or act on a unit it stopped. `SKILL.md`
holds the rules that apply without this file.

The factory runs planned work with little supervision: one agent per lane of a track
(or per loose item), a reviewer agent, then the merge queue. Use it only when the
user asks to send work to the factory, to file work for it, or to act on work it holds.

**Send a planned track** (the track's spec is the input; nothing re-plans it):

```bash
node "$CLAUDE_REMOTE_CLI" factory send --track "Split view"
node "$CLAUDE_REMOTE_CLI" factory send --track "Split view" --review feature --model f-ab12cd=opus
node "$CLAUDE_REMOTE_CLI" factory send --track "Split view" --lane f-ab12cd,f-cd34ef --lane f-ef56gh --after f-ef56gh=f-ab12cd
node "$CLAUDE_REMOTE_CLI" factory send --track "Split view" --one-agent
```

- No `--track`: the track whose worktree this session is in.
- `--review track|feature` overrides Settings → Factory's review granularity
  for this track; `--model <feature-id>=haiku|sonnet|opus` (repeatable) picks a
  feature's model. Leave both out to use the Settings defaults, like ▶ does.
- The server creates the track's branch if it has none, and commits the
  worktree's planning files. Uncommitted code in the worktree is refused (409):
  commit it first. A track already in the factory is refused too.
- **Lanes.** By default the server splits the track into lanes, one agent each
  in its own worktree, running in parallel, whenever two or more groups of its
  open features have no link (shared spec, one spec naming the other or "after"
  it, or both specs naming the same file; a feature with no spec stays with the
  rest). You planned the track, so you know its links best: declare the lanes
  with one `--lane <id>,<id>…` per lane (every open feature in exactly one; each
  lane works its features in that order) and `--after <waiting>=<waited-on>`
  for a lane that needs another's feature merged first; then nothing is split
  automatically. A lane starts only once none of its features waits on another
  lane, so where a feature after a lane's first has an `--after`, the server cuts
  the lane there into a new one (`plan.lanes` shows the lanes after the cut).
  Lanes that wait on each other in a loop are refused (400, naming them): move a
  feature or drop an `--after`. A single `--lane` must follow PROJECT.md's order
  (else 400: reorder the plan's lines). `--one-agent` keeps the track whole. Features that share files
  in different lanes still merge, through the resolver; split only work that is
  really independent. If you take over a lane, never tick its features in
  `PROJECT.md`: the merge into the track ticks them, and a lane's own edits to
  the plan are dropped before it merges.
- Prints `{queued, plan}`: what was queued, the branch, the review granularity
  in force, each feature's model and lane, and `plan.lanes`/`plan.split` (why it
  split or stayed whole).

**File loose work** (free-form text on stdin; sentences or bullets, several
asks mixed):

```bash
node "$CLAUDE_REMOTE_CLI" factory add <<'EOF'
Add a dark-mode toggle to Settings
- remember the choice per device
- mockup first
Also: the session list should sort by last activity
EOF
```

- Intake splits it into features (bullets under an ask are its requirements)
  and files them in the `Inbox` track of `PROJECT.md` with real ids; each is
  shaped (a short spec) before it runs. `--track "<name>"` files into another
  track instead.
- **Mockup first**: `--mockup` (or saying so in the text) makes every feature
  filed stop after shaping on a clickable mockup; it is built only once the
  user approves it on the board (they can comment to have it revised).
- **Size**: intake marks a clearly small, low-risk change `small`, which skips
  shaping, self-review and the summary (review still runs). `--small` or
  `--full` overrides its guess for every feature filed; not both. A mockup-first
  item is never small, and Settings → Factory can turn small items off. Work found
  with `--from` takes the same two flags.
- **Hold**: `--hold` files the work without starting it. It waits in triage, marked
  held, until the user releases it on the board (or asks you to: `factory accept`).
- Text with no work in it is refused (422) and nothing is written.
- **Work you discovered** while on a factory item, outside its scope: file it
  with `--from <feature-id>` (repeatable). It goes into triage and runs only
  once the user accepts it. Never fix it yourself in the item's branch.

**File a review's follow-ups** (findings you won't fix in this change, such
as the nice-to-haves of an approved review): filed as you write them, with
no intake model, into triage, where the user accepts, backlogs or dismisses
each one.

```bash
node "$CLAUDE_REMOTE_CLI" factory followup --from f-ab12cd --severity nice --file src/app.ts --line 42 --title "Name the retry limit" <<'EOF'
The 3 in retryFetch() is the same limit as MAX_RETRIES in config.ts.
EOF
```

- `--from` names the features you reviewed (repeatable, or comma-separated);
  each must be in this project (404 otherwise). `--unit <unit-id>` and
  `--stage <step>` record which factory unit and step you reviewed.
- `--severity critical|important|nice`, `--file` (repo-relative) with an
  optional `--line`, `--priority 1|2|3`; the detail goes on stdin (optional).
- `--small` or `--full` sets its size (as for `add`). With neither, the server guesses
  small or normal from its title, detail and file.
- Several at once: `--json` with a list on stdin,
  `[{"title": "…", "detail": "…", "severity": "nice", "file": "a.ts", "line": 3, "size": "small"}]`
  (`size`: optional, `small`, `normal` or `auto`).
  At most 5 per call; a bad entry refuses the whole call (400, naming it).
- The reply lists each entry's `featureId`. `filed: false` means the Inbox
  already had that title (`duplicateOf` names it); nothing was written for it.

**See its state:**

```bash
node "$CLAUDE_REMOTE_CLI" factory status
node "$CLAUDE_REMOTE_CLI" factory status f-ab12cd       # or a track name: one unit in detail
```

Prints the open items (step, what each waits for), parked units with their
reason or shaping question, `kind` (why it stopped: `stuck`, `loop-cap`,
`review-escalated`, `report-gate`, `timeout`, …), `file` for a stuck one,
`since` and `actions` (the commands that would be accepted now), and pending
merges. With a target it shows that unit's checks per round with their
findings, the build-report criteria still open, cost so far (`costUsd: null`
with a `note` when it can't be priced) and its past parks (how each ended, by whom,
with their note). Reading it is open to every session, started ones too. The user answers
questions and settles triage on the board (or asks you to: see below); don't answer a
shaping question for them.

**Act on a unit it stopped**, only when the user asks (the board's buttons, from here):

```bash
node "$CLAUDE_REMOTE_CLI" factory release f-ab12cd --note "Keep the retry count at 3."   # note optional
node "$CLAUDE_REMOTE_CLI" factory approve f-ab12cd
node "$CLAUDE_REMOTE_CLI" factory changes f-ab12cd --note "Name the flag --dry-run."
node "$CLAUDE_REMOTE_CLI" factory retry f-ab12cd
node "$CLAUDE_REMOTE_CLI" factory answer f-ab12cd "b, and keep a as the default"
```

- `<id>` is a feature id or a track name, as for `cancel`.
- Run `factory status` first: a parked unit's `actions` are the commands it takes now.
  Any other is refused (409) with the ones that fit, e.g. "f-ab12cd waits on a mockup:
  approve it, or send changes". Nothing changes on a refusal.
- `release`: another round for a `stuck`, `loop-cap` or `runaway` stop (and the rest that
  only wait for a go), or merge anyway past a `report-gate`. A `--note` is for the builder:
  the next run that works on the code (a build or fix step, shaping, the mockup) reads it
  once, first in its prompt. A review or other check never does; if none of those runs
  follows (the review approves, a release to merge), it is only recorded in the park history.
- `approve`: a waiting review passes, or a mockup is approved and built.
- `changes`: a review goes back to its fix with your note beside the reviewer's findings,
  or a mockup is revised with it as the comment. The note is required.
- `retry`: a failed step (`failed-launch`, `timeout`, `killed`, `step-failed`) runs
  again, or a merge the queue parked goes back in it.
- A merge the queue parked because the project's checks failed (`verify-failed` at
  `merge`) also lists `release` and `changes`: either one, with a `--note`, sends it back
  to the builder (the board's "Send back to the builder"). The parked entry is discarded;
  the builder gets a fix turn with your note and the failing output, then checks and
  review run again and it re-enters the merge queue. Without a note it is refused: retry
  it, or send it back with a note. `approve` is refused there.
- `answer`: a shaping question. The answer is the user's, never yours: ask them.
- A unit a terminal session holds is refused all of these (409): it must `return` it.
- Who did it and the note are kept in the unit's park history (`factory status <id>`).
- A 404 saying the server needs a Build & restart: the server predates these commands.

**Take factory work into a terminal**, only when the user asks:

```bash
node "$CLAUDE_REMOTE_CLI" factory take f-ab12cd        # or a track name; none: this worktree's track
node "$CLAUDE_REMOTE_CLI" factory return               # give back what you (or one you started) hold
node "$CLAUDE_REMOTE_CLI" factory done                 # finished: summary, reviewer, merge queue
```

- `take` stops the factory's agent on that unit and opens a **new** session in
  its worktree that continues its conversation; the factory skips the unit while
  a session holds it. Sessions you started cannot `take`.
- A session you `start --track` on a track with factory work claims that work
  itself (the result's `factory.claimed`).
- `done` never merges: the factory checks, summarizes and reviews the work, then
  the merge queue lands it. `return` hands it back unfinished; the factory
  resumes from the last commit.

**Cancel factory work**, only when the user asks:

```bash
node "$CLAUDE_REMOTE_CLI" factory cancel f-ab12cd       # or a track name
```

It stops the unit's agent, closes its items (their PROJECT.md lines stay
unticked) and removes a loose item's worktree and branch; a track keeps its
worktree. Refused (409) while a terminal session holds the unit: `return` it
first. Refused once its merge is running.

**Discard a parked merge-queue entry** (an `mq-…` id from `factory status`), only when
the user asks:

```bash
node "$CLAUDE_REMOTE_CLI" factory drop-merge mq-0123abcd-… --reason "<why>"
```

The reason is required. The entry keeps its row, marked `discarded` with who, why and when,
and leaves the board and `factory status`; its branch and worktree stay. Refused (409) unless
the entry is `parked`, and while a live unit still depends on it (`cancel` that unit instead).
A started session cannot.

**Settle triage**, only when the user asks:

```bash
node "$CLAUDE_REMOTE_CLI" factory resolve f-ab12cd f-cd34ef --note "fixed in 61d487e"
node "$CLAUDE_REMOTE_CLI" factory accept f-ab12cd       # or backlog / dismiss
node "$CLAUDE_REMOTE_CLI" factory accept f-ab12cd --small   # or --full: the size it runs at
node "$CLAUDE_REMOTE_CLI" factory merge f-ab12cd --others f-cd34ef,f-ef56ab
```

- `resolve` is for work **already fixed outside the factory** (your own
  commit, earlier work): each item becomes done and its PROJECT.md line is kept
  and ticked. `--note` is required (one line: the commit, or the feature that
  fixed it). Several ids go in one call: one id that is not in triage refuses
  the whole call, nothing changed.
- `accept` sends it into the factory, at the size it was filed with unless `--small` or
  `--full` says otherwise (only `accept` takes them); `accept --sweep` makes it fix every
  place in the codebase with the same problem (never small); `backlog` keeps it for later, its line
  pending; `dismiss` **deletes** its PROJECT.md line (use `resolve` for done work,
  or the tick is lost); `merge` keeps the survivor and dismisses its duplicates
  (`--others` omitted: its whole duplicate group).
- `factory reopen f-ab12cd` puts a **cancelled** item back in triage under the same
  id, its earlier runs and findings kept; `accept` then starts it from the beginning
  in a new worktree. Refused (409) for a track's feature (send the track again), a
  backlogged item, or one whose PROJECT.md line is ticked or gone.
- The others are refused (409) for an item not waiting in triage. Sessions you started are
  refused all of these (403).

**The factory manager's spend** (any session may read it, e.g. "what did the manager spend
last week?"): one row per day, runs, tokens and estimated cost; default the last 7 days.

```bash
node "$CLAUDE_REMOTE_CLI" factory spend
node "$CLAUDE_REMOTE_CLI" factory spend --from 2026-12-01 --to 2026-12-07
```

**The factory manager only** (a session pinned as "Manager"; its playbook is in its own
`CLAUDE.md`, not here). Another session gets 403 for these, except `--reason` (kept in the
log) and `--project` naming its own project:

- `--project <name|path>` on every factory command and on `start`: the project it acts on.
- `--reason "<why>"` on every action (400 without; any session may give one).
- `factory status --all`; `factory events [--handled <id>...]`;
  `factory escalate <id> "<question>" [--suggest "<answer>"]`: one question to the user.
- Refusals it acts on: 409 "escalate instead" (its interventions on that item are used up, or
  approving a mockup / answering a shaping question is the user's per Settings), 409 "the
  manager is paused" (do nothing to the factory until resumed).
