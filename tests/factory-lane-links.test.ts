import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { findLinks, groupLanes, headline, namedFiles, type LaneFeature } from '../src/server/factory/lanes.js';

/**
 * Splitting a track on send (project/factory-track-lanes.md): link detection over the
 * open features' spec text, and grouping into lanes. The two worked examples of the
 * spec are fixtures: their real specs, copied from this repo's plan.
 */

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', 'lanes', name), 'utf-8');

const feature = (id: string, title: string, spec: string | null, specText: string | null): LaneFeature => ({ id, title, spec, specText });

describe('worked examples', () => {
  it('Claude accounts: separate specs, no shared file, "after" naming only done work: two lanes', () => {
    // The plan's open features of the track; the rename's spec is shared with f-psbdve, which is done.
    const open = [
      feature(
        'f-fhrnu3',
        'Rename `~/.claude` to `~/.claude-work` — sweep outside references, machine steps, `usage_files` rewrite script',
        'project/rename-claude-work.md',
        fixture('rename-claude-work.md')
      ),
      feature(
        'f-iz7kym',
        "Warn before a login ends — plan-usage chip tags each account's login (amber ≤7 days, red under a day or logged out), a Log in link in its popover, one toast and notification 3 days before",
        'project/login-expiry.md',
        fixture('login-expiry.md')
      ),
    ];
    expect(groupLanes(open)).toEqual({ groups: [['f-fhrnu3'], ['f-iz7kym']], links: [] });
  });

  it('Self-improving agent runs: one shared spec, each phase using the one before: one agent', () => {
    const spec = fixture('run-scoring.md');
    const open = [
      ['f-8rsuyv', 'Hard signals — trace digest from run transcripts'],
      ['f-hy10xn', 'Judge and rubrics — background `score` run after a factory unit or job is done'],
      ['f-5v56nr', 'Score trends — weekly pass rate per rubric beside cost per item'],
      ['f-me6cq9', 'Improver — daily per-project pass groups failing scores into deduped factory triage items'],
      ['f-ldneip', 'Session scoring — sampled interactive sessions scored when their session log is written'],
    ].map(([id, title]) => feature(id, title, 'project/run-scoring.md', spec));
    const split = groupLanes(open);
    expect(split.groups).toEqual([['f-8rsuyv', 'f-hy10xn', 'f-5v56nr', 'f-me6cq9', 'f-ldneip']]);
    expect(split.links.every((l) => l.kind === 'spec' && l.detail === 'project/run-scoring.md')).toBe(true);
  });
});

describe('link detection', () => {
  const a = (text: string) => feature('f-aaaaaa', 'Hard signals — a digest', 'project/a.md', text);
  const b = (text: string) => feature('f-bbbbbb', 'Judge and rubrics — scores', 'project/b.md', text);

  it('a shared spec', () => {
    const one = feature('f-aaaaaa', 'One thing', 'project/x.md', 'x');
    const two = feature('f-bbbbbb', 'Other thing', 'project/x.md', 'x');
    expect(findLinks([one, two])).toEqual([{ kind: 'spec', from: 'f-aaaaaa', to: 'f-bbbbbb', detail: 'project/x.md' }]);
  });

  it('one spec naming the other by id, by title, by its spec, or with "after"', () => {
    expect(findLinks([a('nothing'), b('It reads what f-aaaaaa records.')])).toEqual([
      { kind: 'names', from: 'f-bbbbbb', to: 'f-aaaaaa', detail: 'f-aaaaaa' },
    ]);
    expect(findLinks([a('nothing'), b('Builds on the Hard Signals digest.')])[0]).toMatchObject({ kind: 'names', detail: '"Hard signals"' });
    expect(findLinks([a('See project/b.md for the judge.'), b('nothing')])[0]).toMatchObject({ kind: 'names', from: 'f-aaaaaa', detail: 'project/b.md' });
    const after = feature('f-cccccc', 'Score trends', 'project/c.md', 'Run this after the judge and its rubrics land.');
    expect(findLinks([b('nothing'), after])).toEqual([
      { kind: 'after', from: 'f-cccccc', to: 'f-bbbbbb', detail: 'after judge and its rubrics land' },
    ]);
    // An id inside a longer one is not a mention.
    expect(findLinks([a('nothing'), b('see f-aaaaaaz')])).toEqual([]);
  });

  it('both specs naming the same file, the common ones aside', () => {
    expect(findLinks([a('Edit `src/server/usage/store.ts`.'), b('Also src/server/usage/store.ts (RunKind).')])).toEqual([
      { kind: 'file', from: 'f-aaaaaa', to: 'f-bbbbbb', detail: 'src/server/usage/store.ts' },
    ]);
    expect(findLinks([a('Update PROJECT.md and CLAUDE.md.'), b('Tick PROJECT.md; obey CLAUDE.md.')])).toEqual([]);
    expect([...namedFiles('Read ./docs/x.md, `~/.claude.json` and app.ts.')]).toEqual(['docs/x.md', '~/.claude.json', 'app.ts']);
  });

  it('a feature with no spec to read stays with the others', () => {
    const bare = feature('f-cccccc', 'Test it', null, null);
    expect(groupLanes([a('x'), b('y'), bare]).groups).toEqual([['f-aaaaaa', 'f-bbbbbb', 'f-cccccc']]);
  });

  it('done features are never given, so a link to one does not count', () => {
    // f-dddddd is done: only the open two go in, and neither names the other.
    expect(groupLanes([a('after f-dddddd'), b('after f-dddddd, and see `src/old.ts`')]).groups).toEqual([['f-aaaaaa'], ['f-bbbbbb']]);
  });

  it('groups transitively and keeps plan order inside and across lanes', () => {
    const open = [
      feature('f-111111', 'First thing', 'p/1.md', 'edits `src/a.ts`'),
      feature('f-222222', 'Second thing', 'p/2.md', 'edits `src/z.ts`'),
      feature('f-333333', 'Third thing', 'p/3.md', 'edits `src/a.ts` and `src/b.ts`'),
      feature('f-444444', 'Fourth thing', 'p/4.md', 'edits `src/b.ts`'),
    ];
    expect(groupLanes(open).groups).toEqual([['f-111111', 'f-333333', 'f-444444'], ['f-222222']]);
  });

  it('a headline is the title before its detail', () => {
    expect(headline('Warn before a login ends — plan-usage chip')).toBe('Warn before a login ends');
    expect(headline('Rename `~/.claude` to `~/.claude-work` — sweep')).toBe('Rename ~/.claude to ~/.claude-work');
  });
});
