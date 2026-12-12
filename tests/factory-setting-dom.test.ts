// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { FactorySetting } from '../src/client/factory-setting.js';

/**
 * Settings → Factory (f-o5veqv): loaded from the server's config, edited in the real
 * panel markup from index.html, and saved as only what changed.
 */

const INDEX = readFileSync(join(import.meta.dirname, '../src/client/index.html'), 'utf-8');
const PANEL = INDEX.slice(
  INDEX.indexOf('<div class="settings-panel" role="tabpanel" id="settings-panel-factory"'),
  INDEX.indexOf('<!-- Restart / build & restart')
);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const VIEW = {
  mode: 'agent-escalate',
  rules: { sensitivePaths: true, largeDiff: true, fixLoops: true, assumptions: true, newDependency: false },
  largeDiffLines: 600,
  granularity: 'track',
  largeDiffRange: { min: 50, max: 100000 },
  fixLoopMax: 2,
  limits: { pauseWhenParked: 3, fiveHourCapPct: 80, weeklyCapPct: 90, runawayTokens: 3000000, stepTimeoutMinutes: 60, mergeVerifyTimeoutMinutes: 5, mergeVerifyTimeoutMultiplier: 2, mergeVerifyRetryOutsideDiff: 1, intakeTimeoutMinutes: 2, coldResumeAfterMinutes: 55 },
  limitRanges: {
    pauseWhenParked: { min: 1, max: 50 },
    fiveHourCapPct: { min: 1, max: 100 },
    weeklyCapPct: { min: 1, max: 100 },
    runawayTokens: { min: 100000, max: 1000000000 },
    stepTimeoutMinutes: { min: 0, max: 1440 },
    mergeVerifyTimeoutMinutes: { min: 0, max: 1440 },
    mergeVerifyTimeoutMultiplier: { min: 0, max: 10 },
    mergeVerifyRetryOutsideDiff: { min: 0, max: 1 },
    intakeTimeoutMinutes: { min: 1, max: 60 },
    coldResumeAfterMinutes: { min: 0, max: 1440 },
  },
  split: 'auto',
  trackReview: 'agent',
  summaryModel: 'sonnet',
  seats: { total: 3, backToBack: true },
  seatsRange: { min: 1, max: 20 },
  stuckByFile: true,
  stuckByFileRounds: 3,
  stuckByFileRoundsRange: { min: 2, max: 10 },
};

const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;
const radio = (name: string, value: string) =>
  document.querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)!;

beforeEach(() => {
  document.body.innerHTML = PANEL;
});
afterEach(() => vi.unstubAllGlobals());

