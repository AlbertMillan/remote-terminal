// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { codexWindowName, renderPlanUsage, type PlanUsage } from '../src/client/plan-usage-chip.js';
import { codexStatusText } from '../src/client/session-list-model.js';
import { KEEP_STOPPED_IN_PLACE_KEY, SessionListView, type SessionListViewHost } from '../src/client/session-list-view.js';
import { NewSessionModal } from '../src/client/new-session-modal.js';
import type { CodexLimits, CodexWindow } from '../src/shared/codex-limits.js';
import type { SessionInfo } from '../src/client/session-types.js';

/** Codex in the sidebar and the New Session dialog (docs/codex-sessions.md). */

const NOW = Date.parse('2026-12-22T12:00:00Z');
const CLAUDE: PlanUsage = {
  accounts: [{ account: 'work', snapshot: { fiveHour: { usedPercentage: 10, resetsAt: NOW / 1000 + 3600, observedAt: new Date(NOW).toISOString() }, sevenDay: null }, setup: { command: null } }],
};
const weekly = (over: Partial<CodexWindow> = {}): CodexWindow => ({ usedPercent: 22, durationMins: 10080, resetsAt: NOW / 1000 + 50 * 3600, ...over });
const codex = (over: Partial<CodexLimits> = {}): CodexLimits => ({ installed: true, state: 'limits', windows: [weekly()], observedAt: new Date(NOW).toISOString(), ...over });
const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const render = (c?: CodexLimits | null, claude = CLAUDE) => {
  const v = renderPlanUsage(claude, NOW, c);
  return { ...v, line: text(v.summary.value.split('pu-codex')[1] ?? ''), body: text(v.body.value), summaryHtml: v.summary.value };
};

describe('the Codex line and section', () => {
  it('names the one window by its length, after the Claude accounts', () => {
    const v = render(codex());
    expect(v.line).toContain('Codex wk 22%');
    expect(v.summaryHtml.indexOf('work')).toBeLessThan(v.summaryHtml.indexOf('Codex'));
    expect(v.body).toContain('Codex Weekly 22% resets in 2d 2h');
    expect(v.body).not.toContain('5-hour window 22%');
    expect(codexWindowName(300)).toEqual({ label: '5-hour window', short: '5h' });
    expect(codexWindowName(43200)).toEqual({ label: '30-day window', short: '30d' });
    expect(codexWindowName(null)).toEqual({ label: 'Limit', short: 'limit' });
  });

  it('shows nothing at all when Codex is not installed', () => {
    const plain = render(undefined);
    const absent = render(codex({ installed: false, state: 'unknown', windows: [], observedAt: null }));
    expect(absent.summaryHtml).toBe(plain.summaryHtml);
    expect(absent.body).toBe(plain.body);
    expect(plain.summaryHtml).not.toContain('Codex');
  });

  it('says a missing reset time is not provided, and a past one has reset', () => {
    expect(render(codex({ windows: [weekly({ resetsAt: null })] })).body).toContain('22% reset time not provided');
    expect(render(codex({ windows: [weekly({ usedPercent: 99, resetsAt: NOW / 1000 - 60 })] }))).toMatchObject({ level: 'ok', line: expect.stringContaining('wk reset') });
  });

  it('shows signed out and an API key in words, with no figures', () => {
    const none = { windows: [] };
    expect(render(codex({ state: 'signed-out', ...none })).line).toContain('Codex signed out');
    expect(render(codex({ state: 'no-allowance', ...none })).line).toContain('Codex no allowance');
    expect(render(codex({ state: 'unknown', observedAt: null, ...none })).line).toContain('Codex no reading');
  });

  it('is marked with its age after 10 minutes, without dimming a fresh Claude reading', () => {
    const fresh = render(codex({ observedAt: new Date(NOW - 9 * 60_000).toISOString() }));
    expect(fresh.summaryHtml).toContain('pu-line pu-codex"');
    const old = render(codex({ observedAt: new Date(NOW - 37 * 60_000).toISOString() }));
    expect(old.line).toContain('37m old');
    expect(old.body).toContain('(37m ago)');
    expect(old.summaryHtml).toContain('pu-codex stale');
    expect(old.stale).toBe(false);
  });

  it('colours the box like any window', () => {
    expect(render(codex({ windows: [weekly({ usedPercent: 96 })] })).level).toBe('danger');
  });
});

