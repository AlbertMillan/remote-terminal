/**
 * cr-session — start and list prompted sessions, and land or update this
 * session's own track, from inside a claude-remote session
 * (docs/session-orchestration.md).
 * Run by an agent through the Bash tool, via the path the server puts in
 * CLAUDE_REMOTE_CLI:
 *
 *   node "$CLAUDE_REMOTE_CLI" start --track "<name>" [--agent claude|codex] [--read-only] [--name <n>] [--mode auto|manual|acceptEdits|plan] [--mcp <server>]... [--account <name>] <<'EOF'
 *   <prompt>
 *   EOF
 *   node "$CLAUDE_REMOTE_CLI" list
 *   node "$CLAUDE_REMOTE_CLI" message <session id or name> ["<text>"]   (without <text>: on stdin)
 *   node "$CLAUDE_REMOTE_CLI" messages [--all]
 *   node "$CLAUDE_REMOTE_CLI" commit [--message-file <file>] <path>...   (without the flag: message on stdin)
 *   node "$CLAUDE_REMOTE_CLI" land [--track "<name>"]
 *   node "$CLAUDE_REMOTE_CLI" update [--track "<name>"] [--continue]
 *   node "$CLAUDE_REMOTE_CLI" factory add [--track "<name>"] [--from <feature-id>]... [--mockup] [--small|--full] [--hold] <<'EOF'
 *   <free-form work>
 *   EOF
 *   node "$CLAUDE_REMOTE_CLI" factory send [--track "<name>"] [--review track|feature] [--model <feature-id>=<model>]... [--lane <id>,<id>... [--after <id>=<id>]... | --one-agent]
 *   node "$CLAUDE_REMOTE_CLI" factory followup --from <feature-id>... [--severity critical|important|nice] [--file <path> [--line <n>]] [--priority 1|2|3] [--small|--full] [--unit <unit-id>] [--stage <step>] --title "<one line>" [<<'EOF'
 *   <detail>
 *   EOF]
 *   node "$CLAUDE_REMOTE_CLI" factory followup --from <feature-id>... [--unit <unit-id>] [--stage <step>] --json <<'EOF'
 *   [{"title": "…", "detail": "…", "severity": "nice", "file": "a.ts", "line": 12}]
 *   EOF
 *   node "$CLAUDE_REMOTE_CLI" factory status [<feature-id>|<track>]
 *   node "$CLAUDE_REMOTE_CLI" factory take|return|done [<feature-id>|<track>]
 *   node "$CLAUDE_REMOTE_CLI" factory cancel <feature-id>|<track>
 *   node "$CLAUDE_REMOTE_CLI" factory drop-merge <mq-id> --reason "<why>"
 *   node "$CLAUDE_REMOTE_CLI" factory release <feature-id>|<track> [--note "…"]
 *   node "$CLAUDE_REMOTE_CLI" factory approve|retry <feature-id>|<track>
 *   node "$CLAUDE_REMOTE_CLI" factory changes <feature-id>|<track> --note "…"
 *   node "$CLAUDE_REMOTE_CLI" factory answer <feature-id>|<track> "<text>"
 *   node "$CLAUDE_REMOTE_CLI" factory resolve <feature-id>... --note "<how it was resolved>"
 *   node "$CLAUDE_REMOTE_CLI" factory accept <feature-id> [--small|--full] [--sweep|--one-off]
 *   node "$CLAUDE_REMOTE_CLI" factory backlog|dismiss|reopen <feature-id>
 *   node "$CLAUDE_REMOTE_CLI" factory merge <survivor-id> [--others <feature-id>,...]
 *   node "$CLAUDE_REMOTE_CLI" factory escalate <feature-id>|<track> "<question>" [--suggest "<answer>"]
 *   node "$CLAUDE_REMOTE_CLI" factory spend [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *
 * `factory` drives the code factory (project/code-factory.md) for this
 * session's project: `add` files loose work into the Inbox (`--from` files it
 * as work discovered on those items, into triage); `followup` files a
 * review's follow-ups into triage as they are (no intake model, at most 5);
 * `send` hands a planned
 * track (this worktree's when none is named) to the factory with optional
 * review granularity and per-feature models, split into lanes that run in
 * parallel when groups of its features have no link (project/factory-track-lanes.md):
 * each `--lane` declares one lane (its features in order, one agent) and
 * `--after <waiting>=<waited-on>` a wait across lanes, so the automatic split
 * does not run; `--one-agent` keeps the track whole; `status` prints its state
 * (each parked unit's kind, file, age and the commands it takes now), and
 * `status <feature-id>|<track>` one unit in detail: checks, open build-report
 * criteria, cost and past parks (project/factory-status-detail.md).
 * `take` stops the factory's agent on a unit and opens a new session in its
 * worktree that continues its conversation (not from a started session);
 * `return` gives the unit this session (or one it started) holds back to the
 * factory, which resumes it from the last commit; `done` sends that work to
 * the factory's summary, reviewer and merge queue — never a direct merge.
 * `cancel` stops a unit's agent (refused while a terminal session holds it),
 * closes its items with their PROJECT.md lines unticked, and removes a loose
 * item's worktree and branch; a track keeps its worktree.
 * `resolve`, `accept`, `backlog`, `dismiss` and `merge` settle triage items
 * (project/triage-resolve.md): `resolve` closes work already done outside the
 * factory (its line kept and ticked, the note required; several ids in one
 * call, all or none), `dismiss` deletes the PROJECT.md line, `merge` keeps the
 * survivor and dismisses its duplicates. A started session is refused all five.
 *
 * The factory manager (project/factory-manager.md) runs in no project: it names the
 * one each `factory` command or `start` acts on with `--project <name|path>`, and
 * `factory status --all` lists every project's open work with its account. Any other
 * session naming a project not its own is refused, as a `cwd` naming one always was.
 *
 * `start --agent codex|claude` picks the agent, the caller's own when left out; crossing needs the
 * user's setting. `commit` is for a Codex session another one started: its sandbox can't write the
 * repository's `.git`, so the server commits the files it names (docs/codex-sessions.md).
 *
 * `message` is for a Codex session at either end (docs/codex-sessions.md); two Claude sessions
 * use SendMessage. It answers `queued` or `waiting`, never delivered: `messages` says that later.
 *
 * `land` with no track lands the track whose worktree this session is in, and
 * closes this session to do it. `update` merges the base branch into that
 * track the way the board's Update from main does, keeping its plan, and
 * reinstalls dependencies when the lockfile changed. For both, `--track` names
 * a track a session this one started works in; the server refuses any other.
 * When an `update` of this session's own track conflicts, the merge is left in
 * progress in the worktree (plan already put back) and the paths and both
 * sides are printed, exiting 1: resolve each file, `git add` it, then
 * `update --continue` commits the merge (refused while a path is unmerged or
 * still holds a conflict marker). `git merge --abort` gives up instead.
 *
 * A started session loads no MCP servers unless `start` names them with
 * `--mcp` (repeatable, or comma-separated): the user's whole roster is ~21k
 * tokens of every call (project/lean-started-sessions.md).
 *
 * `start --read-only` adds a read-only peer beside the session this one already
 * started on that track (its builder): at most two, and never before the builder
 * (project/builder-critic-pairs.md). The result carries the peers' notes folder.
 *
 * A started session runs under the caller's Claude login (docs/accounts.md);
 * `--account` naming any other is refused. `list` shows each one's account.
 *
 * The prompt comes on stdin and only there: a `--prompt` argument breaks on
 * quotes and on Windows' command-line length limit, and a heredoc keeps the
 * whole prompt inside the Bash call the user approves. Prints JSON. No
 * dependencies beyond Node's fetch.
 *
 * No `#!` line: it is always run through `node`, and vitest's module runner
 * rejects a hashbang in an imported .mjs, which fails the CLI's whole suite.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = `usage:
  node "$CLAUDE_REMOTE_CLI" start --track "<name>" [--agent claude|codex] [--read-only] [--name <n>] [--mode auto|manual|acceptEdits|plan] [--mcp <server>]... [--account <name>]  (prompt on stdin)
  node "$CLAUDE_REMOTE_CLI" list
  node "$CLAUDE_REMOTE_CLI" commit [--message-file <file>] <path>...  (a started Codex session only; the message in that file, or on stdin)
  node "$CLAUDE_REMOTE_CLI" message <session id or name> ["<text>"]  (to or from a Codex session; without <text>, on stdin)
  node "$CLAUDE_REMOTE_CLI" messages [--all]  (reads what other sessions sent this one, and says what became of its own; --all repeats read ones)
  node "$CLAUDE_REMOTE_CLI" land [--track "<name>"]
  node "$CLAUDE_REMOTE_CLI" update [--track "<name>"] [--continue]  (a conflict is left in progress: resolve, git add, then update --continue)
  node "$CLAUDE_REMOTE_CLI" factory add [--track "<name>"] [--from <feature-id>]... [--mockup] [--small|--full] [--hold]  (the work, free-form, on stdin)
  node "$CLAUDE_REMOTE_CLI" factory send [--track "<name>"] [--review track|feature] [--model <feature-id>=<model>]... [--lane <id>,<id>... [--after <id>=<id>]... | --one-agent]
  node "$CLAUDE_REMOTE_CLI" factory followup --from <feature-id>... [--severity critical|important|nice] [--file <path> [--line <n>]] [--priority 1|2|3] [--small|--full] [--unit <unit-id>] [--stage <step>] --title "<one line>"  (optional detail on stdin)
  node "$CLAUDE_REMOTE_CLI" factory followup --from <feature-id>... [--unit <unit-id>] [--stage <step>] --json  (a JSON list of {title, detail?, severity?, file?, line?, priority?, size?} on stdin, at most 5)
  node "$CLAUDE_REMOTE_CLI" factory status [<feature-id>|<track>]  (a target: that unit in detail)
  node "$CLAUDE_REMOTE_CLI" factory status --all  (the factory manager only: every project with open work)
  node "$CLAUDE_REMOTE_CLI" factory events [--handled <id>...]  (what happened in the factory; only the manager marks them handled)
  node "$CLAUDE_REMOTE_CLI" factory take [<feature-id>|<track>]
  node "$CLAUDE_REMOTE_CLI" factory return [<feature-id>|<track>]
  node "$CLAUDE_REMOTE_CLI" factory done [<feature-id>|<track>]
  node "$CLAUDE_REMOTE_CLI" factory cancel <feature-id>|<track>
  node "$CLAUDE_REMOTE_CLI" factory drop-merge <mq-id> --reason "<why>"  (discard a parked merge-queue entry nothing live depends on; the reason is required)
  node "$CLAUDE_REMOTE_CLI" factory release <feature-id>|<track> [--note "<for the next agent run>"]
  node "$CLAUDE_REMOTE_CLI" factory approve <feature-id>|<track>
  node "$CLAUDE_REMOTE_CLI" factory changes <feature-id>|<track> --note "<what to change>"
  node "$CLAUDE_REMOTE_CLI" factory retry <feature-id>|<track>
  node "$CLAUDE_REMOTE_CLI" factory answer <feature-id>|<track> "<answer>"
  node "$CLAUDE_REMOTE_CLI" factory resolve <feature-id>... --note "<how it was resolved>"
  node "$CLAUDE_REMOTE_CLI" factory accept <feature-id> [--small|--full] [--sweep|--one-off]  (the size it runs at; neither keeps the one it has. --sweep: fix every place with this problem in one item, never small; --one-off: a late follow-up that is a problem of its own)
  node "$CLAUDE_REMOTE_CLI" factory backlog|dismiss|reopen <feature-id>
  node "$CLAUDE_REMOTE_CLI" factory merge <survivor-id> [--others <feature-id>,...]
  node "$CLAUDE_REMOTE_CLI" factory escalate <feature-id>|<track> "<question>" [--suggest "<answer>"]  (the factory manager only: one question to the user)
  node "$CLAUDE_REMOTE_CLI" factory spend [--from YYYY-MM-DD] [--to YYYY-MM-DD]  (the factory manager's spend per day; default the last 7 days)
  The factory manager only: --project <name|path> on any factory command and on start names the project it acts on;
  --reason "<why>" goes with every action it takes (any session may give one).`;

const REVIEWS = ['track', 'feature'];
/** Subcommands that act on one factory unit by name (claimRequest). */
const CLAIM_SUBS = ['take', 'return', 'done', 'cancel'];
/** Subcommands that settle triage items, or put a cancelled one back there (triageRequest). */
const TRIAGE_SUBS = ['resolve', 'accept', 'backlog', 'dismiss', 'merge', 'reopen'];
/** Subcommands that act on a stopped unit as the board's buttons do (stopRequest). */
const STOP_SUBS = ['release', 'approve', 'changes', 'retry', 'answer'];

