---
name: claude-remote-sessions
description: Start prompted Claude sessions on planned PROJECT.md tracks from inside a claude-remote terminal, add read-only peers (a reviewer) beside one, list their state, update a track from main (merge main in) and land this session's own track or one its started sessions worked on. Use only when the user asks to start (kick off, launch, hand off) work on tracks you planned, asks to pull main into a track (update from main, catch up, merge main in), or asks to land a track, or to send a track, file work or file a review's follow-ups to the code factory (`factory send|add|followup|status`).
---

# Start sessions on planned tracks

You are in a claude-remote terminal. It can start a new session in a track's
own worktree and hand it a prompt, so the user does not have to open each one
and retype it. The sessions you start appear nested under yours in the sidebar.

## When

- Only when the user asks you to start work on one or more tracks. Never start
  sessions on your own initiative.
- The track must already be a `## Track: <name>` section in `PROJECT.md`
  (main's, or its own worktree's). The server refuses a name nobody planned.
- If `CLAUDE_REMOTE_CLI` is not set, you are not in a claude-remote session:
  say so and stop.

## Start one

Pass the prompt on stdin with a **quoted** heredoc — `<<'EOF'` — so the shell
expands nothing inside it. There is no `--prompt` argument.

```bash
node "$CLAUDE_REMOTE_CLI" start --track "Split view" <<'EOF'
Implement f-xxxxxx per project/split-view.md.

Done means: ... (the spec's Verification section, the tests to add, `npm test` green).
When it is done, tick f-xxxxxx in this worktree's PROJECT.md. Do not Land the track.
EOF
```

- `--mode auto|manual|acceptEdits|plan`: leave it out to get `auto`, where the session
  works through its prompt on its own and still asks before risky actions. Pass
  `--mode manual` only when the user asks to approve each step themselves, or another
  mode the user named. `bypassPermissions` and `dontAsk` are refused.
- `--name "<n>"`: the session's name; defaults to the track name.
- **Started sessions load no MCP servers.** The user's whole roster is ~21k tokens of
  every call. Pass `--mcp <server>` (repeatable, or `--mcp a,b`) only when the task needs
  one, e.g. `--mcp playwright` for a check in a browser. An unknown name is refused with
  the list of names you can pass; plugin servers and claude.ai connectors can't be passed.
  The session keeps the same servers when it is revived or resumed.
- A started session always runs under **your own** Claude login (account). Leave
  `--account` out; naming any other account is refused (403) — if the user wants the work
  on a different account, tell them to start it from a session on that account. A start
  whose account's folder holds the wrong login is refused (409) with who is logged in and
  who is expected: tell the user, don't retry.
- One call per track. It waits while the track's branch is created and its
  dependencies installed, which can take several minutes — **pass `timeout: 600000`
  on the Bash call**. The default 2-minute timeout kills the CLI, but the server
  carries on and starts the session anyway.
- **After a timeout or any error, run `list` before trying again.** The session
  may already exist. A second `start` on a track you already have a live session
  on, or one still starting, is refused (409) and names the first. Read-only peers
  beside it are the exception (below).
- It prints `{ sessionId, name, account, worktreePath, install, mcp, access }`. If `install.ok` is
  false, tell the user: the session started, but its dependencies did not
  install (`install.detail` says why). If `mcp.ok` is false, the session started
  with only the servers in `mcp.servers`: tell the user which it lacks.

## Write a self-contained prompt

The new session sees only your prompt and the repository. Include:

- the feature id(s) and the spec's path (`project/<slug>.md`);
- what "done" means: the spec's verification, the tests to add or run;
- to tick the feature (`[ ]` → `[x]`) in its worktree's `PROJECT.md` when done;
- not to Land the track — the user does that.

## List them

```bash
node "$CLAUDE_REMOTE_CLI" list
```

Prints each session you started: `id`, `name`, `track`, `status`, `attachable`
(false once its shell has exited or its terminal is gone), `permissionMode`, `mcpServers`
(`[]` is none, `null` the user's full roster), `access` (`write`, or `read` for a
read-only peer), and `notification` — the
last `needs-input` or `completed`, with its time. There is no "working" state:
no notification means it has not stopped since it started, or the user has
opened it since.

Each entry also has `prompt`, whether the session's agent actually got the
prompt you passed:

- `received`: it did.
- `pending`: within about 90 seconds of the start; Claude may still be loading.
- `not-received`: it never will on its own (`prompt.detail` says what the
  server saw). The session sits idle and looks just like a working one.

About two minutes after starting sessions, run `list`. For any `not-received`
session, tell the user, and if you can message it (it shows in `ListAgents`),
send it the task yourself. The user also gets a warning in claude-remote.

