/**
 * Likely duplicates among filed work (project/review-follow-ups.md, f-qccgol).
 *
 * Agents report the same problem under different titles: the port race of one
 * project's integration tests was filed three times, its migration numbering
 * twice. Exact-title dedupe (triage.ts) catches none of them. This is a cheap,
 * deterministic test, never a model call, so filing stays instant and free:
 *
 *  - one names the other's feature id (a "same as f-…" report), or
 *  - both name the same file (the `file` field, or a path in title or
 *    detail) and share a title word, or
 *  - their titles share at least MIN_SHARED words that carry meaning, and
 *    those are at least MIN_OVERLAP of the shorter title's words.
 *
 * Grouping only marks: the user merges a group (triage.ts mergeDuplicates),
 * nothing is dismissed automatically.
 */

export interface DupCandidate {
  featureId: string;
  title: string;
  detail: string | null;
  file: string | null;
}

const MIN_SHARED = 3;
const MIN_OVERLAP = 0.4;

/** Words that say nothing about which problem it is. */
const STOP = new Set(
  (
    'the a an and or but of to in on at by for from with without into onto over under is are was were be been being ' +
    'it its this that these those there here than then so as not no yes can could should would will may might must ' +
    'do does did done has have had get gets got make makes when while where which who what why how still also again ' +
    'some any all each every only just even other another more most less very too same one two before after up down ' +
    'out off now new old use used using via per'
  ).split(' ')
);

/** Files every change touches: naming one says nothing about the problem. */
const COMMON_FILES = new Set(['project.md', 'claude.md', 'readme.md', 'package.json', 'package-lock.json', 'cargo.toml', 'cargo.lock']);

/** Crude stemming: enough that "migrations"/"migration" and "fails"/"fail" meet. */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** A title's meaningful words, stemmed, once each. Feature ids and short words are left out. */
export function titleWords(title: string): Set<string> {
  const words = title
    .toLowerCase()
    .replace(/\bf-[a-z0-9]+\b/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w))
    .map(stem);
  return new Set(words);
}

/** Paths a text names (`dir/file.ext` or `file.ext`), lower-cased, `\` as `/`, common files left out. */
export function pathsIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.replace(/\\/g, '/').matchAll(/(?:[\w.-]+\/)*[\w-]+\.[a-z][a-z0-9]{0,5}\b/gi)) {
    const path = m[0].toLowerCase().replace(/^\.\//, '');
    // A bare "e.g" or "i.e" is no file.
    if (/^(e\.g|i\.e|etc\.)/.test(path)) continue;
    const name = path.split('/').pop() as string;
    if (!COMMON_FILES.has(name)) out.add(path);
  }
  return out;
}

function idsIn(text: string): Set<string> {
  return new Set([...text.toLowerCase().matchAll(/\bf-[a-z0-9]{4,}\b/g)].map((m) => m[0]));
}

interface Prepared {
  c: DupCandidate;
  words: Set<string>;
  paths: Set<string>;
  ids: Set<string>;
}

function prepare(c: DupCandidate): Prepared {
  const text = `${c.title}\n${c.detail ?? ''}`;
  const paths = pathsIn(text);
  if (c.file) for (const p of pathsIn(c.file)) paths.add(p);
  return { c, words: titleWords(c.title), paths, ids: idsIn(text) };
}

function sharedCount(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

/** A shared path counts when one ends with the other ("sidecar.rs" and "crates/daemon/tests/sidecar.rs"). */
function sharePath(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) for (const y of b) if (x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`)) return true;
  return false;
}

function similar(a: Prepared, b: Prepared): boolean {
  if (a.ids.has(b.c.featureId.toLowerCase()) || b.ids.has(a.c.featureId.toLowerCase())) return true;
  const shared = sharedCount(a.words, b.words);
  if (shared >= 1 && sharePath(a.paths, b.paths)) return true;
  const shorter = Math.min(a.words.size, b.words.size);
  return shared >= MIN_SHARED && shorter > 0 && shared / shorter >= MIN_OVERLAP;
}

/** Whether two filed items look like the same problem. */
export function likelyDuplicates(a: DupCandidate, b: DupCandidate): boolean {
  return a.featureId !== b.featureId && similar(prepare(a), prepare(b));
}

/** The first of `pool` that `item` looks like a duplicate of, or null. */
export function findDuplicate(item: DupCandidate, pool: DupCandidate[]): DupCandidate | null {
  const p = prepare(item);
  return pool.find((c) => c.featureId !== item.featureId && similar(p, prepare(c))) ?? null;
}

/**
 * Group a set of items, transitively (A like B, B like C: one group).
 * Returns feature id → its group's id (the group's first member, in input
 * order), for items that have at least one duplicate.
 */
export function groupDuplicates(items: DupCandidate[]): Map<string, string> {
  const prepared = items.map(prepare);
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < prepared.length; i++) {
    for (let j = i + 1; j < prepared.length; j++) {
      if (similar(prepared[i], prepared[j])) {
        const [ri, rj] = [find(i), find(j)];
        if (ri !== rj) parent[Math.max(ri, rj)] = Math.min(ri, rj);
      }
    }
  }
  const sizes = new Map<number, number>();
  items.forEach((_, i) => sizes.set(find(i), (sizes.get(find(i)) ?? 0) + 1));
  const out = new Map<string, string>();
  items.forEach((c, i) => {
    const root = find(i);
    if ((sizes.get(root) ?? 0) > 1) out.set(c.featureId, items[root].featureId);
  });
  return out;
}
