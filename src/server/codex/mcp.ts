import { runCodex } from './run.js';

/**
 * No MCP servers, plugins or apps for a read-only Codex peer: Codex runs them outside its
 * sandbox, and a tool that calls itself read-only runs without asking, so one could write the
 * builder's worktree (docs/codex-sessions.md, "A read-only Codex peer"). No flag turns every
 * server off, so they are listed and turned off by name, then listed again: a server that can't
 * be shown to be off refuses the launch.
 */

export interface McpEntry {
  name: string;
  enabled: boolean;
}
/** `codex <flags> mcp list` in `cwd`. */
export type ListMcp = (flags: string[], cwd: string) => Promise<McpEntry[]>;

/** Each list takes 0.1 s, and over 4 s was seen on a busy machine: too short would refuse a good launch. */
const TIMEOUT_MS = 20_000;
const MAX_OUTPUT = 4_000_000;
/** What can be typed into a shell and into a dotted config key as it is. */
const PLAIN_NAME = /^[A-Za-z0-9_-]+$/;
const NO_PLUGINS = ['--disable', 'plugins', '--disable', 'apps'];

/** Name and enabled only: the rest can hold tokens, so neither it nor a parse error's quote of it leaves here. */
export function parseMcpList(json: string): McpEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('codex mcp list gave no readable list');
  }
  if (!Array.isArray(parsed)) throw new Error('codex mcp list gave no readable list');
  return parsed.map((entry: { name?: unknown; enabled?: unknown } | null) => {
    if (typeof entry?.name !== 'string' || typeof entry.enabled !== 'boolean') throw new Error('codex mcp list gave no readable list');
    return { name: entry.name, enabled: entry.enabled };
  });
}

const listCodexMcp: ListMcp = async (flags, cwd) =>
  parseMcpList(await runCodex('codex mcp list', [...flags, 'mcp', 'list', '--json'], { cwd, timeoutMs: TIMEOUT_MS, maxOutput: MAX_OUTPUT }));

/** `flags` plus those that leave a session in `cwd` with no MCP server; throws when that can't be shown. */
export async function withoutMcp(flags: string[], cwd: string, list: ListMcp = listCodexMcp): Promise<string[]> {
  const on = (await list(NO_PLUGINS, cwd)).filter((s) => s.enabled).map((s) => s.name);
  if (on.some((name) => !PLAIN_NAME.test(name))) throw new Error('an MCP server in the Codex config has a name that can’t be typed safely');
  const final = [...flags, ...NO_PLUGINS, ...on.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`])];
  // As if the folder were trusted: until it is, Codex hides the servers of the project's own
  // .codex/config.toml, and would load them once the user answers its trust question.
  const trusted = `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`;
  const left = (await list([...final, '-c', trusted], cwd)).filter((s) => s.enabled).map((s) => s.name);
  if (left.length > 0) {
    const names = left.filter((name) => PLAIN_NAME.test(name)).join(', ') || 'a server';
    throw new Error(
      `a read-only Codex session runs with no MCP servers, and these would stay on: ${names}. ` +
        'If they are in the project’s own .codex/config.toml, open Codex there and trust the folder first'
    );
  }
  return final;
}
