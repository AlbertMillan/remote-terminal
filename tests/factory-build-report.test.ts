import { describe, it, expect } from 'vitest';
import {
  blockingLines,
  buildBrief,
  criteriaFor,
  designDecisions,
  fixReportInstruction,
  mergeFixReport,
  parseReport,
  reportMarker,
  splitFeatureReports,
  REPORT_HEADINGS,
  reportInstruction,
  type Criterion,
} from '../src/server/factory/build-report.js';
import { passingReport } from './helpers/build-report.js';

/** Structured brief and parsed report (project/factory-context-controls.md, f-8odgyi). */

const SPEC = `# Thing

## Goal

Make the thing fast.

## Planned changes

- \`f-aaaaaa\` cache the lookups (\`src/a.ts\`).
- \`f-bbbbbb\` something else.

## Verification

- Unit tests for the cache,
  including eviction.
- \`npm test\` green.

## Out of scope

The UI.
`;

const feature = { id: 'f-aaaaaa', title: 'Cache lookups', spec: 'project/thing.md' };
const criteria: Criterion[] = [
  { id: 'C1', text: 'one' },
  { id: 'C2', text: 'two' },
  { id: 'C3', text: 'three' },
  { id: 'C4', text: 'four' },
];

const report = (sections: Partial<Record<(typeof REPORT_HEADINGS)[number], string>>) =>
  Object.entries(sections)
    .map(([h, body]) => `## ${h}\n${body}`)
    .join('\n');

describe('the brief', () => {
  it("takes the feature's planned-changes line and the Verification bullets as numbered criteria", () => {
    expect(criteriaFor(feature, SPEC)).toEqual([
      { id: 'C1', text: '`f-aaaaaa` cache the lookups (`src/a.ts`).' },
      { id: 'C2', text: 'Unit tests for the cache, including eviction.' },
      { id: 'C3', text: '`npm test` green.' },
    ]);
  });

  it("leaves out a shared spec's Verification bullets that name only other features", () => {
    const shared = `${SPEC.replace('- `npm test` green.', '- `npm test` green.\n- f-bbbbbb: its parser tests.\n- f-aaaaaa and f-bbbbbb: both documented.')}`;
    expect(criteriaFor(feature, shared).map((c) => c.text)).toEqual([
      '`f-aaaaaa` cache the lookups (`src/a.ts`).',
      'Unit tests for the cache, including eviction.',
      '`npm test` green.',
      'f-aaaaaa and f-bbbbbb: both documented.',
    ]);
  });

  it('falls back to the title when there is no spec', () => {
    expect(criteriaFor({ id: 'f-c', title: 'Do it', spec: null }, null)).toEqual([{ id: 'C1', text: 'Do it: works as the title says, with tests' }]);
  });

  it('has the six fixed sections, in order, with the goal, scope and test commands', () => {
    const { text } = buildBrief({ feature, specText: SPEC, verifyCommands: ['npm test', 'npm run lint'], context: 'A mockup: x.html' });
    const order = ['## What and why', '## Context', '## Criteria', '## Out of scope', '## How to test', '## Constraints'].map((h) => text.indexOf(h));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain('Make the thing fast.');
    expect(text).toContain('- C2: Unit tests for the cache, including eviction.');
    expect(text).toContain('The UI.');
    expect(text).toContain('- `npm run lint`');
    expect(text).toContain('A mockup: x.html');
    expect(text).toContain('Spec: project/thing.md');
  });

  it('asks for every heading and names every criterion', () => {
    const text = reportInstruction(criteria);
    for (const h of REPORT_HEADINGS) expect(text).toContain(`## ${h}`);
    expect(text).toContain('C1, C2, C3, C4');
    expect(text).toContain('one entry per criterion');
    expect(text).toContain('"- C1 / C2: …"');
  });
});