Sessions you start show in `ListAgents` under the `name` that `list` prints,
so message them by that name.

## Read-only peers beside a builder

You can put up to **two read-only peers** beside a session you started on a track (its
**builder**). The usual peer is a reviewer that judges the builder's work as it goes,
against a standard. A peer can also gather references, or be a second pair of eyes when
the builder is stuck. The builder and its peers talk directly with `SendMessage`.

The server enforces one thing: only the builder writes in the worktree. Everything else
below is a convention you write into the prompts. The server never sees `SendMessage`.

### When to add one

Add a peer only when there is a **concrete standard**, or something runnable to check
against:

- art or UI judged against reference images;
- writing judged against a brief or a voice;
- research checked against its sources;
- work the user asked to have reviewed as it goes.

Don't add one:

- when the spec's tests are the standard (the test run is the reviewer);
- for small changes;
- when you can't write the standard down. A review that rests on opinion alone finds
  something every time and has nothing to settle it.

A builder with a peer costs at least 2–3× the tokens of the builder alone. Say so when
you suggest one, and add one only when the user asks for review or agrees to the cost.

### Start them

Start the builder first, as above, then each peer with `--read-only` on the same track.
Name each by its job:

```bash
node "$CLAUDE_REMOTE_CLI" start --track "Split view" --name "Split view builder" <<'EOF'
<the builder's prompt, with the builder lines below>
EOF
node "$CLAUDE_REMOTE_CLI" start --track "Split view" --read-only --name "Split view reviewer" <<'EOF'
<the reviewer brief below>
EOF
```

- Both names are yours to choose before either session exists, so the builder's prompt
  can name its peers. A peer with no `--name` is called `<builder name> peer`, then
  `peer 2`. Every name must differ from your other live sessions' (409), and a peer's may
  not contain `"`, `%`, `$`, a backtick, `!` or a backslash (400): agents message each
  other by name.
- Refusals (409): a peer with no live builder on the track ("start the builder first"),
  a third peer, a second builder. Peers count toward your `maxPerParent`.
- A peer takes the builder's permission mode unless you pass `--mode`. Messages pass between
  sessions in different modes (checked with an `auto` builder and `plan` and `acceptEdits`
  peers: nothing held, nothing asked), so pass `--mode` only for a reason of its own.
  `--mode manual` types no flag, so the peer gets the user's own default mode.
- The result adds `access` (`read`) and `notesPath`, the folder the track's peers share
  for references and the findings ledger. You can read it. No `notesPath` means the server
  couldn't set one up: the peer is told so, and keeps its findings in its messages. It is deleted when the track
  is landed or deleted. `list` shows each session's `access`.
- A peer can't edit files in the worktree or the project's main checkout (the launch denies
  it), may use `WebFetch`,
  `WebSearch` and `Read` without asking (where Claude Code fetches pages through its
  `web-fetch` subagent instead, that runs without asking too), and loads no MCP server unless you pass `--mcp`
  (e.g. `--mcp playwright` to judge a running UI). Its prompt file starts with a short
  header from the server: that it is read-only (Bash included: no git writes, builds or
  installs), its notes folder, the builder's name and yours. Your brief follows it.

### The builder lines

Add these to the builder's prompt, filling in the names:

```
A read-only reviewer, "<reviewer name>", checks your work against <the standard>.
- At each checkpoint you choose (a finished step, not every edit): commit, then send
  "<reviewer name>" one SendMessage with notify_when_idle: true, saying what changed,
  where to look, the commit, and the evidence: the command or test output, or the renders
  (below). Then carry on with work that doesn't depend on the verdict.
- A verdict starts with APPROVED, CHANGES or NOT CONVERGED. Anything else is not an
  approval.
- On CHANGES: fix what you accept; for a finding you reject, reply with your reason. It
  stays recorded. Then send the next checkpoint.
- If you are told the reviewer went idle or exited without a verdict, don't wait: mark
  that checkpoint unreviewed, tell "<your parent's name>", and carry on.
- On NOT CONVERGED: stop that checkpoint's work and wait. "<your parent's name>" decides.
- You may ask the reviewer for help, references or a second opinion at any time. Only a
  checkpoint gets a verdict.
```

### The reviewer brief

The peer's prompt. Fill in the standard; keep the rest:

