/**
 * Track lanes (project/factory-track-lanes.md): a track's features split into
 * ordered groups, one agent each, that run in parallel in their own worktrees
 * and merge back into the track's branch.
 */

/** `progress.notes` key on a track unit's state: how it was sent (send.ts), read by the board. */
export const SPLIT_NOTE = 'split';

/** A track's split note, parsed; null when absent or unreadable. */
export function parseSplitNote(raw: string | undefined): { reason: string; lanes: number; links: LaneLink[] } | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as { reason?: unknown; lanes?: unknown; links?: unknown };
    if (typeof j.reason !== 'string' || typeof j.lanes !== 'number') return null;
    const links = Array.isArray(j.links)
      ? j.links.filter(
          (l): l is LaneLink =>
            !!l && typeof l === 'object' && ['kind', 'from', 'to', 'detail'].every((k) => typeof (l as Record<string, unknown>)[k] === 'string')
        )
      : [];
    return { reason: j.reason, lanes: j.lanes, links };
  } catch {
    return null;
  }
}

/** Every lane's branch starts with this and its number (`factory/lane-<n>-<track slug>-<key feature>`). */
export const LANE_BRANCH_PREFIX = 'factory/lane-';

const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'track';

/**
 * What names a lane's branch and folder: its smallest feature id. Stable for the lane's
 * life (its features never change; a reclaim may lead with another one), and never
 * reused: a feature whose lane merged is ticked, so it is not sent again. A name
 * from the lane number and track alone would repeat on the next send, and the merge
 * queue, idempotent per branch, would answer the new lane with the old merge's ticket.
 */
export function laneKeyFeature(featureIds: string[]): string {
  return [...featureIds].sort()[0] ?? 'lane';
}

/** A lane's branch, made from its track branch. */
export function laneBranchName(trackName: string, lane: number, keyFeature: string): string {
  return `${LANE_BRANCH_PREFIX}${lane}-${slug(trackName)}-${keyFeature}`;
}

/** A lane's worktree folder name: short, as git refuses paths past ~210 chars on Windows. */
export function laneFolderName(lane: number, keyFeature: string): string {
  return `factory-lane-${lane}-${keyFeature}`;
}

/**
 * Whether `branch` is named like a lane's. Necessary, not sufficient: a loose item
 * titled "Lane 2 fix" gets `factory/lane-2-fix-<id>`. Ask the item's stored `lane`
 * (merge-queue.ts) or compare with `laneBranchName` (deps.ts) as well.
 */
export function hasLaneBranchShape(branch: string): boolean {
  return /^factory\/lane-\d+-/.test(branch);
}

/** Whether `branch` is exactly what some lane of `trackName` keyed by `keyFeature` is called. */
export function isLaneBranchOf(branch: string, trackName: string, keyFeature: string): boolean {
  const lane = /^factory\/lane-(\d+)-/.exec(branch);
  return lane !== null && branch === laneBranchName(trackName, Number(lane[1]), keyFeature);
}

/** How strong a model is, by its family; an unknown name ranks lowest. */
function modelRank(model: string): number {
  const m = model.toLowerCase();
  if (m.includes('opus')) return 3;
  if (m.includes('sonnet')) return 2;
  if (m.includes('haiku')) return 1;
  return 0;
}

/**
 * The model a unit of several features runs on: the strongest any of them asked
 * for (`--model`, or shaping's tier), the first named on a tie; null when none did.
 */