describe('a Closed entry naming several criteria (f-ttu52a)', () => {
  const many: Criterion[] = Array.from({ length: 17 }, (_, i) => ({ id: `C${i + 1}`, text: `criterion ${i + 1}` }));
  const parse = (closed: string, asked: number[], note = 'None.') =>
    parseReport(
      report({ Summary: 'x', Closed: closed, 'Open·blocking': 'None.', Unverified: 'None.', 'Open·note': note, 'To review': 'None.' }),
      many.filter((c) => asked.includes(Number(c.id.slice(1))))
    );

  it('closes both C8 and C16, and the gate does not park', () => {
    const parsed = parse('- C8 / C16: done in src/a.ts', [8, 16]);
    expect(parsed.criteria.map((c) => [c.id, c.status])).toEqual([['C8', 'closed'], ['C16', 'closed']]);
    expect(parsed.blocking).toBe(false);
    expect(blockingLines(parsed)).toEqual([]);
  });

  it.each(['C16, C17:', 'C16 and C17:', 'C16 & C17 :', 'C16, and C17:', 'C16/C17:', '**C16 / C17:**', '`C16`, `C17`:'])('reads %s', (head) => {
    expect(parse(`- ${head} both tested`, [16, 17]).blocking).toBe(false);
  });

  it('credits only the list before the colon', () => {
    for (const entry of ['- C8: done, C16 follows from it', '- C8 done with C16: see the test']) {
      expect(parse(entry, [8, 16]).criteria.find((c) => c.id === 'C16')?.status).toBe('unanswered');
    }
  });

  it('still takes the worse status for a listed criterion placed again', () => {
    const parsed = parse('- C8 / C16: done', [8, 16], '- C16: partly');
    expect(parsed.criteria.map((c) => c.status)).toEqual(['closed', 'open-note']);
  });

  it("closes a fix reply's listed criteria", () => {
    const stored = parse('None.', [8, 16]);
    const fix = report({ Summary: 'x', Closed: '- C8 and C16: fixed', 'Open·blocking': 'None.', Unverified: 'None.', 'Open·note': 'None.', 'To review': 'None.' });
    expect(mergeFixReport({ ...stored, featureId: 'f-aaaaaa' }, fix).blocking).toBe(false);
  });
});

