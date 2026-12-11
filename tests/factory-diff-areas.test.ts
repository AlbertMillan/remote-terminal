import { describe, it, expect } from 'vitest';
import { areaOf, groupByArea, parseNumstat, ROOT_AREA } from '../src/server/factory/diff-areas.js';
import { escalationBrief, parkReasons, waitedFor, type BriefInput } from '../src/server/factory/ask-agent.js';

/** The escalation brief's "Changed" (project/factory-escalation-brief.md): numstat grouped by area. */

describe('parseNumstat', () => {
  it('reads -z rows verbatim: added plus deleted, 0 for a binary file, tabs kept in a path', () => {
    const out = '12\t3\tsrc/a.ts\0-\t-\tassets/logo.png\0' + '1\t1\tdocs/odd\tname.md\0';
    expect(parseNumstat(out)).toEqual([
      { path: 'src/a.ts', lines: 15 },
      { path: 'assets/logo.png', lines: 0 },
      { path: 'docs/odd\tname.md', lines: 2 },
    ]);
  });

  it('reads nothing from an empty diff', () => {
    expect(parseNumstat('')).toEqual([]);
  });
});

describe('areaOf', () => {
  it('goes three folders deep under a module folder (src, crates, packages)', () => {
    expect(areaOf('src/server/factory/review-step.ts')).toBe('src/server/factory');
    expect(areaOf('src/client/factory-board.ts')).toBe('src/client');
    expect(areaOf('crates/core/src/lib.rs')).toBe('crates/core/src');
    expect(areaOf('packages/web/app/deep/x.ts')).toBe('packages/web/app');
  });

  it('takes the top folder elsewhere, and names root files', () => {
    expect(areaOf('tests/server/foo.test.ts')).toBe('tests');
    expect(areaOf('project/factory-escalation-brief.md')).toBe('project');
    expect(areaOf('PROJECT.md')).toBe(ROOT_AREA);
    expect(areaOf('src\\server\\x.ts')).toBe('src/server');
  });
});

describe('groupByArea', () => {
  const files = [
    { path: 'src/server/factory/a.ts', lines: 200 },
    { path: 'src/server/factory/b.ts', lines: 110 },
    { path: 'tests/a.test.ts', lines: 190 },
    { path: 'project/spec.md', lines: 40 },
    { path: 'src/client/board.ts', lines: 220 },
    { path: 'logo.png', lines: 0 },
  ];

  it('sums lines and files per area, most lines first', () => {
    expect(groupByArea(files)).toEqual([
      { area: 'src/server/factory', lines: 310, files: 2, other: false },
      { area: 'src/client', lines: 220, files: 1, other: false },
      { area: 'tests', lines: 190, files: 1, other: false },
      { area: 'project', lines: 40, files: 1, other: false },
      { area: ROOT_AREA, lines: 0, files: 1, other: false },
    ]);
  });

  it('breaks a tie by name', () => {
    expect(groupByArea([{ path: 'b/x', lines: 5 }, { path: 'a/x', lines: 5 }]).map((a) => a.area)).toEqual(['a', 'b']);
  });

  it('folds the smallest areas past the limit into one row', () => {
    const rows = groupByArea(files, 3);
    expect(rows).toEqual([
      { area: 'src/server/factory', lines: 310, files: 2, other: false },
      { area: 'src/client', lines: 220, files: 1, other: false },
      { area: '3 other areas', lines: 230, files: 3, other: true },
    ]);
  });

  it('is empty for no changes', () => {
    expect(groupByArea([])).toEqual([]);
  });
});

describe('the Ask an agent brief', () => {
  const now = Date.parse('2026-12-11T20:00:00Z');
  const base: BriefInput = {
    title: 'Clear a blocking build report',
    unitId: 'f-7q99xf',
    features: [{ id: 'f-7q99xf', title: 'Clear a blocking build report', spec: 'project/report.md' }],
    projectCwd: 'C:\\p\\alpha',
    worktreePath: 'C:\\wt\\f-7q99xf',
    branch: 'factory/clear',
    baseBranch: 'main',
    parkReason: 'review: escalated: Diff over 600 lines; touches auth\n\nReviewer: approve',
    waitingSince: '2026-12-11T11:48:00Z',
    review: {
      id: 1, step: 'review', featureId: 'f-7q99xf', runId: null, verdict: 'approve', round: 0, stuck: false, createdAt: '',
      findings: [{ severity: 'nice', title: 'No criteria section still blocks', file: 'src/build-report.ts', line: 40, detail: 'Treat it as open.' }],
    },
    areas: { range: 'main...HEAD', totalLines: 760, totalFiles: 9, areas: [{ area: 'src/server/factory', lines: 400, files: 4, other: false }] },
    summary: '# Summary\nAdds a close path.',
    now,
  };

  it('splits the escalation rules off the park reason', () => {
    expect(parkReasons(base.parkReason)).toEqual(['Diff over 600 lines', 'touches auth']);
    expect(parkReasons(null)).toEqual([]);
  });

  it('says how long it waited', () => {
    expect(waitedFor('2026-12-11T11:48:00Z', now)).toBe('8h 12m');
    expect(waitedFor('2026-12-11T19:15:00Z', now)).toBe('45m');
    expect(waitedFor('2026-12-08T17:00:00Z', now)).toBe('3d 3h');
    expect(waitedFor(null, now)).toBe('');
  });

  it('carries why, the verdict and findings, the areas and the worker report, and says read only', () => {
    const text = escalationBrief(base);
    expect(text).toContain('# Clear a blocking build report (f-7q99xf)');
    expect(text).toContain('- Diff over 600 lines\n- touches auth\nWaiting 8h 12m.');
    expect(text).toContain('Verdict: approve\n- [nice] No criteria section still blocks (src/build-report.ts:40)\n  Treat it as open.');
    expect(text).toContain('## Changed (760 lines in 9 files)\n- src/server/factory: 400 lines, 4 files');
    expect(text).toContain("## Worker's report\n# Summary\nAdds a close path.");
    expect(text).toContain('git -C "C:/wt/f-7q99xf" diff main...HEAD');
    expect(text).toContain('Read only.');
  });

  it('leaves out what the factory does not have', () => {
    const text = escalationBrief({ ...base, review: null, areas: null, summary: null, parkReason: null, waitingSince: null });
    expect(text).toContain('- The review waits for the user.');
    expect(text).not.toContain('## Changed');
    expect(text).not.toContain("## Worker's report");
    expect(text).not.toContain('## Reviewer');
  });
});
