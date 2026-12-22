import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import { dirname, isAbsolute, join } from 'path';
import { getConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';
import { pathKey, relativeInside } from '../utils/paths.js';
import { isNetworkPath } from '../sessions/project-root.js';

const logger = createLogger('project-registry');

/**
 * User-owned registry of project structure. The server stores PATHS ONLY — all
 * project content lives in the repo's own markdown — so this file stays small
 * enough to hand-edit, which is the point: it is where the nested-directory
 * layout is declared.
 *
 * Discovery (~/.claude/projects/*) reports every directory Claude Code has ever
 * run in, which over-counts badly: one Unity project shows up as five entries
 * (its nested Assets/Scripts subdirs each get their own transcript dir). The
 * roll-up rules here fold those back into the project they belong to.
 */
export interface RegistryProject {
  cwd: string;
  /** Path to the canonical index, relative to cwd and inside it. Defaults to PROJECT.md. */
  doc?: string;
  /** Override the display name (defaults to the directory basename). */
  name?: string;
  /** The account its new sessions default to (accounts.ts); any session may pick another. */
  account?: string;
}

export interface Registry {
  projects: RegistryProject[];
  /**
   * Roots whose immediate children are each a SEPARATE project rather than
   * nested dirs of the root — the exception to prefix roll-up. `ideas/` is the
   * motivating case: ideas/atlas and ideas/noesis are unrelated projects that
   * merely share a parent folder.
   */
  splitChildren: string[];
  /**
   * Projects starred in the sidebar, pinned above the rest. Kept here rather
   * than in the browser so every device sees the same list.
   */
  favorites: string[];
}

const DEFAULT_DOC = 'PROJECT.md';

function emptyRegistry(): Registry {
  return { projects: [], splitChildren: [], favorites: [] };
}

export function getRegistryPath(): string {
  return join(getConfig().persistence.dataDir, 'projects.json');
}

/**
 * Load the registry. A missing file is a valid empty registry (the feature is
 * additive), and a malformed one degrades to empty with a warning rather than
 * taking the board down — the file is hand-editable, so bad JSON is expected
 * to happen eventually.
 */
export function loadRegistry(): Registry {
  const path = getRegistryPath();
  if (!existsSync(path)) return emptyRegistry();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    return normalizeRegistry(parsed);
  } catch (error) {
    logger.warn({ error, path }, 'registry: unreadable or malformed, treating as empty');
    return emptyRegistry();
  }
}

/**
 * True when `doc` names a file below `cwd`. The index is read and written through
 * this path (and handed to git as a repo-relative one), so `..` or an absolute path
 * would point the board at a file outside the project. Lexical only.
 */
function isConfinedDoc(cwd: string, doc: string): boolean {
  // Judged on join(), as docPathFor() builds it; `''` is the project folder itself.
  return !isAbsolute(doc) && !!relativeInside(cwd, join(cwd, doc));
}

/**
 * The first `doc` in an unnormalized registry that leaves its project, or null.
 * Asked before normalizeRegistry() drops it, so a save through the API can say so.
 */
export function escapingDoc(raw: unknown): string | null {
  const projects = (raw as { projects?: unknown } | null | undefined)?.projects;
  if (!Array.isArray(projects)) return null;
  for (const entry of projects) {
    const e = entry as Record<string, unknown> | null;
    if (typeof e?.cwd !== 'string' || typeof e.doc !== 'string' || !e.doc) continue;
    if (!isConfinedDoc(e.cwd, e.doc)) return e.doc;
  }
  return null;
}

// loadRegistry() runs on every board poll, so a bad hand-written `doc` is logged once.
const warnedDocs = new Set<string>();

function confinedDoc(cwd: string, doc: string): boolean {
  if (isConfinedDoc(cwd, doc)) return true;
  const key = `${cwd}\0${doc}`;
  if (!warnedDocs.has(key)) {
    warnedDocs.add(key);
    logger.warn({ cwd, doc }, 'registry: ignoring doc outside the project');
  }
  return false;
}

