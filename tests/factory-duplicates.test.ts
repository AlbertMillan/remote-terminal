import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { findDuplicate, groupDuplicates, likelyDuplicates, pathsIn, titleWords } from '../src/server/factory/duplicates.js';

/**
 * Duplicate groups (project/review-follow-ups.md, f-qccgol) on real triage
 * items: the fixture is every Inbox item of another project's factory, with
 * the groups a person gave them. The grouping must find exactly those.
 */

interface FixtureItem {
  featureId: string;
  group: string | null;
  title: string;
  detail: string | null;
  file: string | null;
}

const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'followups', 'duplicates.json'), 'utf-8')) as { items: FixtureItem[] };
const byId = (id: string) => fixture.items.find((i) => i.featureId === id) as FixtureItem;

describe('duplicate groups on real triage items', () => {
  it('finds the port race ×3, the migration numbering ×2 and the Android SDK reports, and nothing else', () => {
    const groups = groupDuplicates(fixture.items);
    const found = new Map<string, string[]>();
    for (const [id, group] of groups) found.set(group, [...(found.get(group) ?? []), id]);
    const expected = new Map<string, string[]>();
    for (const i of fixture.items) if (i.group) expected.set(i.group, [...(expected.get(i.group) ?? []), i.featureId]);
    const norm = (m: Map<string, string[]>) => [...m.values()].map((ids) => ids.sort()).sort((a, b) => a[0].localeCompare(b[0]));
    expect(norm(found)).toEqual(norm(expected));
    expect(fixture.items.length).toBeGreaterThan(20);
  });

  it('pairs the named examples directly, whatever order they were filed in', () => {
    for (const [a, b] of [
      ['f-6w9s3y', 'f-8eh29h'],
      ['f-sb7mw4', 'f-6w9s3y'],
      ['f-dwmn07', 'f-klcqxh'],
      ['f-6cp86k', 'f-7c5xn5'],
    ]) {
      expect(likelyDuplicates(byId(a), byId(b)), `${a} ~ ${b}`).toBe(true);
      expect(likelyDuplicates(byId(b), byId(a)), `${b} ~ ${a}`).toBe(true);
    }
    expect(likelyDuplicates(byId('f-6w9s3y'), byId('f-dwmn07'))).toBe(false);
    expect(findDuplicate(byId('f-8eh29h'), fixture.items.filter((i) => i.featureId !== 'f-8eh29h'))?.group).toBe('port race');
  });
});

describe('the similarity parts', () => {
  it('reads meaningful, stemmed title words, leaving out ids and stop words', () => {
    expect([...titleWords('f-6w9s3y also shows up as a mid-test connection reset')]).toEqual(['show', 'mid', 'test', 'connection', 'reset']);
    expect(titleWords('Migrations collide').has('migration')).toBe(true);
  });

  it('reads paths, separators normalised, and ignores files every change touches', () => {
    expect([...pathsIn('see crates\\daemon\\tests\\sidecar.rs and PROJECT.md, e.g. package.json')]).toEqual(['crates/daemon/tests/sidecar.rs']);
  });

  it('pairs a shared file with one shared word, and a bare file alone does not', () => {
    const a = { featureId: 'f-a1', title: 'Retry limit is a magic number', detail: null, file: 'src/fetch.ts' };
    const b = { featureId: 'f-b1', title: 'Name the retry constant', detail: 'in src/fetch.ts', file: null };
    const c = { featureId: 'f-c1', title: 'Footer overlaps the list', detail: null, file: 'src/fetch.ts' };
    expect(likelyDuplicates(a, b)).toBe(true);
    expect(likelyDuplicates(a, c)).toBe(false);
    expect(likelyDuplicates(a, a)).toBe(false);
  });
});