/**
 * `factory <sub> [flags]`. `--from`, `--model`, `--lane` and `--after` repeat;
 * `--model` takes `<feature-id>=<model>` and collects into a map, `--lane` a
 * comma-separated list of feature ids (one lane each time), `--after`
 * `<waiting>=<waited-on>`. `--mockup`, `--small`, `--full`, `--hold` and `--one-agent` take no value.
 */
export function parseFactoryArgs(argv) {
  const [sub, ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--mockup') {
      flags.mockup = true;
      continue;
    }
    if (rest[i] === '--small' || rest[i] === '--full' || rest[i] === '--hold') {
      flags[rest[i].slice(2)] = true;
      continue;
    }
    if (rest[i] === '--one-agent') {
      flags.oneAgent = true;
      continue;
    }
    if (rest[i] === '--json') {
      flags.json = true;
      continue;
    }
    if (rest[i] === '--all') {
      flags.all = true;
      continue;
    }
    const m = /^--(track|from|review|model|lane|after|title|severity|file|line|priority|unit|stage)(?:=(.*))?$/.exec(rest[i]);
    // A positional argument (status's target); a subcommand that takes none refuses it.
    if (!m && !rest[i].startsWith('-')) {
      positionals.push(rest[i]);
      continue;
    }
    if (!m) throw new UsageError(`unknown argument: ${rest[i]}`);
    const value = m[2] !== undefined ? m[2] : rest[++i];
    if (value === undefined) throw new UsageError(`--${m[1]} needs a value`);
    if (m[1] === 'from') {
      flags.from = [...(flags.from ?? []), ...value.split(',').map((v) => v.trim()).filter(Boolean)];
    } else if (m[1] === 'lane') {
      const ids = value.split(',').map((v) => v.trim()).filter(Boolean);
      if (ids.length === 0) throw new UsageError('--lane takes a comma-separated list of feature ids');
      flags.lanes = [...(flags.lanes ?? []), ids];
    } else if (m[1] === 'after') {
      const eq = value.indexOf('=');
      if (eq <= 0 || eq === value.length - 1) throw new UsageError('--after takes <waiting-feature-id>=<waited-on-feature-id>');
      flags.after = [...(flags.after ?? []), [value.slice(0, eq).trim(), value.slice(eq + 1).trim()]];
    } else if (m[1] === 'model') {
      const eq = value.indexOf('=');
      if (eq <= 0 || eq === value.length - 1) throw new UsageError('--model takes <feature-id>=<model>');
      flags.models = { ...(flags.models ?? {}), [value.slice(0, eq).trim()]: value.slice(eq + 1).trim() };
    } else {
      flags[m[1]] = value;
    }
  }
  return positionals.length > 0 ? { sub, flags, positionals } : { sub, flags };
}

