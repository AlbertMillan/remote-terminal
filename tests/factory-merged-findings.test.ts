import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * What the duplicates merged into a triage item said reaches the survivor's briefs
 * (f-ksi4qx): the shaping prompt, a small item's build brief and the reviewer's.
 * A git-less PROJECT.md, a real item store and fake EngineDeps: nothing is spawned.
 */

const dataDir = makeTmpDataDir('factory-merged-findings');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir }, factory: { review: { mode: 'agent' } } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, setFactoryConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase, getDatabase } = await import('../src/server/db/schema.js');
const store = await import('../src/server/factory/store.js');
const intakeStore = await import('../src/server/factory/intake-store.js');
const { triageItem } = await import('../src/server/factory/triage.js');
const { reportDetail, withMergedFindings } = await import('../src/server/factory/report.js');
const { filedDetails, filedInfo } = await import('../src/server/factory/filed-info.js');
const { runUnit } = await import('../src/server/factory/runner.js');
const review = await import('../src/server/factory/review-step.js');
await import('../src/server/factory/shape-step.js');
const { passingReport } = await import('./helpers/build-report.js');
type EngineDeps = import('../src/server/factory/deps.js').EngineDeps;
type RunOptions = import('../src/server/agent/claude-run.js').RunOptions;

const OWN = 'The footer overlaps the send button.';
const MERGED = 'On a narrow window the input is hidden.\nSeen at 390px.';
const NESTED = 'The focus ring is clipped too.';

let project: string;

beforeAll(() => {
  loadConfig();
  initDatabase();
  review.setReviewProbe({ changedFiles: async () => [{ path: 'src/a.ts', lines: 4 }], fileAt: async () => null });
});
afterAll(() => {
  closeDatabase();
  if (project) rmSync(project, { recursive: true, force: true });
});

beforeEach(() => {
  setFactoryConfig('runs', { smallItems: true, smallItemLines: 300 });
  getDatabase().exec('DELETE FROM factory_runs; DELETE FROM factory_intake; DELETE FROM factory_deps; DELETE FROM factory_items; DELETE FROM factory_check_results; DELETE FROM factory_build_reports');
  if (project) rmSync(project, { recursive: true, force: true });
  project = mkdtempSync(join(tmpdir(), 'cr-factory-merged-findings-'));
  writeFileSync(
    join(project, 'PROJECT.md'),
    '## Track: Inbox\n- [ ] `f-aaaaaa` Footer overlaps\n- [ ] `f-bbbbbb` Input hidden\n- [ ] `f-cccccc` Ring clipped\n'
  );
  const file = (featureId: string, detail: string, at: { file?: string; line?: number } = {}) => {
    store.createItem({ projectCwd: project, featureId, trackName: 'Inbox', workflow: 'item', status: 'triage', step: 'triage' });
    intakeStore.insertIntake({ projectCwd: project, featureId, source: 'discovered', detail, ...at });
  };
  file('f-aaaaaa', OWN);
  file('f-bbbbbb', MERGED, { file: 'src/client/input.ts', line: 42 });
  file('f-cccccc', NESTED);
});

const merge = (survivor: string, others: string[]) => triageItem({ cwd: project }, survivor, 'merge', others);

