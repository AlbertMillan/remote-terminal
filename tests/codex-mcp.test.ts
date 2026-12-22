import { describe, it, expect, vi } from 'vitest';
import { parseMcpList, withoutMcp, type McpEntry } from '../src/server/codex/mcp.js';
import { ProgramTimedOut, runProgram } from '../src/server/codex/run.js';

/** A read-only Codex peer gets no MCP tools, or it doesn't start (docs/codex-sessions.md). */

/** Codex's config as `mcp list` answers for it: a name turned off by `-c` is off, `--disable plugins` drops a plugin's. */
function fakeCodex(servers: Array<McpEntry & { plugin?: boolean; project?: boolean; stuck?: boolean }>) {
  return vi.fn(async (flags: string[], _cwd: string) =>
    servers
      .filter((s) => !(s.plugin && flags.includes('plugins')) && !(s.project && !flags.some((f) => f.startsWith('projects='))))
      .map((s) => ({ name: s.name, enabled: s.enabled && (s.stuck || !flags.includes(`mcp_servers.${s.name}.enabled=false`)) }))
  );
}
const BASE = ['-c', 'default_permissions=crpeer'];

describe('withoutMcp', () => {
  it('turns off each server of the config by name, and a plugin’s with its plugin', async () => {
    const list = fakeCodex([{ name: 'node_repl', enabled: true }, { name: 'off', enabled: false }, { name: 'cua_repl', enabled: true, plugin: true }]);
    const flags = await withoutMcp(BASE, 'C:\\wt', list);
    // Never cua_repl: Codex refuses a config that turns off a server it has no entry for.
    expect(flags).toEqual([...BASE, '--disable', 'plugins', '--disable', 'apps', '-c', 'mcp_servers.node_repl.enabled=false']);
    // Checked with the very flags the session gets, in its own folder.
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0].slice(0, flags.length)).toEqual(flags);
    expect(list.mock.calls.map(([, cwd]) => cwd)).toEqual(['C:\\wt', 'C:\\wt']);
  });

  it('refuses when one stays on, naming it', async () => {
    await expect(withoutMcp(BASE, '/wt', fakeCodex([{ name: 'managed', enabled: true, stuck: true }]))).rejects.toThrow(/stay on: managed/);
  });

  it('refuses for a server an untrusted project hides until the user trusts it', async () => {
    const list = fakeCodex([{ name: 'proj', enabled: true, project: true }]);
    await expect(withoutMcp(BASE, 'C:\\wt', list)).rejects.toThrow(/stay on: proj.*trust the folder first/);
    expect(list.mock.calls[1][0].at(-1)).toBe('projects={"C:\\\\wt"={trust_level="trusted"}}');
  });

  it('refuses a name that can’t be typed, and passes on a failed list', async () => {
    for (const name of ['a b', 'a.b', 'a"&calc', '']) {
      await expect(withoutMcp(BASE, '/wt', fakeCodex([{ name, enabled: true }])), name).rejects.toThrow(/typed safely/);
    }
    await expect(withoutMcp(BASE, '/wt', async () => { throw new Error('codex mcp list timed out'); })).rejects.toThrow(/timed out/);
  });

  it('never starts the real codex in a test', async () => {
    await expect(withoutMcp(BASE, '/wt')).rejects.toThrow(/No test/);
  });
});

describe('reading the list', () => {
  it('keeps the name and whether it is on, nothing else', () => {
    expect(parseMcpList('[{"name":"a","enabled":true,"transport":{"env":{"KEY":"secret-1"}}}]')).toEqual([{ name: 'a', enabled: true }]);
  });

  it('refuses anything it can’t read, without quoting it', () => {
    for (const bad of ['secret-1', '{"secret-1":1}', '[{"name":"secret-1"}]', '[null]', '[{"enabled":true}]', '']) {
      expect(() => parseMcpList(bad), bad).toThrow(/^codex mcp list gave no readable list$/);
    }
  });

});

describe('runProgram', () => {
  it('gives a program’s output, and only its exit code when it fails or is too slow', async () => {
    const run = (code: string, ms = 20_000) => runProgram('codex mcp list', process.execPath, ['-e', code], { cwd: process.cwd(), timeoutMs: ms, maxOutput: 1000 });
    await expect(run('process.stdout.write("[]")')).resolves.toBe('[]');
    await expect(run('console.log("secret-1");process.exit(3)')).rejects.toThrow(/^codex mcp list failed \(exit 3\)$/);
    await expect(run('setInterval(()=>{},1000)', 100)).rejects.toBeInstanceOf(ProgramTimedOut);
    await expect(run('process.stdout.write("x".repeat(2000))')).rejects.toThrow(/^codex mcp list gave too much output$/);
    await expect(runProgram('codex mcp list', 'no-such-program-x', [], { cwd: process.cwd(), timeoutMs: 1000 })).rejects.toThrow(/could not be started/);
  });
});
