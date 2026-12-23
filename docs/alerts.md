# Carmille alerts

When a session you opted in waits for you, Carmille's ChatGPT gets a signed MCP event within
seconds. Spec, findings and decisions: `project/carmille-alerts.md`. Code: `src/server/alerts/`.

## Set up, once

1. In a normal terminal, in the main checkout:
   `node scripts/setup-alerts.mjs --client <path of tunnel-client> --tunnel-id <tunnel_…>`.
   It asks for the tunnel's runtime key without showing it and starts nothing. Run it again with
   only what changes; Enter at the key keeps the old one.
2. Settings → Alerts → **Send alerts**, Save. The tunnel starts and Connection says what is missing.
3. In ChatGPT, rescan the server and let Carmille subscribe. The first try is refused, since
   OpenAI's docs don't name the callback host: Connection then lists it with **Allow**. Check it is
   OpenAI's, allow it, and subscribe again.
4. **Send a test alert**, then opt a session in with the bell in its header.

## What is sent

`session_id` (`sessions.id`, never the Claude id), `session_name`, `request_id`, `wait_type`
(`question`, `permission`, `idle`) and `timestamp` (when the wait began, UTC). `event.ts` builds it
and refuses any other field. The bell's dialog shows the payload built by that same code.

## Path of an alert

`claude-registry.ts` reads each Claude's own status → `waits.ts` decides whether that is a new wait
→ `service.ts` applies the hourly limit → `delivery.ts` signs and posts it, asking before every
attempt whether the session still waits → the last 20 show in Settings.

- **One alert per wait.** What already waits when the server starts or a session is opted in is old
  news, or a restart would announce every idle session at once.
- **`idle`** needs a finished turn and 10 s (a setting) without typing. A turn that ends with a
  background command running is `shell` to Claude, so it gives no alert until that ends. A session
  that leaves a dev server running therefore never gives an `idle` alert.
- **Polled every 2 s.** A dialog answered between two looks is missed, which is no loss. A turn that
  short is not: Claude's `statusUpdatedAt` moved, so the `idle` is a new one.
- A `status` or `waitingFor` Claude Code did not have before is no alert, and is logged once
  ("a status the alerts do not know"). Look there first when alerts stop after a Claude update. `dialog open` is a
  menu the user opened, and is normal there.
- Only sessions the user opened: a started session's waits go to the session that started it.
  Codex isn't in Claude's registry. A fork is a new session and starts opted out.

## The listener and the tunnel

`mcp-listener.ts` answers `POST /mcp` with the bearer token on `127.0.0.1:4391`, and nothing else.
The internet reaches it through the tunnel, so it is an HTTP server of its own: port 4220 trusts
loopback callers, and a tunnel to it would hand out a shell. `tunnelArgs()` refuses that port.

`tunnel.ts` starts `tunnel-client` only once the port is ours, checks its `/readyz`, and starts it
again after 5 s, doubling to 5 min. Build & restart kills the server hard and can leave the tunnel
behind, so its pid is recorded; the next start stops that pid only if it is still the configured
program. The flags come from tunnel-client's public documentation.

Callbacks are the subscriber's choice of URL, so `callback.ts` takes HTTPS on port 443 to an allowed
host at a public address, connects to the address it checked, and follows no redirect.

## Files, in `<dataDir>/alerts/`

| File | Holds |
|---|---|
| `authorization` | The bearer header, made by the server. **Secret** |
| `subscriptions.json` | Callback URLs and signing secrets. **Secret** |
| `tunnel.key` | The tunnel's runtime key. **Secret** |
| `tunnel.json` · `tunnel-pid.json` | The tunnel's id · the running one's pid |
| `bin/` · `tunnel.log` | The program · its output |

## Testing without the live one

With `CLAUDE_REMOTE_CONFIG` set (an isolated boot) or under vitest there is no tunnel, and no
listener unless the config names another port. A mock receiver on loopback can stand in for ChatGPT:

```json
{ "alerts": { "port": 4991, "testCallback": { "hostname": "receiver.test", "port": 4992, "caFile": "…" } } }
```

The live server ignores both keys. `tests/helpers/mock-receiver.ts` is such a receiver.
