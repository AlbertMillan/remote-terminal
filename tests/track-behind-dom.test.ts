// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { renderBehind, renderMergeInProgress } from '../src/client/project-feature-board.js';
import { abortMergeConfirmText, updateConfirmText, type WorkspaceProject, type WorkspaceTrack } from '../src/client/project-workspace.js';

/**
 * "N behind main" on a branched track's heading, what merging it in would
 * conflict on, and Update from main. A conflict list the server couldn't
 * compute (null) shows the count alone — never as though the merge were clean.
 */

const project = { cwd: 'C:\\p\\demo' } as WorkspaceProject;
const branched = (extra: Partial<WorkspaceTrack>): WorkspaceTrack => ({
  name: 'Alpha',
  features: [],
  branch: { name: 'track/alpha-12345678', worktreePath: 'C:\\wt\\a', baseBranch: 'main' },
  ...extra,
});

function render(track: WorkspaceTrack): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = renderBehind(project, track);
  return el;
}

describe('renderBehind', () => {
  it('shows nothing when level with the base, or unbranched', () => {
    expect(renderBehind(project, branched({ behind: 0, wouldConflict: [] })).value).toBe('');
    expect(renderBehind(project, branched({ behind: 2, branch: null })).value).toBe('');
  });

  it('shows the count and Update when behind with no conflicts', () => {
    const el = render(branched({ behind: 3, wouldConflict: [] }));
    expect(el.querySelector('.pw-behind')?.textContent).toBe('3 behind main');
    expect(el.querySelector('.pw-behind-conflict')).toBeNull();
    const button = el.querySelector('.pw-track-update') as HTMLElement;
    expect(button.dataset.track).toBe('Alpha');
    expect(button.dataset.cwd).toBe('C:\\p\\demo');
  });

  it('names the conflicting files', () => {
    const el = render(branched({ behind: 1, wouldConflict: ['src/a.ts', 'src/b.ts'] }));
    expect(el.querySelector('.pw-behind-conflict')?.textContent).toBe('would conflict: src/a.ts, src/b.ts');
  });

  it('shows only the count when the dry run could not be made', () => {
    const el = render(branched({ behind: 1, wouldConflict: null }));
    expect(el.querySelector('.pw-behind')?.textContent).toBe('1 behind main');
    expect(el.querySelector('.pw-behind-conflict')).toBeNull();
  });

  it('names the base branch in the confirmation', () => {
    expect(updateConfirmText('Alpha', 'develop')).toContain('Merge develop into "Alpha"');
  });
});

describe('renderMergeInProgress', () => {
  const merging = (extra: Partial<WorkspaceTrack> = {}) => {
    const el = document.createElement('div');
    el.innerHTML = renderMergeInProgress(project, branched({ mergeInProgress: true, ...extra })).value;
    return el;
  };
  const button = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.pw-track-abort-merge');

  it('shows nothing without a merge, a branch or a worktree', () => {
    expect(merging({ mergeInProgress: false }).innerHTML).toBe('');
    expect(merging({ branch: null }).innerHTML).toBe('');
    expect(merging({ worktreeMissing: true }).innerHTML).toBe('');
  });

  it('shows the badge and an enabled Abort merge button', () => {
    const el = merging();
    expect(el.querySelector('.pw-merging')?.textContent).toBe('merge in progress');
    expect(button(el)?.disabled).toBe(false);
    expect(button(el)?.dataset).toMatchObject({ cwd: 'C:\\p\\demo', track: 'Alpha' });
  });

  it('keeps the badge but disables the button while a session is open in the worktree', () => {
    const el = merging({ openSessions: 1 });
    expect(el.querySelector('.pw-merging')).not.toBeNull();
    expect(button(el)?.disabled).toBe(true);
    expect(button(el)?.title).toContain('finish the merge in that session or close it first');
  });

  it('says in the confirmation what is discarded', () => {
    expect(abortMergeConfirmText('Alpha')).toMatch(/conflict resolution and other uncommitted changes.*discarded/);
  });
});
