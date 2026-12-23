---
name: claude-remote
status: active
---

## Track: Core remote terminal
- [x] `f-n9vt37` Web terminal over WebSocket — xterm.js client, ConPTY/PTY server
- [x] `f-e2et3t` Session lifecycle — create, attach, rename, terminate, SQLite persistence
- [x] `f-pklmbg` Session persistence — tmux on Linux/macOS, scrollback buffer on Windows
- [x] `f-04ke3d` Tailscale identity verification, optional user allowlist and TLS
- [x] `f-yhplgt` Session categories with drag-and-drop organization and sort order
- [x] `f-6aoexu` File logging with rotation plus uncaught-exception crash handlers
- [x] `f-o86ddo` Notification system — needs-input / completed badges via Claude Code hooks
- [x] `f-7o88el` Frontend redesign and mobile navigation overlay for touch devices
- [x] `f-qfr8va` Picture-in-Picture terminal overlay using the Document PiP API
- [x] `f-5x3pcj` Draggable custom scrollbar overlay for terminal sessions
- [x] `f-p9jzhd` Keyboard shortcuts registry driving the modal and welcome hints
- [x] `f-5fv6fv` Recent-paths dropdown on the new-session working directory field
- [x] `f-vaq9ns` Session fork — ephemeral branched Claude conversations with Keep
- [x] `f-shu9vw` Windows auto-start via start-server.bat and the hidden VBS launcher
- [x] `f-2wq7bd` P1 Revive stale sessions from the sidebar — respawn the PTY in place and resume the conversation → project/revive-stale-sessions.md
- [x] `f-t188v6` P2 Restart and Build & restart from Settings — detached restart-server.vbs, build gate, same-origin + Tailscale check, reload on a new boot id
- [x] `f-jobirk` P2 Stop a session on demand — park it idle (no PTY) to resume later; stops its started sessions too → project/stop-sessions.md
- [x] `f-k4w9zd` P2 Drop any file into a session — web drop/paste uploads any type (20 MB), keeps its name under <dataDir>/uploads, pastes every path → project/file-uploads.md
- [x] `f-slr9eh` P2 Click a file path in the terminal to open it — server-checked links, served in place, the browser or device opens it → project/clickable-file-paths.md
- [x] `f-2f96b5` P2 Pick or create a project folder in New Session — Tab-complete paths, search known projects, create folders anywhere under the user folder, `~/NodeProjects` default → project/new-session-folder-picker.md
- [ ] P2 Revive running sessions after Build & restart — the old server records and parks them, the new one resumes them at boot → project/revive-after-build-restart.md

## Track: Session history actions
- [x] `f-vo32tl` Resume and Fork buttons on session-history entries
- [x] `f-fjf44n` Delete button — remove the entry and unlink the backing transcript
- [x] `f-ipv193` Index-staleness 409 contract and conversation-scoped delete

## Track: Project workspace & job pipeline
- [x] `f-a8ndv4` Canonical PROJECT.md doc format, project registry, VCS tiers and store
- [x] `f-fpretm` Workspace board assembly and slug-based project recovery
- [x] `f-m38qta` Shared headless claude-run safety stack extracted into one module
- [x] `f-etbsz5` Project migration plus workspace API routes with revision/409 staleness
- [x] `f-jgs1pb` Project workspace UI — editable feature board in the Projects tab
- [x] `f-uufkna` Job pipeline foundation — worktree isolation, scheduler, design stage, design gate
- [x] `f-wi1jyx` Job board UI
- [x] `f-7gmz3v` Implement, integrate and merge stages with the merge gate
- [x] `f-qemxfo` Review stage, selectable findings, and the fix stage
- [x] `f-gr797e` QA stage, per-project QA contract, and skip alerts
- [x] `f-soj5vl` Rebuild stage and the cross-project rollup overview
- [x] `f-3kw82m` P1 Job abort & discard — cancel mid-stage, discard terminal jobs, 20-min stage timeout → project/job-abort-and-discard.md

## Track: Token & cost accounting for jobs
- [x] `f-4jqq6m` Section 3 — Server: stage token-usage migration, RunUsage parsing, addStageUsage, sumUsage rollups
- [x] `f-k3ttmk` Section 4 — Client: stage and job cost chips, project total beside the Jobs heading

- [x] `f-mpon58` P1 Transcript usage ledger — deduped per-message usage from transcripts replaces the stage counters; covers killed runs, Take over, sessions, subagents, background runs → project/transcript-usage-ledger.md
## Track: Live job status
- [x] `f-7d386y` P1 Live job overlay — pushed cross-project job cards over the terminal, toggled from Settings → project/live-job-overlay.md

## Track: Job document visibility
- [x] `f-i7coxf` P1 Read a parked job's documents from the board — spec, changed files and context docs, with linked §-refs → project/job-doc-visibility.md
- [x] `f-omtgly` P2 Add a dropdown button to  toggle the show/hide the document list on-demand → project/add-a-dropdown-button-to-toggle-the-show-hide-th.md

## Track: Pipeline throughput
- [x] `f-qd41mv` P1 Per-project run lanes, queued-vs-running on the board, and `--strict-mcp-config` on stage runs
- [x] `f-8kz2ht` P1 Resume the asking session on an answer, spec length budget, `--disable-slash-commands`
- [x] `f-vv4n2s` P2 QA contract for this repo — commands driver plus an isolated-boot smoke flow
- [x] `f-3mw07r` P2 Trim CLAUDE.md — contracts stay, reasoning moves to docs/ (9.7k → 4.0k tokens per turn)
- [x] `f-p2r9wq` P1 Per-stage `--tools` — drop definitions no run can call (~20k tokens per turn)