/** The request for a `factory` subcommand, or a usage error. */
async function factoryRequest(argv, stdin, headers) {
  const { sub, flags, positionals = [] } = parseFactoryArgs(argv);
  // Only status takes one, its optional target; for the rest a positional is unknown, as it always was.
  if (positionals.length > (sub === 'status' ? 1 : 0)) {
    throw new UsageError(sub === 'status' ? 'factory status takes one feature id or track name' : `unknown argument: ${positionals[sub === 'status' ? 1 : 0]}`);
  }
  const target = positionals[0];
  if (target !== undefined && !target.trim()) throw new UsageError('factory status needs a feature id or track name there');
  const allowed = {
    add: ['track', 'from', 'mockup', 'small', 'full', 'hold'],
    send: ['track', 'review', 'models', 'lanes', 'after', 'oneAgent'],
    status: ['all'],
    followup: ['from', 'title', 'severity', 'file', 'line', 'priority', 'small', 'full', 'unit', 'stage', 'json'],
  }[sub];
  if (!allowed) throw new UsageError(sub ? `unknown factory command: ${sub}` : 'factory needs a command (add, send, followup, status, events, escalate, spend, take, return, done, cancel, drop-merge, release, approve, changes, retry, answer, resolve, accept, backlog, dismiss, merge or reopen)');
  const extra = Object.keys(flags).find((f) => !allowed.includes(f));
  const FLAG = { models: 'model', lanes: 'lane', oneAgent: 'one-agent' };
  if (extra) throw new UsageError(`factory ${sub} does not take --${FLAG[extra] ?? extra}`);
  if (flags.track !== undefined && !flags.track.trim()) throw new UsageError('--track needs a track name');
  if (flags.small && flags.full) throw new UsageError('--small and --full do not go together');
  const post = (body) => ({
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (sub === 'status') {
    // The factory manager's view of every project (project/factory-manager.md).
    if (flags.all) {
      if (target !== undefined) throw new UsageError('factory status --all takes no target: name its project with --project instead');
      return { path: '/api/agent/factory/status/all', request: { method: 'GET', headers }, newRoute: true };
    }
    // No target: the list, exactly the request it always was. A target: that one unit in detail.
    if (target === undefined) return { path: '/api/agent/factory/status', request: { method: 'GET', headers } };
    return { path: `/api/agent/factory/status/unit?target=${encodeURIComponent(target)}`, request: { method: 'GET', headers }, newRoute: true };
  }
  if (sub === 'send') {
    if (flags.review !== undefined && !REVIEWS.includes(flags.review)) {
      throw new UsageError(`--review must be one of: ${REVIEWS.join(', ')}`);
    }
    const body = {};
    if (flags.track !== undefined) body.track = flags.track;
    if (flags.review !== undefined) body.review = flags.review;
    if (flags.models !== undefined) body.models = flags.models;
    if (flags.after !== undefined && flags.lanes === undefined) throw new UsageError('--after orders declared lanes: give the --lane flags too');
    if (flags.oneAgent && flags.lanes !== undefined) throw new UsageError('--one-agent and --lane do not go together');
    if (flags.lanes !== undefined) body.lanes = flags.lanes;
    if (flags.after !== undefined) body.after = flags.after;
    if (flags.oneAgent) body.oneAgent = true;
    return { path: '/api/agent/factory/send', request: post(body) };
  }
  if (sub === 'followup') return { path: '/api/agent/factory/followups', request: post(await followupBody(flags, stdin)) };
  // add: the work on stdin, like start's prompt, and checked before any request.
  if (stdin.isTTY) throw new UsageError("the work goes on stdin (a quoted heredoc: <<'EOF' ... EOF), and stdin is a terminal");
  const text = await readAll(stdin);
  if (!text.trim()) throw new UsageError('the work on stdin is empty');
  const body = { text };
  if (flags.track !== undefined) body.track = flags.track;
  if (flags.from !== undefined) body.discoveredFrom = flags.from;
  // Every feature filed gets a clickable mockup to approve before it is built.
  if (flags.mockup) body.mockupFirst = true;
  // The size over intake's guess: small skips shape, self-review and summary (--full: never).
  if (flags.small) body.size = 'small';
  if (flags.full) body.size = 'normal';
  // Filed, but nothing runs until the user releases it (or `factory accept`).
  if (flags.hold) body.hold = true;
  return { path: '/api/agent/factory/add', request: post(body) };
}

const SEVERITIES = ['critical', 'important', 'nice'];

/**
 * `factory followup`: one follow-up from flags (`--title`, its detail on
 * stdin when stdin is not a terminal), or `--json` with a list of
 * `{title, detail?, severity?, file?, line?, priority?, size?}` on stdin. Checked
 * here before any request where it can be; the server checks it all again.
 */
async function followupBody(flags, stdin) {
  if (!flags.from || flags.from.length === 0) throw new UsageError('factory followup needs --from <feature-id> (the work reviewed)');
  const body = { from: flags.from };
  if (flags.unit !== undefined) body.unitId = flags.unit;
  if (flags.stage !== undefined) body.stage = flags.stage;
  const ITEM_FLAGS = ['title', 'severity', 'file', 'line', 'priority', 'small', 'full'];
  if (flags.json) {
    const given = ITEM_FLAGS.find((f) => flags[f] !== undefined);
    if (given) throw new UsageError(`--json takes the follow-ups from stdin; drop --${given}`);
    if (stdin.isTTY) throw new UsageError("--json reads a list of follow-ups on stdin (a quoted heredoc: <<'EOF' ... EOF), and stdin is a terminal");
    let items;
    try {
      items = JSON.parse(await readAll(stdin));
    } catch {
      throw new UsageError('the follow-ups on stdin are not valid JSON');
    }
    if (!Array.isArray(items) || items.length === 0) throw new UsageError('--json takes a non-empty JSON list of follow-ups');
    body.items = items;
    return body;
  }
  if (!flags.title || !flags.title.trim()) throw new UsageError('factory followup needs --title "<one line>" (or --json)');
  const item = { title: flags.title };
  if (flags.severity !== undefined) {
    if (!SEVERITIES.includes(flags.severity)) throw new UsageError(`--severity must be one of: ${SEVERITIES.join(', ')}`);
    item.severity = flags.severity;
  }
  if (flags.file !== undefined) item.file = flags.file;
  if (flags.line !== undefined) {
    if (flags.file === undefined) throw new UsageError('--line needs --file');
    if (!/^[1-9]\d*$/.test(flags.line)) throw new UsageError('--line must be a line number');
    item.line = Number(flags.line);
  }
  if (flags.priority !== undefined) {
    if (!/^[1-3]$/.test(flags.priority)) throw new UsageError('--priority must be 1, 2 or 3');
    item.priority = Number(flags.priority);
  }
  if (flags.small) item.size = 'small';
  if (flags.full) item.size = 'normal';
  // The detail is optional: stdin from a terminal has none to give.
  if (!stdin.isTTY) {
    const detail = await readAll(stdin);
    if (detail.trim()) item.detail = detail;
  }
  body.items = [item];
  return body;
}

const FEATURE_ID = /^f-[a-z0-9]+$/;

/**
 * `factory resolve|accept|backlog|dismiss|merge <id>...`: settle triage items
 * through the triage route, the first id in the path. `resolve` takes several
 * ids (one call: all or none) and a required `--note`; `merge` takes its
 * survivor and `--others <id>,...` (omitted: its whole duplicate group); the
 * rest one id each. Checked here before any request; the server checks again.
 */
function triageRequest(argv, headers) {
  const [sub, ...rest] = argv;
  const ids = [];
  let note;
  let others;
  const sizes = new Set();
  const chains = new Set();
  for (let i = 0; i < rest.length; i++) {
    if (sub === 'accept' && (rest[i] === '--small' || rest[i] === '--full')) {
      sizes.add(rest[i] === '--small' ? 'small' : 'normal');
      continue;
    }
    if (sub === 'accept' && (rest[i] === '--sweep' || rest[i] === '--one-off')) {
      chains.add(rest[i].slice(2));
      continue;
    }
    const m = /^--(note|others)(?:=(.*))?$/.exec(rest[i]);
    if (m) {
      if (m[1] === 'note' && sub !== 'resolve') throw new UsageError(`factory ${sub} does not take --note`);
      if (m[1] === 'others' && sub !== 'merge') throw new UsageError(`factory ${sub} does not take --others`);
      const value = m[2] !== undefined ? m[2] : rest[++i];
      if (value === undefined) throw new UsageError(`--${m[1]} needs a value`);
      if (m[1] === 'note') note = value;
      else others = [...(others ?? []), ...value.split(',').map((v) => v.trim()).filter(Boolean)];
    } else if (rest[i].startsWith('--')) {
      throw new UsageError(`factory ${sub} does not take ${rest[i].split('=')[0]}`);
    } else {
      ids.push(...rest[i].split(',').map((v) => v.trim()).filter(Boolean));
    }
  }
  if (sizes.size > 1) throw new UsageError('--small and --full do not go together');
  if (chains.size > 1) throw new UsageError('--sweep and --one-off do not go together');
  if (chains.has('sweep') && sizes.has('small')) throw new UsageError('a sweep is never small: leave --small out');
  if (ids.length === 0) throw new UsageError(`factory ${sub} needs a feature id`);
  const bad = [...ids, ...(others ?? [])].find((id) => !FEATURE_ID.test(id));
  if (bad) throw new UsageError(`not a feature id: ${bad}`);
  if (sub !== 'resolve' && ids.length > 1) {
    throw new UsageError(sub === 'merge' ? 'factory merge takes one survivor; name the others with --others' : `factory ${sub} takes one feature id`);
  }
  const reopen = sub === 'reopen';
  const body = reopen ? {} : { action: sub };
  if (sizes.size > 0) body.size = [...sizes][0];
  if (chains.size > 0) body.chain = [...chains][0];
  if (sub === 'resolve') {
    if (note === undefined || !note.trim()) throw new UsageError('factory resolve needs --note "<how it was resolved>" (e.g. "fixed in 61d487e")');
    body.note = note;
    if (ids.length > 1) body.others = ids.slice(1);
  }
  if (sub === 'merge' && others !== undefined) {
    if (others.length === 0) throw new UsageError('--others takes a comma-separated list of feature ids');
    body.others = others;
  }
  return {
    path: reopen ? `/api/agent/factory/items/${ids[0]}/reopen` : `/api/agent/factory/triage/${ids[0]}`,
    request: {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  };
}

/**
 * `factory take|return|done [<feature-id>|<track>]`: the unit named positionally
 * (`take` also accepts `--track`), or none, which means this worktree's track for
 * `take` and what this session holds for `return` and `done`. `cancel` needs one.
 */
function claimRequest(argv, headers) {
  const [sub, ...rest] = argv;
  let target;
  const set = (value) => {
    if (target !== undefined) throw new UsageError(`factory ${sub} takes one feature id or track name`);
    if (!value || !value.trim()) throw new UsageError(`factory ${sub} needs a feature id or track name there`);
    target = value;
  };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--track(?:=(.*))?$/.exec(rest[i]);
    if (m && sub === 'take') set(m[1] !== undefined ? m[1] : rest[++i]);
    else if (rest[i].startsWith('--')) throw new UsageError(`factory ${sub} does not take ${rest[i].split('=')[0]}`);
    else set(rest[i]);
  }
  if (sub === 'cancel' && target === undefined) throw new UsageError('factory cancel needs a feature id or track name');
  return {
    path: `/api/agent/factory/${sub}`,
    request: {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(target !== undefined ? { target } : {}),
    },
  };
}

/**
 * `factory drop-merge <mq-id> --reason "<why>"`: discard a parked merge-queue entry. The reason
 * (taken out by takeManagerFlags) is required of every caller; the server checks the rest.
 */
export function dropMergeRequest(argv, headers, reason) {
  const [, ...rest] = argv;
  const bad = rest.find((a) => a.startsWith('-'));
  if (bad) throw new UsageError(`factory drop-merge does not take ${bad.split('=')[0]}`);
  if (rest.length !== 1 || !/^mq-[0-9a-f-]+$/.test(rest[0])) throw new UsageError('factory drop-merge takes one merge entry id (mq-…)');
  if (reason === undefined || !reason.trim()) throw new UsageError('factory drop-merge needs --reason "<why>"');
  return {
    path: '/api/agent/factory/drop-merge',
    request: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ target: rest[0], reason }) },
    newRoute: true,
  };
}