/** Accept the survivor at `size` and run it, returning each step's prompt. */
async function promptsOf(size: 'small' | 'normal'): Promise<Map<string, string>> {
  await triageItem({ cwd: project }, 'f-aaaaaa', 'accept', undefined, undefined, undefined, undefined, size);
  const owner = { owner: 'run:test', kind: 'run' as const };
  expect(store.claimItem(project, 'f-aaaaaa', owner).ok).toBe(true);
  const prompts = new Map<string, string>();
  const deps: EngineDeps = {
    runClaude: (async (_cwd: string, prompt: string, _globs: string[], o: RunOptions = {}) => {
      const step = o.tag?.stage ?? '?';
      prompts.set(step, prompt);
      const result =
        step === 'review'
          ? '{"verdict": "approve", "findings": [], "escalation": {"sensitivePaths": false, "newDependencies": [], "assumptions": []}}'
          : `${step} done${step === 'implement' ? passingReport(prompt) : ''}`;
      return { isError: false, result, permissionDenials: 0, sessionId: 'sess-1' };
    }) as unknown as EngineDeps['runClaude'],
    prepareWorktree: async (unit) => ({ path: join(project, 'wt'), branch: `factory/${unit.unitId}`, baseBranch: 'main' }),
    dirtyFiles: async () => [],
    commit: async () => true,
    headCommit: async () => 'sha1',
    features: (_cwd, ids) => ids.map((id) => ({ id, title: `Title ${id}`, spec: null })),
    verifyCommands: () => ['npm test'],
    runCommand: async () => ({ ok: true, output: '' }),
    tickFeature: async () => {},
    tokensUsed: () => 0,
    lastSessionOf: () => null,
    writeSummary: () => 'summary.md',
    planUsage: () => null,
    mergeSink: () => ({ enqueue: () => {} }),
    notify: () => {},
    stepTimeoutMs: () => 60_000,
    now: () => Date.now(),
  };
  await runUnit(
    {
      ref: { projectCwd: project, unitId: 'f-aaaaaa', trackName: 'Inbox', isTrack: false, featureIds: ['f-aaaaaa'] },
      workflow: 'item',
      owner: owner.owner,
      modelTier: null,
    },
    deps,
    { signal: new AbortController().signal }
  );
  return prompts;
}

function expectBoth(prompt: string | undefined): void {
  expect(prompt).toContain(OWN);
  expect(prompt).toContain('Merged in');
  expect(prompt).toContain('- f-bbbbbb Input hidden (src/client/input.ts:42)\n  On a narrow window the input is hidden.\n  Seen at 390px.');
}