## Track: Track branches & delete
- [x] `f-kzucpb` P1 Track branches — branch on first implementation (session, picker, dispatch), Land track, `merge_sha` on every merge → project/track-branches-and-delete.md
- [x] `f-nk734f` P1 Delete track — cancel/discard jobs, drop the branch, revert landed merges, spec rule, one commit → project/track-branches-and-delete.md
- [x] `f-4blxce` P2 Work on main outside any branch — detect a track's edits on main from its sessions, Branch now, unticked guesses in Delete → project/track-branches-and-delete.md
- [x] `f-rtcckq` P1 Track plans live in the track branch — move the section off main at branch creation, board reads/writes the worktree, Land copies the section back and names dirty files → project/track-plan-in-branch.md
## Track: Plan usage limits
- [x] `f-jmqczy` P2 Plan usage chip — 5-hour and weekly percentages with reset times, relayed from the status line → project/plan-usage-limits.md
## Track: UI Improvements
- [x] `f-epu9bh` P2 Compact session sidebar — one-line rows, detail line on the selected row, hover actions with `@` copy feedback, one-line header → project/sidebar-redesign.md
- [x] `f-p1i90s` P2 Sidebar attention and clutter — "Needs you" strip, children folded with builder/critic pair rows, Stopped drawer, Alt+K filter → project/sidebar-redesign.md

## Track: Project Session Log
- [x] `f-j6jxm9` Step 1 — Plan / design doc
- [x] `f-49wrv4` Step 2 — Backend: config block, logged_at migration, maybeLogSession triggers, skip-gate, generator, startup sweep
- [x] `f-0wweo3` Step 3 — Global ~/.claude/CLAUDE.md convention block
- [x] `f-zyt99p` Step 4 — Backfill endpoint and cross-source project discovery
- [x] `f-8011o9` Step 5 — Dashboard UI: Projects sidebar tab, detail view, getProjectBoard()
- [x] `f-yvnzyl` Step 6 — Reliability hardening: verify the run wrote, skip huge transcripts, retry-on-no-write
- [x] `f-xn3jn8` Step 7 — Plan-phases progress board: normalized manifest and per-track tables
- [x] `f-5zopl1` Collapsible phase groups and Re-sync action to refresh phases from plan docs
- [x] `f-xpd148` Edit-scope enforcement (post-run revert), hard-fail, per-project backfill
- [x] `f-leww3w` One entry per conversation — scoped gate, amend in place instead of appending
- [x] `f-wycv03` P2 Session logs of worktree sessions are written to the main checkout — keep entries past Land, stop the run holding the worktree open → project/session-log-main-checkout.md
- [x] `f-p1zm60` P2 Land closes the track worktree's sessions itself — and a session whose shell exited no longer blocks Land → project/land-closes-sessions.md

## Track: Track workflow polish
- [x] `f-a3r80m` P2 Server behind the build — show when the running server is older than its `dist/`, so a landed change that needs a restart is visible → project/server-behind-build.md
- [x] `f-y7mxvl` P2 Dependencies in worktrees — track and job worktrees get their own `node_modules`, never a link into the main checkout's → project/worktree-dependencies.md
- [x] `f-yjegeg` P2 Behind main, and Update from main — the track heading shows how far behind it is and what would conflict; one click merges main in without losing the track's plan → project/track-update-from-main.md
- [x] `f-jd0ocw` P3 A track's session can ask to Land it — preflight while the agent is alive, then close and land, outcome as a notification → project/session-requests-land.md
- [x] `f-jidoir` P3 A track's session can ask to Update it from main — `cr-session update [--track]`, same lock and refusals as the board, reinstalls when main changed the lockfile, and the skill warns off a plain `git merge main` → project/session-requests-update.md

## Track: Claude accounts
- [x] `f-dfgnx2` P1 Accounts in config — named accounts with a config folder and expected identity; sessions store their account; default and existing sessions are `personal` → project/accounts.md
- [x] `f-ygg1cl` P1 Per-account paths — one helper replaces every hardcoded `~/.claude`; a session's data uses its account, scans cover all accounts → project/accounts.md
- [x] `f-pd3yag` P1 Launch under the right login — `CLAUDE_CONFIG_DIR`, stripped auth/telemetry env, identity preflight, Log in and Clean up from claude-remote → project/accounts.md
- [x] `f-ilxxdj` P2 Existing sessions move to personal — their transcripts move to `~/.claude-personal` and `usage_files` is repointed, after one canary resume → project/accounts.md
- [x] `f-zig3f6` P2 Per-account setup — hooks, statusLine, skills and plan usage per account folder → project/accounts.md
- [x] `f-fsx3z3` P2 SESSION-LOG records the account — marker and entry carry it; track attribution reads the account's transcripts → project/accounts.md
- [x] `f-psbdve` P2 Usage ledger prunes rows for transcripts that no longer exist → project/rename-claude-work.md
- [ ] `f-fhrnu3` P3 Rename `~/.claude` to `~/.claude-work` — sweep outside references, machine steps, `usage_files` rewrite script → project/rename-claude-work.md
- [x] `f-w6znvl` P1 Project account in the UI — pick a project's default account from its header; saved to `projects.json` → project/accounts.md
- [x] `f-hrsrrl` P2 New-session dialog names the resolved default — "Default (work, from project)" for the chosen folder → project/accounts.md
- [x] `f-8x96pp` P2 Job board shows the account jobs run under — jobs can't override the project's → project/accounts.md
- [x] `f-tkaa6d` P2 Status line shows the session's account — mapped from `CLAUDE_CONFIG_DIR`, no server call → project/accounts.md
- [x] `f-f4a9u0` P2 Sessions message each other across accounts — opt-in `sessions.crossAccountMessaging` mirrors each live Claude registry entry into the other accounts' folders, so `ListAgents`/`SendMessage` cross logins → project/cross-account-messaging.md
- [x] `f-b7rat9` P2 Move a session's conversation to another account — the header's account chip stops, moves the transcript and resumes the session in place under the other login → project/move-conversation-account.md
- [ ] `f-iz7kym` P2 Warn before a login ends — plan-usage chip tags each account's login (amber ≤7 days, red under a day or logged out), a Log in link in its popover, one toast and notification 3 days before → project/login-expiry.md

## Track: Per-account usage
- [x] `f-jzpmyk` P1 Plan-usage readings verified against the login that produced them — relay sends its session, mismatches and legacy readings are held back instead of pinning → project/per-account-usage.md
- [x] `f-7oap94` P1 Usage ledger attributes messages to the login that ran them — `usage_messages.account`, moved transcripts back to work, `usageByAccount()` → project/per-account-usage.md
- [x] `f-dnapj1` P1 Plan-usage chip shows every account — one line each, plan, verified state, tokens this window → project/per-account-usage.md
- [x] `f-7y1fcz` P2 Account usage page — per-account cards, token table, held-back readings with Discard → project/per-account-usage.md

