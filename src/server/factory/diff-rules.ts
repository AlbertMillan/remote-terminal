import { posix } from 'path';

/**
 * What a unit's diff is judged by: the paths that count as sensitive and the
 * changed-line count. The reviewer's escalation rules (review-step.ts) and the
 * small-item check after implement (small-item.ts) both read these, so a small
 * item loses its fast path on exactly what would escalate its review. Kept apart
 * from review-step.ts, which registers step handlers on import: steps.ts can't
 * import it without a cycle.
 */

/** auth/, the access gate, accounts, migrations. */
const SENSITIVE = [
  /(^|\/)auth\//i,
  /access-gate/i,
  /(^|\/)accounts?(\/|[-.][^/]*$|$)/i,
  /(^|\/)src\/server\/db\/schema\.ts$/,
  /(^|\/)migrations?\//i,
];

const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'gemfile.lock',
  'composer.lock',
  'go.sum',
  'packages.lock.json',
]);

const TEST = [/(^|\/)(tests?|__tests__|__mocks__|spec|fixtures)\//i, /\.(test|spec)\.[^/]+$/i];
const GENERATED = [/(^|\/)(dist|build|out|coverage|node_modules|vendor|generated)\//i, /\.min\.(js|css)$/i, /\.generated\./i, /\.snap$/i];

export const isSensitivePath = (path: string) => SENSITIVE.some((r) => r.test(path));

/** Whether a changed file counts toward the diff-size rule. */
export function countsTowardDiff(path: string): boolean {
  const base = posix.basename(path).toLowerCase();
  if (LOCKFILES.has(base)) return false;
  return !TEST.some((r) => r.test(path)) && !GENERATED.some((r) => r.test(path));
}

export interface ChangedFile {
  path: string;
  /** Added plus deleted lines; 0 for a binary file. */
  lines: number;
}

/** The diff-size rule's count: added plus deleted lines of the files `countsTowardDiff` keeps. */
export function countChangedLines(files: ChangedFile[]): number {
  return files.filter((f) => countsTowardDiff(f.path)).reduce((sum, f) => sum + f.lines, 0);
}