/** Coerce arbitrary parsed JSON into a valid Registry, dropping junk entries. */
export function normalizeRegistry(raw: unknown): Registry {
  if (!raw || typeof raw !== 'object') return emptyRegistry();
  const obj = raw as Record<string, unknown>;

  const projects: RegistryProject[] = [];
  if (Array.isArray(obj.projects)) {
    for (const entry of obj.projects) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.cwd !== 'string' || !e.cwd.trim()) continue;
      projects.push({
        cwd: e.cwd,
        ...(typeof e.doc === 'string' && e.doc && confinedDoc(e.cwd, e.doc) ? { doc: e.doc } : {}),
        ...(typeof e.name === 'string' && e.name ? { name: e.name } : {}),
        ...(typeof e.account === 'string' && e.account ? { account: e.account } : {}),
      });
    }
  }

  const paths = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && !!s.trim()) : [];

  return { projects, splitChildren: paths(obj.splitChildren), favorites: paths(obj.favorites) };
}

/**
 * The first network path `next` would declare that `current` does not already, or null.
 * Discovery reads a UNC folder only because projects.json declares it, so a save through
 * the API must not add one: the board would then offer the user's NTLM hash to that host.
 * One written into the file by hand stays, so the document still saves whole. Only stored
 * *network* paths count as already there: pathKey() collapses `\\host\x` to `\host\x`.
 */
export function addedNetworkPath(next: Registry, current: Registry): string | null {
  const added = (paths: string[], stored: string[]): string | undefined => {
    const known = new Set(stored.filter(isNetworkPath).map(pathKey));
    return paths.find((p) => isNetworkPath(p) && !known.has(pathKey(p)));
  };
  const cwds = (r: Registry): string[] => r.projects.map((p) => p.cwd);
  return added(cwds(next), cwds(current)) ?? added(next.splitChildren, current.splitChildren) ?? null;
}

export function saveRegistry(registry: Registry): void {
  const path = getRegistryPath();
  writeFileAtomic(path, `${JSON.stringify(registry, null, 2)}\n`);
  logger.info({ path, projects: registry.projects.length }, 'registry: saved');
}

/**
 * Write via a temp file and rename, so a crash mid-write never leaves a
 * truncated projects.json — loadRegistry() would read that as empty, and the
 * next write would save the empty registry over the user's layout.
 */
function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

/** projects.json exists but is not a JSON object, so it must not be rewritten. */
export class RegistryUnreadableError extends Error {
  constructor(readonly path: string) {
    super(`${path} is not valid JSON — fix it by hand before changing it here`);
    this.name = 'RegistryUnreadableError';
  }
}

/**
 * Star or unstar a project, returning the new favourites.
 *
 * Edits the parsed file in place rather than round-tripping it through
 * normalizeRegistry(): loadRegistry() reads a malformed file as EMPTY, and
 * normalizing drops keys and entries it doesn't recognise, so either would let
 * one click on a star erase a hand-edited layout. An unparseable file throws
 * instead of being overwritten.
 *
 * Matched by pathKey so a favourite saved as `c:\foo` is still found (and
 * removed) when the board reports `C:\foo`. `isOnBoard`, when given, prunes
 * favourites whose project has gone — nothing in the UI could unstar them.
 */
export function setFavorite(
  cwd: string,
  favorite: boolean,
  isOnBoard?: (cwd: string) => boolean
): string[] {
  const path = getRegistryPath();
  const raw = readRawRegistry(path);

  const key = pathKey(cwd);
  const rest = normalizeRegistry(raw).favorites.filter(
    (f) => pathKey(f) !== key && (!isOnBoard || isOnBoard(f))
  );
  const favorites = favorite ? [...rest, cwd] : rest;
  raw.favorites = favorites;
  writeFileAtomic(path, `${JSON.stringify(raw, null, 2)}\n`);
  logger.info({ path, cwd, favorite }, 'registry: favourite saved');
  return favorites;
}

/**
 * projects.json as parsed, for an in-place edit (see setFavorite). Missing is
 * empty; anything that isn't a JSON object throws rather than being overwritten.
 */