## Track: Session orchestration
- [x] `f-s3w8qd` P1 Sessions that start sessions — a main session starts prompted sessions on its planned tracks and lists their state; the sidebar nests them under it → project/session-orchestration.md
- [x] `f-u7nq2k` P1 Started sessions run without the user — `auto` by default, the prompt file readable via `--add-dir`, worktrees get a copy of the main checkout's `.claude/settings.local.json` → project/unattended-started-sessions.md
- [x] `f-cbq80b` P2 Sessions are addressable by their claude-remote name — every typed `claude` gets `--name`, so `ListAgents` shows `planner`; the sidebar shows Claude's name where it differs → project/peer-session-names.md
- [x] `f-rkppyr` P2 Started sessions load no MCP servers unless asked — `--strict-mcp-config` by default, `start --mcp <name>` scopes one in, and revive and history Resume re-apply the profile → project/lean-started-sessions.md
- [x] `f-44ibuj` P2 Read-only peers beside a builder — `start --read-only` adds up to two peers to a started session's track; the server enforces one writer, the skill teaches review (fresh judge per checkpoint, findings ledger, verdict and round cap, escalation to the parent) → project/builder-critic-pairs.md

## Track: Android app
- [x] `f-uy1l0v` P1 Project scaffold in main — `android/` Gradle project, Termux terminal modules with NOTICE, `.gitignore` changes, `scripts/android.mjs` (Android Studio JDK, `local.properties`, `gradlew.bat`), empty app runs on the emulator → project/android-app.md
- [x] `f-4jcthu` P1 Protocol and connection — Kotlin `/ws` + `/api` client mirroring `protocol.ts` with a shared fixture test, connect screen, reconnect on resume and network change → project/android-app.md
- [x] `f-8ii2pi` P1 Sessions and terminal — instant drawer, create/attach/rename/categories/revive, native terminal with fling scrolling, keys bar → project/android-app.md
- [x] `f-cr85qn` P1 Push notifications — FCM like the Claude app: device tokens, FCM HTTP v1 sender, no push while in the foreground, tapping opens the session or job; off when unconfigured → project/android-app.md
- [x] `f-h5txr3` P2 Projects and job gates — board, jobs, answering design/review/merge gates → project/android-app.md
- [x] `f-8rep2o` P2 History, share and links — Resume/Fork from history, Android share-to, `claude-remote://` links → project/android-app.md
- [x] `f-q2m7vx` P2 Attach and share any file — pinned Attach key (Photo / File menu), share target for any file(s), Paste takes any URI → project/file-uploads.md

## Track: Factory merge queue
- [x] `f-f8x9yu` P1 Merge queue — one slot per project, resolver agent on conflict, holds on a dirty main checkout; session Land joins the queue → project/code-factory.md

## Track: Factory overlay
- [x] `f-5clssc` P2 Factory overlay and board — the Jobs overlay becomes Factory; board view, item drawer, summary page, morning report with stalls and tokens per item → project/code-factory.md
- [x] `f-c23d5b` P2 Protocol and Android — new `/ws` payloads in `shared/protocol.ts`, the fixture and `Protocol.kt` → project/code-factory.md

## Track: Factory mockup step
- [x] `f-ib2d86` P2 Mockup-first step — parks the item on a clickable mockup served from its prompt folder → project/code-factory.md