describe('merged findings in the survivor’s brief (f-ksi4qx)', () => {
  it('keeps each merged finding, those merged into it earlier included, and leaves its own detail as filed', async () => {
    await merge('f-bbbbbb', ['f-cccccc']);
    await merge('f-aaaaaa', ['f-bbbbbb']);
    const row = intakeStore.getIntake(project, 'f-aaaaaa');
    expect(row?.detail).toBe(OWN);
    expect(withMergedFindings(row)).toBe(
      `${OWN}\n\nMerged in (duplicates of this item, part of the same work):
- f-bbbbbb Input hidden (src/client/input.ts:42)
  On a narrow window the input is hidden.
  Seen at 390px.
- f-cccccc Ring clipped
  ${NESTED}`
    );
  });

  it('keeps them for a survivor that had no intake row', async () => {
    getDatabase().prepare("DELETE FROM factory_intake WHERE feature_id = 'f-aaaaaa'").run();
    await merge('f-aaaaaa', ['f-bbbbbb']);
    expect(withMergedFindings(intakeStore.getIntake(project, 'f-aaaaaa'))).toContain('Seen at 390px.');
  });

  it('keeps a survivor that had no intake row filed by you', async () => {
    getDatabase().prepare("DELETE FROM factory_intake WHERE feature_id = 'f-aaaaaa'").run();
    await merge('f-aaaaaa', ['f-bbbbbb']);
    expect(intakeStore.getIntake(project, 'f-aaaaaa')?.source).toBe('intake');
    expect(filedInfo(project, ['f-aaaaaa']).get('f-aaaaaa')?.source).toBe('intake');
  });

  it.each([
    ['backlogged', () => triageItem({ cwd: project }, 'f-aaaaaa', 'backlog')],
    ['resolved', () => triageItem({ cwd: project }, 'f-aaaaaa', 'resolve', undefined, 'fixed in 61d487e')],
  ])('keeps an item that had no intake row filed by you when it is %s', async (_how, settle) => {
    getDatabase().prepare("DELETE FROM factory_intake WHERE feature_id = 'f-aaaaaa'").run();
    await settle();
    expect(intakeStore.getIntake(project, 'f-aaaaaa')?.source).toBe('intake');
    expect(filedInfo(project, ['f-aaaaaa']).get('f-aaaaaa')?.source).toBe('intake');
  });

  it('gives only the description of a merged bug report, without its context', async () => {
    getDatabase()
      .prepare("UPDATE factory_intake SET source = 'bug', detail = ? WHERE feature_id = 'f-bbbbbb'")
      .run(reportDetail(MERGED, [{ label: 'URL', value: 'http://localhost/board' }, { label: 'Viewport', value: '390x800' }]));
    await merge('f-aaaaaa', ['f-bbbbbb']);
    expect(withMergedFindings(intakeStore.getIntake(project, 'f-aaaaaa'))).toBe(
      `${OWN}\n\nMerged in (duplicates of this item, part of the same work):
- f-bbbbbb Input hidden (src/client/input.ts:42)
  On a narrow window the input is hidden.
  Seen at 390px.`
    );
  });

  describe('attachments and requirements (f-tv6zuj)', () => {
    const shot = (name: string) => join(dataDir, 'factory', 'attachments', name, 'shot.png');
    const give = (featureId: string, attachments: string[], requirements: string[]) =>
      getDatabase()
        .prepare('UPDATE factory_intake SET attachments = ?, requirements = ? WHERE feature_id = ?')
        .run(JSON.stringify(attachments), JSON.stringify(requirements), featureId);

    it('adds them to the survivor’s own, once each, those merged earlier included', async () => {
      give('f-aaaaaa', [shot('a')], ['Keep the footer visible']);
      give('f-bbbbbb', [shot('a'), shot('b')], ['Show the input']);
      give('f-cccccc', [shot('c')], ['Show the ring', 'Show the input']);
      await merge('f-bbbbbb', ['f-cccccc']);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      const row = intakeStore.getIntake(project, 'f-aaaaaa');
      expect(row?.attachments).toEqual([shot('a'), shot('b'), shot('c')]);
      expect(row?.requirements).toEqual(['Keep the footer visible', 'Show the input', 'Show the ring']);
    });

    it('keeps the survivor’s title as a requirement when it had none of its own', async () => {
      give('f-bbbbbb', [], ['Show the input']);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      expect(intakeStore.getIntake(project, 'f-aaaaaa')?.requirements).toEqual(['Footer overlaps', 'Show the input']);
    });

    it('leaves the requirements empty when no duplicate brings any', async () => {
      give('f-bbbbbb', [shot('b')], []);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      expect(intakeStore.getIntake(project, 'f-aaaaaa')?.requirements).toEqual([]);
    });

    it('keeps the images from the sweep after the duplicate’s own keep time is over', async () => {
      give('f-bbbbbb', [shot('b')], []);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      const later = Date.now() + intakeStore.CLOSED_ATTACHMENT_KEEP_MS + 60_000;
      expect(intakeStore.referencedAttachments(later)).toEqual([shot('b')]);
    });

    describe('in the drawer', () => {
      const drawn = () => filedDetails(project, ['f-aaaaaa']).get('f-aaaaaa');
      const sorted = () => drawn()?.mergedImages.sort((x, y) => x.featureId.localeCompare(y.featureId));
      const bug = (featureId: string, detail: string) =>
        getDatabase().prepare("UPDATE factory_intake SET source = 'bug', detail = ? WHERE feature_id = ?").run(detail, featureId);

      it('keeps a bug report’s own images apart from those of each duplicate, those merged earlier included', async () => {
        bug('f-aaaaaa', OWN);
        give('f-aaaaaa', [shot('a')], []);
        give('f-bbbbbb', [shot('b')], []);
        give('f-cccccc', [shot('c')], []);
        await merge('f-bbbbbb', ['f-cccccc']);
        await merge('f-aaaaaa', ['f-bbbbbb']);
        expect(drawn()?.images).toEqual(['a']);
        expect(sorted()).toEqual([
          { featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] },
          { featureId: 'f-cccccc', title: 'Ring clipped', images: ['c'] },
        ]);
      });

      it('leaves an image the survivor already had under the survivor', async () => {
        bug('f-aaaaaa', OWN);
        give('f-aaaaaa', [shot('a')], []);
        give('f-bbbbbb', [shot('a'), shot('b')], []);
        give('f-cccccc', [shot('a'), shot('b'), shot('c')], []);
        await merge('f-aaaaaa', ['f-bbbbbb', 'f-cccccc']);
        expect(drawn()?.images).toEqual(['a']);
        expect(sorted()).toEqual([
          { featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] },
          { featureId: 'f-cccccc', title: 'Ring clipped', images: ['c'] },
        ]);
      });

      it('shows a merged bug report’s images on a discovered item', async () => {
        bug('f-bbbbbb', MERGED);
        give('f-bbbbbb', [shot('b')], []);
        await merge('f-aaaaaa', ['f-bbbbbb']);
        expect(drawn()).toEqual({ text: OWN, context: [], images: [], mergedImages: [{ featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] }] });
      });

      it.each(['intake', 'discovered'])('shows the own images of an item filed as %s, apart from a duplicate’s', async (source) => {
        getDatabase().prepare("UPDATE factory_intake SET source = ? WHERE feature_id = 'f-aaaaaa'").run(source);
        give('f-aaaaaa', [shot('a')], []);
        expect(drawn()).toEqual({ text: OWN, context: [], images: ['a'], mergedImages: [] });
        give('f-bbbbbb', [shot('b')], []);
        await merge('f-aaaaaa', ['f-bbbbbb']);
        expect(drawn()).toEqual({ text: OWN, context: [], images: ['a'], mergedImages: [{ featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] }] });
      });

      it('shows the own images of an item with no detail and nothing merged', () => {
        getDatabase().prepare("UPDATE factory_intake SET source = 'intake', detail = NULL WHERE feature_id = 'f-aaaaaa'").run();
        give('f-aaaaaa', [shot('a')], []);
        expect(drawn()).toEqual({ text: '', context: [], images: ['a'], mergedImages: [] });
      });

      it('keeps the own images of a bug with no detail, apart from a duplicate’s', async () => {
        bug('f-aaaaaa', '');
        give('f-aaaaaa', [shot('a')], []);
        give('f-bbbbbb', [shot('b')], []);
        await merge('f-aaaaaa', ['f-bbbbbb']);
        expect(drawn()).toEqual({ text: '', context: [], images: ['a'], mergedImages: [{ featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] }] });
      });

      it('shows them on an item with no detail of its own', async () => {
        getDatabase().prepare("DELETE FROM factory_intake WHERE feature_id = 'f-aaaaaa'").run();
        give('f-bbbbbb', [shot('b')], []);
        await merge('f-aaaaaa', ['f-bbbbbb']);
        expect(drawn()).toEqual({ text: '', context: [], images: [], mergedImages: [{ featureId: 'f-bbbbbb', title: 'Input hidden', images: ['b'] }] });
      });
    });

    it('puts them in the shaping prompt', async () => {
      give('f-bbbbbb', [shot('b')], []);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      expect((await promptsOf('normal')).get('shape')).toContain(shot('b'));
    });

    it('puts them in a small item’s build brief', async () => {
      give('f-bbbbbb', [shot('b')], ['Show the input']);
      await merge('f-aaaaaa', ['f-bbbbbb']);
      const implement = (await promptsOf('small')).get('implement');
      expect(implement).toContain(shot('b'));
      expect(implement).toContain('Show the input');
    });
  });

  it('shows both details in the shaping prompt', async () => {
    await merge('f-aaaaaa', ['f-bbbbbb']);
    expectBoth((await promptsOf('normal')).get('shape'));
  });

  it('shows both details in a small item’s build brief and in the reviewer’s brief', async () => {
    await merge('f-aaaaaa', ['f-bbbbbb']);
    const prompts = await promptsOf('small');
    expect(prompts.has('shape')).toBe(false);
    expectBoth(prompts.get('implement'));
    expectBoth(prompts.get('review'));
  });

  it('adds nothing to the reviewer’s brief of an item nothing was merged into', async () => {
    const prompts = await promptsOf('small');
    expect(prompts.get('review')).toBeDefined();
    expect(prompts.get('review')).not.toContain('=== REPORT ===');
  });
});