function readRawRegistry(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    throw new RegistryUnreadableError(path);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RegistryUnreadableError(path);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Set or clear (`null`) the account a project's new sessions and jobs default to
 * (accounts.ts). Edits the file in place like setFavorite, touching only this
 * project's entry. A project with no entry gets one — which also makes it a
 * roll-up anchor, folding its nested folders in; its account covers them anyway.
 * Clearing only drops `account`: the entry may be a hand-written registration.
 */
export function setProjectAccount(cwd: string, account: string | null): void {
  const path = getRegistryPath();
  const raw = readRawRegistry(path);
  const key = pathKey(cwd);
  const projects = Array.isArray(raw.projects) ? (raw.projects as unknown[]) : [];
  const entry = projects.find((p): p is Record<string, unknown> => {
    const e = p as Record<string, unknown> | null;
    return !!e && typeof e === 'object' && typeof e.cwd === 'string' && pathKey(e.cwd) === key;
  });
  if (entry) {
    if (account) entry.account = account;
    else delete entry.account;
  } else if (account) {
    projects.push({ cwd, account });
  } else {
    return; // nothing stored, nothing to clear
  }
  raw.projects = projects;
  writeFileAtomic(path, `${JSON.stringify(raw, null, 2)}\n`);
  logger.info({ path, cwd, account }, 'registry: project account saved');
}

/** Absolute path to a project's canonical index document. */
export function docPathFor(project: RegistryProject): string {
  const { cwd, doc } = project;
  return join(cwd, doc && confinedDoc(cwd, doc) ? doc : DEFAULT_DOC);
}

// --- Roll-up ---------------------------------------------------------------

/** The separator pathKey() normalizes every path to. */
const SEP = '\\';

/**
 * True when `child` lies strictly inside `parent`. Uses pathKey so Windows
 * case and separator differences never cause a miss, and requires a separator
 * at the boundary so "foo-bar" is not treated as a child of "foo".
 */
export function isDescendantOf(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  return c !== p && c.startsWith(p + SEP);
}

/** Depth of a path in separator-normalized terms, for "most specific wins". */
function depth(p: string): number {
  return pathKey(p).split(SEP).length;
}

export interface RolledUpProject {
  cwd: string; // the parent/canonical project directory
  /** Discovered directories folded into this project (excludes cwd itself). */
  nested: string[];
}

/**
 * Fold discovered directories into canonical projects.
 *
 * A directory rolls up into the DEEPEST registered project (or split-child
 * root) that contains it, so a registered inner project always beats an outer
 * one. Immediate children of a `splitChildren` root become projects in their
 * own right; anything deeper than that rolls up into the child, not the root.
 *
 * Unmatched directories remain standalone projects — nothing is ever hidden.
 */
export function rollUpProjects(discoveredCwds: string[], registry: Registry): RolledUpProject[] {
  // Roots that own their descendants, deepest first so the most specific wins.
  const anchors: string[] = [...registry.projects.map((p) => p.cwd)];

  // Each immediate child of a split root is its own anchor.
  for (const root of registry.splitChildren) {
    for (const cwd of discoveredCwds) {
      if (!isDescendantOf(cwd, root)) continue;
      const rel = pathKey(cwd).slice(pathKey(root).length + 1);
      const immediate = rel.split(SEP)[0];
      if (!immediate) continue;
      const childPath = join(root, immediate);
      if (!anchors.some((a) => pathKey(a) === pathKey(childPath))) anchors.push(childPath);
    }
  }

  anchors.sort((a, b) => depth(b) - depth(a));

  const byAnchor = new Map<string, RolledUpProject>();
  const standalone: RolledUpProject[] = [];

  for (const cwd of discoveredCwds) {
    const anchor = anchors.find((a) => pathKey(a) === pathKey(cwd) || isDescendantOf(cwd, a));
    if (!anchor) {
      standalone.push({ cwd, nested: [] });
      continue;
    }
    const key = pathKey(anchor);
    let entry = byAnchor.get(key);
    if (!entry) {
      entry = { cwd: anchor, nested: [] };
      byAnchor.set(key, entry);
    }
    if (pathKey(cwd) !== key) entry.nested.push(cwd);
  }

  // A split-child root that is itself registered keeps its own entry, but an
  // anchor with no discovered directory at all contributes nothing.
  return [...byAnchor.values(), ...standalone];
}