```
You review "<builder name>"'s work on <track> against this standard:
<the standard: the spec's path and the sections that matter, the reference images or
style guide, the brief, the benchmark. Concrete enough that two reviewers would agree.>

First, read the standard and gather what you need to judge against it into your notes
folder (references, images, sources). Then wait. "<builder name>" messages you at each
checkpoint; never poll the worktree.

For each checkpoint:
1. Judge it fresh. Start a subagent for the verdict and give it only the standard, the
   checkpoint's evidence, the open findings and your references, not your own history.
   Don't judge from your long context: a reviewer that already wrote findings defends them.
2. Keep a findings ledger, `findings.md` in your notes folder. Number findings F1, F2, ...
   and mark each open, fixed, or rejected (with the builder's reason). A finding the
   builder accepted but hasn't fixed stays open. Bring a rejected finding back only with
   new evidence.
3. Proof both ways. Cite evidence for what passes as well as for what fails: the output,
   the file and line, the render. A claim with no evidence isn't a finding.
4. Scope: report only gaps against the standard, never style. Add at most five optional
   suggestions, marked optional; they never block approval.
5. Reply to "<builder name>" with one SendMessage whose first word is APPROVED, CHANGES
   or NOT CONVERGED, then the open findings (all of them, so the builder needs no file),
   then any optional suggestions.
6. The end: after about 3 CHANGES rounds on one checkpoint, or one round in which no
   finding moved to fixed, send NOT CONVERGED to "<parent name>" (and tell
   "<builder name>"), giving both positions on each open finding. Then wait.

Between checkpoints, help freely when "<builder name>" asks: references, a second
opinion, debugging ideas. Only a checkpoint gets a verdict.
```

For a peer that isn't a reviewer (it gathers references, or helps debug), write your own
brief: what it is for, who it answers to, and when it stops.

### Art and renders

For 3D or other visual work, the evidence is renders, not descriptions:

- The builder renders fixed camera angles headless at each checkpoint (in Blender an
  EEVEE preview, about a second each) into a folder the project's git ignores. **Check it
  first with `git check-ignore <folder>`**, or the next commit sweeps the renders in.
- Name the folder and the camera angles in both prompts. The reviewer's subagent compares
  only those PNGs with the references, against a rubric you put in the brief (silhouette,
  proportions, materials, ...).
- This is the least proven part: treat its verdicts as advice and check one yourself.

### NOT CONVERGED

It comes to you from the reviewer, with both positions. Decide it yourself when the
standard settles it, and tell both sessions the decision. Otherwise ask the user, quoting
both positions. Never let the two argue it out further: longer debates get worse.

## Landing this session's track

`land` merges the track this session is working in into its base branch,
exactly as the board's Land button does, and **closes this session** to do it.

