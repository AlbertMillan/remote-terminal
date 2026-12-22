# Codex sessions

A session whose terminal runs the Codex CLI, and the ChatGPT account's Codex limits in the
sidebar. Spec and test findings: `project/codex-sessions.md`. Checked with codex-cli 0.179.0.

## Setup, once

1. From the **main checkout**: `node scripts/install-codex-hooks.mjs` (`--dry-run` shows the
   change, `--remove` undoes it). It adds six hooks to `~/.codex/hooks.json` and keeps every
   other one, with the old file beside it as `hooks.json.bak`.
2. Open `codex`, type `/hooks` and trust them. Codex runs no hook before that, and asks again
   when one changes.

The file is shared with the Codex desktop app: its sessions run the hook too, which exits at
once outside a claude-remote terminal. That sharing is why only the user runs the installer;
the server only says, on the session's detail line, that no prompt has been reported yet.

## The session

- `sessions.agent_kind` is `claude` (plain shells too) or `codex`. What differs between them
  is in one module each, `sessions/claude-agent.ts` and `codex-agent.ts`, chosen by
  `agentFor(row)` (`agents.ts`): which conversation the row holds and the line that resumes it.
- The Codex id is in `codex_session_id`. Every reader of `claude_session_id` (transcripts,
  history, SESSION-LOG, the usage ledger, `ListAgents` names, account moves) looks for Claude's
  files under it, so a Codex row keeps it null: the `claude-session` hook of a `claude` run
  inside a Codex terminal is ignored, as is the Codex hook inside a Claude session.
- New Session offers Codex when `codex` is on the server's PATH (`GET /api/codex`). It types
  `codex --no-daemon`; reviving types `codex resume --no-daemon <id>`. Without an id (the hooks
  never ran) reviving only respawns the shell, and `codex resume` there lists the conversations.
- Its row has a pink dot (`--codex`) where a Claude row has its account's; the usage box names
  Codex in the same colour. Unlike those, it shows with a single Claude account too.
- Codex doesn't run on a Claude login: no preflight, no account warning, no account chip or
  move, not counted among an account's running sessions. The row still has an account, whose
  env a `claude` typed there gets.
- It starts Claude sessions (`start`, `factory take`) only with the user's setting (below).
  Fork is Claude-only.
- On Windows its terminal's PATH loses the `WindowsApps` folder when `pwsh` resolves there
  (`codex/install.ts`): the Microsoft Store's pwsh can't start inside Codex's sandbox, and Codex
  picks the first one it finds. `winget` and `wt` aren't found in that terminal then; installing
  PowerShell from its MSI makes the change unnecessary, and it stops by itself.

## Status

`scripts/codex-hook.mjs` posts the event, the session id, `SessionStart`'s source and the ids of
claude-remote messages in the prompt (below), and whether it is the session's opening prompt, to `POST /api/agent/codex-hook` with the terminal's
token, never the prompt or the folder.
`codex/status.ts` applies it:

| Event | Status | Notification |
|---|---|---|
| `SessionStart` | idle (`compact`: unchanged, it happens mid-turn) | |
| `UserPromptSubmit` | working | |
| `PermissionRequest` | working | needs input |
| `Stop` | idle | completed |
| `Interrupt` | idle | |
| `SessionEnd` | ended | |

The id is taken from every event: `SessionStart`'s hook failed once in the test. The status is
in memory and starts at `unknown` in every new terminal. `working` draws the row's breathing
blue dot; its other glyphs and badges come from the notifications, as for Claude.

`unknown` doesn't mean the hooks aren't trusted: Codex runs none, `SessionStart` included, until
the first prompt after it opens or resumes. So the row says "waiting for its next prompt" when it
has a Codex id (its hooks have run before), and "no prompt reported yet", with how to install and
trust the hooks, when it has none.

Known gap: a `codex exec` run inside a Codex session fires the same hooks with the same token,
so its id replaces the outer one until the outer session's next event.

## Starting across agents

`start --agent claude|codex`; left out, it is the caller's own agent, so nothing crosses by
accident. Crossing, either way, spends the other subscription: `refuseCrossAgent()` refuses it,
naming the setting, until the user ticks Settings → Sessions → Start sessions across agents
(`agentSessions.crossAgent`). `factory take` starts a Claude session, so it counts. The limits are
the same whichever agent: one builder per track, two peers, `maxPerParent`, one level. The factory
and its manager start Claude only.