## Track: Code factory
- [x] `f-zrdzuy` P1 Item store — factory items keyed by feature id, typed dependencies, ready queue, atomic claim with lease and heartbeat, lease reclaim → project/code-factory.md
- [x] `f-uwj3b0` P1 Engine — dispatcher under seats, review budget and a plan-usage cap; workflow templates replace `STAGE_ORDER`; a track runs as one agent with per-feature commits and resumes from its last commit → project/code-factory.md
- [x] `f-wlr5dc` P1 Intake and shaping — `cr factory add` turns free-form text into Inbox features plus requirements with an overlap check; shaping asks only when blocked; agents file `discovered-from` work into triage → project/code-factory.md
- [x] `f-o5veqv` P1 Reviewer agent — escalation rules, review per track or per feature, Settings → Factory project/code-factory.md
- [x] `f-h1nykc` P2 Sending work — `cr factory send|add|status` from sessions, ▶ on Workspace tracks uses Settings defaults → project/code-factory.md
- [x] `f-c4urw6` P2 Sessions claim items — Take over / Return to factory, terminal liveness instead of heartbeat, recorded attribution (phase 2) → project/code-factory.md
- [x] `f-n0d6ik` P3 Retire the old pipeline — stage switch, step-back retry, `decision-format.ts` prose parsing, separate gates (phase 2) → project/code-factory.md
## Track: Inbox
- [x] `f-d92rs5` happy-dom logs iframe-loading errors in factory DOM tests
- [x] `f-c0rdf6` Opening the board on a unit doesn't select that unit's stage
- [x] `f-qvmbmh` Unreachable mockup-approve handler in MockupDrawer → project/mockup-approve-handler.md
- [ ] `f-7zspo2` Fast test suite has load-sensitive failures
- [x] Hold a factory merge while main has uncommitted edits to a planning file the branch also changes; park with git's own words when a merge fails
- [x] Attach images to Add work: uploaded, recorded on each filed feature, listed in the shaped spec for every step → project/factory-add-attachments.md
- [ ] Attach videos to Add work: frames via youtuber (needs a local-file mode), attached as images → project/factory-add-attachments.md
- [x] `f-pcsm6e` Let a session resolve merge conflicts when updating its own track from main
- [ ] `f-xzkuyw` Clear a blocking build report when a later fix closes it
- [x] `f-g7vzag` Move conflict-marker scan out of merge-queue.ts
- [x] `f-wv16t5` Overlay header shows modelTier during summary runs
- [x] `f-cwghzy` Git-backed test for tickPlanLines (HEAD commit + worktree copy under the lock)
- [x] `f-tqanyi` Triage card reason still reads 'accept, backlog or dismiss'
- [x] `f-7q99xf` Clear a blocking build report when a later fix run closes it
- [x] `f-gz8se3` Integration suites time out at their fixed 30s/10s limits on a loaded Windows machine
- [x] `f-gxnpus` Make a laned track's lane work its features strictly in declared order
- [x] `f-nq6tvr` A track worktree left mid-merge by an abandoned session blocks Land and factory merges indefinitely
- [x] `f-8tqq2i` Add a small-item fast path that skips shape, self-review and summary for small factory items
- [x] `f-ktmyfy` Hide factory task and worktree paths from the project dropdown
- [x] `f-9a3u4i` Project board can list factory/intake as a project
- [x] `f-lv14hf` New Session dropdown can offer Claude Code scratchpad folders
- [x] `f-9w4o9e` Put header status items on the same row as the Factory title and buttons
- [x] `f-v3kajo` Folder search blocks the server ~135 ms per query
- [x] `f-wjoqpa` Deleted folders still take up recent-path slots
- [x] `f-s8eyys` Folder picker touches UNC recent paths on disk
- [x] `f-9zny2b` Folder search also walks every default-folder child on each query
- [x] `f-xq6wei` Discard parked merge-queue entries from the board and CLI
- [x] `f-bszvcf` Automatically drop parked session-land entries whose track or branch is gone
- [x] `f-o3w1to` Flaky test: session-change-account 'logs the session once, after the move'
- [x] `f-awjijo` Same fixed-settle race in 'refuses a revive, a stop and a second move until the move is done'
- [x] `f-z9hf6h` Project board and workspace still read UNC project paths from past sessions
- [x] `f-r34voi` Registry PUT accepts network paths as project cwds
- [x] `f-bt2hom` Remaining fixed settle() waits in session-change-account.test.ts
- [x] `f-kxyys5` Stop build report gate from treating a bulleted "- None." open section as open work
- [x] `f-n3ui7w` Fixed settle() waits in session-stop.test.ts
- [x] `f-spilp1` Replace fixed settle() timers with deterministic waits in other DOM and session tests
- [x] `f-3xmvhn` Board load runs the parked-Land sweep's git reads one at a time
- [x] `f-iuunse` Copy the selected image or frame to the clipboard from the feedback panel
- [x] `f-epkcz4` Escalate approved reviews only on the reviewer's material assumptions
- [x] `f-rdgw67` Make a build that departs from its shaped spec a blocking review finding
- [x] `f-1xazt5` Let shaping resolve an item that needs no change
- [x] `f-ms3dlb` Let triage accept and follow-up filing set an item's size
- [x] `f-q5dwxy` Stop shared-file overlap from blocking an item's start
- [x] `f-mb4rbc` Refresh a requeued item's worktree from its base once its blocker merges
- [x] `f-4kc9vn` The 'none' filter misses common phrasings like 'None material'
- [x] `f-qg11c3` Show the reviewer the changes the user asked for at an earlier review
- [x] `f-5az5it` Shaped requirements that restate acceptance criteria use up the 12-criterion cap
- [x] `f-q5xbl4` Carry a lane's user-requested review changes into the whole-track review
- [x] `f-arbvqt` Filter still counts 'Nothing' and 'None made' as assumptions
- [x] `f-p5t37t` Accept a reviewer reply that ends with a bare JSON verdict after prose in parseReviewVerdict
- [x] `f-ndxcjy` Shaping resolve can close an item cancelled mid-close
- [x] `f-a177tj` A Take over after shaping resolved is auto-closed on handback
- [x] `f-zjwk6g` Triage Resolve can close an item whose status changed during the plan tick
- [x] `f-v0ejoz` A shaping resolution note survives a Take over and can close the item on handback
- [x] `f-fkhp90` specDirs repeats the open-item scan with one getItem per intake row
- [x] `f-e1q5bh` A reused factory worktree reports a branch name derived from the current title
- [x] `f-g94vel` No test for a spec that has only a Requirements section
- [x] `f-bohjig` A third Send back parks at the review-fix loop cap before the user's changes are applied
- [x] `f-39ziik` A renamed loose item whose worktree folder is missing starts a new branch and strands its old one
- [x] `f-804114` Resolve untick can reopen a plan line another run closed; missing space in takeover.ts
- [x] `f-6qmc0a` Neutral re-entry wait reason and a pinned StepResult in the declared-edge shape test
- [x] `f-a3ed0q` Rewrap the long line in docs/code-factory.md's rewritten criteria paragraph
- [x] `f-6et3xv` Query-count test is tied to the store's SQL text
- [x] `f-ksi4qx` Carry merged items' findings into the survivor's brief during triage merge
- [x] `f-jee9b5` Factory worktree whose folder is gone but whose item branch survives: reuse and refresh that branch
- [x] `f-zcccvz` Await or re-document beforeTouching, and guard markInstallStale's write
- [x] `f-1bxp1k` factory-worktree-refresh tests time out at the default 5 s
- [x] `f-hin2ph` factory-worktree-refresh tests time out in the fast set
- [x] `f-24m1jh` Send-back tests in factory-review.test.ts time out on a cold dynamic import and cascade
- [x] `f-e9f815` factory-worktree-refresh.test.ts times out in the fast set under load
- [x] `f-f9wg8v` Triage merge drops the merged items' attachments and requirements
- [x] `f-htrh5z` Triage merge relabels a row-less survivor as filed by an agent
- [x] `f-1j20qe` No test covers how a merged bug report's raw detail looks in the brief
- [x] `f-em88oi` factory-worktree-refresh tests are close to both the 5s timeout and the 100-process limit
- [x] `f-6jzont` factory-worktree-refresh tests time out at 5s under npm run verify
- [x] `f-rc29hd` Send back resets review-fix loops but not the verify-fail fix loops
- [x] `f-iqkcif` First test in the asked-changes describe block runs close to the 5 s timeout
- [x] `f-rv19qt` Skipped untick can leave a done line on an item still being built
- [x] `f-da4rte` New worktree-refresh test adds load to a file already near its timeout
- [x] `f-8mexz7` Missing space in the edited test import
- [x] `f-ska33o` Test checks createWorktree directly, which this change never touched
- [x] `f-iasn6y` Keep factory-worktree-refresh.test.ts under the 100-process limit by sharing repos
- [x] `f-tv6zuj` Triage merge: carry attachments and requirements, keep the survivor's filer, trim bug context in merged findings
- [x] `f-63wo4y` Send a merge-queue verify-failed item back to the builder with a note
- [x] `f-aop95t` Backlog and Resolve change an item's filer to 'filed by an agent' when it has no intake row
- [x] `f-i5qk9z` Triage drawer doesn't show images merged into a survivor that is not a bug report
- [x] `f-nzr4pm` No test for the Send back reset with the fixLoops escalation rule on
- [x] `f-8qxadq` Drawer shows merged duplicates' images under the survivor's own bug report
- [x] `f-d09jpp` Merged-request test covers the build brief only, not shaping or mockup prompts
- [x] `f-xc6djn` Give tests/track-factory-work.test.ts room under the 100-process limit
- [x] `f-nxt0n0` Resolving-run check can be fooled by the refused run's own saved note
- [x] `f-v9y1ba` Filed-by and merged screenshots: fix backlog/resolve row source, show merged images in the drawer labelled, test the shape prompt
- [x] `f-zmz939` Show an Add work triage item's own attached images in the drawer
- [x] `f-pboqdr` Inner `own` in mergeDuplicates hides the survivor's row
- [x] `f-buv1it` Bug report with images but no description loses its own images in the drawer
- [x] `f-7og6i1` isLaneBranch treats a loose item whose title starts with "Lane" as a lane
- [x] `f-fzch1a` Loose item titled "Lane <n> …" loses its surviving branch
- [x] `f-5oyk05` prepareWorktree reads the run state twice
- [x] `f-3h83og` Triage drawer: show an item's own images for every source, keep a detail-less bug's own attachments, rename the shadowed 'own' in mergeDuplicates
- [x] `f-sw6a9t` Tell lane branches from loose items named 'Lane…' by more than the factory/lane- prefix; read run state once in prepareWorktree
- [x] `f-wnde0w` Item whose title slug matches its own track's lane name cannot reuse its surviving branch
- [x] `f-hav6t2` isLaneEntry is evaluated twice per merge entry
- [x] `f-29a58d` Prefer a loose item's saved branch over the lane check, and decide laneMerge once in the merge queue
- [x] `f-xbn6pz` Send-back copies releaseUnit's changes-note writes
- [x] `f-ttu52a` Credit every criterion named in a closed build-report entry
- [x] `f-0oydha` Registry `doc` override is not confined to the project folder
- [x] `f-1mg5rb` Use fake timers for session-revive's 250 ms afterEach drain and 300 ms negative wait
- [x] `f-57kj6d` A refused resolution's save overwrites the newer run's saved progress
- [x] `f-1erfqv` Replace fixed flush() timers with deterministic waits in the remaining DOM tests
- [x] `f-1wmx8j` park() still writes a supplanted run's progress over the newer run's state
- [x] `f-hhl6tw` No test exercises the liveProgress lookup in resolvingRun
- [x] `f-slopjv` Sync new normal sessions to other connected clients via session.added
- [x] `f-uqe339` Announce forked, resumed and revived sessions to other connected clients
- [x] `f-zrumm4` Renaming a session is not sent to other connected clients
- [x] `f-ip7oul` Sync session renames to other connected clients
- [x] `f-tayntu` session.rename does not check the name's type or length
- [x] `f-pbnerb` say-panel-dom still waits with fixed real sleeps
- [x] `f-hyem8x` Apply the supplanted-run guard in park() too, and test the liveProgress lookup in resolvingRun
- [x] `f-38vtsl` A superseded run's park() still parks items a newer run holds
- [x] `f-ul9h0r` Registry doc path can still leave the project through a symlinked folder
- [x] `f-yvnb6g` A supplanted run's review or mockup park cannot be approved
- [x] `f-zyc5y0` A supplanted run's park still takes the items from the newer run
- [x] `f-zm5hf6` park() repeats save()'s supplanted check and log line
- [x] `f-u9mlt8` A superseded run still writes step onto a newer run's items and can hand off or requeue the unit
- [x] `f-4pzvd4` A supplanted run must not write anything for the unit: guard every write in runUnit with one supplanted() rule
- [x] `f-5v3chy` resolveInWorktree() allows a not-yet-existing file under a linked folder that leaves the worktree
- [x] `f-9kly43` Delete track can delete a spec file outside the project through a linked folder
- [x] `f-4rqpxi` park() keeps a dead supplanted() branch and a stale comment after its new early return
- [x] `f-x1hm0w` resolveInWorktree() doc omits the new rule for paths that do not exist yet
- [x] `f-1um4vh` Close f-38vtsl, f-zm5hf6 and f-u9mlt8 as covered by f-4pzvd4
- [x] `f-j3ibke` Delete track's guessed-file restore can delete or write through a linked folder
- [x] `f-j3y39s` Android: exited session revived elsewhere ignores typing
- [x] `f-8ffbnn` Android auto re-attach takes the terminal size from the reviving client
- [x] `f-bsj646` Docs omit what viewers see when a stopped session is revived elsewhere
- [x] `f-eh370p` Android re-attach on a remote revive: judge by liveness, don't push the phone's size until it is used, and document the revive broadcast
- [x] `f-tsh7sl` Factory and agent routes answer a refused index path with 500
- [x] `f-4b47az` Delete track misjudges a spec reached through a linked folder inside the project
- [x] `f-k8ttjd` Branch now can delete, copy or restore guessed files through a linked folder
- [x] `f-0w04rl` Delete track's spec deletion can remove a file through a linked folder
- [x] `f-0ddqfh` Delete track's revert and reset --hard may write through a junction that replaced a tracked folder
- [x] `f-qo8ljw` Close the remaining link escapes: track-branches restore, track-plan spec removal, and git revert/reset through a junction in Delete track
- [x] `f-mmuuey` Branch now deletes and restores guessed files through a linked folder
- [x] `f-zsgkva` Delete track reports files it skipped behind a link as restored
- [x] `f-jbk6ry` track-branches doc omits the linked-folder refusal in Delete track
- [x] `f-vsk4zw` Delete track: report only the files really restored, and document the 409 for a ticked file behind a link
- [x] `f-9b9h5x` Close the three Inbox items this supplanted-run guard already covers
- [x] `f-3c2hhy` Web viewer may count xterm's automatic replies as a use after another viewer resizes
- [x] `f-19o6pd` Delete track says "nothing was changed" after a rollback that skipped a snapshot behind a link
- [x] `f-2lpl1r` Delete track re-resolves every other track's spec link once per spec
- [x] `f-dk14f8` Held size survives the phone's own Revive
- [x] `f-umoe9w` Grid change while the size is held is not marked outsized
- [x] `f-0dry0q` Android held size: a user's own attach or revive takes the size at once, and a grid change while held marks the session outsized
- [x] `f-m4wb0r` Say It Right treats cursor-position and status replies as typing
- [x] `f-3ixcku` Manager keystroke filter misses some terminal replies
- [x] `f-yvk0k8` Mouse hover may re-attach an outsized web viewer
- [x] `f-8yy5vr` Treat terminal replies and mouse-motion reports as not typed everywhere: say panel, manager activity, viewer resync (one shared classifier)
- [x] `f-r5bnow` Three separate patterns for terminal automatic replies
- [x] `f-l8n235` Delete track dialog never tells the user a ticked file was not restored
- [x] `f-s4v7dd` Delete track tells you which ticked files it did not restore, in the success message and in the 409
- [x] `f-vxrlyt` Delete track's revert-conflict 409 says nothing was changed after factory units were cancelled
- [x] `f-k1zhu3` A failed git restore in Delete track can surface as 'conflicts with later work'
- [x] `f-bnejjp` Web terminal may drop mouse reports for programs using the non-SGR mouse encoding
- [x] `f-x4018t` Delete track's revert-conflict 409 tells the truth: names the units it already cancelled, and a failed restore instead of 'later work'
- [x] `f-64yfhf` Delete track's list of files that were not restored disappears after 6 seconds
- [x] `f-41v1zj` Android: a use while another session's attach is pending drops the outsized mark without replaying
- [x] `f-gp8p4m` Android: using the phone on a stopped session with an outsized mark shows "Session not found"
- [x] `f-opn4cp` Android SessionStore.used(): skip a session that isn't live, and keep the outsized mark unless the pending attach is for this session
- [ ] `f-drmj1n` Delete track's revert rollback does not check that revert --abort and reset --hard succeeded
- [ ] `f-szzs9t` Delete track's 409 blames git for a file skipped behind a link
- [x] `f-q527p1` track-attribution test cleanup can fail with EPERM on Windows
- [x] `f-x6s4j4` Android: typing into a session another viewer stopped still sends terminal.data
- [x] `f-00f2xz` Android: outsized mark survives reviving the open session from the phone
- [x] `f-wux06r` Android: foregrounding the app can re-attach a session another viewer stopped
- [x] `f-uie5j1` Other tests' temp cleanups can fail with EPERM on Windows too
- [x] `f-iyyq1x` Android: files uploaded while a session is stopped elsewhere are dropped without a word
- [x] `f-77brum` Android: the Revive bar blames a server restart for a session another viewer stopped
- [x] `f-5qz808` Android, session stopped by another viewer: say so when a share or upload can't be pasted, and word the stopped bar neutrally
- [x] `f-p7ietb` Other git-heavy test suites still clean up with a plain rmSync that can fail with EPERM on Windows
- [x] `f-frpiau` Android: sharing into a stopped session that isn't the open one revives it without asking
- [x] `f-3p2mq9` Android: a share arriving while the open session is re-attaching after a reconnect is silently dropped
- [x] `f-p02rza` Android shareTo(): never revive a stopped session to paste, and don't drop a share while the session is re-attaching
- [x] `f-3c3508` Android: a share or upload into a stopped session that isn't the open one revives it and types ahead of `claude --resume`
- [x] `f-lsakaw` Android: a share or upload finishing during a reconnect is still dropped silently
- [x] `f-hr3wfq` Held-folder test in retry-remove.test.ts races a 300 ms timer
- [x] `f-lv7usw` Android Paste key loses clipboard text while the open session is re-attaching
- [ ] `f-9d7jlm` Test suites without real git repositories still clean up with a plain rmSync
- [x] `f-kb629k` Held Android share survives create, fork, Resume, revive or delete and pastes later
- [x] `f-cktmhr` Android: a late refusal of the old re-attach drops a share meant for another session
- [x] `f-qglp5n` Android held share: give it up when another session is shown or the open one is deleted, and match SESSION_ERROR to its own request
- [x] `f-lnnlwz` Held-share code conflicts with f-p02rza on main: check the merged result
- [x] `f-976ybq` Exclude .tmp files from the recent projects dropdown and stop them being opened
- [x] `f-82anib` Dotless temp folders (tmp.XXXX) can still be listed as recent projects

