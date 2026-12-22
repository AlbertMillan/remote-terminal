// Install (or refresh) the repo's Claude Code skills into each Claude account's skills
// folder: skills/<name>/ -> <account configDir>/skills/<name>/ (docs/accounts.md).
// Cross-platform Node, no shell commands. Re-run after a skill changes; it reports
// which ones were out of date.
//
//   npm run install-skill              # every skill, into every account in config.json
//   node scripts/install-skill.mjs --dest <dir> [--dest <dir>]...   # these skills folders
//   ... --shared-dest <dir>   # a folder other tools use too (Codex's ~/.agents/skills)
//
// In a shared folder a skill is written only where none is, or over a copy this script made and
// nobody changed since: it leaves its files' hashes beside them, in .claude-remote.json.
//
// With no --dest it reads `accounts` from claude-remote's config.json
// (CLAUDE_REMOTE_CONFIG, else ~/.claude-remote/config.json); without any there, the
// two default accounts' folders, ~/.claude-personal and ~/.claude.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredAccounts, expandHome } from './claude-accounts.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = join(root, 'skills');

const args = process.argv.slice(2);
const valuesOf = (flag) => args.flatMap((a, i) => (a === flag && args[i + 1] ? [args[i + 1]] : []));
const dests = valuesOf('--dest');
const sharedDests = valuesOf('--shared-dest');

/** Every account's skills folder, from claude-remote's config. */
function accountSkillDirs() {
  const dirs = Object.values(configuredAccounts())
    .map((a) => (a && typeof a.configDir === 'string' ? join(expandHome(a.configDir), 'skills') : null))
    .filter(Boolean);
  return [...new Set(dirs)];
}

function sameTree(a, b) {
  if (!existsSync(b)) return false;
  for (const entry of readdirSync(a)) {
    const pa = join(a, entry);
    const pb = join(b, entry);
    if (statSync(pa).isDirectory()) {
      if (!sameTree(pa, pb)) return false;
    } else if (!existsSync(pb) || !readFileSync(pa).equals(readFileSync(pb))) {
      return false;
    }
  }
  return true;
}

const skills = readdirSync(srcRoot).filter((name) => existsSync(join(srcRoot, name, 'SKILL.md')));
for (const destRoot of dests.length + sharedDests.length > 0 ? dests : accountSkillDirs()) {
  for (const name of skills) {
    const src = join(srcRoot, name);
    const dest = join(destRoot, name);
    if (sameTree(src, dest)) {
      console.log(`${name}: up to date (${dest})`);
      continue;
    }
    const existed = existsSync(dest);
    cpSync(src, dest, { recursive: true });
    console.log(`${name}: ${existed ? 'updated' : 'installed'} -> ${dest}`);
  }
}

const MANIFEST = '.claude-remote.json';

/** Every file under `dir` but the manifest, as `{ 'a/b.md': <sha256> }`; a link is its own marker, never followed. */
function hashes(dir, prefix = '') {
  const out = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix + entry.name;
    const path = join(dir, entry.name);
    if (rel === MANIFEST) continue;
    if (entry.isDirectory()) Object.assign(out, hashes(path, `${rel}/`));
    else out[rel] = entry.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'not a file';
  }
  return out;
}

/** Whether the copy at `dest` is exactly what this script last wrote there. */
function untouched(dest) {
  try {
    if (!lstatSync(dest).isDirectory()) return false;
    const written = JSON.parse(readFileSync(join(dest, MANIFEST), 'utf-8')).files;
    const now = hashes(dest);
    return Object.keys({ ...written, ...now }).every((file) => written[file] === now[file]);
  } catch {
    return false;
  }
}

for (const destRoot of sharedDests) {
  for (const name of skills) {
    const src = join(srcRoot, name);
    const dest = join(destRoot, name);
    // lstat: a link with no target is something of the user's too.
    const exists = lstatSync(dest, { throwIfNoEntry: false }) !== undefined;
    if (exists && !untouched(dest)) {
      console.log(`${name}: left alone, not this script's own copy (${dest})`);
      continue;
    }
    if (exists && sameTree(src, dest)) {
      console.log(`${name}: up to date (${dest})`);
      continue;
    }
    cpSync(src, dest, { recursive: true });
    writeFileSync(join(dest, MANIFEST), JSON.stringify({ writtenBy: 'claude-remote scripts/install-skill.mjs', files: hashes(dest) }, null, 2));
    console.log(`${name}: ${exists ? 'updated' : 'installed'} -> ${dest}`);
  }
}
