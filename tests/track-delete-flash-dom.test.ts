// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProjectWorkspace } from '../src/client/project-workspace.js';
import { openTrackDeleteDialog } from '../src/client/track-delete-dialog.js';

/** How long Delete track's summary stays on screen. */

vi.mock('../src/client/track-delete-dialog.js', () => ({ openTrackDeleteDialog: vi.fn() }));

describe('the message after Delete track', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '<ul id="project-list"></ul><div id="project-flash" class="hidden"></div>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ projects: [] }))));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function deleted(unrestored: boolean): Promise<HTMLElement> {
    vi.mocked(openTrackDeleteDialog).mockResolvedValue({ detail: 'Deleted "Alpha".', unrestored });
    await new ProjectWorkspace(() => {}, () => {}, () => {}).deleteTrack('C:\\p', 'Alpha');
    const flash = document.getElementById('project-flash')!;
    expect(flash.textContent).toBe('Deleted "Alpha".');
    return flash;
  }

  it('stays while it names files that were not restored', async () => {
    const flash = await deleted(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(flash.classList.contains('hidden')).toBe(false);
  });

  it('hides after 6 seconds otherwise', async () => {
    const flash = await deleted(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(flash.classList.contains('hidden')).toBe(true);
  });
});
