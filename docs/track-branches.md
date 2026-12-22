# Track branches

A track can own a git branch and worktree while it is being implemented, so that
everything the track did can later be landed, or deleted, as one unit. The spec is
`project/track-branches-and-delete.md`; this doc records how it works and why.
Code: `src/server/projects/track-branches.ts`, the factory's merge queue
(`src/server/factory/merge-queue.ts`), the factory's track send (`factory/send.ts`), and
the board and new-session picker on the client.

## Why

Factory-built work (and, before it, job-built work) was always attributable: a unit lives
in its own worktree and branch until a `--no-ff` merge. Session-built work wasn't. A session edits whatever the project has
checked out, and nothing ties a commit or an uncommitted edit to a track. The Usage
visibility track (2026-09-19) had to be undone by rewinding a Claude Code checkpoint,
restoring PROJECT.md and removing a folder by hand.

The general version of this split, and the rules for new features that touch it, is in
`change-provenance.md`.

## The model

**A track's plan lives where its work lives.**

| Track state | Where its plan lives |
|---|---|
| Backlog (no branch) | Main's `PROJECT.md` and `project/` |
| In progress (unlanded branch) | Only the track branch: its section and its specs |
| Landed | Main again, put back by Land |

- **Backlog planning on main.** Writing down an idea mustn't create a worktree or
  leave anything to clean up, so a track with no branch is planned in the main
  checkout, hand edits included.
- **Implementation.** The track gets `track/<slug>-<id8>` and a worktree at
  `~/.claude-remote/worktrees/tracks/<row id>`. The branch is created the first time
  implementation starts:
  - **Open session** on the track heading;
  - picking the track in the **new-session dialog**. Its default is "No track", so
    planning and unrelated sessions see no change. The picker (`src/client/track-picker.ts`)
    only uses a list for the directory it was loaded for, and hides the old one as soon as
    the field changes: loading takes up to a second, and Create in that window once opened a
    session in the previous project's track;
  - **sending the track to the factory** (`factory/send.ts`, `cr factory send` or ▶ on
    the track). A loose factory item (Inbox) still branches from the current branch;
    an item of a branched track branches from the track's branch.

**Why the plan moves.** Until 2026-10 main's PROJECT.md was the only authoritative copy
and the worktree held only ticks, meeting at Land. That split caused two of four Land
failures and both lost ticks reviewed on 2026-10-01: a heading `ensureTrackBranch` wrote
on main and never committed made claude-remote block its own Land with a bare
"uncommitted changes", and features added on main after branching had no worktree copy
for the tick sync to read. The spec is `project/track-plan-in-branch.md`.

**Moving a section off main** (`moveSectionOffMain` in `src/server/projects/track-plan.ts`)
happens when `ensureTrackBranch` creates the branch — Open session, the picker, the
factory's send and Branch now all go through it. Two steps, in this order:

1. **Into the worktree.** Main's *working* copy of the section (so uncommitted lines come
   along) is written into the worktree's PROJECT.md, with the track's specs that are
   uncommitted on main, and committed on the track branch. A track with no heading yet
   gets its heading there, never on main.
2. **Off main.** One commit removes the section, and the specs that only this track's
   lines link to. It is built from HEAD's PROJECT.md through a temporary index
   (`GIT_INDEX_FILE`), so anything staged stays staged and out of it; the real index is
   then updated only for paths where it still matched HEAD. The working copy drops the
   section separately, keeping its other edits. Never pushed.