/**
 * `factory release|approve|changes|retry|answer <feature-id>|<track>`: act on a stopped
 * unit (project/factory-agent-commands.md). `release` takes an optional `--note`,
 * `changes` a required one, `answer` its text as the second positional; `approve` and
 * `retry` nothing more. Checked here before any request; the server checks again and
 * refuses a command the unit does not take now, naming the one that does.
 */
function stopRequest(argv, headers) {
  const [sub, ...rest] = argv;
  const positionals = [];
  let note;
  for (let i = 0; i < rest.length; i++) {
    const m = /^--note(?:=(.*))?$/.exec(rest[i]);
    if (m) {
      if (sub !== 'release' && sub !== 'changes') throw new UsageError(`factory ${sub} does not take --note`);
      const value = m[1] !== undefined ? m[1] : rest[++i];
      if (value === undefined) throw new UsageError('--note needs a value');
      note = value;
    } else if (rest[i].startsWith('--')) {
      throw new UsageError(`factory ${sub} does not take ${rest[i].split('=')[0]}`);
    } else {
      positionals.push(rest[i]);
    }
  }
  const [target, text, ...extra] = positionals;
  if (target === undefined || !target.trim()) throw new UsageError(`factory ${sub} needs a feature id or track name`);
  const post = (path, body) => ({
    path,
    request: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    newRoute: true,
  });
  if (sub === 'answer') {
    if (extra.length > 0) throw new UsageError('factory answer takes the id and one quoted answer');
    if (text === undefined || !text.trim()) throw new UsageError('factory answer needs the answer: factory answer <feature-id> "<text>"');
    return post(`/api/agent/factory/answer`, { target, answer: text });
  }
  if (text !== undefined) throw new UsageError(`factory ${sub} takes one feature id or track name`);
  if (sub === 'changes' && (note === undefined || !note.trim())) throw new UsageError('factory changes needs --note "<what to change>"');
  if (note !== undefined && !note.trim()) throw new UsageError('--note needs a value');
  const body = { target };
  if (note !== undefined) body.note = note;
  return post(`/api/agent/factory/${sub}`, body);
}

