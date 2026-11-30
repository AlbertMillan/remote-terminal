import { describe, it, expect } from 'vitest';
import { buildHandoff, extractSection, notesFromReply } from '../src/server/factory/handoff.js';

/** Handoffs between fresh feature sessions (project/factory-fresh-handoffs.md, f-6a2n92). */

describe('extractSection', () => {
  it('reads a section up to the next heading of its level, any case', () => {
    const text = '# Done\n\n## Assumptions\n- a\n### detail\n- b\n## notes for the next feature\n- c\n# End';
    expect(extractSection(text, 'Assumptions')).toBe('- a\n### detail\n- b');
    expect(extractSection(text, 'Notes for the next feature')).toBe('- c');
  });

  it('tolerates a trailing colon and bold heading text', () => {
    expect(extractSection('## Notes for the next feature:\n- a', 'Notes for the next feature')).toBe('- a');
    expect(extractSection('## **Assumptions**\n- b', 'Assumptions')).toBe('- b');
  });

  it('is null when the reply has no such section or it is empty', () => {
    expect(extractSection('nothing here', 'Assumptions')).toBeNull();
    expect(extractSection('## Assumptions\n\n## Next', 'Assumptions')).toBeNull();
  });
});

describe('notesFromReply', () => {
  it('keeps the notes and the assumptions, and nothing else', () => {
    const notes = notesFromReply('Long story.\n## Assumptions\n- x\n## Notes for the next feature\n- y');
    expect(notes).toBe('### Notes\n- y\n\n### Assumptions\n- x');
    expect(notesFromReply('just prose')).toBeNull();
  });

  it('cuts a runaway section', () => {
    const notes = notesFromReply(`## Notes for the next feature\n${'z'.repeat(10_000)}`)!;
    expect(notes.length).toBeLessThan(4200);
    expect(notes).toMatch(/… \(cut\)$/);
  });
});

describe('buildHandoff', () => {
  const all = [
    { id: 'f-1', title: 'One', spec: 'project/a.md' },
    { id: 'f-2', title: 'Two', spec: 'project/a.md' },
    { id: 'f-3', title: 'Three', spec: null },
  ];

  it('names the other specs, the diff stat and the previous notes', () => {
    const h = buildHandoff({
      feature: all[1],
      all,
      done: ['f-1'],
      baseBranch: 'main',
      diffStat: ' src/x.ts | 2 +-\n',
      previousNotes: '### Notes\n- y',
      previousFeature: all[0],
    });
    expect(h).toContain('- f-1 One (done): project/a.md');
    expect(h).toContain('- f-3 Three: no spec');
    expect(h).not.toContain('- f-2 Two');
    expect(h).toContain('git diff --stat main...HEAD');
    expect(h).toContain('src/x.ts | 2 +-');
    expect(h).toContain('Notes from the previous feature (f-1 One)\n### Notes\n- y');
  });

  it('says so when nothing changed yet and leaves out absent notes', () => {
    const h = buildHandoff({ feature: all[0], all: [all[0]], done: [], baseBranch: 'main', diffStat: '', previousNotes: null, previousFeature: null });
    expect(h).toContain('(nothing yet)');
    expect(h).not.toContain('Notes from the previous feature');
    expect(h).not.toContain("other features");
  });
});