Worktree first: a failed step 2 leaves the plan in both places, which is handled
("Both copies"); main first would leave a window with the plan nowhere. A spec that
another section (on main, or in another track's worktree) links to stays on main.

A spec leaves main only once the worktree holds **main's** content: copied by this move,
or the same text already. When the track has revised its own copy and main's differs
(Move into branch, the migration), main's stays and is reported (`specsKept`). Removing
it would delete main's version, uncommitted edits or an untracked file with no history,
with nowhere to recover it from.

**Reading and writing.** `readProjectPlan()` (`project-plan.ts`) is main's doc with
each in-progress track's section taken from its worktree. The board, `trackOfFeature`
(the factory's send), attribution and Delete read through it. A branched track whose worktree has
no section shows empty with a warning, never main's stale copy.

- **Board writes** go to the file that holds the feature or track (`planFileFor`). The
  `revision` is per file: each branched track carries its own on the board, and the
  routes check it against the file they write. Moving a feature between files is
  refused. Worktree writes stay uncommitted; Land and the next factory merge into the track
  commit them (`commitWorktreePlanning`), since that worktree belongs to the track and
  never pushes.
- **Worktree writes take the project lock** (try-only, so a busy project answers 409
  with the holder's name). Land reads the worktree's section and then resets the file to
  its merge-base; a tick written in between would be overwritten without a trace. Main's
  file needs no lock, since Land leaves backlog edits alone. The client tells this 409
  from a stale revision by the response's `conflict` flag.
- **Ids** are generated against main plus every unlanded worktree (`allFeatureIds`).

**Specs.** The board's spec view reads the track worktree's copy when the track has one
and the file exists there (`readSpecForTrack`), and falls back to main's otherwise.

### Both copies

A session on main can still write `## Track: X` for an in-progress track, and a failed
move or the migration leaves one. The board shows the worktree's section with an "also
has lines on main · Move into branch" button (`POST /api/projects/track/move-into-branch`),
which re-runs the move for those lines, the worktree's line winning by id. Land merges
both copies anyway, so a line written on main is never lost.

**Migration.** At server start `migrateBranchedPlans()` moves the section of each track
branched before this model (`track_branches.plan_in_branch = 0`, migration
`016_track_plan_in_branch`). Main's lines win there, since main was authoritative then,
but the worktree's further-along ticks are kept. The row is then flagged, after any
attempt: a retry would let main win again over whatever was edited in the worktree since.
A failure is logged and leaves a "both copies" track.

Rows created by `ensureTrackBranch` are flagged from the start. A flagged track whose
section shows up on main again had it written there after branching; the worktree is
authoritative for it, so the migration leaves it to Move into branch and Land, which
merge with the worktree winning. Without the flag, every restart moved such a track with
main winning and reverted the worktree's own edits.

## Factory work inside a track

A factory item of a branched track starts from, and merges into, the track branch (its
recorded base). The merge queue (below) does the merging:

- **Where it merges.** A worktree can't check out a branch another worktree holds, so
  the merge runs where the base is checked out: the project for main, the track's
  worktree for a track.
- **Clean tree.** Uncommitted planning files (board ticks, a session's spec edits) do not
  hold it; uncommitted code does, with the worktree named.
- **No push.** Track branches are local. Merges into them are never pushed; only Land
  pushes.
- **The tick lands in the worktree.** For an item whose base is a track branch, the
  feature is ticked in the worktree's PROJECT.md and committed there.

**Every merge records its sha**: the queue's row (`factory_merges.merge_sha`) and
`track_branches.merge_sha` from Land. Old job merges recorded `jobs.merge_sha`, still
readable (`projects/job-history.ts`). The message `Merge job: <title>` is shared by any
two merges with the same title, so it can't identify the commit Delete track has to
revert; the trailers can (below).

## Storage

`track_branches` in `sessions.db` (migration `014_track_branches`) is keyed by project
path (`pathKey`) and track name. Tracks have no id in the PROJECT.md format.

- **Uniqueness.** It is a **partial** index: unique only among rows with no `landed_at`.
  A landed row is kept for its `merge_sha`, because deleting the track later has to
  revert it. Reopening the track after a land starts a new row. The spec's plain
  `UNIQUE` would have made reopening impossible.
- **Renames.** Renaming a track heading by hand orphans its row, and the board simply
  stops showing a branch for it. There is no rename action on the board yet, so none
  updates the row. Detecting and offering to delete orphaned rows belongs with Delete
  track (`f-nk734f`).

## Land

From the board's Land button, or from the track's own session (`cr-session land`,
`POST /api/agent/land`: `docs/session-orchestration.md`, "A session lands its own track").
Both run `landAndBuild()` (`track-land.ts`). A session's request runs the checks below that
need no session (`landPreflight`), plus a conflict dry run (`behindMain`), before it
answers `202`; the Land itself, which closes that session, runs after the reply.

Land is refused (409) unless:

- the factory is not working on the track (`factory/track-work.ts`): no item of it is
  running under an agent's claim, and no factory merge of it (the track, or a loose item
  of it) is queued, holding or running. Landing under either merges half-done work and
  removes the worktree an agent is still writing in; the refusal names each unit and
  what it is doing. A unit a terminal session holds doesn't block (Land closes the
  worktree's sessions after every refusal), nor does a parked or closed one. The
  queue's own entry, the one whose Land or update is asking, is passed as `ownMerge`
  and never blocks itself;
- no dependency install is running in the worktree;
- the project is on the track's base branch;
- the worktree holds no uncommitted code. Uncommitted planning files there
  (PROJECT.md, `project/*.md` outside `project/reviews/`) are committed on the track
  branch first;
- main holds no uncommitted code: code edited on main may be this track's work.
  Uncommitted backlog planning, and a tracked session log (worktree sessions are
  logged into main's copy, `session-log-feature.md` §5a), are let through and left
  uncommitted and unpushed;
- nothing is staged on main, since `git merge` refuses then.

Every dirty refusal names the files (`statusEntries`, every untracked file listed).

**Then Land closes the sessions running in the worktree itself**, as Delete track does,
awaiting each one: on Windows an open shell holds the directory, and `git worktree
remove` would fail half-way. It used to refuse instead, which made landing "commit,
find and close the session, wait for its log run, Land" (spec:
`project/land-closes-sessions.md`).

- **After every refusal**, so a Land that is going to refuse never kills a session for
  nothing. The dirty-code check comes first, so a session with uncommitted code in the
  worktree is never closed. A merge conflict, which no check can foresee, still fails
  after the close.
- **Running sessions only** (`sessionManager.getRunningSessions()`). A shell that exited
  stays in the session list as `terminated` but holds nothing open; it once blocked
  Land with `[Process exited with code 1]` on screen. Land, Delete's `sessionsToClose`
  and the board's `openSessions` all read this one list (and `sessionsInWorktree`).
  `terminated` must stay put once set: `removeClient` used to turn it into `idle` when
  you switched away from the exited session, and `touchSession` (attach, keystrokes)
  into `active`, with a debounced write putting `active` back in the row. Either made a
  dead shell count as running again, and Land then waited 5 s for an exit that had
  already happened (found by the QA Flow 3 run, 2026-10-03).
- **`terminateSession` resolves once the shell has exited** (bounded at 5 s; measured
  about 0.1 s on Windows). `pty.kill()` only signals it. Only the shell: node-pty kills
  the console's other processes through a helper that failed with `AttachConsole failed`
  when run without a console (2026-10-03, from Git Bash), so a child such as `claude`
  can outlive it. `removeWorktree`'s busy-folder retry covers that case.
- **No wait for the session-log run.** Closing starts one, but it runs in the main
  checkout (`session-log-feature.md` §5a), so it holds nothing in the worktree. Its
  first git reads do touch the worktree, briefly, with `--no-optional-locks`: Land
  commits in the worktree within a second of the close (`resetDocToMergeBase`), and a
  `git status` refreshing the index would hold `index.lock` and fail that commit.
  `resetDocToMergeBase` now refuses (409, nothing merged) when a step fails instead
  of carrying on into a merge that conflicts on PROJECT.md.
- The board's Land confirm says "N open session(s) in its worktree will be closed",
  from the branched track's `openSessions` as of the last board load. The result's
  detail says how many were actually closed.
- **Once the worktree is gone, its session rows are deleted** (`removeWorktreeSessions`
  → `sessionManager.deleteSessionsIn`), every row whose cwd is inside it, running or
  not, with a `session.deleted` broadcast so they leave every sidebar. Closing alone
  left them there as `terminated`, pointing at a folder that no longer exists, so they
  could neither attach nor revive. Delete track does the same. Skipped when a link kept
  the worktree registered (`linksLeft`): the folder is still there and its sessions can
  revive. Not done at close time, because a merge conflict after the close leaves the
  worktree, and its sessions, in place. The Claude transcripts are untouched, so the
  conversations stay resumable from history.

It then puts the section back on main (`returnSectionToMain`): one commit through the
temporary index of HEAD's PROJECT.md plus the worktree's section — merged by id with any
section main also has, the worktree's line winning and nothing dropped, or appended
after main's last section — plus the specs it links to that HEAD lacks. The working copy
gets the same section and keeps the backlog edits. This runs **before** the merge: the
move took those specs off main, so a spec the track revised would otherwise be a
modify/delete conflict, and one it didn't would be deleted by the merge. Then the
branch's PROJECT.md is reset to its merge-base, `git merge --no-ff`
(`Merge track: <name>`) runs, `merge_sha` is recorded, it pushes when there is a remote,
and removes the worktree and the branch label.

After a successful land the route rebuilds the main checkout (`project-build.ts`):
`npm run build` when `package.json` declares a `build` script, nothing otherwise. It
runs **outside** the project lock, since a build touches no git state and holding the
lock for minutes would refuse every other track operation. A failed build does not undo
the land; its output tail is appended to the Land message. Nothing is restarted — for
claude-remote itself the new `dist/` takes effect on the next server restart.

A merge conflict aborts the merge and leaves both checkouts as they were. That includes
taking back the plan commit on main (`git reset` to before it, which is safe because
nothing was staged, and the working files written back), and the commit that reset the
branch's PROJECT.md: without that rollback the next Land would read the reset copy, so
the track's section would be lost for good. The fix for a conflict is Update from main
(below): if it names conflicting files, make them agree on either side, Update again, and
land. Never a plain `git merge` of the base in the worktree; that is the trap below.

A worktree folder that has gone missing is re-attached to its branch before Land, as
`ensureTrackBranch` does, rather than failing with a 500.

## Update from main

The spec is `project/track-update-from-main.md`. Code: `behindMain` and
`updateTrackFromMain` in `src/server/projects/track-branches.ts`, `updateAndInstall` in
`track-land.ts`, the route `POST /api/projects/track/update`, and `renderBehind` on the
board.

**The trap.** Branching commits, on **main**, the removal of the track's section and
specs (`Move "<track>" plan into its track branch`). That commit is on main, not on the
branch, so a plain `git merge main` in the worktree applies the deletion: the section
goes, every spec the branch never touched is deleted **with no conflict**, and one it
revised is a modify/delete conflict. `git merge-tree` reports such a merge as clean. Land
never hits this, because it merges the other way after copying the plan back
(`returnSectionToMain`).

**The warning.** A branched track's heading shows `N behind main` and, when the dry run
(`git merge-tree --write-tree --name-only <branch> <base>`, git 2.38+) has conflicts,
`would conflict: a.ts, b.ts`. Filled after the board is built (`addBehindMain`), cached
per track by (base sha, branch sha, plan doc). `addBehindMain` reads the registry entry,
not just the cwd: a project's `doc` override decides which files are its plan.

- **Commits touching only planning files aren't counted.** Branching itself puts one on
  main (the move), so every new track would read "1 behind", and the plan never needs an
  Update: Land copies it across.
- **Plan files aren't listed as conflicts**: the plan doc, and the track's specs (`specsOf`
  of the section at the branch's HEAD) that the base lacks. Update settles those itself.
  A spec the base still has is shared with another section, and a conflict on it is
  listed like any file's.
- **A failed dry run shows the count only** (`wouldConflict: null`), never a false
  "clean".

**Update from main**, in the worktree, under the project try lock (as Land):

1. Refuse on factory work running on the track (as Land, `ownMerge` excepted), a running
   install, a merge already in progress in the worktree (say `update --continue` or
   `git merge --abort`; never a second merge on top), or uncommitted code in the
   worktree; uncommitted planning is committed first (`commitWorktreePlanning`, which
   itself never commits during a merge).
2. Remember the track's section, and the specs it links to that the base lacks, as of
   HEAD.
3. `git merge --no-ff --no-commit <base>`.
4. Put the plan back: the plan doc becomes the **base's** file with this track's section
   replaced by HEAD's (the worktree's copy is authoritative only for that section, and a
   three-way merge of the file conflicts on nearly every Update). Each remembered spec is
   restored from HEAD: git deleted it, or conflicted on it, and the branch's copy is the
   only one. A spec main still has merges like any file. Taking HEAD's copy over a
   conflict there would revert main's edit when the track lands.
5. Anything else unmerged: `git merge --abort` and refuse naming the paths. The worktree
   is as it was. The message says to make the files agree on either side and Update
   again, never to merge by hand. If the abort itself fails, the refusal says the worktree
   is mid-merge instead of claiming nothing changed. **Except** a session updating its own
   track (`keepConflict`, below): the merge is left in progress and returned.
6. Commit `Merge <base> into track: <name>`. Never pushed; the tests are not run.
7. Report whether the merge changed a lockfile (`lockfileChanged`, a `git diff` of
   `LOCKFILES` between the pre-merge HEAD and the merge; `null` when git can't tell, and
   `detail` then says to install by hand if tests fail on a missing package).

Both callers, the board's button and a session's `cr-session update`, go through
`updateAndInstall` (`track-land.ts`): steps 1–7 under the lock, then a reinstall over the
worktree's `node_modules` (`installDependencies(…, { refresh: true })`) when the lockfile
changed, or when `needsInstall()` says the install is missing or incomplete, even with
nothing left to merge. So running Update again retries a failed or interrupted install.
- The install is **started** inside the lock, which sets `isInstalling` before the lock is
  free, so a Land or Delete that takes it next refuses. It is **awaited** outside the lock,
  like Land's build: holding the try lock for minutes would refuse every Land, Delete and
  merge meanwhile.
- A merge broadcasts `projects.changed` as soon as it is committed, not after the install,
  and open boards refetch. A board whose own track request is still out skips it, since
  that request reloads when it answers.
- A failed install keeps the merge. `detail` names the failure and says to stop whatever
  holds the worktree's files (a dev server, vitest: `EBUSY` on Windows), then Update again.

A session's Update (`POST /api/agent/update`) is described in
`docs/session-orchestration.md`.

**A conflict left for the session** (`updateTrackFromMain(…, { keepConflict: true })`,
set only by the agent route when the caller is in the track's worktree). Step 5 returns
the conflict instead of aborting: `UpdateResult.conflict` = `{ paths, ours: { branch,
sha: pre-merge HEAD }, theirs: { branch: base, sha: baseSha } }`, MERGE_HEAD left in the
worktree, and the plan **already put back** (step 4 runs first), so the session never
sees the trap's deletions or a conflict on the plan doc or the track's specs. No install,
no broadcast. The session resolves with ordinary git (edit, `git add`, `git rm`), then
`update --continue` → `continueTrackUpdate()`, under the lock for that call only:
- refuses (409, merge left as it is) with no merge in progress, a MERGE_HEAD that is not
  on the base, any unmerged path, a file changed on both sides whose working copy holds a
  conflict marker neither side's copy has (`hasConflictMarkers`), or an unstaged change;
- re-runs step 4 from HEAD and MERGE_HEAD (idempotent, so it holds whatever the session
  did to the plan), commits `Merge <base> into track: <name>`, and reports as step 7.
  Then `updateAndInstall` reinstalls and announces as for any Update. A failed commit
  never aborts: that would throw away the resolution.

The lock is never held across the session's resolution. The in-progress merge is what
blocks the rest instead: Land's preflight, Delete, Update itself and the merge queue's
`holdReason` (a factory merge into the track holds) each say "merge in progress", checked
**before** the uncommitted-code check, which would list the merge's files as code. The
board's button and the merge queue's resolver path (`prepareTrackUpdate`) keep
abort-and-refuse.

**Abort merge** (`abortTrackMerge()`, `POST /api/projects/track/abort-merge`). A session that
ends with the merge unfinished leaves Land, Delete, Update and factory merges into the track
refusing or holding. The board marks a branched track whose worktree has a MERGE_HEAD "merge in
progress" (read from the files, filled in by `addBehindMain`) with an Abort merge button, which
asks first and runs `git merge --abort` there, whoever started the merge; the merge queue is
then kicked. Under the try lock it refuses (409, merge left as it is) while a session runs in
the worktree (the button is disabled then), while a factory agent runs a step in it, or while
the lock is busy; 404 for a track with no branch, 409 with no merge in progress. If git cannot
abort, the error says the worktree is still mid-merge. Queued or holding merge entries and
unmerged lanes don't refuse it, and `update --continue` passes them for the same reason: they
wait for that merge. Nothing aborts a merge by itself (not session exit, boot, board load or a
queue poll): a session a restart parked can be revived mid-resolution.

A Land after an Update is clean: Land resets the branch's PROJECT.md to the new
merge-base (main's file at the Update), and the specs main gets back from
`returnSectionToMain` are identical on both sides.

## Dependencies

The spec is `project/worktree-dependencies.md`. Code: `src/server/projects/project-deps.ts`,
`removeWorktree` and `sweepLeftoverWorktrees` in `src/server/worktrees/worktree.ts`.

**Each worktree installs its own, from its lockfile** (`npm ci`, `pnpm install
--frozen-lockfile` or `yarn install --frozen-lockfile`, all `--prefer-offline`; nothing
without a lockfile). Never a link to the main checkout's copy: agents did that by hand
twice (2026-09-25, 2026-09-29), and it is dangerous. A worktree holding a `node_modules`
junction to a target folder, removed five ways (2026-10-02, Git 2.39.1 for Windows,
Node 20.18):

| How the worktree was removed | Target |
|---|---|
| `git worktree remove` | **emptied** |
| `git worktree remove --force` | **emptied** |
| Node `fs.rmSync(path, { recursive: true })` | intact |
| PowerShell 5.1 `Remove-Item -Recurse -Force` | intact |
| Git Bash `rm -rf` | intact |

`git status` shows such a worktree as clean, so nothing warned before Land, Delete or
Discard emptied main's `node_modules`.

**Cost.** Measured 2026-10-03 in this track's worktree: `npm ci --prefer-offline
--no-audit --no-fund` took **21 s** (291 packages) with a warm npm cache.
`better-sqlite3` and `node-pty` used prebuilt binaries, so nothing compiled.

**When it runs.**

- **Track worktrees:** when a session opens there and `node_modules` is missing. Open
  session and the new-session picker call `POST /api/projects/track/branch`, which
  answers `needsInstall`. They then wait on `POST /api/projects/track/install` with
  "Installing dependencies…" before creating the session, so no agent in it can start a
  second install into the same folder. The install route takes the worktree from the
  track's row, never from the browser, and concurrent calls for one folder share one
  install. Not at branch creation: the factory creates track branches too, and installs its own
  (below). A failed install still opens the session, with the failure written at the
  top of its terminal (client-side, never sent to the PTY). A failed install removes its
  partial `node_modules`, so the next session opened there tries again. That removal can
  itself fail partway when files are held open, so every install also writes
  `claude-remote-install-incomplete` into the checkout's git directory (`.git`, or
  `.git/worktrees/<name>`: never in `git status`, and outside `node_modules`, which
  `npm ci` deletes first), and removes it only on success. `needsInstall()` is true while
  it exists, even if a `node_modules` folder is there.
- **Factory worktrees** (`ensureWorktree` in `factory/deps.ts`): right after the worktree
  exists, and on every run that finds `needsInstall()` true (a resumed unit's worktree is
  already recorded). A failure fails the step with the tail of the installer's output.
  A cancel (`factory/cancel.ts`) aborts the run and awaits it before teardown, so the
  teardown never races npm writing into the folder.

**Teardown never follows a link.** `removeWorktree`, before git:

1. Remove the worktree's `node_modules` (`fs/promises` `rm`). It removes a junction
   itself, never its target, and spares git deleting thousands of files one by one.
2. Walk the rest (skipping `.git`) with `lstat`, unlinking each symlink or junction, and
   log each one. A folder or entry it can't read counts as a link left: it might hide
   one, so the walk fails closed.
3. `git worktree remove --force`, only if no link is left. Git is never handed a tree
   that still holds a link.

Every step is async. The teardown runs on the server's event loop, and a synchronous
`rmSync` of a real `node_modules` (11,791 files) blocked every live terminal for 1.7 s.
The boot sweep stays synchronous, since it runs before the server listens.

**A link left behind is reported, and the record kept.** `removeWorktree` returns
`linksLeft`. When it is non-empty the worktree is still registered and on disk, so every
caller keeps what would let the teardown run again:

- Cancel of a loose factory item keeps its run-state row (parked `cancelled`) and says
  why (`describeLinksLeft`), and so does the merge queue's teardown;
- Delete track keeps its unlanded row and names the leftover path (as for a busy folder);
- Land stands (the merge is done), and its message names the worktree and the link and
  says to remove them, since nothing else records them.

**Land and Delete track refuse while an install is running** in the track's worktree
(`isInstalling`). During Open session's wait no session exists yet, so closing the
worktree's sessions can't stop it, and the teardown would delete `node_modules` under a
running npm.

The boot sweep also removes a deregistered folder holding only `node_modules` (and
session-log stubs): a busy teardown can leave one, and without this it was kept forever.
It removes `node_modules` with `rmSync` first.

## One track operation at a time

`src/server/projects/project-lock.ts` allows one of these at a time per project: Land,
Delete track, Branch now, and the merge stage when it merges into a track branch. Each
checks the repository's state, then acts on it over many git calls. Two at once pass
their checks and then undo each other's work: a double-clicked Delete reverts twice, or
a queued merge into a track branch lands in a worktree its track's Land is removing.

The lock is **try-acquire, never wait.** A second caller is refused with what holds the
lock: a 409 from a route, or a held or parked merge entry that can be retried. A waiting
lock would deadlock: Delete holds it while `cancelUnit` waits for a running step to stop,
and a merge waiting on the same lock would never stop. Inside the lock, the merge
also checks again that its track branch still exists, so a track landed or deleted while
the entry waited fails with that reason instead of merging into a removed folder.

The factory's merge queue is the one caller that retries instead (below): nothing waits
on the queue while holding the lock, so its retry cannot deadlock.

## The merge queue

`src/server/factory/merge-queue.ts` (spec: `project/code-factory.md`, "Merges go through
one queue per project"; rows in `factory_merges`, migration 025). One slot per project:
entries run one at a time, so two merges never interleave their checks and git calls.
The factory engine hands its work over through `enqueueMerge(entry)`; **both Lands, the
board's button and `POST /api/agent/land`, go through it too** (`queueLand`), so a merge
in progress queues a Land instead of refusing it on the lock.

An entry, at its turn:

1. **Holds** (`holding`) while the checkout it merges into has uncommitted code, staged
   files (even planning ones: `git merge` refuses then) or another branch checked out.
   Planning files and the session log don't hold it, as they don't refuse Land. It
   re-checks every 15 s, and at once on `kickMergeQueue`. A busy lock holds it too.
2. **Updates** its branch onto the base: `git merge --no-commit <base>` in an item's own
   worktree; for a track, Update from main's merge (which keeps the plan) built in a
   **scratch checkout** of the branch (`prepareTrackUpdate`, detached in a temp folder),
   then the track's worktree fast-forwarded onto it under the lock after Update's
   refusals (`applyPreparedUpdate`; built again if the branch moved). Conflicts go to a
   **resolver agent** (`runClaude`, tagged kind `factory`, stage `merge-resolve`, its own lane, allowed to edit
   only the conflicting files) while that merge is in progress; the queue then checks no
   conflict marker is left and stages each file itself. Anything left aborts the merge, so
   the checkout is as it was, and **parks** the entry with both sides (branch and sha) and
   the paths in `conflict_json`.
3. **Verifies** with the project's declared commands (QA.md and `verify:`; the QA flows
   stay with the engine's own verify step) whenever the code to merge changed. A failure
   parks: a red result never merges. Two exceptions to parking at once
   (project/factory-verify-retries.md, code in `verifyDeclaredChecks`): a command that
   failed only on test files **outside** the merge's changed files (`base...HEAD` in the
   verified checkout) runs just those files once more, after the other commands; a pass
   there is a pass (recorded as flaky), a failure parks. A failure inside the diff, a
   timeout, a failure the output names no test file for, or a command that can't be
   pointed at single files (`cargo xtask ci`, a chain with `&&`) parks as before. So does a
   run that can't be shown to have **reached its end** (`TestCounts.complete`): the re-run
   covers only the named failures, so after a vitest bail or unhandled error, or a
   `cargo test` without `--no-fail-fast`, a pass would merge tests that never ran. Each
   command's timeout is its last full pass × Settings → Factory's multiplier
   (`factory_verify_runs`), never below the fixed setting, whose 0 means no limit: only
   passes size it, so a limit a cached pass made too short would fail every Retry. A verify
   killed by a logoff or shutdown is no failure: the entry goes to `holding` and runs again
   (by itself, or at the next boot), and parks only after `SHUTDOWN_RERUNS`.
4. **Merges** under the lock, after checking the hold again and that the base has not
   moved since verification (if it has, back to 2, at most 3 times): `--no-ff` with
   subject `Merge job: <title>` (kept from the old pipeline), `Job-Id: <entry id>` and one
   `Feature:` trailer per feature (`projects/merge-trailers.ts`; `parseMergeLog` reads them
   all into `featureIds`; Delete track matches any). `merge_sha` goes on the row. The
   features are ticked in the plan file at the merge's checkout through `commitOnHead`
   (never `git add`), the working copy keeping the user's own edits; then main is pushed
   where there is a remote (merge and tick together; track branches never push) and rebuilt outside the lock. A tick or push failing after the
   merge is reported in the detail, never a park: the merge stands. A factory track's
   features are ticked on main after Land, and that tick is pushed when Land pushed.

Only the git that touches a shared checkout runs under the lock, **never a resolver or a
verification**: an item's update runs in its own worktree, a track's in the scratch
checkout, both without it. Holding the try lock for minutes would refuse every Land,
Delete, Branch now and board write.

**Lands keep every Land rule** (kind `session-land`): `landTrack` still runs all its
refusals, closes the worktree's sessions after them, and copies the plan back before
merging. The queue adds only the turn, plus Update from main with the resolver when the
dry run (`behindMain`) says the Land would conflict, then verification. A session's
request with an idle queue still runs phase 1 (every refusal reaches the agent) and lands
after its `202`; with a busy queue it is accepted at once (`queuedBehind`), skipping
phase 1, whose lock the merge holds, and every refusal comes as the notification. The
board's Land answers with the result when the queue is idle, and `202` plus a
notification when it is queued behind something. A second Land of a track already in the
queue is refused (409): it could only fail at its turn, after the first. Before a resolver
works for a Land, `landPreflight` runs under the lock, so no agent time is spent on a Land
that would be refused; it closes nothing, and `landTrack` still closes the worktree's
sessions only after all its refusals.

**Resume at boot.** `resumeMergeQueues()` (from `index.ts`, after listen) puts entries
the last server left `queued`, `holding` or `running` back in the queue under their own
rows, in order: a Land answered "queued" must still happen, and reports through the land
notification. An item left mid-merge in its worktree is aborted first. Never on an
isolated boot (`CLAUDE_REMOTE_CONFIG`) or under vitest: their entries would merge into the
user's repositories from code that hasn't landed.

**Idempotent enqueue.** `enqueueMerge` answers an entry already queued, running, merged or
parked for the same (project, branch) with that entry's ticket (the engine may hand a unit
over twice around a crash); a parked one reruns only through `requeueMerge(id)`. Lands are
never deduplicated this way, since a refused Land is landed again once fixed.

## Delete track

`src/server/projects/track-delete.ts` and `src/client/track-delete-dialog.ts`. It works
in two calls:

- `GET /api/projects/track/delete-plan` returns everything the delete would do, plus a
  token. The token hashes the PROJECT.md revision, HEAD, the track's live factory
  units (unit id, status) and its branch rows.
- `DELETE /api/projects/track` sends the token back, with the reverts and specs the user
  left ticked. It re-plans and returns 409 if the token no longer matches.

**Attribution comes only from records.** A merge is reverted only when it can be tied
to the track exactly. Code a session wrote on main without a branch is only reported
(`unattributed`). Guessing at that code is `f-4blxce`'s job, and a guess is never
ticked by default.

- **Which merges.** A landed track's `merge_sha`, and an old job's `merge_sha` (read
  from the kept `jobs` table, `projects/job-history.ts`) when it merged straight into
  main. Merges into one of the track's own branches (old jobs, factory items) are covered
  by the track's merge, or disappear with an unlanded branch.
- **Finding a merge by its trailers.** An old job's row, and its `merge_sha` with it, was
  deleted when the job was discarded, which was the normal end of a job's life. So every
  job merge carries `Job-Id: <id>` and `Feature: <f-id>` in its commit message
  (`src/server/projects/merge-trailers.ts`), and so does every factory merge (`Job-Id` is
  the queue entry's id, one `Feature:` per feature). A job row without a sha is found by
  its `Job-Id`. Every merge carrying one of the track's feature ids is the track's, old
  or factory, discarded or not. A feature id is unique, so this needs no uniqueness check.
- **Finding a merge by its message.** A merge from before trailers existed falls back to
  its exact subject, `Merge job: <title>` (the factory keeps the subject), used only when
  exactly one merge on the branch carries it **and has no trailer**. A merge with a
  trailer is recorded as someone's, so a same-titled feature in another track never
  matches it by title. A feature with an old job row skips this fallback.
- **First-parent only.** The trailer and subject lookups read
  `git log --first-parent --merges`. A job merged into a track branch is reachable from
  main once the track lands, and reverting it on top of the land would revert it twice.
- **Skipped merges** are listed under "Revert by hand": two merges sharing the subject,
  two carrying one job id, a merge not on the current branch, or a job whose base isn't
  the checked-out branch.

**Step order** (the comment on `executeTrackDelete` has the same list):

1. Re-plan and compare tokens.
2. Preflight: reverting needs a clean main checkout, and no linked folder it could write
   through ("Linked folders" below).
3. Cancel the track's live factory units (`factory/cancel.ts`: the run aborted and awaited).
   Every unit's refusal (a terminal session holds it, its merge is under way) is checked
   before any cancel, so a refusal cancels nothing. This is the only step before a revert
   that can refuse, and a cancelled unit stays cancelled if a later step fails: its
   commits stay on its branch.
4. `git revert --no-commit`, `-m 1` for merges, newest first by `rev-list --topo-order`.
   On a conflict: `revert --abort`, then `reset --hard` to the preflight HEAD, which is
   safe because step 2 guaranteed there was nothing uncommitted. Return 409 with the
   conflicting files. The 409 names the units step 3 cancelled, and blames later work only
   when there are conflicting files: a ticked file git could not restore stays uncommitted,
   git refuses the revert over it with none, and the message names that file instead.
5. Close sessions in the track worktree, remove the worktree and
   branch, and delete the track's `track_branches` rows. If the worktree or branch can't
   be removed (on Windows a held file handle is enough), the unlanded row is **kept**.
   Dropping it would leave a worktree on disk that nothing records. Kept, it shows under
   "Branches with no matching track" and Delete can run again; the result names the
   leftover path.
6. Remove the track from PROJECT.md (`removeTrack`), delete the ticked specs, and
   remove the SESSION-LOG phase group (`removePhaseGroup`, matched on label **and**
   source).
7. Commit only if something was reverted: one commit, `Delete track: <name>`. It is
   never pushed. Each path is staged separately, because `git add` rejects a whole call
   when any pathspec matches nothing, which a deleted spec that was never committed does.

**In-progress tracks.** Their plan is on the branch, so tearing down the worktree and
branch removes it; main is untouched. Only a "both copies" section on main is removed,
as a backlog track's would be (`inDoc`, `mainLines`). The plan's features, used to find
units and merges, come from both copies.

**The spec rule** applies only to specs on main; a spec on the track branch goes with the
branch.

| Spec | Default |
|---|---|
| committed and clean | delete (recoverable from git) |
| never committed, and neither were the track's lines | delete (the whole plan was a draft) |
| never committed, but the lines were | keep, offered unticked |
| committed, with local edits | keep, offered unticked |

A spec is never offered while something outside the track references it: another
feature's line, a tracked file (`git grep -F`), or another SESSION-LOG group's `source`.
Nor is one that a linked folder (symlink, junction) puts outside the project
(`resolveSpecForDelete`, checked again at the delete): `rmSync` would follow the link.

A spec listed through a linked folder (symlink, junction) inside the project is checked,
deleted and committed as the file it names (`specFile`): git tracks nothing under the link,
so by the listed path a committed spec reads as never committed and a shared one as unused.

**Linked folders.** With commits to revert, Delete track refuses (409, naming the folders)
when a folder the reverts could write into is a symlink or junction, before any unit is
cancelled. `git restore` was seen writing through a junction to files outside the
repository; `git revert` and `reset --hard` were not tried, and are assumed to do the same.

- It checks the parent folders of every path in HEAD (`reset --hard` rewrites them all) and
  of every path the chosen commits changed, both sides of a rename included
  (`linkedRevertFolders`). One git call each, `-z`, so a non-ASCII name matches.
- `git status` can't stand in for it: a linked folder holding what HEAD holds reads clean.
- Parents only: git replaces a symlink it tracks, and doesn't write through it.
- A link holding nothing tracked and nothing the commits touch (a junctioned
  `node_modules`), or one above the repository's root, doesn't count. Nor does any link
  when nothing is reverted.
- The whole delete is refused: skipping the linked files would leave the track half deleted.

**Branches with no matching track.** An unlanded row whose heading is gone (renamed or
removed by hand) is listed under "Branches with no matching track" on the board, with
Delete. The plan works without any features.

**The per-feature ×** is hidden on branched tracks. Removing one line from a track whose
code sits on a branch would suggest the code went too.

## Work on main outside any branch (a guess)

`src/server/projects/track-attribution.ts`. The agent rule below can't stop a session
from editing a track's code in the main checkout. This part notices when one did. It is
a **guess**, and every surface treats it as one:

- the board shows a count of **uncommitted files** only. Guessed commits alone would badge
  every track with history from before track branches existed (seven of this repo's own),
  and Branch now can't move a commit anyway;
- Branch now asks for the file list to be confirmed;
- Delete track offers these items **unticked**.

**Which sessions.** A session counts as the track's when either:

- it is in the `sessionIds` of the track's SESSION-LOG phase group, or
- its transcript wrote one of the track's feature ids into a PROJECT.md. That covers a
  Write or Edit of the file, and a `Bash`/`PowerShell` command that names `PROJECT.md`,
  which is how the Usage visibility session added its track (`cat >> PROJECT.md`).

Transcripts are read from the Claude Code folder for the project cwd (every
non-alphanumeric character becomes `-`). Discovery's `transcriptPaths` isn't used,
because it is capped at 5.

**What gets guessed.**

- **Files:** paths those sessions wrote with Write, Edit, MultiEdit or NotebookEdit,
  minus PROJECT.md, `project/**` and the session log. Only paths that are still modified
  or untracked on main count, so anything since restored (a rewound checkpoint, say)
  drops out.
- **Commits:** first-parent, non-merge commits made in a session's time window that
  touch one of those paths. First-parent means a factory unit's (or old job's) branch
  commits are never guessed; its merge covers them.

**Blind spot.** Files changed through a shell (`sed -i`, `cat >`, a script) are
invisible.

**Status must list every untracked file** (`gitStatusEntries(cwd, { allUntracked: true })`).
By default git collapses a new directory to one `?? dir/` entry. That hides every file
in it from a per-file match, so Branch now would leave them behind and Delete's clean
check would ask about a directory instead.

**A status that can't be read is not a clean one.** A plain `git status` writes back the index it
has refreshed, and on Windows another git opening the index in that moment fails with `index file
open failed: Permission denied`: 1 in 800 with two statuses at once, 10 in 1,600 with eight, none
in 1,600 with `--no-optional-locks`, which `gitStatusEntries` now passes. The failure used to read
as "nothing uncommitted". The guess then showed no work, and Delete track passed its
clean-checkout check, so a revert that conflicted reset over the user's uncommitted files. Delete,
Branch now and the unbranched-work route now answer 503 and change nothing (`requireStatus`).
A track worktree whose status can't be read stays deletable, since a half-removed one must be; the
dialog then says its uncommitted files are not known.

**Cost.** Each transcript is cached by size and read incrementally. Only appended whole
lines are parsed, cut at the last newline byte, which can never fall inside a multi-byte
UTF-8 character. On this repo (64 transcripts, 50 MB) the first scan took about 270 ms
and later ones about 50 ms. The board fetches `GET /api/projects/unbranched-work` once
per render of a project, and re-renders when the result arrives.

**Branch now** (`POST /api/projects/track/branch-now`) moves only files in the server's
own guess, so a request can't move an arbitrary path. Every file is copied into the new
worktree before any is restored on main. Commits already on main aren't moved (that
would rewrite main); Delete offers them instead. If any chosen file is reached through a
linked folder, or is a link itself (`passesThroughLink`), the whole move is refused (409,
naming the files) before the branch is created: the copy, the delete and `git restore`
would all follow the link. Only main's paths are checked, since a new worktree has a link
only where the repository tracks one.

**In Delete track**, ticked guessed files are snapshotted, then restored to HEAD (or
deleted, if untracked) *before* the reverts. They don't block the clean-checkout check.
If a revert conflicts, the snapshots are written back after the `reset --hard`.
A ticked file reached through a link (symlink or junction) refuses the delete with a 409
before anything is touched: git lists what is behind a junction as the checkout's own
files, so a restore would change files elsewhere. A link that appears after that check
gets the file skipped, and the result's `restored` lists only the files really restored.

## The agent rule (global CLAUDE.md)

The picker and Open session only help when they're used. A session started in the main
checkout can still edit a track's code there. The global `~/.claude/CLAUDE.md` carries
this rule, in its "Project workspace" section (added 2026-09-24, flipped 2026-10-01 when
plans moved into track branches). It lives outside this repo, so a change here has to
be copied there by hand:

> **Track work happens in the track's worktree (claude-remote).** Plan a *backlog* track
> (one with no branch) in the main checkout. Once a track has a branch, its plan lives
> in its worktree (`~/.claude-remote/worktrees/tracks/…`): write its `PROJECT.md` lines,
> ticks and `project/*.md` specs there, and never add `## Track:` on main for it. Before
> editing *code* for a track's feature, check that the cwd is that track's worktree. If
> you are in the main checkout, stop and ask: code written there can't be attributed to
> the track, so deleting the track later can't remove it. Landing the track puts its
> plan back on main.

The rule is advisory. Detecting work that lands on main anyway is `f-4blxce`.

## Parked Land sweep

`factory/merge-sweep.ts` deletes parked `session-land` entries that can no longer lead to a
useful Land: no unlanded `track_branches` row for the entry's track and branch, the branch
gone, or its tip already in the base with no uncommitted code in the track worktree (planning
files and SESSION-LOG.md don't count). A git or status read that fails keeps the entry (only a
database-level "track gone" drops it). It runs at boot, after each queue entry finishes, after
Delete track, and when the board loads: there in the background (`kickBoardSweep`), at most once
per 30 s per scope and never two at once, since each parked Land costs up to 3 git starts and the
board reloads on every factory change; a drop emits a change, which reloads the board. The delete is conditional on `status = 'parked'`
so an entry requeued meanwhile survives. It never throws.