export function strongestModel(models: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const m of models) {
    if (!m) continue;
    if (best === null || modelRank(m) > modelRank(best)) best = m;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Splitting a track on send: which open features are linked, and the groups.

/** An open feature of the track being sent, with its spec's text when it links one. */
export interface LaneFeature {
  id: string;
  title: string;
  /** Spec path relative to the project, when the line links one. */
  spec: string | null;
  /** The spec's text; null when there is none or it could not be read. */
  specText: string | null;
}

export type LinkKind = 'spec' | 'names' | 'after' | 'file' | 'no-spec';

/** Why two features go in one lane. `from` is the feature whose spec says so (`spec`: either). */
export interface LaneLink {
  kind: LinkKind;
  from: string;
  to: string;
  /** The shared spec, the name or phrase found, or the shared file. */
  detail: string;
}

/**
 * Files nearly every spec names, which say nothing about two features touching
 * the same code: the plan, the instructions, the QA contract.
 */
const COMMON_FILES = new Set(['project.md', 'claude.md', 'readme.md', 'project/qa.md', 'session-log.md']);

const FILE = /(?:^|[\s`'"([])((?:~\/|\.{1,2}\/)?[A-Za-z0-9_.@~-]*(?:\/[A-Za-z0-9_.@-]+)*\.(?:ts|tsx|js|mjs|cjs|json|md|kt|kts|css|html|bat|vbs|ps1|sh|sql|yml|yaml|toml|py))(?=$|[\s`'"),.;:\]])/g;

/** The files a spec names, as written (a path or a bare name), lower-cased; the common ones left out. */
export function namedFiles(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(FILE)) {
    const file = m[1].replace(/^\.\//, '').toLowerCase();
    if (!file || file.startsWith('.') && !file.includes('/') && file.split('.').length < 3) continue;
    if (!COMMON_FILES.has(file)) out.add(file);
  }
  return out;
}

/** The part of a feature title before its dash-separated detail ("Warn before a login ends — …"). */
export function headline(title: string): string {
  return title.split(/\s+[—–]\s+|\s+-\s+/)[0].replace(/[`*_]/g, '').trim();
}

const norm = (s: string) => s.toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ');

/** A headline specific enough to count as naming its feature: two words and eight letters at least. */
const nameable = (h: string) => h.split(' ').filter(Boolean).length >= 2 && h.length >= 8;

/**
 * Every link between the open features (project/factory-track-lanes.md):
 *  - `spec`: both lines link the same spec file;
 *  - `names`: one's spec names the other by id or by its title's headline;
 *  - `after`: one's spec says "after <the other's headline, or its first words>";
 *  - `file`: both specs name the same file.
 *  - `no-spec`: one of them has no spec to read, so nothing shows it is independent;
 *    it stays with the others rather than risk splitting a chain.
 * Only open features are given, so a link to work already done never counts.
 * Plain text matching, no model call: sending stays instant and free.
 */
export function findLinks(open: LaneFeature[]): LaneLink[] {
  const links: LaneLink[] = [];
  const files = new Map(open.map((f) => [f.id, f.specText ? namedFiles(f.specText) : new Set<string>()]));
  for (let i = 0; i < open.length; i++) {
    for (let j = i + 1; j < open.length; j++) {
      const a = open[i];
      const b = open[j];
      if (!a.specText || !b.specText) {
        const lone = !a.specText ? a : b;
        links.push({ kind: 'no-spec', from: lone.id, to: lone === a ? b.id : a.id, detail: `${lone.id} has no spec to read` });
        continue;
      }
      if (a.spec && b.spec && norm(a.spec) === norm(b.spec)) {
        links.push({ kind: 'spec', from: a.id, to: b.id, detail: a.spec });
        continue;
      }
      const named = nameLink(a, b) ?? nameLink(b, a);
      if (named) {
        links.push(named);
        continue;
      }
      const shared = [...(files.get(a.id) ?? [])].filter((x) => files.get(b.id)?.has(x));
      // A spec naming the other's spec file is the same as naming the feature.
      if (shared.length > 0) links.push({ kind: 'file', from: a.id, to: b.id, detail: shared.slice(0, 3).join(', ') });
    }
  }
  return links;
}

/** How `from`'s spec names `to`, if it does. */
function nameLink(from: LaneFeature, to: LaneFeature): LaneLink | null {
  if (!from.specText) return null;
  const text = norm(from.specText);
  // Ids are `f-` + base36, so nothing in one needs escaping.
  if (new RegExp(`(^|[^a-z0-9-])${to.id}($|[^a-z0-9])`).test(text)) return { kind: 'names', from: from.id, to: to.id, detail: to.id };
  if (to.spec && text.includes(norm(to.spec))) return { kind: 'names', from: from.id, to: to.id, detail: to.spec };
  const h = norm(headline(to.title));
  if (nameable(h) && text.includes(h)) return { kind: 'names', from: from.id, to: to.id, detail: `"${headline(to.title)}"` };
  // "after the hard signals", "after Judge and rubrics": the phrase opens with the headline's first two words.
  const firstTwo = h.split(' ').slice(0, 2).join(' ');
  if (firstTwo.split(' ').length === 2 && firstTwo.length >= 6) {
    for (const m of text.matchAll(/\bafter\s+(?:the\s+|a\s+|an\s+)?([^.;:\n]{3,80})/g)) {
      if (m[1].startsWith(firstTwo)) return { kind: 'after', from: from.id, to: to.id, detail: `after ${m[1].slice(0, 40).trim()}` };
    }
  }
  return null;
}

export interface LaneSplit {
  /** The groups in plan order, each its features in plan order; one group means no split. */
  groups: string[][];
  links: LaneLink[];
}

/**
 * Group the open features (given in plan order) into lanes: linked features share
 * one, in plan order, and each group with no link to any other is its own. Lanes are
 * numbered by their first feature's place in the plan.
 */
export function groupLanes(open: LaneFeature[]): LaneSplit {
  const links = findLinks(open);
  const parent = new Map(open.map((f) => [f.id, f.id]));
  const root = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r) as string;
    parent.set(id, r);
    return r;
  };
  for (const l of links) {
    const a = root(l.from);
    const b = root(l.to);
    if (a !== b) parent.set(b, a);
  }
  const groups = new Map<string, string[]>();
  for (const f of open) {
    const r = root(f.id);
    groups.set(r, [...(groups.get(r) ?? []), f.id]);
  }
  return { groups: [...groups.values()], links };
}

/**
 * A lane's order as `blocks` edges, `[waiting, waited-on]`: each feature waits on the
 * one before it. Stored (send.ts, marked inferred so a split by hand can tell them
 * from declared `--after` edges), so a blocked feature holds the rest of its lane with
 * no special case, and the runner reads the order back (store.ts `orderByBlocks`).
 */
export function chainEdges(lanes: string[][]): [string, string][] {
  return lanes.flatMap((lane) => lane.slice(1).map((id, i): [string, string] => [id, lane[i]]));
}

/**
 * Cut each lane before every feature after its first that waits (`waits`, as
 * `[waiting, waited-on]`) on a feature of another lane: a new lane starts there. A
 * lane starts only once every feature in it may (dispatcher.ts), so a wait in its
 * middle would hold the features before it too, and two lanes waiting on each other's
 * middles would never start. The cut keeps the order: `chainEdges` of the lanes as
 * given still runs from each new lane's first feature to the one before it.
 */
export function cutLanes(lanes: string[][], waits: [string, string][]): string[][] {
  const laneOf = new Map<string, number>();
  lanes.forEach((lane, n) => lane.forEach((id) => laneOf.set(id, n)));
  const waitsAcross = new Set(waits.filter(([from, to]) => laneOf.get(from) !== laneOf.get(to)).map(([from]) => from));
  const out: string[][] = [];
  for (const lane of lanes) {
    let piece: string[] = [];
    for (const id of lane) {
      if (piece.length > 0 && waitsAcross.has(id)) {
        out.push(piece);
        piece = [];
      }
      piece.push(id);
    }
    if (piece.length > 0) out.push(piece);
  }
  return out;
}

/**
 * Lanes that wait on each other in a loop, by `edges` (`[waiting, waited-on]`) between
 * their features: their 1-based numbers in the loop's order, the first repeated last;
 * null when there is none. Such lanes would never start.
 */
export function laneLoop(lanes: string[][], edges: [string, string][]): number[] | null {
  const laneOf = new Map<string, number>();
  lanes.forEach((lane, n) => lane.forEach((id) => laneOf.set(id, n)));
  const waitsOn = lanes.map(() => new Set<number>());
  for (const [from, to] of edges) {
    const a = laneOf.get(from);
    const b = laneOf.get(to);
    if (a !== undefined && b !== undefined && a !== b) waitsOn[a].add(b);
  }
  const state = lanes.map(() => 0); // 0 unseen, 1 on the path, 2 done
  const path: number[] = [];
  const visit = (n: number): number[] | null => {
    state[n] = 1;
    path.push(n);
    for (const m of waitsOn[n]) {
      if (state[m] === 1) return [...path.slice(path.indexOf(m)), m].map((x) => x + 1);
      if (state[m] === 0) {
        const found = visit(m);
        if (found) return found;
      }
    }
    path.pop();
    state[n] = 2;
    return null;
  };
  for (let n = 0; n < lanes.length; n++) {
    if (state[n] !== 0) continue;
    const found = visit(n);
    if (found) return found;
  }
  return null;
}