/**
 * `factory spend [--from YYYY-MM-DD] [--to YYYY-MM-DD]` (project/factory-manager.md): the
 * factory manager's spend per local day, read only, for any session. The server defaults to
 * the last 7 days and checks the days.
 */
function spendRequest(argv, headers) {
  const [, ...rest] = argv;
  const query = new URLSearchParams();
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(from|to)(?:=(.*))?$/.exec(rest[i]);
    if (!m) throw new UsageError(`factory spend takes only --from and --to, not ${rest[i]}`);
    const value = m[2] !== undefined ? m[2] : rest[++i];
    if (value === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new UsageError(`--${m[1]} needs a day, YYYY-MM-DD`);
    if (query.has(m[1])) throw new UsageError(`--${m[1]} goes once`);
    query.set(m[1], value);
  }
  const q = query.toString();
  return { path: `/api/agent/factory/spend${q ? `?${q}` : ''}`, request: { method: 'GET', headers }, newRoute: true };
}

/**
 * `factory escalate <id> "<question>" [--suggest "<answer>"]` (project/factory-manager.md): the
 * factory manager's one question to the user on a unit, with its suggested answer. Never
 * capped; the server refuses it for any other session.
 */
function escalateRequest(argv, headers) {
  const [, ...rest] = argv;
  const positionals = [];
  let suggest;
  for (let i = 0; i < rest.length; i++) {
    const m = /^--suggest(?:=(.*))?$/.exec(rest[i]);
    if (!m) {
      if (rest[i].startsWith('--')) throw new UsageError(`factory escalate does not take ${rest[i]}`);
      positionals.push(rest[i]);
      continue;
    }
    if (suggest !== undefined) throw new UsageError('--suggest goes once');
    suggest = m[1] !== undefined ? m[1] : rest[++i];
    if (suggest === undefined || !suggest.trim()) throw new UsageError('--suggest needs your suggested answer');
  }
  const [target, question, ...extra] = positionals;
  if (!target || !target.trim()) throw new UsageError('factory escalate needs the feature id or track: factory escalate <feature-id> "<question>"');
  if (question === undefined || !question.trim()) throw new UsageError('factory escalate needs one quoted question');
  if (extra.length > 0) throw new UsageError('factory escalate takes the id and one quoted question');
  return {
    path: '/api/agent/factory/escalate',
    request: {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, question, ...(suggest !== undefined ? { suggest } : {}) }),
    },
    newRoute: true,
  };
}