## Track: Factory page redesign
- [x] `f-5quljx` P1 Needs you and stage picker — decisions inline on cards, hidden when empty; six stage tabs with counts list the selected stage's units; side panel with capacity, report and merge queue → project/factory-page-redesign.md
- [x] `f-lrr7qp` P1 Docked detail pane — the drawer becomes a right-hand pane beside the board with stage dots and every current view (review, question, triage, mockup, merge, cancel, claims) → project/factory-page-redesign.md
- [x] `f-iabd7z` P2 Undo on decisions — Approve, Answer, Build it, Send back and triage apply at once and send after a 5 s Undo toast; flushed on leave → project/factory-page-redesign.md
- [x] `f-tco9ro` P2 Flow view — Board / Flow toggle; one lane per track with each unit at its stage, remembered per browser → project/factory-page-redesign.md
- [x] `f-6emftr` P2 Phone layout — You / Flow / Done tabs, B's stage view as Flow, bottom sheet for the detail pane, full-screen Add work → project/factory-page-redesign.md
- [x] `f-2plxcw` P3 Start now — `POST /api/factory/items/:id/start` claims a ready item for a free seat ahead of priority; button on Ready rows → project/factory-page-redesign.md

## Track: Factory board: back to columns
- [x] P1 Revert the redesign — `git revert -m 1 ce0eff0` and `033c1d5`; six columns and the overlay drawer return, Start now and Undo go; image attachments in Add work re-applied → project/factory-board-columns.md
- [x] P2 Phone button tuning — at ≤640px header and drawer buttons 36px tall, Refresh as an icon, status chips on their own line → project/factory-board-columns.md

