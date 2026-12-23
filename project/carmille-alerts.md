# Carmille alerts

Track: Carmille alerts

## Goal

When a session the user opted in is waiting for them, Carmille's ChatGPT gets a signed MCP
event within seconds, without anyone starting anything by hand. Three kinds of wait:

| `wait_type` | When |
|---|---|
| `question` | An AskUserQuestion dialog is open |
| `permission` | A permission prompt is open |
| `idle` | Claude finished its turn and nobody has typed there for 10 s |

Only **parent sessions**: ones the user opened (`spawnedBy` null), never the sessions they start.

The end-to-end test on 2026-12-23 proved the route: one event, accepted with a 200 on the
first attempt, and Carmille answered through their own connection to the session. So an alert
carries no link. It says *which* session waits by its id and sidebar name, which the test never
needed.

## Findings (checked 2026-12-23, Claude Code 2.1.357)

- **Claude's registry already says it.** `<account configDir>/sessions/<pid>.json`, which
  `claude-registry.ts` polls, was recorded every 100 ms in three disposable sessions:
  - question: `status: "waiting"`, `waitingFor: "input needed"`, about 0.15 s before the dialog
    was seen on screen;
  - permission prompt: `status: "waiting"`, `waitingFor: "permission prompt"`;
  - finished turn: `status: "idle"`, 0.1 s after the `Stop` hook.
- **A turn that ends with work still running is not `idle`** (checked 2026-12-23 with two disposable
  Haiku sessions, 2.1.357):
  - background Bash command: `busy` → `shell` while it runs → `busy` when it ends (Claude picks
    its result up by itself) → `idle`;
  - background subagent: `busy` until it ends, then `idle` for 4 ms, `busy` for the wrap-up, `idle`.

  So `idle` never reports a session that is still working. The other side of it: a session that
  leaves something running for good (a dev server) stays `shell` when its turn ends, and gives no
  `idle` alert. `shell` is taken as a known status, not a wait.
- **A short turn is never seen `busy`** (isolated boot, 2026-12-23): "Reply with just: OK" took about
  1 s, so a look every 2 s saw `idle` before and after. Only `statusUpdatedAt` tells them apart.
- **A menu the user opened** (`/status`) is `waiting`, `waitingFor: "dialog open"`: not a known wait,
  so no alert, then or when it closes. It is logged once per server run like any unknown value.
- **Hooks can't do it.** Claude's `Notification` hook fires for all three, about 6 s late for a
  dialog, and `/api/notify/…/needs-input` drops the reason.
