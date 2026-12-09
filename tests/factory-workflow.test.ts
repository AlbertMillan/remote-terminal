import { describe, it, expect } from 'vitest';
import { ITEM_TEMPLATE, TRACK_TEMPLATE } from '../src/server/factory/templates.js';
import { boardColumn, cardHeadline, cardState, copyIdOf, stepViews } from '../src/client/factory-workflow.js';
import type { FactoryUnitSummary } from '../src/shared/protocol.js';

/** The board's view of a unit's workflow (project/factory-board-v2.md, f-vl5hz6). */

function unit(over: Partial<FactoryUnitSummary> = {}): FactoryUnitSummary {
  return {
    key: 'k',
    projectCwd: 'C:\\p',
    projectName: 'p',
    unitId: 'f-a',
    isTrack: false,
    trackName: 'Inbox',
    title: 'A',
    featureIds: ['f-a'],
    column: 'running',
    status: 'in_progress',
    step: 'implement',
    needsYou: false,
    reviewer: null,
    escalated: false,
    triage: false,
    reason: null,
    features: [],
    waitsFor: [],
    mergeId: null,
    mergeStatus: null,
    tokens: 0,
    modelTier: 'opus',
    stalled: null,
    heartbeatAt: null,
    updatedAt: new Date().toISOString(),
    claim: null,
    lane: null,
    split: null,
    workflowSteps: (over.isTrack ? TRACK_TEMPLATE : ITEM_TEMPLATE).steps.map((s) => s.id),
    filed: null,
    resolution: null,
    runState: 'working',
    queuePos: null,
    ...over,
  };
}

describe('workflow steps', () => {
  it('draw nothing for a workflow the server did not name', () => {
    expect(stepViews(unit({ workflowSteps: [] }))).toEqual([]);
  });

  it('marks steps done before the current one; with metrics, an unrun conditional step is skipped and a check that sent it back is red', () => {
    const plain = stepViews(unit({ step: 'self-review' })).map((v) => v.state);
    expect(plain).toEqual(['done', 'done', 'done', 'done', 'now', 'todo', 'todo', 'todo', 'todo', 'todo']);
    const counted = stepViews(unit({ step: 'summary' }), [
      { step: 'shape', runCount: 1, sentBackCount: 0 },
      { step: 'implement', runCount: 1, sentBackCount: 0 },
      { step: 'self-review', runCount: 2, sentBackCount: 1 },
      { step: 'fix', runCount: 1, sentBackCount: 0 },
    ]);
    expect(counted.map((v) => `${v.id}:${v.state}`)).toEqual([
      'shape:done', 'mockup:skipped', 'implement:done', 'verify:done', 'self-review:back', 'fix:done',
      'summary:now', 'review:todo', 'review-fix:todo', 'merge:todo',
    ]);
  });

  it('hides next-feature from a track and puts a merging unit on merge', () => {
    const v = stepViews(unit({ isTrack: true, unitId: 'track:T', column: 'merging', status: 'open', step: 'merge' }));
    expect(v.map((x) => x.id)).not.toContain('next-feature');
    expect(v.at(-1)).toMatchObject({ id: 'merge', state: 'next' });
    expect(v.slice(0, -1).every((x) => x.state === 'done')).toBe(true);
  });
});

describe('cards', () => {
  it('put each unit in its column', () => {
    expect(boardColumn(unit({ triage: true, column: 'intake', needsYou: true }))).toBe('triage');
    expect(boardColumn(unit({ column: 'intake', status: 'in_progress', step: 'shape' }))).toBe('progress');
    expect(boardColumn(unit({ column: 'running', status: 'parked', needsYou: true }))).toBe('review');
    expect(boardColumn(unit({ column: 'merging', status: 'parked', needsYou: true }))).toBe('merging');
    expect(boardColumn(unit({ column: 'ready', status: 'open' }))).toBe('ready');
  });

  it('say where the unit is in a few words', () => {
    expect([cardState(unit()), cardHeadline(unit())]).toEqual(['working', 'Working · implement']);
    expect(cardHeadline(unit({ status: 'open', step: 'review', column: 'review', runState: 'queued' }))).toBe('Queued · review');
    const between = unit({ step: 'verify', runState: 'between' });
    expect([cardState(between), cardHeadline(between)]).toEqual(['verify', 'Between steps · verify']);
    const you = unit({ needsYou: true, status: 'parked', escalated: true, reason: 'review: escalated: touches auth/access-gate.ts\nmore' });
    expect([cardState(you), cardHeadline(you)]).toEqual(['you', 'Touches auth/access-gate.ts']);
  });

  it('copy a feature id for an item, the unit id and feature ids for a track', () => {
    expect(copyIdOf(unit())).toBe('f-a');
    expect(copyIdOf(unit({ isTrack: true, unitId: 'track:T', featureIds: ['f-1', 'f-2'] }))).toBe('track:T f-1 f-2');
  });
});