/**
 * `factory events [--handled <id>...]` (project/factory-manager.md): the unhandled events,
 * each with what it needs now; `--handled` marks them (several, or comma-separated; all or
 * none). Only the factory manager marks them.
 */
function eventsRequest(argv, headers) {
  const [, ...rest] = argv;
  if (rest.length === 0) return { path: '/api/agent/factory/events', request: { method: 'GET', headers }, newRoute: true };
  const m = /^--handled(?:=(.*))?$/.exec(rest[0]);
  if (!m) throw new UsageError(`factory events takes only --handled <id>...`);
  const values = [...(m[1] !== undefined ? [m[1]] : []), ...rest.slice(1)];
  const ids = values.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
  if (ids.length === 0) throw new UsageError('--handled needs one or more event ids');
  const bad = ids.find((id) => !/^[1-9]\d*$/.test(id));
  if (bad) throw new UsageError(`not an event id: ${bad}`);
  return {
    path: '/api/agent/factory/events/handled',
    request: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: ids.map(Number) }) },
    newRoute: true,
  };
}

// `auto` is the server's default. `default` is the old name for `manual`, still
// sent by a skill copy installed before the rename; the server maps it.
const MODES = ['auto', 'manual', 'acceptEdits', 'plan'];
const ACCEPTED_MODES = [...MODES, 'default'];

class UsageError extends Error {}

/**
 * `--project <name|path>` and `--reason "<why>"` out of a `factory` or `start` command line,
 * anywhere after the command. Only the factory manager may name another project (any other
 * session is refused one not its own, 403); the manager must give a reason for every action
 * (400 without), any other session may.
 */
export function takeManagerFlags(argv) {
  if (argv[0] !== 'factory' && argv[0] !== 'start') return { argv };
  const out = [];
  const found = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(project|reason)(?:=(.*))?$/.exec(argv[i]);
    if (!m) {
      out.push(argv[i]);
      continue;
    }
    const value = m[2] !== undefined ? m[2] : argv[++i];
    if (value === undefined || !value.trim()) throw new UsageError(m[1] === 'project' ? '--project needs a project name or path' : '--reason needs the why');
    if (found[m[1]] !== undefined) throw new UsageError(`--${m[1]} goes once`);
    found[m[1]] = value;
  }
  return { argv: out, ...found };
}