- **What a started Codex gets**, on start and on every revive (`startedCodexLaunch()`):
  `--sandbox workspace-write --ask-for-approval on-request`, `windows.sandbox=mxc` and network
  access. Its commands run without asking; leaving the sandbox asks. `--mode`, `--mcp` and
  `--account` are Claude's and refused; Codex loads the MCP servers of its own config, and runs them
  outside the sandbox (one whose tool calls itself read-only runs without asking). A read-only peer has none.
- **The sandbox is not a security boundary.** It stops mistakes and stray writes. With the network,
  a started Codex can reach the internet and claude-remote, whose `/ws` takes any local program: it
  can open a terminal there and run anything (tried 2026-12-22: a write its sandbox denied went
  through that way). Treat it like a Claude session, which has no sandbox. The user accepted this.
- **Its prompt** is a file, as for Claude; the line typed only names it. The file opens with the
  server's facts (`agent/prompt-header.ts`): who started it, how to message them, how to commit.
- **Did it arrive** (`codexPromptDelivery()`): only the hook's `UserPromptSubmit` for that prompt
  counts, stored as `sessions.prompt_received_at`. After 90 s without it the session is
  `not-received`, and the screen only words why: the folder question, the hooks review, or nothing
  reported. Without trusted hooks a session that works fine still reads `not-received`.
- **Folder trust is per project, not per worktree.** Codex asks once in a project, trusts the main
  checkout, and asks nothing in any worktree of it. Once the user answers, it starts on the opening
  prompt by itself. claude-remote never answers for them.
- **The Claude a Codex session starts** runs under the project's Claude login (`projectAccount()`),
  as New Session would, after its `preflight()`: the caller has no Claude login of its own.
- **The skill** is installed at boot in `~/.agents/skills` when Codex is installed, by
  `install-skill.mjs --shared-dest`: other tools use that folder, so only where nothing is, or over
  a copy the script made and nobody changed (its hashes are in `.claude-remote.json` beside it).

### A read-only Codex peer

`start --read-only --agent codex`, beside a Claude or a Codex builder, under the same limits as any
peer (docs/session-orchestration.md, "Read-only peers beside a builder").

- **Its sandbox** (`peerCodexFlags()`) is a Codex permission profile: everything can be read, only
  the track's notes folder written, with network access for `message`. `default_permissions` picks it
  and wins over a `sandbox_mode` in the user's config (tried). It holds for commands and for Codex's
  own patch tool. Its Temp folder is a private one the sandbox makes.
- **It can't ask to leave the sandbox** (`--ask-for-approval never`): a user's yes would write the
  builder's worktree. `message` needs no approval, both ways.
- **The flags follow the row's `access`, on every launch.** With no notes folder (a landed track, or a
  path that can't be typed) the start or revive is refused, before any terminal opens: there is no
  other sandbox to fall back to, since a builder's can write the worktree.
- `commit`, `update` and `land` are refused to it: the server would write for it.
- **It has no MCP servers, plugins or apps, or it isn't launched** (`codex/mcp.ts`). Codex runs those
  servers outside the sandbox, and a tool that calls itself read-only runs without asking: a test one
  wrote into the worktree. No flag turns them all off, and turning off a name Codex doesn't know makes
  it refuse its config. So, before every start and revive: `codex mcp list` without plugins and apps,
  each enabled name turned off by a flag, then the list again with the session's own flags, which must
  show none. The second list runs as if the folder were trusted: until the user trusts it, Codex hides
  the servers of the project's own `.codex/config.toml`, and would load them after the trust question.
  Such a start is refused, saying to open Codex there and trust the folder first. The list can hold
  tokens, so only names and on/off are kept, and no error quotes it.
- A revive waits for that check, so it goes through `sessionManager.reviveChecked()`;
  `reviveSession()` alone refuses a started Codex session. After Build & restart these come back once
  the server listens (`slowToResume()`), or a hung `codex` would keep every browser waiting. A browser
  that closed during the wait is not attached; one whose user opened another session stays there.
- `list` and the start's answer give its `mcpServers` as `[]`; null, a builder's, is all of the config's.
- **It guards against mistakes; it is not a security boundary.** The `/ws` way out above is open to it too.

### Commits

A worktree's index, objects and branch are in the main checkout's `.git`, outside a started Codex's
sandbox. No part of it is made writable: `.git/worktrees/<name>/commondir` says where git finds its
config, and a config can name programs, which the server's own git calls would then run. Codex
protects the worktree's `.git` file itself: writing, renaming or deleting it is denied (each works
without the sandbox).