describe('design decisions (f-rdgw67)', () => {
  const shaped = `# Thing (f-aaaaaa)

## Acceptance criteria

- The cache is used.
- Entries expire.

## Requirements (from the request)

- entries  expire.
- it works offline

## Assumptions (made while shaping)

- The TTL is an hour,
  not configurable.
- f-bbbbbb keeps its own cache.

## Decided

- Per user or per device? → per user
`;
  const decisions = ['The TTL is an hour, not configurable.', 'Per user or per device? → per user'];

  it('reads shaped and planned sections, skipping (none) and bullets for other features', () => {
    expect(designDecisions(shaped, 'f-aaaaaa')).toEqual(decisions);
    expect(designDecisions('## Design decisions\n\n- SQLite, not a file.\n- f-bbbbbb: JSON.', 'f-aaaaaa')).toEqual(['SQLite, not a file.']);
    expect(designDecisions('## Assumptions (made while shaping)\n\n- (none)\n', 'f-aaaaaa')).toEqual([]);
    expect(designDecisions(null, 'f-aaaaaa')).toEqual([]);
  });

  it('numbers them after the acceptance criteria and the requirements, without duplicates, marked', () => {
    expect(criteriaFor(feature, shaped)).toEqual([
      { id: 'C1', text: 'The cache is used.' },
      { id: 'C2', text: 'entries  expire.' },
      { id: 'C3', text: 'it works offline' },
      { id: 'C4', text: `Design decision: ${decisions[0]}` },
      { id: 'C5', text: `Design decision: ${decisions[1]}` },
    ]);
    const twice = '## Criteria\n\n- Use SQLite.\n- Fast.\n\n## Design decisions\n\n- Use SQLite.';
    expect(criteriaFor(feature, twice).map((c) => c.text)).toEqual(['Fast.', 'Design decision: Use SQLite.']);
  });

  it('keeps the title criterion for a spec with decisions only', () => {
    expect(criteriaFor(feature, '## Decided\n\n- per user').map((c) => c.text)).toEqual(['Cache lookups: works as the title says, with tests', 'Design decision: per user']);
  });

  it('never drops a decision to the 12-criterion cap', () => {
    const many = Array.from({ length: 15 }, (_, i) => `- criterion ${i + 1}`).join('\n');
    const list = criteriaFor(feature, `## Acceptance criteria\n\n${many}\n\n## Assumptions (made while shaping)\n\n- first\n- second`);
    expect(list).toHaveLength(14);
    expect(list.slice(12)).toEqual([
      { id: 'C13', text: 'Design decision: first' },
      { id: 'C14', text: 'Design decision: second' },
    ]);
  });

  const lines = (xs: string[]) => xs.map((x) => `- ${x}`).join('\n');
  const numbered = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name} ${i + 1}`);
  const specWith = (acceptance: string[], requirements: string[], assumed: string[] = []) =>
    `## Acceptance criteria\n\n${lines(acceptance)}\n\n## Requirements (from the request)\n\n${lines(requirements)}\n\n## Assumptions (made while shaping)\n\n${lines(assumed)}`;

  it('keeps every requirement after a full acceptance list, decisions last (f-5az5it)', () => {
    for (const n of [1, 5, 12]) {
      const expected = [...numbered('criterion', 12), ...numbered('requirement', n), 'Design decision: first'];
      expect(criteriaFor(feature, specWith(numbered('criterion', 12), numbered('requirement', n), ['first']))).toEqual(
        expected.map((text, i) => ({ id: `C${i + 1}`, text }))
      );
    }
  });

  it('keeps acceptance criteria and planned changes under their shared cap, with or without requirements', () => {
    const acceptance = numbered('criterion', 15);
    expect(criteriaFor(feature, `## Acceptance criteria\n\n${lines(acceptance)}`).map((c) => c.text)).toEqual(acceptance.slice(0, 12));
    expect(criteriaFor(feature, specWith(acceptance, ['offline'])).map((c) => c.text)).toEqual([...acceptance.slice(0, 12), 'offline']);
    const planned = `## Planned changes\n\n- ${feature.id}: add it\n\n${specWith(acceptance, [])}`;
    expect(criteriaFor(feature, planned).map((c) => c.text)).toEqual([`${feature.id}: add it`, ...acceptance.slice(0, 11)]);
  });

  it('caps requirements on their own, a duplicate taking no slot (f-5az5it)', () => {
    const requirements = ['Criterion  1', 'First', 'requirement 1', 'REQUIREMENT 1', ...numbered('requirement', 14).slice(1)];
    expect(criteriaFor(feature, specWith(['criterion 1'], requirements, ['first'])).map((c) => c.text)).toEqual([
      'Criterion  1',
      'REQUIREMENT 1',
      ...numbered('requirement', 12).slice(1),
      'Design decision: first',
    ]);
  });

  it('keeps a requirement that repeats only a criterion the cap dropped', () => {
    const acceptance = numbered('criterion', 13);
    expect(criteriaFor(feature, specWith(acceptance, ['criterion 13'])).map((c) => c.text)).toEqual(acceptance);
  });

  it("falls back to the request's requirements when the spec has no criteria sections", () => {
    expect(criteriaFor(feature, '## Goal\n\nFast.', numbered('asked', 14)).map((c) => c.text)).toEqual(numbered('asked', 12));
    expect(criteriaFor(feature, null, ['offline']).map((c) => c.text)).toEqual(['offline']);
  });

  it('a spec with only a Requirements section yields exactly its requirements', () => {
    const only = `## Requirements (from the request)\n\n${lines(['entries expire', 'it works offline'])}`;
    const expected = [
      { id: 'C1', text: 'entries expire' },
      { id: 'C2', text: 'it works offline' },
    ];
    // Neither fallback may add to them: not the title criterion, not the intake's requirements.
    expect(criteriaFor(feature, only)).toEqual(expected);
    expect(criteriaFor(feature, only, ['from the intake'])).toEqual(expected);
  });

  it('a report that places all but one decision criterion is blocking and names it', () => {
    const all = criteriaFor(feature, shaped);
    const parsed = parseReport(
      report({ Summary: 'x', Closed: '- C1\n- C2\n- C3\n- C4', 'Open·blocking': 'None.', Unverified: 'None.', 'Open·note': 'None.', 'To review': 'None.' }),
      all
    );
    expect(parsed.criteria.filter((c) => c.status === 'unanswered')).toEqual([{ id: 'C5', text: `Design decision: ${decisions[1]}`, status: 'unanswered' }]);
    expect(parsed.blocking).toBe(true);
    expect(blockingLines(parsed)).toEqual([`not answered: C5 Design decision: ${decisions[1]}`]);
  });
});