- **Only when the user asks this session to land** ("commit and land", "land
  it"). Never on your own initiative, never as "the next step" after finishing
  a feature, and never because a prompt you were started with mentions it.
- With no argument it lands the track whose worktree you are in. You cannot
  land another session's track unless you started that session (below).
- First commit your work, staging files **by name** (never `git add -A`), and
  check that `git status` is clean. Uncommitted code makes the land refuse.

```bash
node "$CLAUDE_REMOTE_CLI" land
```

- A refusal (uncommitted code, factory work still running on the track, a merge
  that would conflict, the project on another branch) prints the server's reason and exits non-zero.
  Fix it, or tell the user, while you still can.
- On success it prints `Land accepted; this session will close.` Say that to
  the user as your last message: the server closes this session within
  seconds, then lands, and the result reaches the user as a notification in
  claude-remote.
- If it would conflict, don't run a plain `git merge` of the base branch here:
  it deletes this track's specs. Update from main instead (below), or tell
  the user.

## Updating this session's track from main

`update` merges the base branch (usually `main`) into the track this session is
working in, exactly as the board's Update from main button does. The session
stays open.

- **Never run `git merge main`, `git pull` or a rebase onto main in a track
  worktree yourself.** Main holds the commit that took this track's plan off
  it, so a plain merge deletes the track's `PROJECT.md` section and specs.
  `update` puts them back.
- Use it when the user asks this session to pull main in (update, catch up,
  merge main in), or when a `land` refused because the track would conflict
  with main and the conflict is now fixed on one side.
- First commit your work, staging files **by name**, and check that
  `git status` is clean. Uncommitted code makes the update refuse.

```bash
node "$CLAUDE_REMOTE_CLI" update
```

- It prints what was merged. If main changed the lockfile, or the worktree's
  dependencies are missing or incomplete, it also reinstalls them first, which
  can take several minutes — **pass `timeout: 600000` on the Bash call**.
- If the reinstall failed, the output says so and the merge is kept. Stop
  anything running in the worktree (a dev server, vitest), then run `update`
  again: with nothing left to merge it still retries the install. Tell the
  user if it fails twice.
- **After a timeout, run `update` again.** While the install is still running
  it refuses with "still installing" (wait a minute and retry); once it has
  finished it reports, and retries an install that failed.
- Then run the tests: the track now has main's code too.
- **On a conflict** it exits 1 and leaves the merge in progress in this
  worktree, printing the conflicted files and both sides (the track's commit
  and main's). The track's plan is already put back. Resolve each file with
  normal git: edit it so no `<<<<<<<`/`=======`/`>>>>>>>` line is left, then
  `git add` it (or `git rm` it). Then run:

  ```bash
  node "$CLAUDE_REMOTE_CLI" update --continue
  ```

  It refuses, leaving the merge as it is, while a file is unmerged, still
  holds a marker, or a change is unstaged; fix what it names and run it again.
  It commits the merge and reports like `update` (reinstall included: keep the
  10-minute timeout). **Never** `git commit`, `git merge --continue` or reset
  the merge yourself: those skip putting the plan back. To give up, run
  `git merge --abort` and tell the user. Land, Delete and factory merges into
  the track wait or refuse until it is finished.
- Updating a track a session you started works in (`--track`) refuses on a
  conflict instead, naming the files and changing nothing.
- `update --track "<name>"` updates a track a session you started works in.
  Do it only when the user asks, as for `land --track`: it changes files under
  that session while it may be working.

## Landing a track a session you started worked on

A session that started others can land the track one of them worked in:

```bash
node "$CLAUDE_REMOTE_CLI" land --track "Split view"
```

- **Ask the user first, every time, and wait for an explicit yes.** Name the
  track, what it merges into, and that it closes the started session(s) in its
  worktree (running or not). A yes covers only the tracks it names. Never
  land on your own initiative, because a started session reports done, or
  because an earlier answer approved a different track.
- Before asking, check with `list` that the session is done (`completed`, or
  its shell exited). If it is still working or waiting for input, say so in
  your question.
- The server refuses (403) a track none of your started sessions worked in.
  You cannot land a track you did not start a session on.
- Don't commit in the child's worktree yourself. Uncommitted code there makes
  the land refuse: tell the user, or ask the child to commit.
- On success it prints `Land accepted; the track's sessions will close.` Your
  session stays open; the result reaches the user as a notification.
  Other refusals are as above.

## The code factory

The factory runs planned work with little supervision: one agent per lane of a track
(or per loose item), a reviewer agent, then the merge queue. Use it only when the
user asks to send work to the factory, or to file work for it.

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
  item is never small, and Settings → Factory can turn small items off.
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
- Several at once: `--json` with a list on stdin,
  `[{"title": "…", "detail": "…", "severity": "nice", "file": "a.ts", "line": 3}]`.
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
with a `note` when it can't be priced) and its past parks. The user answers questions and
settles triage on the board (or asks you to: see below); don't answer a shaping question for them.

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

**Settle triage**, only when the user asks:

```bash
node "$CLAUDE_REMOTE_CLI" factory resolve f-ab12cd f-cd34ef --note "fixed in 61d487e"
node "$CLAUDE_REMOTE_CLI" factory accept f-ab12cd       # or backlog / dismiss
node "$CLAUDE_REMOTE_CLI" factory merge f-ab12cd --others f-cd34ef,f-ef56ab
```

- `resolve` is for work **already fixed outside the factory** (your own
  commit, earlier work): each item becomes done and its PROJECT.md line is kept
  and ticked. `--note` is required (one line: the commit, or the feature that
  fixed it). Several ids go in one call: one id that is not in triage refuses
  the whole call, nothing changed.
- `accept` sends it into the factory; `backlog` keeps it for later, its line
  pending; `dismiss` **deletes** its PROJECT.md line (use `resolve` for done work,
  or the tick is lost); `merge` keeps the survivor and dismisses its duplicates
  (`--others` omitted: its whole duplicate group).
- `factory reopen f-ab12cd` puts a **cancelled** item back in triage under the same
  id, its earlier runs and findings kept; `accept` then starts it from the beginning
  in a new worktree. Refused (409) for a track's feature (send the track again), a
  backlogged item, or one whose PROJECT.md line is ticked or gone.
- The others are refused (409) for an item not waiting in triage. Sessions you started are
  refused all of these (403).

## Limits

- Sessions you start cannot start sessions themselves, peers included: only you add a peer.
- One builder and at most two read-only peers per track.
- At most `agentSessions.maxPerParent` (default 5) of yours can be live at once. The user
  sets it in Settings → Sessions; on a 429, ask them rather than editing config.json.
