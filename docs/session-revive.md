# Reviving stale sessions

A session in the left panel renders `(stale)` when its DB row outlived its PTY — `attachable`
is purely "is there a live PTY in memory for this id" (`manager.ts`), so after every server
restart every row is stale. `shutdown()` parks sessions as `idle` rather than `terminated`
specifically so they can come back.

Stale rows carry a **play** button beside Delete. It sends `session.revive` and
`reviveSession()` brings the row back **in place**: same id, name, category, sort order and
scrollback, new PTY in the stored cwd. A new session row is deliberately *not* created — that
was the alternative (reusing `session.open`) and it leaves a dead row behind every time.

- With a `claude_session_id` on the row, `claude --resume` is injected through the same
  `injectCommand()` (as `claude --resume <id>`) the Fork and history-Resume paths use. Without one, reviving just
  respawns the shell — useful on its own, and the button's tooltip says which you get.
- `_initSessionPty()` installs a **fresh, empty** `ScreenMirror` and `getScrollback()`
  prefers the in-memory one, so revive explicitly seeds it from `restoreScrollbackRaw(id)`,
  at the cols/rows it was drawn at. Without that seed the scrollback persisted at shutdown is
  silently dropped on first attach. It is empty after a hard kill, since `persistScrollback`
  only runs on graceful shutdown.
- **Scrollback is a screen snapshot, never the raw PTY log.** `ScreenMirror`
  (`screen-mirror.ts`) is a headless xterm.js fed every byte and resize in order; attach sends
  its serialized screen. A raw log of ConPTY output (absolute moves, relative repaints,
  whole-screen redraws at whatever size the PTY had then) replayed in one go at the latest
  size puts bytes in the wrong cells: Claude Code's tables and spinner frames pile up above
  the last attach. Attach subscribes and queues its snapshot in one tick, holding live output
  until the snapshot is sent (`heldData`), so no byte is lost or doubled. Rows stored before
  this format are raw logs; `storedToReplay()` tells them apart by `SNAPSHOT_MARKER`.
