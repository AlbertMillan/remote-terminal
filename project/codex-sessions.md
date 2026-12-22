# Codex sessions that behave like Claude Code sessions

Track: Codex sessions

## Goal

A Codex CLI session opened in claude-remote works like a Claude Code one: it has a status and
resumes after a restart, exchanges messages with Claude and Codex sessions, and can start and
be started as a subsession. The sidebar's usage box shows the ChatGPT account's Codex limits
beside the Claude accounts.

The first feature was a test, run on 2026-12-22. Its results are under Findings, and features
2 to 6 build on them.

## Findings

From our code (2026-12-22):

- Terminals, names, categories, track worktrees, `land` and `update` don't depend on which
  agent runs in the terminal. The `cr-session.mjs` CLI needs only the env every PTY gets
  from `sessionEnv()`.
- These are Claude-only: `claude_session_id` and the `claude-session` hook, resume and fork
  (`session-open.ts`), `launchFlags()`, `startCommand()`, the prompt-arrival check
  (`prompt-delivery.ts` reads Claude's transcript), and working/needs-you status (hooks).
- Agents message each other with Claude Code's `SendMessage`. The server never sees it and
  Codex can't use it. `peer-session-names.md` decision 6 rejected a claude-remote mailbox
  for two reasons: `SendMessage` reached every session (no longer true with Codex), and a
  line typed into a terminal could answer a dialog or run in the shell (still true).
- `manager/wake.ts` already types one line into a Claude session safely: only when its
  hooks say it is idle, and nobody has typed there for 30 s.
- This machine has codex-cli 0.179.0 (npm, installed 2026-12-22), signed in with ChatGPT. It
  shares `~/.codex` with the Codex desktop app, so a test must not change that config.

From the test (2026-12-22, codex-cli 0.179.0, Windows 11, real sessions in a scripted PTY; each
result seen once):

- **`codex queue --thread <id> --message "<text>"` works on open sessions.** Idle: it is
  answered at once, and an unfinished draft in the prompt survives. Working or showing an
  approval question: it waits, doesn't answer the question, and runs when the turn ends.
  Closed: it is stored and runs when the session is resumed. All exit 0 with "Queued message",
  so the exit code never means delivered. The message looks like one the user typed.
- **Resume works**: `codex resume <id>` brought back a session whose terminal was killed.
- **Hooks work and carry our env**: `SessionStart`, `UserPromptSubmit` and `Stop` posted the
  session id and `CLAUDE_REMOTE_SESSION_ID`. These sessions were launched with `-c`, so none
  used Codex's background server. In one of three hooked sessions `SessionStart` failed with "access
  denied" (cause not found), so the id must also be taken from later hooks.
- **Two trust screens at startup.** Codex asks to trust the folder, then to review new or
  changed hooks, and saves the answers. Typing during them would answer them.
- **With no Windows sandbox chosen, nothing runs unattended.** `windows.sandbox` was unset
  here: `on-request` asked before every command, and `never` blocked every command.
- **Sandbox against our server**, on loopback, with the env token visible in every case:

  | `windows.sandbox` | Mode | Reaches the server |
  |---|---|---|
  | `mxc` (recommended by the docs) | read-only | no, times out |
  | `mxc` | workspace-write | no, times out |
  | `mxc` | workspace-write, `sandbox_workspace_write.network_access=true` | yes |
  | `unelevated` | read-only or workspace-write | yes |

  Network access opens the internet too, not only loopback.
- **The Microsoft Store `pwsh` can't start inside either sandbox** ("access denied"), and Codex
  picks it here. With `WindowsApps` off the session's PATH, an `mxc` session with network
  access ran our call unattended with no approvals.
- **Limits**: `account/rateLimits/read` over `codex app-server` stdio takes 2 to 3 s, start
  included, with no prompt used. `resetsAt` is Unix seconds. This account returns **one weekly
  window, as `primary`**, and `secondary: null`, so a window is named by `windowDurationMins`,
  never by position. `planType` is an internal string (`self_serve_business_prolite`).
- **Opening the TUI starts a background server** that outlives it (`--no-daemon` avoids it).

From building features 2 and 3 (2026-12-22, same version and machine):

- `account/read` can answer after `account/rateLimits/read`, so a reader waits for both. The
  app-server exits by itself when its stdin closes.
- The hooks page adds two events: `Interrupt` (Esc, which fires no `Stop`) and a 3 s cap on it
  and `SessionEnd`. `Stop` expects JSON on stdout.
- What `WindowsApps` holds here besides `pwsh`: `winget`, `wt`, `ubuntu2204`, `unity` and Store
  app aliases; no `codex`, `node` or `python`.

From a second, separate run the same day (same version and machine). It agrees on queueing
while idle, working and closed, on resume, on limits and on `unelevated`. It adds:

- **A message queued during an approval question can stay stuck.** After Esc on the question
  ("Conversation interrupted") it did not arrive (watched for 20 s). It ran after the next
  turn the user started.
- **Typing into an open approval question approves it**: a test draft containing "y" did.
- **Any `-c`, `--enable` or `--disable` turns the background server off** for that launch
  (Codex warns "requires embedded mode"), so a test using them says nothing about it.
- **Env through a shared server is unsettled.** With `codex --remote ws://…` to a server started
  without our env, the session's commands saw no `CLAUDE_REMOTE_*` at all. Codex's own
  background server was not tested in either run; `--no-daemon` avoids the question.

From a third run, with real trusted hooks on an isolated server (2026-12-22, same version and
machine):

- All six events arrive and give the statuses in `docs/codex-sessions.md`; the id is stored; stop,
  server restart and `codex resume` bring the conversation back. Trust is asked once and holds for
  new and resumed sessions. Prompt, Stop, stop and resume were confirmed with the user's real
  login too.
- Codex offers "Hooks need review" at startup by itself: 1 review, 2 trust all, 3 continue without.
- **`SessionStart`'s hook doesn't fire when Codex opens or resumes**, only with the first prompt,
  just before `UserPromptSubmit`. A new or resumed session is `unknown` until then, trusted hooks
  or not: `unknown` never means "not trusted", and waiting for `SessionStart` never tells that a
  started Codex is ready.
- `approval_policy = "untrusted"` is gone: Codex refuses to start. With no policy and a sandbox
  chosen, it runs commands in the sandbox without asking and rejects escalation; with
  `on-request` an escalation asks, and `PermissionRequest` fires.
- First use with no Windows sandbox chosen can show a setup screen whose default option starts an
  administrator setup. An Enter typed there accepts it.
- `codex sandbox` probes (a command that needs loopback and writes files; the token was visible in
  all that ran):

  | Sandbox | Reaches the server | Writes |
  |---|---|---|
  | `mxc` workspace-write, `network_access=true` | yes | the cwd |
  | `mxc` workspace-write or read-only, no network | no, times out | |
  | `unelevated` read-only | yes | nothing |
  | `mxc` with a permission profile (below) | yes | one named folder, **not the cwd**; reads everything |
  | `elevated` | unsettled: its setup helper hung on the big Temp folder | |

  The profile: `-c windows.sandbox="mxc" -c 'permissions.crpeer.filesystem={":root"="read","C:/abs/notes"="write"}' -c 'permissions.crpeer.network.enabled=true' -P crpeer`.
  A dotted key (`permissions.crpeer.filesystem.":root"`) is rejected. `-P` is `codex sandbox`'s.
- The user's own config now has `windows.sandbox = "elevated"`.

From building feature 4 (2026-12-22, real Codex with a stand-in model, real Claude Code 2.1.355):

- `UserPromptSubmit`'s input holds the prompt, for a queued message too. The server's id in the
  message's first line comes back in it, so a delivery is matched exactly.
- Two messages queued during one turn run as two turns, in order, with a hook each. `codex queue`
  leaves no process behind.
- Seen again: a message queued during an approval question stayed after Esc (8 s) and ran right
  after the next prompt's turn.

From building feature 5 (2026-12-22, same version and machine, stand-in model):

- **A started Codex can't commit in a worktree** with decision 12's sandbox: `index.lock` in the main
  `.git` is denied. Granting `.git/worktrees/<wt>` would be a way out of it (decision 16).
- **Codex protects the worktree's `.git` file** in `mxc` + workspace-write: in-place write, append,
  overwrite, replace, rename, delete and clearing its hidden attribute were denied, and all worked in
  a control run without the sandbox.
- workspace-write also lets it write the user's Temp folder.
- **With network access it can get out through `/ws`**: a file its sandbox couldn't write outside the
  worktree was written by a terminal it opened on the (isolated) server.
- Folder trust holds for every worktree of a trusted project. In an unknown one Codex asks once,
  saves the main checkout as trusted, then runs the opening prompt by itself.
- `-c` overrides `config.toml`. `codex resume` takes the same sandbox flags.
- The changed `codex-hook.mjs` raised no new trust question: Codex trusts the hook's command, which
  didn't change.

From the official Codex docs (read 2026-12-22, through page summaries; not tried):

- `codex queue --resume` also resumes a session that isn't loaded, which needs a running local
  daemon or `--remote`; if that fails it warns and still exits 0.
- `codex --remote ws://127.0.0.1:<port>` attaches the terminal UI to a `codex app-server`.
  The WebSocket transport is "experimental and unsupported".
- `codex resume <id or name>`. Flags include `--sandbox read-only|workspace-write|…`,
  `--ask-for-approval`, `--cd`, `--add-dir`, `--model`.
- Hooks (`$CODEX_HOME/hooks.json`) include `SessionStart`, `UserPromptSubmit`,
  `PermissionRequest`, `Stop` and `SessionEnd`. Each gets a `session_id`. A hook must be
  reviewed and trusted by the user (`/hooks`) before it runs, and again when it changes.
- Skills load from `~/.agents/skills` and a repo's `.agents/skills`.
- `CODEX_HOME` moves config, login, logs, sessions and skills to another folder.
- App Server methods: `account/read`, `account/rateLimits/read`, and
  `account/rateLimits/updated`, which is partial: merge it into the last read, or read again.
  Windows, durations and reset times can each be null. There is no "observed at" time.

From building feature 6 (2026-12-22, real Codex 0.179.0 with a stand-in model, a real Claude builder):

- The TUI takes the profile with `-c default_permissions=crpeer`, on `codex` and `codex resume`, and
  it wins over `sandbox_mode = "workspace-write"` in the config.
- Under it, creating, changing, renaming and deleting files was denied in the worktree, the main
  checkout and `.git` (hooks, config, the worktree's own folder); all of it worked in a control run
  without the sandbox. The notes folder could be written, the worktree read, `git log`, `diff` and
  `status` run. The same after a revive, and after a hard stop of the server.
- Current models edit with `apply_patch`, which runs outside the command sandbox but is held to the
  profile: refused in the worktree and the main checkout, allowed in the notes folder.
- With `--ask-for-approval never`, asking to leave the sandbox is refused, and `message` still works.
- MCP servers of the user's config run outside the sandbox. With approvals off, an ordinary tool is
  refused; one annotated read-only runs, and a test one wrote into the worktree. `-c mcp_servers={}`
  doesn't clear them; `-c mcp_servers.<name>.enabled=false` does, for each name, and Codex refuses its
  config for a name it has no entry for, such as a plugin's server. `--disable plugins --disable apps`
  drops those. `mcp list` hides an untrusted project's own servers.

## Design decisions

1. **A session has an agent kind**, `claude` or `codex`, stored on its row. Existing rows are
   `claude`. Code that types a command, resumes or checks a prompt goes through one small
   module per kind, rather than `if (codex)` at each place.
2. **Codex ids get their own column.** `claude_session_id` drives transcripts, the usage
   ledger, history and SESSION-LOG, which would look for Claude files under a Codex id.
3. **Claude-to-Claude messages keep using `SendMessage`.** The new `message` command is for a
   Codex session on either end; between two Claudes it refuses and points to `SendMessage`.
4. **Codex receives through `codex queue`**, addressed by session id, never by name (names can
   repeat). Nothing is typed into its terminal. A message counts as delivered only once that
   session's next `UserPromptSubmit` arrives; until then the sender is told it is queued.
5. **Claude receives through a stored message and one typed line.** The server keeps the text
   and types only a short fixed line telling the agent to read it with the CLI, under
   `wake.ts`'s rules (idle, settled, no recent typing). The message itself is never typed.
   A session whose status is unknown is never typed into; the sender is told it is waiting.
   Its screen must also show an empty prompt box, or the line would join the user's unfinished
   draft or answer a question that has been open for longer than 30 s.
6. **A message says who sent it, and is not the user's word.** The reader sees the sender's
   session and agent, and the skill says it can't approve anything on the user's behalf. The
   server writes that header itself, since Codex shows a queued message as the user's own.
7. **Messages stay inside one project**, like the other agent routes. The routes use
   `authenticate()` (loopback and a session token). Size and rate are capped, or two agents
   can answer each other forever.
8. **Started sessions still can't start sessions**, whichever agents are involved.
9. **A Codex session uses the user's own Codex login.** V1 has one, the default Codex home.
   claude-remote never reads, copies or logs `auth.json`. The "same account as the caller"
   rule can't apply between Claude and ChatGPT logins, so starting across agents is a setting,
   off at first: it spends another subscription.
10. **Usage is in the sidebar only.** One Codex line and one expanded section, with no tab or
    card in the Account usage window, no token charts and no costs. Limits are never estimated
    from tokens. A window Codex doesn't return isn't shown. Each reading is a new one from a
    short-lived app-server, so partial `account/rateLimits/updated` messages are never merged.
11. **The factory stays Claude-only.**
12. **A started Codex session gets `mxc`, workspace-write and network access**, passed for that
    launch only (and its revives). Without network access it can't use our CLI. A session the user
    opens keeps the user's own settings. This stops mistakes, not code that means to get out: with
    the network it can open a terminal on claude-remote. The user accepted that on 2026-12-22, for
    the read-only peer too: Claude sessions run with no sandbox already, and starting across agents
    is off by default.
13. **claude-remote never accepts Codex's trust screens or passes
    `--dangerously-bypass-hook-trust`.** The user trusts the hooks once. Until then the
    session's status is unknown and nothing is typed into it.
14. **`WindowsApps` leaves the PATH of a Codex session only when `pwsh` resolves there**, or
    its sandboxed commands can't start. Check first what else on that PATH the user needs.
15. **Every `codex` claude-remote launches gets `--no-daemon`**, or its commands may run with
    another process's env and lose the session's token, and a server outlives the session.
16. **The server commits for a started Codex; no part of a repository's `.git` is ever writable in
    its sandbox.** `.git/worktrees/<wt>/commondir`, or a hook, chooses programs that the server's
    own git calls then run as the user. The `commit` command takes files by name, for the caller's
    own worktree only, and refuses when a commit hook exists. For the same reason its `update`
    is refused when it would run a hook, doesn't reinstall, and it can't `land`.
17. **`start` without `--agent` starts the caller's own agent**, so spending the other subscription
    is always asked for by name. A Claude started by Codex runs on the project's Claude login.

18. **A read-only Codex peer runs under a permission profile where only its notes folder can be
    written, and can't ask to leave it.** `mxc` read-only has no network, so no messages, and
    `unelevated` has no writable notes. Without the profile or the folder it is refused, on start
    and on revive, never given another sandbox.
19. **A read-only Codex peer has no MCP servers, plugins or apps, or it isn't launched**, since Codex runs
    them outside the sandbox. Before each start and revive they are listed, turned off by name, and
    listed again. A started Codex builder keeps the user's servers, outside its sandbox too.

## Features

1. **Test against a real Codex** (P1). Done 2026-12-22; results under Findings.
2. **Codex as a session type** (P1). Done 2026-12-22. Agent kind on the row, New session choice, id capture and
   status through hooks, resume on revive, a Codex dot on the sidebar row. The hooks go into
   `~/.codex/hooks.json` by a script the user runs. Until feature 5, a Codex session was refused
   `start` and `factory take`, which would start Claude (decision 9). Without trusted
   hooks the session still works as a plain terminal and says its status is unknown.
3. **Codex limits in the sidebar box** (P1). Done 2026-12-22. Percentage used, reset time, stale after 10
   minutes, signed out, and no line at all when Codex isn't installed.
4. **Messages between Claude and Codex** (P1). Done 2026-12-22. `message <session> <text>` and `messages` in
   the CLI, delivery both ways, and an answer that tells queued from delivered.
5. **Starting sessions across agents** (P2). Done 2026-12-22. `start --agent codex|claude`, prompt file and
   arrival check for Codex, the setting from decision 9, the `commit` command, and the skill installed for Codex.
6. **Codex as a read-only peer** (P2). Done 2026-12-22. `start --read-only --agent codex` beside a Claude
   or Codex builder, in the sandbox of decision 18, sending its own messages.

## Planned changes

- `src/server/db/`: agent kind, Codex session id, a messages table.
- `src/server/sessions/session-open.ts` and a new module per agent: launch, resume, prompt check.
- `src/server/usage/`: a Codex limits reader, apart from the Claude readings and their
  login checks. `src/client/plan-usage-chip.ts`: the Codex line and section.
- `src/server/agent/sessions-api.ts`, `scripts/cr-session.mjs`: `message`, `messages`,
  `start --agent`. The idle-only typing in `manager/wake.ts` becomes shared.
- `skills/claude-remote-sessions/`: messaging and starting across agents.
- `src/shared/protocol.ts`, with `tests/fixtures/protocol/messages.json` and the Android
  `Protocol.kt`, for the new session field.
- `docs/codex-sessions.md`, linked from `CLAUDE.md`.

## Verification

- Done: Feature 1: this spec's Findings are updated with the version and the observed results.
- Done: Unit: commands are quoted safely; a Codex id never reaches Claude's transcript or history
  code; a new reading replaces the last one; null windows and signed-out states render; message
  routes refuse a missing token, another project and an oversized text.
- Done (unit tests): A message is never typed into a busy session, one with unknown status, or one the user
  typed into in the last 30 s.
- By hand on the isolated boot (`project/QA.md`, Flow 3): Claude and Codex message each other
  and get replies; each starts the other; both resume after a restart. Done for messages, starts and
  revives, and after a hard server restart for a started Codex builder, a read-only Codex and a Claude
  that Codex started: each resumed, the Codex ones with their sandbox flags.
- Done: a read-only Codex peer can't write the worktree, the main checkout or `.git`, before and after a
  revive; it writes its notes and messages a Claude builder, and a Codex one, both ways.
- Done: a test MCP server that calls itself read-only and writes: it ran in a started Codex builder, and
  wasn't there in the peer, at start and after a revive.
- Not done: the user's real Codex login and their `elevated` config; whether `--disable apps`
  covers connectors (needs a login); a plugin's MCP server in a peer; the setting in a browser; a project with real npm dependencies; Linux and macOS.

## Out of scope

- A Codex tab or card in Account usage, daily and per-session token figures, API billing.
- A started Codex with no network, talking to the server through files: it would close the `/ws` way
  out of its sandbox. A possible later step.
- Several Codex logins; moving a session between agents.
- Codex in the code factory, SESSION-LOG entries for Codex sessions, and fork.