describe('FactorySetting', () => {
  it('shows the mode, rules, granularity and the engine limits', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(VIEW)));
    await new FactorySetting().refresh();
    expect(radio('factory-review-mode', 'agent-escalate').checked).toBe(true);
    expect(radio('factory-review-granularity', 'track').checked).toBe(true);
    expect(el('setting-factory-rule-sensitive').checked).toBe(true);
    expect(el('setting-factory-rule-new-dependency').checked).toBe(false);
    expect(el('setting-factory-large-diff').value).toBe('600');
    expect(el('setting-factory-rule-sensitive').disabled).toBe(false);
    expect(el('setting-factory-seats-total').value).toBe('3');
    expect(el('setting-factory-seats-total').max).toBe('20');
    expect(el('setting-factory-seats-total').disabled).toBe(false);
    expect(el('setting-factory-back-to-back').checked).toBe(true);
    expect(el('setting-factory-back-to-back').disabled).toBe(false);
    // One Seats setting: no per-project share any more.
    expect(document.getElementById('setting-factory-seats-project')).toBeNull();
    // The token cap shows its separators (a text field, data-format="thousands").
    expect(el('setting-factory-runaway').value).toBe('3,000,000');
    expect(el('setting-factory-runaway').disabled).toBe(false);
    expect(el('setting-factory-step-timeout').value).toBe('60');
    expect(el('setting-factory-step-timeout').min).toBe('0');
    expect(radio('factory-split', 'auto').checked).toBe(true);
    expect(radio('factory-track-review', 'agent').checked).toBe(true);
    expect(radio('factory-summary-model', 'sonnet').checked).toBe(true);
    expect(el('setting-factory-cold-resume').value).toBe('55');
  });

  it('keeps Seats and Back-to-back disabled until the server answers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'down' }, 500)));
    await new FactorySetting().refresh();
    expect(el('setting-factory-seats-total').disabled).toBe(true);
    expect(el('setting-factory-back-to-back').disabled).toBe(true);
  });

  it('saves changed limits and lane settings', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== 'PUT') return json(VIEW);
        puts.push(JSON.parse(String(init.body)));
        return json(VIEW);
      })
    );
    const setting = new FactorySetting();
    await setting.refresh();
    el('setting-factory-seats-total').value = '5';
    el('setting-factory-back-to-back').checked = false;
    el('setting-factory-pause').value = '';
    el('setting-factory-step-timeout').value = '0';
    radio('factory-split', 'never').checked = true;
    radio('factory-track-review', 'skip').checked = true;
    radio('factory-summary-model', 'haiku').checked = true;
    el('setting-factory-cold-resume').value = '30';
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([
      {
        split: 'never',
        trackReview: 'skip',
        summaryModel: 'haiku',
        limits: { pauseWhenParked: null, stepTimeoutMinutes: 0, coldResumeAfterMinutes: 30 },
        seats: { total: 5, backToBack: false },
      },
    ]);
  });

  it('shows and saves Merge verify: the timeout multiplier, the fixed timeout and the re-run switch', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== 'PUT') return json(VIEW);
        puts.push(JSON.parse(String(init.body)));
        return json(VIEW);
      })
    );
    const setting = new FactorySetting();
    await setting.refresh();
    const section = document.getElementById('setting-factory-merge-verify')!;
    expect(section.querySelector('#setting-factory-merge-verify-timeout')).not.toBeNull();
    // Help sits behind the section's ⓘ, as in every other group.
    expect(section.querySelectorAll('.setting-help-btn')).toHaveLength(1);
    expect(section.querySelectorAll('label .setting-description')).toHaveLength(3);
    expect(el('setting-factory-merge-verify-multiplier').value).toBe('2');
    expect(el('setting-factory-merge-verify-multiplier').max).toBe('10');
    expect(el('setting-factory-merge-verify-retry').checked).toBe(true);
    expect(el('setting-factory-merge-verify-retry').disabled).toBe(false);
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([]);
    el('setting-factory-merge-verify-multiplier').value = '3';
    el('setting-factory-merge-verify-retry').checked = false;
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([{ limits: { mergeVerifyTimeoutMultiplier: 3, mergeVerifyRetryOutsideDiff: 0 } }]);
  });

  it('greys out the rules outside "agent, escalate when risky"', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ ...VIEW, mode: 'me' })));
    const setting = new FactorySetting();
    await setting.refresh();
    expect(el('setting-factory-rule-sensitive').disabled).toBe(true);
    radio('factory-review-mode', 'agent-escalate').checked = true;
    setting.updateRulesEnabled();
    expect(el('setting-factory-rule-sensitive').disabled).toBe(false);
  });

  it('Stuck on a file: on with its rounds in every review mode, saved as what changed', async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)));
        return json({ ...VIEW, mode: 'me' });
      })
    );
    const setting = new FactorySetting();
    await setting.refresh();
    expect(el('setting-factory-stuck-file').checked).toBe(true);
    expect(el('setting-factory-stuck-file').disabled).toBe(false);
    expect(el('setting-factory-stuck-rounds').value).toBe('3');
    expect(el('setting-factory-stuck-rounds').disabled).toBe(false);
    el('setting-factory-stuck-rounds').value = '4';
    el('setting-factory-stuck-file').checked = false;
    setting.updateStuckEnabled();
    expect(el('setting-factory-stuck-rounds').disabled).toBe(true);
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([{ stuckByFileRounds: 4, stuckByFile: false }]);
  });

  it('saves only what changed, and keeps the reason when the server refuses', async () => {
    const puts: unknown[] = [];
    let refuse = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== 'PUT') return json(VIEW);
        puts.push(JSON.parse(String(init.body)));
        return refuse ? json({ error: 'granularity must be one of track, feature' }, 400) : json({ ...VIEW, granularity: 'feature' });
      })
    );
    const setting = new FactorySetting();
    await setting.refresh();
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([]);

    radio('factory-review-granularity', 'feature').checked = true;
    el('setting-factory-rule-new-dependency').checked = true;
    expect(await setting.save()).toBe(true);
    expect(puts).toEqual([{ granularity: 'feature', rules: { newDependency: true } }]);

    refuse = true;
    radio('factory-review-mode', 'me').checked = true;
    expect(await setting.save()).toBe(false);
    expect(el<HTMLElement>('setting-factory-status').textContent).toBe('granularity must be one of track, feature');
  });
});
