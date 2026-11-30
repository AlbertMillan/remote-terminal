import { describe, it, expect } from 'vitest';

/**
 * The loop check's matching (project/factory-run-telemetry.md, f-48nozm): the same
 * finding is the same file and a similar title, so a fixer that rewords a finding it
 * did not fix is still caught, and different problems in one file are not.
 */

const { sameFinding, repeatedFindings, normaliseFinding, formatFinding } = await import('../src/server/factory/check-results.js');
type Finding = import('../src/server/factory/check-results.js').FactoryCheckFinding;

const f = (title: string, file: string | null = 'src/a.ts', severity: Finding['severity'] = 'important'): Finding => ({
  severity,
  title,
  file,
  line: null,
  detail: title,
});

describe('sameFinding', () => {
  it('matches a reworded title in the same file, whatever the path spelling', () => {
    expect(sameFinding(f('Missing test for the empty list'), f('missing tests for empty list', 'src\\a.ts'))).toBe(true);
  });

  it('does not match another problem in the same file, nor the same title in another file', () => {
    expect(sameFinding(f('Missing test for the empty list'), f('Leaks the file handle'))).toBe(false);
    expect(sameFinding(f('Missing test for the empty list'), f('Missing test for the empty list', 'src/b.ts'))).toBe(false);
  });
});

describe('repeatedFindings', () => {
  it('finds the same finding twice', () => {
    expect(repeatedFindings([f('No null check on user')], [f('no null check on the user')])).toHaveLength(1);
  });

  it('finds none across four rounds of four different problems', () => {
    const rounds = [[f('Wrong status code')], [f('Unclosed socket')], [f('Stale cache entry')], [f('Missing retry')]];
    for (let i = 1; i < rounds.length; i++) expect(repeatedFindings(rounds[i - 1], rounds[i])).toEqual([]);
  });

  it('ignores nice-to-have findings, which never send work back', () => {
    expect(repeatedFindings([f('Rename the helper', 'src/a.ts', 'nice')], [f('Rename the helper', 'src/a.ts', 'nice')])).toEqual([]);
  });
});

describe('normaliseFinding', () => {
  it('reads every shape an agent writes, never throwing', () => {
    expect(normaliseFinding('Add a test. It is missing.')).toEqual({
      severity: 'important',
      title: 'Add a test.',
      file: null,
      line: null,
      detail: 'Add a test. It is missing.',
    });
    expect(normaliseFinding({ file: 'a.ts', line: 2, issue: 'Off by one' })).toMatchObject({ title: 'Off by one', detail: 'Off by one', line: 2 });
    expect(normaliseFinding({ severity: 'nice', title: 'Tidy', line: 0 })).toMatchObject({ severity: 'nice', line: null, detail: 'Tidy' });
    expect(normaliseFinding('')).toBeNull();
    expect(normaliseFinding(42)).toBeNull();
    expect(normaliseFinding({})).toBeNull();
  });

  it('formats for a fix prompt', () => {
    expect(formatFinding({ severity: 'critical', title: 'Injection', file: 'q.ts', line: 3, detail: 'Bind it' })).toBe('[critical] Injection (q.ts:3): Bind it');
    expect(formatFinding(f('Same text', null))).toBe('[important] Same text');
  });
});