So `cr-session.mjs commit [--message-file <file>] <path>...` has the server commit
(`codex/commit.ts`): only for a started Codex builder, only in its own track's worktree, only the
files named, literally. It takes the project lock and refuses during a merge, or when the `.git`
file doesn't point where git put it. It also refuses when the project has any hook a commit runs,
which would run outside the sandbox: the session leaves its files and asks its parent to commit.
A commit still going after 60 s, as one waiting for a signing passphrase would be, is stopped with
its `index.lock` removed, or it would hold the project's lock and block Land.

- `update` from a Codex session merges but never reinstalls (npm would run the worktree's own
  scripts outside the sandbox); it says who should. It is refused, before any git runs, when the
  `.git` file was changed or a hook would run: a relative `core.hooksPath` keeps hooks in the
  worktree, which Codex writes, and `--no-verify` skips only `pre-commit` and `commit-msg`.
- A conflicting `update` changes nothing for a started Codex: resolving one needs `git add`. It
  tells its parent.
- `land` is refused to a started Codex; its parent or the user lands.

## Messages

`cr-session.mjs message <session id or name> "<text>"` and `messages`, for a Codex session at
either end; between two Claudes it is refused, since `SendMessage` does it. Code:
`src/server/messages/`, `codex/queue.ts`.

- **To Codex**: `codex queue --thread <id>`, which works whatever sandbox that session has. The
  text is one argument of a program started without a shell (`codexProgram()` runs what npm's
  `codex.cmd` would run), under a header the server writes: who sent it, that it isn't the user's
  word, how to answer. The text comes last, so it can't add to the header. The server keeps no
  copy. If the command doesn't answer in 20 s Codex may have the text or not: the message stays
  `queued` and the sender is told not to repeat it. While `codex queue` runs, the text is in its command line, which this machine's own
  processes can read.
- **To Claude**: the text is stored, and one fixed line is typed telling the agent to run
  `messages`. Only when Claude's registry says idle, nobody typed there for 30 s, and the screen
  shows an empty prompt box (`readPrompt()`), so never over a draft, a question or a shell. Each
  message is announced once, and is `expired` after 24 h unread, or a session revived weeks
  later would be told of it. A read one's text is dropped after 30 days. If the user types before the line's Enter, the Enter is left out.
- **Delivered is never assumed.** `message` answers `queued` or `waiting`; `messages` shows
  `delivered` once Claude's agent read it, or once Codex's `UserPromptSubmit` names it: the
  header's first line has the message's id, and the hook sends back only the ids it finds. A
  prompt the user types meanwhile has no id, so it is never taken for a delivery.
- **What can't be told**: a message queued while an approval question is open can stay after the
  user interrupts it, until their next prompt; it reads `queued` all along. So does one Codex ran
  with its hooks off, and one queued to a conversation the user has left with `/new`. `delivered`
  means the agent started on it, not that it did anything.
- **Refused**: another project's session, one that isn't running, a Codex session with no id yet
  (no prompt since it was created, or hooks not trusted), over 8 KB, and over 20 messages an hour
  between the same two, both ways together, or two agents would answer each other forever.
- **Sending from a Codex session the user opened** depends on their sandbox. Without network
  access the CLI fails after about 10 s, saying so; claude-remote changes no setting of theirs.
- Texts are never logged, nor put in an error (Node's own spawn error lists the arguments).

## Limits

`GET /api/codex/limits` answers at once with the last reading. One older than 4 minutes starts
a new read in the background: a short-lived `codex app-server`, asked `account/read` and
`account/rateLimits/read` (about 2 s, no prompt used). So Codex is read only while a browser
has the sidebar open.

- Only percentages, window lengths and reset times leave `parseLimits()`. The answers also hold
  the email, ids and an internal plan name: dropped, never logged, not even in an error.
- A window is named by its length. Codex gave one weekly window as `primary` and `secondary`
  null; one it leaves out isn't shown, a null reset time reads "reset time not provided".
- Every reading replaces the last, so Codex's partial `account/rateLimits/updated` is never
  merged. A failed read keeps the last one, whose age shows after 10 minutes.
- States: read, signed out, no allowance (an API key or another provider), no reading yet. No
  line at all when Codex isn't installed.
- They are kept from the Claude readings (`usage/plan-limits.ts`, their login checks and the
  usage page) and the factory never reads them.