## Track: Factory track lanes
- [x] P1 Limits in Settings — every `FactoryLimits` value a global setting (seats total and per project, pause when waiting, plan-usage caps, runaway guard), read on each dispatch pass → project/factory-track-lanes.md
- [x] P1 Lanes in the store and dispatcher — `factory_items.lane`, `lane:<track>:<n>` units claimed by lane, Land/Update refuse while any lane runs → project/factory-track-lanes.md
- [x] P1 Lane worktrees and merges — each lane branches from the track branch and merges back through the queue; ticks at that merge; track worktree merge-only while lanes run → project/factory-track-lanes.md
- [x] P1 Split on send — unlinked feature groups become lanes with no approval step; Settings switch, `--lane`/`--after`/`--one-agent`, ▾ Send as one agent → project/factory-track-lanes.md
- [x] P2 Track review after the last lane — combined diff reviewed under the review mode, then Land as usual → project/factory-track-lanes.md
- [x] P2 Lanes on the board — lane cards, why a track split or stayed whole, split by hand while in Ready with warnings → project/factory-track-lanes.md
- [x] P2 Protocol — lane fields in `shared/protocol.ts`, the fixture and `Protocol.kt` → project/factory-track-lanes.md

## Track: Factory run telemetry
- [x] `f-rkzy95` P1 Haiku price and feature id per run — `claude-haiku-5-5` in `prices.ts`; every features run records the feature id it works on → project/factory-run-telemetry.md
- [x] `f-9mx9mi` P1 Run metrics — per run tokens, cost, start and peak context, fresh/resumed/cold, queued minutes; unit totals; on the board payload → project/factory-run-telemetry.md
- [x] `f-48nozm` P1 Check results as data — self-review and review verdicts with severity and title stored per run, run and sent-back counts per step, loop check on repeated findings → project/factory-run-telemetry.md

