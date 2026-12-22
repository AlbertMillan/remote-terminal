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
the server only says, on the session's detail line, that the status is unknown.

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
- It can't start Claude sessions (`refuseCodexCaller()`: `start`, `factory take`): that spends
  another subscription and waits for its own setting. Fork is Claude-only.
- On Windows its terminal's PATH loses the `WindowsApps` folder when `pwsh` resolves there
  (`codex/install.ts`): the Microsoft Store's pwsh can't start inside Codex's sandbox, and Codex
  picks the first one it finds. `winget` and `wt` aren't found in that terminal then; installing
  PowerShell from its MSI makes the change unnecessary, and it stops by itself.

## Status

`scripts/codex-hook.mjs` posts the event, the session id and `SessionStart`'s source to
`POST /api/agent/codex-hook` with the terminal's token, never the prompt or the folder.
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

Known gap: a `codex exec` run inside a Codex session fires the same hooks with the same token,
so its id replaces the outer one until the outer session's next event.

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
