import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readClaudeNames, readClaudeRegistry } from '../src/server/sessions/claude-registry.js';
import { claudeNameFlag } from '../src/server/sessions/session-open.js';

describe('claudeNameFlag', () => {
  it('quotes a plain name', () => {
    expect(claudeNameFlag('planner')).toBe(' --name "planner"');
    expect(claudeNameFlag('  Fork: Split view ')).toBe(' --name "Fork: Split view"');
  });

  it('omits a name no shell quotes safely, rather than break the command', () => {
    for (const name of ['say "hi"', '$HOME', '100%', 'a`b', 'wow!', 'C:\\x', 'two\nlines']) {
      expect(claudeNameFlag(name)).toBe('');
    }
  });

  it('omits an empty name', () => {
    expect(claudeNameFlag('')).toBe('');
    expect(claudeNameFlag('   ')).toBe('');
    expect(claudeNameFlag(null)).toBe('');
  });
});

describe('readClaudeNames', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cr-claude-registry-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const entry = (pid: number, sessionId: string, name: string) =>
    writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId, name, nameSource: 'derived', status: 'idle' }));

  it('maps each live session id to its name', () => {
    entry(1, 'aaa', 'rimworldy-ae');
    entry(2, 'bbb', 'planner');
    const names = readClaudeNames(dir, () => true);
    expect(Object.fromEntries(names)).toEqual({ aaa: 'rimworldy-ae', bbb: 'planner' });
  });

  it('skips an entry whose process is gone', () => {
    entry(1, 'aaa', 'alive');
    entry(2, 'bbb', 'killed');
    expect([...readClaudeNames(dir, (pid) => pid === 1).values()]).toEqual(['alive']);
  });

  it('skips malformed files and other files, and never throws', () => {
    entry(1, 'aaa', 'ok');
    writeFileSync(join(dir, '2.json'), '{ half-written');
    writeFileSync(join(dir, '3.json'), JSON.stringify({ pid: '3', sessionId: 'ccc', name: 'bad pid' }));
    writeFileSync(join(dir, '4.json'), JSON.stringify({ pid: 4, sessionId: 'ddd' }));
    writeFileSync(join(dir, '5.abc.key'), '{"peerToken":"x"}');
    expect(Object.fromEntries(readClaudeNames(dir, () => true))).toEqual({ aaa: 'ok' });
  });

  it("reads every account's registry folder, a missing one included", () => {
    entry(1, 'aaa', 'work-one');
    const other = join(dir, 'personal-sessions');
    mkdirSync(other);
    writeFileSync(join(other, '2.json'), JSON.stringify({ pid: 2, sessionId: 'bbb', name: 'personal-one' }));
    const names = readClaudeNames([dir, other, join(dir, 'nope')], () => true);
    expect(Object.fromEntries(names)).toEqual({ aaa: 'work-one', bbb: 'personal-one' });
  });

  it('says since when a busy Claude has been working, and nothing for any other', () => {
    const since = Date.parse('2026-12-22T10:00:00.000Z');
    const put = (pid: number, fields: object) =>
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: `s${pid}`, name: `n${pid}`, ...fields }));
    put(1, { status: 'busy', statusUpdatedAt: since });
    put(2, { status: 'idle', statusUpdatedAt: since });
    put(3, { status: 'busy' });
    put(4, { status: 'busy', statusUpdatedAt: 1e300 });
    put(5, { status: 'busy', statusUpdatedAt: since });
    put(6, { status: 'busy', statusUpdatedAt: since, name: undefined });
    const state = readClaudeRegistry(dir, (pid) => pid !== 5);
    expect(Object.fromEntries(state.working)).toEqual({ s1: '2026-12-22T10:00:00.000Z', s6: '2026-12-22T10:00:00.000Z' });
    expect([...state.names.keys()]).toEqual(['s1', 's2', 's3', 's4']);
  });

  it('gives every status as Claude wrote it, with what a waiting one waits for', () => {
    const put = (pid: number, fields: object) =>
      writeFileSync(join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: `s${pid}`, ...fields }));
    put(1, { status: 'waiting', waitingFor: 'input needed', statusUpdatedAt: 5 });
    put(2, { status: 'shell', statusUpdatedAt: 6 });
    put(3, { status: 'waiting', waitingFor: 7, statusUpdatedAt: 8 });
    put(4, { status: 'idle' });
    put(5, { status: 'idle', statusUpdatedAt: 1e300 });
    expect(Object.fromEntries(readClaudeRegistry(dir, () => true).readings)).toEqual({
      s1: { pid: 1, status: 'waiting', waitingFor: 'input needed', since: 5 },
      s2: { pid: 2, status: 'shell', waitingFor: null, since: 6 },
      s3: { pid: 3, status: 'waiting', waitingFor: null, since: 8 },
    });
  });

  it('returns nothing for a missing folder', () => {
    expect(readClaudeNames(join(dir, 'nope'), () => true).size).toBe(0);
  });
});
