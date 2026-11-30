import { describe, it, expect } from 'vitest';
import {
  COMPACT_GOAL_FILE,
  COMPACT_HOOK_FILE,
  COMPACT_INSTRUCTIONS_FILE,
  COMPACT_SETTINGS_FILE,
  COMPACTION_INSTRUCTIONS,
  compactGoal,
  contextControls,
} from '../src/server/factory/context-cap.js';
import { DEFAULT_RUN_SETTINGS, factoryRunSettings } from '../src/server/factory/run-settings.js';
import { checkSettingsPatch } from '../src/server/factory/review-settings.js';
import type { UnitFeature, UnitRef } from '../src/server/factory/deps.js';

/** The context cap for factory runs (project/factory-context-controls.md, f-6ec3bj). */

const unit: UnitRef = {
  projectCwd: 'C:/p',
  unitId: 'track:Context',
  isTrack: true,
  trackName: 'Context',
  featureIds: ['f-aaaaaa', 'f-bbbbbb'],
  lane: null,
} as UnitRef;

const features: UnitFeature[] = [
  { id: 'f-aaaaaa', title: 'First', spec: 'project/ctx.md' },
  { id: 'f-bbbbbb', title: 'Second', spec: null },
];

function memoryDeps() {
  const files = new Map<string, string>();
  return {
    files,
    writeUnitFile: (_cwd: string, _unit: string, name: string, content: string) => {
      files.set(name, content);
      return `C:\\data\\prompts\\factory-u\\${name}`;
    },
  };
}

describe('the context cap setting', () => {
  it('defaults to 300k and replaces a bad value by the default', () => {
    expect(DEFAULT_RUN_SETTINGS.contextCap).toBe(300_000);
    expect(factoryRunSettings({}).contextCap).toBe(300_000);
    expect(factoryRunSettings({ contextCap: 50_000 }).contextCap).toBe(300_000);
    expect(factoryRunSettings({ contextCap: 'big' }).contextCap).toBe(300_000);
    expect(factoryRunSettings({ contextCap: 0 }).contextCap).toBe(0);
    expect(factoryRunSettings({ contextCap: 500_000 }).contextCap).toBe(500_000);
  });

  it('is checked by Settings → Factory: 0 or 100k–1M, whole tokens', () => {
    expect(checkSettingsPatch({ contextCap: 400_000 })).toEqual({ patch: { review: {}, limits: {}, lanes: {}, runs: { contextCap: 400_000 }, seats: {} } });
    expect(checkSettingsPatch({ contextCap: 0 })).toMatchObject({ patch: { runs: { contextCap: 0 } } });
    for (const bad of [99_999, 1_000_001, 150_000.5, null, '300000']) {
      expect(checkSettingsPatch({ contextCap: bad })).toMatchObject({ error: expect.stringMatching(/contextCap/) });
    }
  });
});

describe('the timeout continuations setting (f-14iwci)', () => {
  it('defaults to 2, takes 0–5, and a bad value reads as the default', () => {
    expect(factoryRunSettings({}).timeoutContinuations).toBe(2);
    expect(factoryRunSettings({ timeoutContinuations: 0 }).timeoutContinuations).toBe(0);
    expect(factoryRunSettings({ timeoutContinuations: 9 }).timeoutContinuations).toBe(2);
    expect(checkSettingsPatch({ timeoutContinuations: 5 })).toMatchObject({ patch: { runs: { timeoutContinuations: 5 } } });
    for (const bad of [-1, 6, 1.5, null]) {
      expect(checkSettingsPatch({ timeoutContinuations: bad })).toMatchObject({ error: expect.stringMatching(/timeoutContinuations/) });
    }
  });
});

describe('contextControls', () => {
  const goal = { unit, features, step: 'features', featureId: 'f-bbbbbb', prompt: 'Implement feature f-bbbbbb: Second' };

  it('gives the run the cap and a settings file with both compaction hooks', () => {
    const deps = memoryDeps();
    const out = contextControls(deps, goal, 300_000);
    expect(out).toEqual({ autocompactTokens: 300_000, settingsFile: `C:\\data\\prompts\\factory-u\\${COMPACT_SETTINGS_FILE}` });
    const settings = JSON.parse(deps.files.get(COMPACT_SETTINGS_FILE)!);
    // PreCompact's stdout is the summary's instructions (auto compactions too).
    const pre = settings.hooks.PreCompact[0].hooks[0].command as string;
    expect(pre).toBe(
      `node "C:/data/prompts/factory-u/${COMPACT_HOOK_FILE}" "C:/data/prompts/factory-u/${COMPACT_INSTRUCTIONS_FILE}"`
    );
    // SessionStart(compact)'s stdout re-injects the goal after one.
    expect(settings.hooks.SessionStart[0].matcher).toBe('compact');
    expect(settings.hooks.SessionStart[0].hooks[0].command).toContain(COMPACT_GOAL_FILE);
    expect(deps.files.get(COMPACT_INSTRUCTIONS_FILE)).toBe(COMPACTION_INSTRUCTIONS);
    // The hook never fails: exit 2 would block the compaction.
    expect(deps.files.get(COMPACT_HOOK_FILE)).toContain('process.exit(0)');
  });

  it('passes nothing at all when the cap is 0', () => {
    const deps = memoryDeps();
    expect(contextControls(deps, goal, 0)).toEqual({});
    expect(deps.files.size).toBe(0);
  });

  it('keeps the cap when the hook files cannot be written', () => {
    const failing = { writeUnitFile: () => { throw new Error('EACCES'); } };
    expect(contextControls(failing, goal, 300_000)).toEqual({ autocompactTokens: 300_000 });
    expect(contextControls({}, goal, 300_000)).toEqual({ autocompactTokens: 300_000 });
  });
});

describe('the compaction instructions and the re-injected goal', () => {
  it('keep feature ids, paths and decisions verbatim', () => {
    expect(COMPACTION_INSTRUCTIONS).toMatch(/VERBATIM/);
    for (const kept of ['feature id', 'file path', 'decision']) expect(COMPACTION_INSTRUCTIONS).toContain(kept);
    expect(COMPACTION_INSTRUCTIONS.length).toBeLessThan(10_000);
  });

  it('re-states the step, the feature, every spec path and the task', () => {
    const text = compactGoal({ unit, features, step: 'features', featureId: 'f-bbbbbb', prompt: 'Implement feature f-bbbbbb: Second' });
    expect(text).toContain('"features" step for the track "Context"');
    expect(text).toContain('This run works on f-bbbbbb: Second.');
    expect(text).toContain('- f-aaaaaa First: project/ctx.md');
    expect(text).toContain('Implement feature f-bbbbbb: Second');
  });

  it('clips a long task by its middle, keeping the report instruction at its end', () => {
    const prompt = `Implement it.\n${'x'.repeat(20_000)}\nYour final message must include this report`;
    const text = compactGoal({ unit, features, step: 'fix', featureId: null, prompt });
    expect(text.length).toBeLessThan(8000);
    expect(text).toContain('… (cut) …');
    expect(text).toContain('Implement it.');
    expect(text).toContain('Your final message must include this report');
  });
});
