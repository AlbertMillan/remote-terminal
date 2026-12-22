import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * scripts/install-skill.mjs copies skills/<name>/ into a Claude Code skills
 * folder, so the installed copy cannot silently fall behind the repo's.
 */

const SCRIPT = join(__dirname, '..', 'scripts', 'install-skill.mjs');
const SOURCE = join(__dirname, '..', 'skills', 'claude-remote-sessions', 'SKILL.md');
const FACTORY = join(__dirname, '..', 'skills', 'claude-remote-sessions', 'factory.md');

let dest: string;

function install(): string {
  return execFileSync(process.execPath, [SCRIPT, '--dest', dest], { encoding: 'utf-8' });
}

describe('install-skill', () => {
  it('installs, then reports up to date, then refreshes a drifted copy', () => {
    dest = makeTmpDataDir('skill-dest');
    const installed = join(dest, 'claude-remote-sessions', 'SKILL.md');

    expect(install()).toMatch(/claude-remote-sessions: installed/);
    expect(readFileSync(installed, 'utf-8')).toBe(readFileSync(SOURCE, 'utf-8'));

    expect(install()).toMatch(/claude-remote-sessions: up to date/);

    appendFileSync(installed, '\nlocal drift\n');
    expect(install()).toMatch(/claude-remote-sessions: updated/);
    expect(readFileSync(installed, 'utf-8')).toBe(readFileSync(SOURCE, 'utf-8'));
  });

  it("copies the skill's other files too: factory.md, which SKILL.md tells agents to open", () => {
    dest = makeTmpDataDir('skill-dest-factory');
    const factory = join(dest, 'claude-remote-sessions', 'factory.md');
    install();
    expect(readFileSync(factory, 'utf-8')).toBe(readFileSync(FACTORY, 'utf-8'));
    expect(readFileSync(SOURCE, 'utf-8')).toContain('read `factory.md` in this skill\'s folder');

    // A drifted factory.md alone is refreshed as well.
    appendFileSync(factory, '\nlocal drift\n');
    expect(install()).toMatch(/claude-remote-sessions: updated/);
    expect(readFileSync(factory, 'utf-8')).toBe(readFileSync(FACTORY, 'utf-8'));
  });

  it("in a shared folder, writes only over its own untouched copy", () => {
    const shared = makeTmpDataDir('skill-shared');
    const run = () => execFileSync(process.execPath, [SCRIPT, '--shared-dest', shared], { encoding: 'utf-8' });
    const skill = join(shared, 'claude-remote-sessions', 'SKILL.md');
    expect(run()).toMatch(/claude-remote-sessions: installed/);
    expect(run()).toMatch(/claude-remote-sessions: up to date/);
    // The copy of an older version: ours, and unchanged since.
    const manifest = join(shared, 'claude-remote-sessions', '.claude-remote.json');
    const files = JSON.parse(readFileSync(manifest, 'utf-8')).files;
    writeFileSync(skill, 'older');
    writeFileSync(manifest, JSON.stringify({ files: { ...files, 'SKILL.md': createHash('sha256').update('older').digest('hex') } }));
    expect(run()).toMatch(/claude-remote-sessions: updated/);
    expect(readFileSync(skill, 'utf-8')).toBe(readFileSync(SOURCE, 'utf-8'));
    appendFileSync(skill, "\nthe user's line\n");
    expect(run()).toMatch(/claude-remote-sessions: left alone/);
    expect(readFileSync(skill, 'utf-8')).toContain("the user's line");
    rmSync(manifest);
    expect(run()).toMatch(/left alone/);
  });

  it("with no --dest, installs into every account in claude-remote's config", () => {
    const dir = makeTmpDataDir('skill-accounts');
    const config = join(dir, 'config.json');
    const personal = join(dir, 'personal');
    const work = join(dir, 'work');
    writeFileSync(config, JSON.stringify({ accounts: { personal: { configDir: personal }, work: { configDir: work } } }));
    const out = execFileSync(process.execPath, [SCRIPT], { encoding: 'utf-8', env: { ...process.env, CLAUDE_REMOTE_CONFIG: config } });
    expect(out).toContain(join(personal, 'skills', 'claude-remote-sessions'));
    expect(out).toContain(join(work, 'skills', 'claude-remote-sessions'));
    expect(readFileSync(join(work, 'skills', 'claude-remote-sessions', 'SKILL.md'), 'utf-8')).toBe(readFileSync(SOURCE, 'utf-8'));
  });
});