- **Several viewers share one PTY size.** The last `terminal.resize` sets it. A viewer
  still attached at another size (the PC tab while the phone views the session) gets output
  drawn for the other width, and it lands in its own scrollback in the wrong cells: words
  strewn at multiples of the phone's width, status-line fragments mid-history. So a resize
  that changes the size sends `terminal.resized` to the session's other viewers
  (`notifyResized()`). A viewer of another size marks itself outsized and **re-attaches on
  its next use** (web: focus, visible, pointerdown, wheel, keystroke; app: input, back to
  the foreground), which replays the mirror and sends its own size back. Never at once, or
  two open viewers take the size from each other forever. For the same reason a terminal's
  automatic replies (focus in/out, answers to the program's queries) and mouse-motion reports
  are not a use (`shared/terminal-input.ts`, the app's `TerminalInput.kt`): an idle viewer
  sends them too. The state lives in
  `src/client/viewer-resync.ts` and the app's `ViewerResync.kt`; a fresh snapshot clears it.
  The app does nothing on use while the open session is not live (an attach would be refused
  over its Revive screen), and keeps the mark while another session's request is in flight.
- **Snapshots are replayed at the size they were drawn at, then reflowed** (web client and
  app alike). On the web the fit waits for the write's callback: xterm parses writes later
  but resizes at once, so a fit right after `write()` parses the snapshot at the wrong size.
  The backpressure catch-up (`CATCH_UP_RESET` + snapshot, `terminal-output.ts`) is drawn at
  the PTY's size too: an outsized viewer replays it at the size `terminal.resized` named and
  reflows locally (`fitLocally()`, `replayAt()`), without sending a resize.
- **No `maxSessions` check for a stale row.** A stale row is already `status != 'terminated'`
  and so counts toward `countActiveSessions()`. Re-checking the cap here would make every
  session unrevivable after a restart at the limit.
- **A `terminated` row with a `claude_session_id` is revivable too**, and takes a slot
  (`assertSessionSlot()`), since terminated rows aren't counted. `terminated` only means the
  shell exited while the server ran, and a Windows reboot does exactly that: it kills every
  shell (exit `0xC000013A`) before the server, which gets no `SIGTERM` there, can run
  `shutdown()` and park them `idle`. So the sessions in use at reboot were the ones locked
  out. Refused: a terminated plain shell (nothing to resume), and one whose transcript Claude
  Code has since deleted (`cleanupPeriodDays`) — terminated rows linger for months, and a
  revive would otherwise leave a slot-holding shell with a failed `claude --resume` in it.
  It keeps its struck-through look and no `(stale)` label; only the play button appears.
- **The rule lives in one place**, `reviveRefusal()` (`sessions/revivable.ts`): revive throws
  its reason, and `sessionToInfo()` sends `revivable` so the client never re-derives it.
  Only terminated rows cost a transcript lookup; live ones are refused before it.
- **A shell that exits while the server runs is replaced in place.** It stays in memory as
  `terminated` (its scrollback attachable), and revive swaps in the new PTY: it seeds from
  the exited buffer (only Windows persists one at exit), keeps `connectedClients`, and
  leaves the id's data/exit listeners alone, so attached browsers see the new shell.
  `onAnyExit` → `broadcastSessionRow()` sends every sidebar a `session.updated` row at
  exit, so the button appears without a reload; `session.terminated` would also close the
  watcher's terminal.
- Forks are refused: `cleanupOrphanedForkFiles()` unlinks their transcript at boot, so there
  would be nothing to resume. A missing cwd is reported by name rather than falling back to
  home, which would resume the conversation in the wrong place.
- The icon is `play`, not the circular arrow — that one is `#refresh-projects-btn` and means
  refresh/retry elsewhere in the app. It reveals on row hover exactly like the Delete button
  beside it. The row carries `cursor: not-allowed`, which the button overrides for itself.

## Telling the other viewers

The reviver gets `session.created` and is attached. Every other client gets the row as
`session.updated` (`broadcastSessionRow(id, reviver)`), since it already lists the session, as
stale: that broadcast is the only thing that tells a viewer its session is back. (A Fork or
history Resume makes a row the others don't have, so they get `session.added`.)

What a viewer of the revived session then does depends on how its shell had ended:

- **Stopped** (detached by the server): the web swaps its Resume prompt for "is running again"
  with **Open terminal**. It does not attach by itself.
- **Exited** (still attached): the web sees the new shell's output as it is.
- **The app**, in both cases, re-attaches when the row goes from not live to live. Live means
  `attachable` **and** not `terminated`: an exited shell's row stays attachable, and judged by
  that alone the app never re-attaches and ignores typing. This re-attach sends **no size**:
  the reviver's stands until the phone is used (input, back to the foreground), or opening
  the app on a desk would reshape the terminal under whoever just revived it. The emulator's
  own answers to the new program's queries are not a use.
  The hold ends at once on the user's own attach, revive or tap on the open session's row. A
  grid change while held (keyboard, rotation) marks the app outsized, as another viewer's
  resize does: its screen no longer matches the PTY, so the next use re-attaches.

## Revived automatically after Build & restart

Settings' **Build & restart** brings back the sessions that were running when it was
pressed; nothing else does (plain Restart, a manual `restart-server.vbs`, a crash, a
reboot). Spec: `project/revive-after-build-restart.md`.

- The old server, after the build passes and the `202` is sent, writes
  `<dataDir>/revive-on-boot.json` (`restartTargets()`: running, non-fork) and then parks
  each as Stop does (`parkForRestart()`: scrollback persisted, row `idle`, no session-log
  entry). Parking is what saves the scrollback: `restart-server.ps1` stops the server with
  `Stop-Process -Force`, so `shutdown()` never runs on a UI restart.
- The new server reads and **deletes** the list in `createApp()`, after
  `configureSessionEnv()` (or the revived PTYs lack the server URL and CLI) and before it
  listens, so the reloading browser finds them live. A list older than 10 minutes is
  dropped: the restart it was written for never happened. A per-session refusal leaves that
  row stale with its Play button. Never on an isolated boot or under vitest. Read-only Codex
  peers, whose MCP check can wait on `codex`, are revived after it listens instead.
- If `restart-server.vbs` fails to spawn, or this process is still alive
  `RESTART_WATCHDOG_MS` (60s) after launching it (the script ran but could not stop the
  server), the old server deletes the list, revives the sessions it parked and allows a
  retry, once whichever comes first. Without the watchdog a restart that silently didn't
  happen leaves every session parked and every retry refused as "in progress".
- Sessions are parked all at once (`Promise.allSettled`): each waits for its own shell's
  exit, so parking one at a time would hold the restart for each slow shell.

## The factory manager comes back at every boot

The manager session (`docs/factory-manager.md`) is the one exception to "only Build & restart
revives": `installManager()` revives it at every boot while it is on, after
`configureSessionEnv()` and the Build & restart revive, in place like any revive. A refusal
leaves its row stale with its Play button. Turning it off saves `enabled: false` before it
parks, so a boot in between never brings it back.

## Stopping a session on demand

The sidebar's Stop button (filled square, in the slot Play takes once stopped) makes a row
stale on purpose: `stopSession()` persists the scrollback on every platform, kills the shell
and parks the row `idle`, the state `shutdown()` leaves it in, so revive needs nothing new.
Spec: `project/stop-sessions.md`.

- Terminate and stop share `teardownPty()`, which drops the session from `activeSessions`
  **before** the kill. A PTY's exit acts only while it is still its id's live PTY: a shell
  reporting its exit past `PTY_EXIT_WAIT_MS` may have been revived in place meanwhile, and
  acting on the id would revoke the new token and mark the new row `terminated`.
- The sessions it started (`spawned_by`) stop first; a fork is refused (it could not come
  back). The handler passes the `stopTargets()` list it checked for viewers to `stopSession()`.
- Each session's browsers are detached in `beforeKill`, after its scrollback is saved: a
  stop failing part-way leaves the sessions it did not reach running and attached. The
  handler broadcasts every target in a `finally`, stopped or not.
- A stopped row still counts toward `maxSessions` (it is `idle`). A `stopped` status that
  frees the slot would need `assertSessionSlot()` on revive, as `terminated` rows get.
- The handler refuses with `code: 'viewers'` while another browser is attached; the client
  confirms and resends with `force`. It detaches every viewer, then broadcasts each row:
  a browser whose current session goes non-attachable keeps its output on screen with a
  Resume prompt and sends no input or resize to it.
- On Windows the replayed scrollback is sent, but cmd.exe/ConPTY opens with a clear-screen
  that wipes it from view; revive after a restart behaves the same.

Two review findings are worth not re-introducing:

- A rejected `session.attach` must clear the client's `attachingSessionId` (`handleSessionError`).
  It is otherwise only cleared on a successful attach or a socket close, and the reconnect path
  routinely attaches to a session that went stale during the restart. A pinned flag makes every
  later `attachToSession()` for that id early-return, so the revived session runs with no
  terminal attached and no way back short of a page reload.
- Terminal `cols`/`rows` from any message go through `websocket/validation.ts` before reaching
  a PTY. `session.create` and `terminal.resize` each used to carry their own copy of the bounds;
  `session.open` and `session.revive` carried none.

Covered by `tests/session-revive.test.ts` and `tests/ws-validation.test.ts`.