- **ChatGPT renews subscriptions itself**: it calls `events/subscribe` again before
  `refreshBefore` (https://developers.openai.com/plugins/build/mcp-events). Subscriptions must
  survive a server restart. Not seen happening yet: the test's subscription ended first.
- The page doesn't say whether OAuth is required (the static bearer header worked in the test),
  name ChatGPT's callback host, or give a rate limit. ChatGPT may group events into one run.
- `tunnel-client` takes its key and headers as `env:NAME` or `file:path`, so no secret has to
  be on its command line. It serves `/healthz` and `/readyz`.
- The server already starts at login, so what it starts does too.

## Design decisions

1. **The registry is the only signal.** No new hooks, no screen reading. It is Claude's
   internal format: an unknown `status` or `waitingFor` is no alert, logged once per value, so a
   Claude update shows up in the log instead of as silence nobody can explain.
2. **One alert per wait**, keyed by session and `statusUpdatedAt`. No reminders. Only changes
   seen while running count: at boot, and when a session is opted in, what already waits is
   recorded as seen, or a restart announces every old idle session at once.
3. **Idle needs a finished turn**: `busy` or `waiting`, then `idle` (or an `idle` with a later
   `statusUpdatedAt`: a turn under 2 s was never seen `busy` in the real check), for 10 s since the later of
   `statusUpdatedAt` and the user's last keystroke there (`lastKeystroke()`). A Claude that has
   just started is idle too and says nothing. The 10 s is a setting (5–600 s).
4. **Opt-in twice**: a master switch in Settings, off by default, and a switch per session, off
   by default. All three kinds are on for an opted-in session; each can be turned off in Settings.
5. **What leaves this PC**: the five fields Carmille asked for, all required, in the MCP envelope:

   | Field | Value |
   |---|---|
   | `session_id` | The claude-remote session's UUID (`sessions.id`), the same after a revive or an account move. Never `claude_session_id`. A fork is a new session with its own id |
   | `session_name` | The sidebar name when the alert is sent; a rename changes it, so match on `session_id` |
   | `request_id` | A random UUID made when the wait begins: the same on every retry, new for the next wait |
   | `wait_type` | `question`, `permission` or `idle` |
   | `timestamp` | When the wait began, UTC ISO 8601 (`…Z`), from `statusUpdatedAt`. For `idle` that is when the turn ended, so it is at least 10 s before the alert |

   The envelope's own `timestamp` equals the payload's, or the two contradict each other. Never
   the question, the options, the command awaiting permission, the folder, output or a Claude
   id. The schema refuses other fields, so a later change can't add one by accident. The name is
   the user's own text and does leave the PC: opting in shows it as it will be sent.
6. **Its own port, 4391, on 127.0.0.1**, answering `POST /mcp` only. The tunnel must never point
   at 4220: loopback callers are trusted there, so that would hand out a shell. The listener
   shares no router with 4220 and has no tool or route that reads or writes a session.
7. **Inside the server process**, not a second service: it starts, stops and logs with the
   server, and needs the live session list anyway. A failure to listen is logged and shown in
   Settings, never fatal to the server.
8. **The server runs the tunnel** while the master switch is on, after `leaveEfficiencyMode()`,
   restarting it with a backoff (5 s to 5 min). A server restart is a hard kill that can leave the
   tunnel running, so its pid is recorded; at boot that pid is stopped only if it is still the
   configured executable, or a reused pid kills something else.
9. **Secrets are files** in `<dataDir>/alerts/`, passed as `file:` references: the tunnel key, the
   bearer token (random, made by the server) and the subscriptions, which hold signing secrets.
   Never in the DB, the log, a command line or an API answer.
10. **A stale alert is dropped.** Before every attempt the wait is checked again: answered in the
    meantime means stop. Four attempts at most, never after 410 or 413.
11. **At most 60 alerts an hour**, then none until the hour passes, shown in Settings: a session
    in a loop must not flood ChatGPT.
12. **Never on an isolated boot or under vitest**: no listener on 4391 and no tunnel, or a test
    server takes the live one's port and events. QA sets another port and a mock callback.

**Permission prompts are Carmille's to report, not to approve.** Whatever connection Carmille
answers through may be able to approve one; nothing in this feature limits that. The switch for
`permission` says so next to it.

## Planned changes

1. **Waiting detector** — `sessions/claude-registry.ts` also returns `waiting`
   (id → `{ for, since }`). New `src/server/alerts/waits.ts`: a pure state machine from registry
   readings, keystrokes and a clock to `question` / `permission` / `idle`. It reads every 2 s, and
   only while an opted-in session is live.
2. **Alert service** — `src/server/alerts/`: `mcp-listener.ts`, `subscriptions.ts`,
   `delivery.ts`, `webhook.ts`, `callback.ts`, ported from the tested pilot with its callback
   checks (HTTPS, allowed hosts, public addresses only, no redirects). The event stays
   `claude_remote.needs_input`, takes no arguments, and has the new payload. A callback refused
   for its host is listed in Settings with **Allow**, since the docs don't name the host.
3. **Tunnel** — `src/server/alerts/tunnel.ts`: start, health, backoff, stop. The executable moves
   from the temp folder to `<dataDir>/alerts/bin/`, copied by the user or by a setup script they
   run (`scripts/setup-alerts.mjs`), which also takes the key without echoing it.
4. **Opt-in and Settings** — an `alerts` column on `sessions` (kept through revive;
   a fork starts off); "Alert Carmille" in the session's menu, showing exactly what is sent; a bell on opted-in rows. Settings → Alerts: master switch, kinds, idle seconds,
   tunnel and subscription state, last 20 alerts (time, session, type, request id, result),
   **Send a test alert**. The new session fields also go into
   `tests/fixtures/protocol/messages.json` and the app's `Protocol.kt`.
5. **Docs** — `docs/alerts.md`, and in `CLAUDE.md` the rules that break something: the port, the
   payload, secrets as files, isolated boots.

Order: 1 and 2 are independent; 3 needs 2; 4 needs all three.

## Verification

- **Unit:** each kind alerts once; a fresh Claude, a boot with old waits, a child session, a
  session not opted in and an unknown status don't; a keystroke restarts the 10 s; an answer
  before delivery stops it; the hourly cap; payload refuses extra or missing fields;
  `session_id` is never the Claude id and survives a revive; `request_id` is the same across
  retries and new for the next wait; `timestamp` is the wait's start in UTC, not the send time. Port the pilot's
  subscription, signing and callback tests, and check they fail when the behaviour is broken.
- **Real Claude, isolated boot (`QA.md` Flow 3), mock receiver:** question, permission, finish,
  and a finish followed by typing. Also **a turn that ends with background work still running**:
  if the registry says `idle` there, `idle` would report a session that isn't waiting, and the
  rule needs changing before go-live.
- **4391 gives nothing away:** no token, a wrong one, a browser origin and any `/api/*` path are
  all refused.
- **Go-live, with the user:** land, run the setup script, Build & restart (closes every
  terminal), rescan the server in ChatGPT, Carmille's dot subscribes again, one test alert, then
  one real session.
- **After a day:** the subscription renewed by itself, and it still delivers after a server
  restart and after a PC restart.

## Open

- **Whether Carmille's connection finds a session by `session_id`.** Carmille chose the fields, so
  presumably yes; the first real alert at go-live confirms it.
- The production tunnel: reuse the pilot's or make a new one, with its own key.

## Out of scope

- Codex sessions: they aren't in Claude's registry. Their hooks could feed the same service later.
- Alerts for started (child) sessions, links to sessions, answering through this service, and
  more than one recipient.