/** The request with `project` added: in the query of a GET, in the JSON body of a POST. */
export function withProject(path, request, project) {
  if ((request.method ?? 'GET') === 'GET') {
    return { path: `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(project)}`, request };
  }
  return { path, request: withBody(request, { project }) };
}

/** A POST's JSON body with `fields` added. */
function withBody(request, fields) {
  const body = request.body ? JSON.parse(request.body) : {};
  return { ...request, headers: { ...request.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...fields }) };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  // Its text is anybody's words, `--` at the front included, so none of it is a flag.
  if (command === 'message') return { command, flags: {}, positionals: rest };
  if (command === 'commit') {
    // Only before the first path, and `--` ends it: a file may be named anything.
    const m = /^--message-file(?:=(.*))?$/.exec(rest[0] ?? '');
    const flags = m ? { messageFile: m[1] ?? rest[1] } : {};
    const paths = rest.slice(!m ? 0 : m[1] !== undefined ? 1 : 2);
    if (paths[0] === '--') return { command, flags, positionals: paths.slice(1) };
    const unknown = paths.find((p) => p.startsWith('-'));
    if (unknown) throw new UsageError(`unknown argument: ${unknown} (put -- before the paths if it is a file)`);
    return { command, flags, positionals: paths };
  }
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    // The flags without a value.
    if (arg === '--read-only') {
      flags.readOnly = true;
      continue;
    }
    if (arg === '--all') {
      flags.all = true;
      continue;
    }
    if (arg === '--continue') {
      flags.continue = true;
      continue;
    }
    const m = /^--(track|name|mode|mcp|account|agent)(?:=(.*))?$/.exec(arg);
    if (!m) throw new UsageError(`unknown argument: ${arg}`);
    const value = m[2] !== undefined ? m[2] : rest[++i];
    if (value === undefined) throw new UsageError(`--${m[1]} needs a value`);
    // The only repeatable flag: `--mcp a --mcp b` and `--mcp a,b` are the same.
    if (m[1] === 'mcp') flags.mcp = [...(flags.mcp ?? []), ...value.split(',').map((v) => v.trim()).filter(Boolean)];
    else flags[m[1]] = value;
  }
  return { command, flags };
}

async function readAll(stream) {
  let text = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) text += chunk;
  return text;
}

/**
 * The CLI, with its world passed in so tests can drive it. Returns the exit
 * code; everything it prints goes through `out`/`err`.
 */