## Track: Review follow-ups
- [x] `f-l6g8m4` P1 Intake source — run, unit, stage, severity, file and line recorded on every filed item → project/review-follow-ups.md
- [x] `f-ebhtrd` P1 Follow-ups endpoint — `POST /api/agent/factory/followups` and a board route, `cr factory followup`, skill section; always lands in triage → project/review-follow-ups.md
- [x] `f-qccgol` P2 Duplicate groups — deterministic grouping beyond exact titles, merge duplicates → project/review-follow-ups.md
- [x] `f-3cchlk` P2 Backlog stays findable — backlogged triage items listed in the payload, Send to factory / Back to triage → project/review-follow-ups.md
- [x] `f-kioqfw` P3 Review files non-critical approve findings into triage → project/review-follow-ups.md

## Track: Factory fresh handoffs
- [x] `f-6a2n92` P1 Fresh session per track feature — handoff of spec, diff stat and the previous feature's notes → project/factory-fresh-handoffs.md
- [x] `f-0eoa5c` P1 Fix and review-fix fresh from findings and diff → project/factory-fresh-handoffs.md
- [x] `f-eougcx` P2 Start fresh instead of a cold resume — `coldResumeAfterMinutes` (default 55) in Settings → Factory project/factory-fresh-handoffs.md
- [x] `f-nmv2og` P3 Summary fresh from the diff on a configurable model → project/factory-fresh-handoffs.md

## Track: Factory seats
- [x] `f-11pkpu` P1 Seats — one setting replacing seats, seatsPerProject and the factory's maxConcurrent; held only while an agent runs; seats, limits and run state on the payload → project/factory-seats.md
- [x] `f-nd85b8` P2 Back-to-back — a unit's next step takes the next free seat so its cache stays warm → project/factory-seats.md

## Track: Factory context controls
- [x] `f-6ec3bj` P2 Context cap and compaction for factory runs → project/factory-context-controls.md
- [x] `f-8odgyi` P2 Structured brief and parsed report — unanswered criteria block the merge → project/factory-context-controls.md
- [x] `f-14iwci` P3 Split large features runs and size the step timeout → project/factory-context-controls.md

## Track: Factory board v2
- [x] `f-af4613` P1 Header — seat meter with tooltip, today's tokens per model, Settings window → project/factory-board-v2.md
- [x] `f-vl5hz6` P1 Columns and cards — status dot, short status, step bar, current model, copy id → project/factory-board-v2.md
- [x] `f-5mqmzl` P1 Drawer — Overview with stepper and fix rounds, Runs, Decision with File follow-up → project/factory-board-v2.md
- [x] `f-s021nd` P2 Triage column — source context, ×N duplicates, Open backlog panel → project/factory-board-v2.md

## Track: Factory board v2 follow-ups
- [x] `f-4g7aor` Show build reports in the board v2 unit drawer with a blocking marker on cards
- [x] `f-6n164m` Show the summary model in the card and drawer model chip during summary runs

## Track: Triage from the CLI
- [x] `f-ovzz9w` P1 Resolve triage items (keep and tick the line, required note on the board) and triage subcommands in cr-session → project/triage-resolve.md

## Track: Workspace factory polish
- [x] P2 Workspace — readable spend with a factory link, hide done tracks, factory status per track and feature, Send ▶ label, ⋯ menus for Delete and features → project/workspace-factory-polish.md

## Track: Factory escalation brief
- [x] P1 Escalation brief — why and how long, verdict and open findings first, changes by area with line counts, Ask an agent; no new agent run → project/factory-escalation-brief.md

## Track: Factory board trims
- [x] P1 Header and cards — 3/15 chip, token tooltip without UTC, ⋯ menu, needs/triage counts with Next, no buttons or repeated text on cards → project/factory-board-trims.md
- [x] P2 Drawer Overview — one cost chip, aligned feature list with copy, Live block copy/open/log controls → project/factory-board-trims.md
- [x] P2 Settings → Factory — wider modal, plain names, help behind ⓘ, unsaved-tab dot, no per-step models project/factory-board-trims.md
- [x] P2 Phone board — one column with a switcher, key bar hidden, 44 px targets, full-screen drawer → project/factory-board-trims.md