function info(over: Partial<SessionInfo>): SessionInfo {
  return { id: 's', name: 'review', shell: 'cmd', cwd: 'C:\\p', createdAt: '', lastAccessedAt: '', status: 'active', cols: 80, rows: 24, attachable: true, categoryId: null, sortOrder: 0, isFork: false, claudeSessionId: null, agentKind: 'codex', codexSessionId: null, agentStatus: 'unknown', spawnedBy: null, permissionMode: null, claudeName: null, account: 'personal', accountWarning: null, revivable: false, accountMoveBlocked: null, role: null, ...over };
}

describe('a Codex row', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    localStorage.setItem(KEEP_STOPPED_IN_PLACE_KEY, 'true');
  });
  afterEach(() => vi.unstubAllGlobals());

  function row(session: SessionInfo): HTMLElement {
    document.body.innerHTML = '<div id="session-list"></div>';
    const host = { sessions: new Map([[session.id, session]]), categories: new Map(), sessionNotifications: new Map(), getCurrentSessionId: () => session.id } as unknown as SessionListViewHost;
    new SessionListView(host).render();
    return document.querySelector<HTMLElement>('.session-item')!;
  }

  it('has its own dot, and says it waits for a prompt before Codex has reported anything', () => {
    const li = row(info({}));
    const dot = li.querySelector('.session-account-dot');
    expect(dot?.classList.contains('codex')).toBe(true);
    expect(dot?.getAttribute('title')).toBe('Codex session · no prompt reported yet');
    expect(li.querySelector('.session-line')?.textContent).not.toMatch(/codex/i);
    expect(li.querySelector('.session-detail')?.textContent).toContain('no prompt reported yet');
    expect(li.querySelector('.session-detail')?.innerHTML).toContain('/hooks');
    // Resumed: its hooks ran before, so there is nothing to fix.
    const resumed = row(info({ codexSessionId: 'x' })).querySelector('.session-detail')!;
    expect(resumed.textContent).toContain('waiting for its next prompt');
    expect(resumed.innerHTML).not.toContain('/hooks');
    expect(li.querySelector('.session-detail')?.textContent).not.toContain('personal');
  });

  it('offers to resume its conversation; a Claude row has no Codex dot', () => {
    const stopped = row(info({ attachable: false, agentStatus: null, revivable: true, codexSessionId: 'x' }));
    expect(stopped.querySelector('.session-revive-btn')?.getAttribute('title')).toBe('Resume conversation');
    expect(row(info({ agentKind: 'claude', agentStatus: null })).querySelector('.session-account-dot')).toBeNull();
    expect(codexStatusText(info({ agentStatus: 'working' }))).toBe('working');
  });
});

describe('New Session', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function open(installed: boolean) {
    document.body.innerHTML = `<div id="new-session-modal" class="hidden"><input id="session-name-input"><input id="session-cwd-input">
      <div id="session-agent-group" class="hidden"><select id="session-agent-select"><option value=""></option><option value="codex"></option></select></div>
      <div id="session-account-group"><select id="session-account-select"><option value="work">work</option></select></div></div>`;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/codex' ? new Response(JSON.stringify({ installed })) : new Response('{}', { status: 500 }))));
    const createSession = vi.fn();
    const modal = new NewSessionModal({ createSession });
    modal.trackPicker.refresh = async () => {};
    modal.trackPicker.resolve = async () => null;
    modal.show();
    await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([u]) => u === '/api/codex')).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    return { modal, createSession, agentGroup: document.getElementById('session-agent-group')!, accountGroup: document.getElementById('session-account-group')! };
  }

  it('offers Codex only where it is installed', async () => {
    expect((await open(false)).agentGroup.classList.contains('hidden')).toBe(true);
    expect((await open(true)).agentGroup.classList.contains('hidden')).toBe(false);
  });

  it('asks for no Claude account for Codex, and sends the agent', async () => {
    const { modal, createSession, accountGroup } = await open(true);
    const select = document.getElementById('session-agent-select') as HTMLSelectElement;
    select.value = 'codex';
    select.dispatchEvent(new Event('change'));
    expect(accountGroup.classList.contains('hidden')).toBe(true);
    await modal.createSessionFromModal();
    expect(createSession).toHaveBeenCalledWith(undefined, undefined, undefined, undefined, undefined, 'codex');
  });
});