describe('parseReport', () => {
  it('reads every heading and places each criterion', () => {
    const parsed = parseReport(
      `I did the work.\n\n${report({
        Summary: 'Cached it.',
        Closed: '- C1: done in src/a.ts, tested\n- C2 covered by a.test.ts',
        'Open·blocking': 'None.',
        Unverified: '- C3: the eviction timing is not tested',
        'Open·note': '- C4: left for later',
        'To review': '- the TTL default',
      })}`,
      criteria
    );
    expect(parsed.summary).toBe('Cached it.');
    expect(parsed.closed).toEqual([
      { text: 'C1: done in src/a.ts, tested', criterion: 'C1' },
      { text: 'C2 covered by a.test.ts', criterion: 'C2' },
    ]);
    expect(parsed.openBlocking).toEqual([]);
    expect(parsed.toReview).toEqual([{ text: 'the TTL default', criterion: null }]);
    expect(parsed.criteria.map((c) => c.status)).toEqual(['closed', 'closed', 'unverified', 'open-note']);
    expect(parsed.missingHeadings).toEqual([]);
    expect(parsed.blocking).toBe(false);
  });

  it('blocks on a missing heading', () => {
    const parsed = parseReport(report({ Summary: 'x', Closed: '- C1\n- C2\n- C3\n- C4', 'Open·blocking': 'None.', Unverified: 'None.' }), criteria);
    expect(parsed.missingHeadings).toEqual(['Open·note', 'To review']);
    expect(parsed.blocking).toBe(true);
    expect(blockingLines(parsed)).toEqual(['report headings missing: Open·note, To review']);
  });

  it('blocks on a criterion the report never answers', () => {
    const parsed = parseReport(
      report({ Summary: 'x', Closed: '- C1: ok\n- C2: ok', 'Open·blocking': 'None.', Unverified: 'None.', 'Open·note': '- C4', 'To review': 'None.' }),
      criteria
    );
    expect(parsed.criteria.find((c) => c.id === 'C3')?.status).toBe('unanswered');
    expect(parsed.blocking).toBe(true);
    expect(blockingLines(parsed)).toEqual(['not answered: C3 three']);
  });

  it('blocks on an Open·blocking item, and a criterion placed twice takes the worse status', () => {
    const parsed = parseReport(
      report({
        Summary: 'x',
        Closed: '- C1\n- C2\n- C3\n- C4',
        'Open·blocking': '- C2: the API refuses it',
        Unverified: 'None.',
        'Open·note': 'None.',
        'To review': 'None.',
      }),
      criteria
    );
    expect(parsed.criteria.find((c) => c.id === 'C2')?.status).toBe('open-blocking');
    expect(parsed.blocking).toBe(true);
    expect(blockingLines(parsed)).toEqual(['open: C2: the API refuses it']);
  });

  it('matches headings however they are decorated, and reads the last report in the reply', () => {
    const decorated = `## Open · Blocking:\n- C1 quoted template\n\n${report({ Summary: 'x', Closed: '- C1\n- C2\n- C3\n- C4' })}\n### OPEN - BLOCKING\nnone\n## Unverified\n- n/a\n## Open-note\nNone\n## To Review:\nNone.`;
    const parsed = parseReport(decorated, criteria);
    expect(parsed.missingHeadings).toEqual([]);
    expect(parsed.openBlocking).toEqual([]);
    expect(parsed.blocking).toBe(false);
  });

  it('reads a bulleted "- None." section as no items, not as open work', () => {
    const none = { Summary: 'x', Closed: '- None.', 'Open·blocking': '- None.', Unverified: '* n/a', 'Open·note': '1. None', 'To review': '- None.\n\n- None.' };
    const empty = parseReport(report(none), []);
    expect([empty.closed, empty.openBlocking, empty.unverified, empty.openNote, empty.toReview]).toEqual([[], [], [], [], []]);
    expect(empty.blocking).toBe(false);

    const parsed = parseReport(report({ ...none, Closed: '- C1\n- C2\n- C3\n- C4' }), criteria);
    expect(parsed.openBlocking).toEqual([]);
    expect(parsed.blocking).toBe(false);
    expect(blockingLines(parsed)).toEqual([]);
  });

  it('keeps prose with no bullets as one item', () => {
    const parsed = parseReport(
      report({ Summary: 'x', Closed: 'C1 C2 C3 C4 all done.', 'Open·blocking': 'None.', Unverified: 'None.', 'Open·note': 'None.', 'To review': 'The cache.' }),
      criteria
    );
    expect(parsed.toReview).toEqual([{ text: 'The cache.', criterion: null }]);
    // One prose item names one criterion: the rest stay unanswered.
    expect(parsed.criteria.filter((c) => c.status === 'unanswered').map((c) => c.id)).toEqual(['C2', 'C3', 'C4']);
  });

  it('is blocking, never throwing, on an empty reply', () => {
    const parsed = parseReport('', criteria);
    expect(parsed.missingHeadings).toEqual([...REPORT_HEADINGS]);
    expect(parsed.blocking).toBe(true);
  });

  it('asks a fix for one report per blocking feature and splits the reply by marker (f-7q99xf)', () => {
    const blocking = [
      { featureId: 'f-aaaaaa', criteria: [{ id: 'C1', text: 'one', status: 'unanswered' as const }], openBlocking: [], missingHeadings: [] },
      { featureId: 'f-bbbbbb', criteria: [{ id: 'C1', text: 'uno', status: 'open-blocking' as const }], openBlocking: [], missingHeadings: [] },
    ];
    const ask = fixReportInstruction(blocking);
    expect(ask).toContain(`"${reportMarker('f-bbbbbb')}"`);
    expect(fixReportInstruction(blocking.slice(0, 1))).not.toContain('Start this report');

    const reply = `fixed\n${reportMarker('f-aaaaaa')}\nA\n${reportMarker('f-bbbbbb')}\nB`;
    const chunks = splitFeatureReports(reply, ['f-aaaaaa', 'f-bbbbbb', 'f-cccccc']);
    expect(chunks.get('f-aaaaaa')).toBe('A\n');
    expect(chunks.get('f-bbbbbb')).toBe('B\n');
    expect(chunks.get('f-cccccc')).toBe('');
    expect(splitFeatureReports('whole', ['f-aaaaaa']).get('f-aaaaaa')).toBe('whole');
  });

  it('scopes a fix to the open criteria, keeps the ids, and merges the answers into the stored report', () => {
    const stored = parseReport(
      '## Summary\nS\n## Closed\n- C1: ok\n## Open·blocking\n- C3: broken\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.',
      [{ id: 'C1', text: 'one' }, { id: 'C2', text: 'two' }, { id: 'C3', text: 'three' }],
    );
    // C2 was never placed (unanswered), C3 is open-blocking, C1 is closed.
    const withId = { ...stored, featureId: 'f-aaaaaa' };
    const ask = fixReportInstruction([withId]);
    expect(ask).toContain('- C2: two');
    expect(ask).toContain('- C3: three');
    expect(ask).not.toContain('- C1: one');

    const closing = '## Summary\nFixed\n## Closed\n- C2: done\n- C3: done\n## Open·blocking\nNone.\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.';
    const merged = mergeFixReport(withId, closing);
    expect(merged.blocking).toBe(false);
    expect(merged.criteria.map((c) => [c.id, c.status])).toEqual([['C1', 'closed'], ['C2', 'closed'], ['C3', 'closed']]);

    const partial = mergeFixReport(withId, closing.replace('- C3: done', '').replace('Open·blocking\nNone.', 'Open·blocking\n- C3: still broken'));
    expect(partial.blocking).toBe(true);
    expect(partial.criteria.find((c) => c.id === 'C1')?.status).toBe('closed');
    expect(partial.criteria.find((c) => c.id === 'C3')?.status).toBe('open-blocking');
  });

  it('matches a loose marker, and never hands one feature another report whose marker is lost', () => {
    const ids = ['f-aaaaaa', 'f-bbbbbb'];
    const loose = splitFeatureReports('# Report for f-aaaaaa:\nA\n### report for `f-bbbbbb` (the parser)\nB', ids);
    expect(loose.get('f-aaaaaa')).toBe('A\n');
    expect(loose.get('f-bbbbbb')).toBe('B\n');

    const report = '## Summary\nS\n## Closed\n- C1: ok';
    const lost = splitFeatureReports(`${reportMarker('f-aaaaaa')}\n${report}\nFor the other one:\n${report}`, ids);
    expect(lost.get('f-aaaaaa')).toBe('');
    expect(lost.get('f-bbbbbb')).toBe('');
  });

  it('keeps open-blocking items when the fix reply does not answer them', () => {
    const stored = parseReport(
      '## Summary\nS\n## Closed\nNone.\n## Open·blocking\n- C1: broken\n- the migration is not run\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\nNone.',
      [{ id: 'C1', text: 'one' }],
    );
    for (const reply of ['fixed it', '## Summary\nFixed\n## Closed\n- C1: done']) {
      const merged = mergeFixReport({ ...stored, featureId: 'f-aaaaaa' }, reply);
      expect(merged.blocking).toBe(true);
      expect(merged.openBlocking).toEqual(stored.openBlocking);
      expect(merged.criteria[0].status).toBe('open-blocking');
      expect(merged.closed).toEqual([]);
    }
  });

  it('keeps each To review item once across fix rounds', () => {
    const stored = parseReport(
      '## Summary\nS\n## Closed\nNone.\n## Open·blocking\n- C1: broken\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\n- Check the resume path',
      [{ id: 'C1', text: 'one' }],
    );
    const reply = '## Summary\nFixed\n## Closed\n- C1: done\n## Open·blocking\nNone.\n## Unverified\nNone.\n## Open·note\nNone.\n## To review\n- check the  resume path\n- New note';
    const first = mergeFixReport({ ...stored, featureId: 'f-aaaaaa' }, reply);
    const second = mergeFixReport({ ...first, featureId: 'f-aaaaaa' }, reply);
    expect(first.toReview.map((i) => i.text)).toEqual(['Check the resume path', 'New note']);
    expect(second.toReview.map((i) => i.text)).toEqual(['Check the resume path', 'New note']);
  });

  it('passes the test helper fakes use', () => {
    const { text, criteria: cs } = buildBrief({ feature, specText: SPEC, verifyCommands: [] });
    const prompt = `${text}\n\n${reportInstruction(cs)}`;
    expect(parseReport(`built${passingReport(prompt)}`, cs).blocking).toBe(false);
  });
});