## Track: Factory verify retries
- [x] P1 Merge verify retries before it parks — re-run only failed test files outside the diff once; timeout from the last passing run ×2; verify settings → project/factory-verify-retries.md
- [x] P1 Live test counts — stream verify output, parse cargo/vitest counts, push ✓/✕/∑ to the merging card and merge drawer; flaky files over 7 days → project/factory-verify-retries.md

## Track: Factory park history and pause
- [x] P1 Park history — typed reason, start and end per park; live status line on every card (step · elapsed, waits named, didn't start) → project/factory-park-history.md
- [x] P1 Retry for failure parks — failed launch, timeout or kill gets a failure line and Retry in the drawer, not review decisions; shutdown kills requeue → project/factory-park-history.md
- [x] P2 Pause the factory — header switch, running steps finish, "safe to shut down" once idle, persisted → project/factory-park-history.md

## Track: Factory triage list
- [x] P2 Triage list — column folds into counts by source, grouped list with filters, ×N rows, drawer with ‹ ›, Accept primary, Dismiss with undo → project/factory-triage-list.md

## Track: Factory stuck and hold
- [x] P2 Stuck by file — park as stuck naming the file after three rounds of findings on it → project/factory-stuck-and-hold.md
- [x] P2 Reopen cancelled and Add-and-hold — cancelled items back to Triage with history; Hold in Add work → project/factory-stuck-and-hold.md
- [x] P2 Add work form — current project by default, Depth Auto · Quick · Thorough, Mockup first kept → project/factory-stuck-and-hold.md

## Track: Factory UI cleanup
- [x] `f-3560yv` P2 Wrong or late text — waiting items not counted as verifying, a re-run's timeout names its source, merged duplicates leave Cancelled at once → project/factory-ui-cleanup.md
- [x] `f-litm8q` P3 Layout — dot clear of the chip text, step names never break mid-word, long paths wrap instead of scrolling sideways → project/factory-ui-cleanup.md
- [x] `f-dn0can` P2 Settings opens without waiting for the browser's notification prompt → project/factory-ui-cleanup.md

## Track: Factory board shortcut
- [x] P1 Factory board from a session — Alt+F toggles board and session, header button with the needs-you count, opens on the session's own item → project/factory-board-shortcut.md

## Track: Bug reporter
- [x] P1 Report a bug — button and Alt+R, screenshot or attached images, one Triage item under "Bug reports" with its images in the drawer → project/bug-reporter.md
- [x] P1 Report context — view, session, build, page errors and click trail shown before sending and given to the agents, never typed text → project/bug-reporter.md
- [x] P2 Record — 60 s at 2 pictures a second, Mark, at most 8 frames chosen by reason, Play and Show all → project/bug-reporter.md
- [x] P2 Highlight and Hide — hide painted in before upload, on all captures or one, filing waits until each is checked → project/bug-reporter.md

## Track: Factory agent commands
- [x] P1 Fuller factory status — typed stop reason, file, age and the actions that would work per stopped item; `status <id>` adds checks, open report criteria, cost and past stops → project/factory-status-detail.md
- [x] P1 Act on stopped items from the CLI — release with a note, approve, changes, retry, answer; refused for started sessions; notes reach the next agent; who and why kept per stop → project/factory-agent-commands.md
- [x] P2 Sessions skill split — factory commands move to factory.md, so parents that only start children load less → project/factory-agent-commands.md

## Track: Factory manager
- [x] P1 Manager session — one per server, pinned, revived at every boot, its own instructions and notes, runs in the data folder → project/factory-manager.md
- [x] P1 Every project — the manager acts on any project; other sessions stay on their own; no take or start on another account → project/factory-manager.md
- [x] P1 Events and waking it — typed events in a table, `factory events`, one line typed in only when it is idle and not typed into → project/factory-manager.md
- [x] P2 Decision log and UI — a reason on every action, decisions table, drawer line, log view, Manager chip, daily spend recorded → project/factory-manager.md
- [x] P2 Limits and escalation — interventions per item, `factory escalate`, pushes only for escalations while on, pause, Settings section → project/factory-manager.md

## Track: Say It Right
- [x] P1 Panel and insertion — Alt+W reads the prompt, Haiku offers up to six terms, own words and one second set, the choice goes in after the word → project/say-it-right.md
- [x] P2 Ready-made pictures — about 40 pictures by id on the cards, most reacting to the value → project/say-it-right.md
- [x] P2 Draw a missing picture — icon button on a card without one, image or animation, saved for next time, on-off in Settings → project/say-it-right.md
- [x] P3 The underline — marks a vague word while typing, at most once per session, its own setting, off at first → project/say-it-right.md

## Track: Codex sessions
- [x] P1 Test against a real Codex — queued messages to an open session, hooks on Windows, sandbox access to our CLI, resume, reading limits; findings go in the spec → project/codex-sessions.md
- [x] P1 Codex as a session type — agent kind on the session, New session choice, status from hooks, resume after a restart → project/codex-sessions.md
- [x] P1 Codex limits in the sidebar usage box — one line and one expanded section, stale and signed-out states, no tab → project/codex-sessions.md
- [x] P1 Messages between Claude and Codex sessions — a CLI command, delivery both ways, never typed over the user → project/codex-sessions.md
- [x] P2 Start sessions across agents — Claude starts Codex and the reverse, behind a setting, one level deep → project/codex-sessions.md
- [x] P2 Codex as a read-only peer — reviews beside a Claude builder in Codex's own read-only sandbox → project/codex-sessions.md

## Track: Carmille alerts
- [x] P1 Waiting detector — question, permission prompt or 10 s idle, read from Claude's own registry; parent sessions only, one alert per wait → project/carmille-alerts.md
- [x] P1 Alert service — MCP Events listener on its own port inside the server, renewed subscriptions, signed delivery, payload of session id, name, request id, wait type and start time only → project/carmille-alerts.md
- [x] P1 Tunnel run by the server — starts with it, restarts itself, secrets as files, never points at 4220 → project/carmille-alerts.md
- [x] P2 Opt-in and Settings — a switch per session, wait types, idle seconds, connection state, last alerts, a test alert → project/carmille-alerts.md