export async function main({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  fetchImpl = globalThis.fetch,
  out = (s) => process.stdout.write(s),
  err = (s) => process.stderr.write(s),
} = {}) {
  const fail = (message, code = 1) => {
    err(`${JSON.stringify({ error: message })}\n`);
    return code;
  };

  let parsed;
  let project;
  let reason;
  try {
    // `--project` (the factory manager's: it runs in no project) is taken out first, for
    // every factory command and start, and sent with the request (withProject).
    ({ argv, project, reason } = takeManagerFlags(argv));
    // `factory` has a subcommand of its own; its flags are parsed with it.
    parsed = argv[0] === 'factory' ? { command: 'factory', flags: {} } : parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return fail(`${error.message}\n${USAGE}`, 2);
    throw error;
  }
  const { command, flags } = parsed;

  const url = env.CLAUDE_REMOTE_URL;
  const token = env.CLAUDE_REMOTE_TOKEN;
  if (!url || !token) {
    return fail('CLAUDE_REMOTE_URL and CLAUDE_REMOTE_TOKEN are not set: run this from inside a claude-remote session');
  }
  const headers = { Authorization: `Bearer ${token}` };

  let request;
  let path = '/api/agent/sessions';
  // A route this CLI knows and an older server may not (it changes when this lands; the server at Build & restart).
  let newRoute = false;
  if (command === 'factory') {
    try {
      ({ path, request, newRoute = false } = argv[1] === 'events'
        ? eventsRequest(argv.slice(1), headers)
        : argv[1] === 'escalate'
        ? escalateRequest(argv.slice(1), headers)
        : argv[1] === 'spend'
        ? spendRequest(argv.slice(1), headers)
        : argv[1] === 'drop-merge'
        ? dropMergeRequest(argv.slice(1), headers, reason)
        : CLAIM_SUBS.includes(argv[1])
        ? claimRequest(argv.slice(1), headers)
        : TRIAGE_SUBS.includes(argv[1])
          ? triageRequest(argv.slice(1), headers)
          : STOP_SUBS.includes(argv[1])
            ? stopRequest(argv.slice(1), headers)
            : await factoryRequest(argv.slice(1), stdin, headers));
    } catch (error) {
      if (error instanceof UsageError) return fail(`${error.message}\n${USAGE}`, 2);
      throw error;
    }
  } else if (command === 'message') {
    const [to, ...words] = parsed.positionals;
    if (!to || !to.trim() || to.startsWith('--')) return fail(`message needs a session id or name first\n${USAGE}`, 2);
    if (words.length > 1) return fail('the text is one quoted argument, or on stdin', 2);
    if (words.length === 0 && stdin.isTTY) return fail('message needs its text: a quoted argument, or on stdin', 2);
    const text = words.length === 1 ? words[0] : await readAll(stdin);
    if (!text.trim()) return fail('the message is empty', 2);
    path = '/api/agent/messages';
    newRoute = true;
    request = withBody({ method: 'POST', headers }, { to, text });
  } else if (command === 'commit') {
    const files = parsed.positionals;
    if (files.length === 0) return fail(`commit needs the files, one by one\n${USAGE}`, 2);
    let message;
    if (flags.messageFile !== undefined) {
      try {
        message = readFileSync(flags.messageFile, 'utf-8');
      } catch (error) {
        return fail(`could not read the message file: ${error.message}`, 2);
      }
    } else {
      if (stdin.isTTY) return fail('the commit message goes on stdin or in --message-file <file>', 2);
      message = await readAll(stdin);
    }
    if (!message.trim()) return fail('the commit message is empty', 2);
    path = '/api/agent/commit';
    newRoute = true;
    request = withBody({ method: 'POST', headers }, { files, message });
  } else if (command === 'messages') {
    if (Object.keys(flags).some((f) => f !== 'all')) return fail(`messages takes only --all\n${USAGE}`, 2);
    path = '/api/agent/messages/read';
    newRoute = true;
    request = withBody({ method: 'POST', headers }, flags.all ? { all: true } : {});
  } else if (command === 'start') {
    if (flags.all) return fail(`--all goes only with messages\n${USAGE}`, 2);
    if (flags.continue) return fail(`--continue goes only with update\n${USAGE}`, 2);
    if (!flags.track || !flags.track.trim()) return fail(`--track is required\n${USAGE}`, 2);
    if (flags.mode !== undefined && !ACCEPTED_MODES.includes(flags.mode)) {
      return fail(`--mode must be one of: ${MODES.join(', ')}`, 2);
    }
    // Both checked before any request: a prompt the agent forgot to pipe in
    // must never start an empty session, and a terminal stdin would hang.
    if (stdin.isTTY) return fail("the prompt goes on stdin (a quoted heredoc: <<'EOF' ... EOF), and stdin is a terminal", 2);
    const prompt = await readAll(stdin);
    if (!prompt.trim()) return fail('the prompt on stdin is empty', 2);
    const body = { track: flags.track, prompt };
    if (flags.name !== undefined) body.name = flags.name;
    if (flags.mode !== undefined) body.permissionMode = flags.mode;
    if (flags.mcp !== undefined) body.mcpServers = flags.mcp;
    if (flags.account !== undefined) body.account = flags.account;
    if (flags.readOnly) body.access = 'read';
    if (flags.agent !== undefined) body.agent = flags.agent;
    request = {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
  } else if (command === 'list') {
    if (Object.keys(flags).length > 0) return fail(`list takes no flags\n${USAGE}`, 2);
    request = { method: 'GET', headers };
  } else if (command === 'land' || command === 'update') {
    // No track: the server takes it from this session's worktree. A named one
    // must be a track this session or one it started works in; the server checks.
    const allowed = command === 'update' ? ['track', 'continue'] : ['track'];
    if (Object.keys(flags).some((f) => !allowed.includes(f))) {
      return fail(`${command} takes only ${command === 'update' ? '--track and --continue' : '--track'}\n${USAGE}`, 2);
    }
    path = `/api/agent/${command}`;
    const body = {};
    if (flags.track !== undefined) {
      if (!flags.track.trim()) return fail(`--track needs a track name\n${USAGE}`, 2);
      body.track = flags.track;
    }
    // Finishes a merge an earlier `update` left in progress on a conflict.
    if (flags.continue) body.continue = true;
    request =
      Object.keys(body).length === 0
        ? { method: 'POST', headers }
        : { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  } else {
    return fail(command ? `unknown command: ${command}\n${USAGE}` : USAGE, 2);
  }

  if (reason !== undefined) {
    // A read needs no reason: refused rather than dropped, so a typo never goes unseen.
    if ((request.method ?? 'GET') === 'GET') return fail(`--reason goes with an action, not a read\n${USAGE}`, 2);
    request = withBody(request, { reason });
  }
  if (project !== undefined) ({ path, request } = withProject(path, request, project));

  let res;
  try {
    // No timeout: start waits for the track's branch and its dependency
    // install, and update for a reinstall, either of which can take minutes.
    res = await fetchImpl(`${url.replace(/\/+$/, '')}${path}`, request);
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || error?.message || String(error);
    return fail(
      `could not reach claude-remote at ${url}: ${cause}. In a Codex session this is usually its sandbox, which blocks the network: ` +
        'ask your user to approve this command outside the sandbox, or to allow network access in their Codex settings'
    );
  }
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    let routeMissing = false;
    try {
      const body = JSON.parse(text);
      message = body.error ?? text;
      // Fastify's own 404 for a route it does not have ({message: "Route GET:/… not found"}),
      // never one of ours, which say what was not found under `error`.
      routeMissing = res.status === 404 && typeof body.message === 'string' && body.message.startsWith('Route ');
    } catch {
      /* not JSON */
    }
    if (routeMissing && newRoute) {
      return fail('the claude-remote server is older than this command: it needs a Build & restart before it answers it');
    }
    return fail(`${res.status}: ${message}`);
  }
  if (command === 'land') {
    let closesCaller = true;
    try {
      closesCaller = JSON.parse(text).closesCaller !== false;
    } catch {
      /* not JSON: assume the caller closes, the safe thing to tell its agent */
    }
    // Either the agent's last words before the server closes this session, or
    // a parent's report that its child's track is on its way.
    out(
      closesCaller
        ? 'Land accepted; this session will close. The result arrives as a notification in claude-remote.\n'
        : "Land accepted; the track's sessions will close. The result arrives as a notification in claude-remote.\n"
    );
    return 0;
  }
  if (command === 'update') {
    // The server's detail says what merged, any reinstall, and what to do next.
    let reply = null;
    try {
      reply = JSON.parse(text);
    } catch {
      /* not JSON: print it as it came */
    }
    if (reply?.conflicted === true) {
      // Left in progress for this session to resolve: the paths, both sides,
      // and the way on. Non-zero, as nothing is merged yet.
      const side = (s) => `${s?.branch} ${s?.sha}`;
      const paths = (reply.paths ?? []).map((p) => `  ${p}\n`).join('');
      out(`${reply.detail}\nours (the track): ${side(reply.ours)}\ntheirs (merged in): ${side(reply.theirs)}\nconflicted:\n${paths}`);
      return 1;
    }
    if (reply) {
      out(`${reply.detail}\n`);
      return 0;
    }
  }
  out(text.endsWith('\n') ? text : `${text}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${JSON.stringify({ error: error?.message ?? String(error) })}\n`);
      process.exitCode = 1;
    }
  );
}
