// @vitest-environment happy-dom
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertsSetting, connectionProblem, resultText, type AlertsView } from '../src/client/alerts-setting.js';
import { SessionAlertsButton, showSessionAlerts } from '../src/client/session-alerts.js';
import type { SessionInfo } from '../src/client/session-types.js';
import { flush } from './helpers/page-work.js';

/** Settings → Alerts against the real markup, and the header's bell with its dialog. */

const INDEX = readFileSync(join(process.cwd(), 'src', 'client', 'index.html'), 'utf8');
const MODAL = INDEX.slice(INDEX.indexOf('<div id="settings-modal"'), INDEX.indexOf('<!-- Keyboard Shortcuts Modal -->'));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const el = <T extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as T;

let view: AlertsView;
let refuse: string | null;
let requests: { method: string; url: string; body: unknown }[];

beforeEach(() => {
  refuse = null;
  requests = [];
  view = {
    settings: { enabled: true, kinds: { question: true, permission: true, idle: true }, idleSeconds: 10, allowedHosts: ['ok.example'] },
    idleSecondsRange: { min: 5, max: 600 },
    available: true,
    status: {
      listener: { state: 'listening', port: 4391, error: null },
      tunnel: { state: 'ready', detail: null },
      subscriptions: [{ host: 'ok.example', expiresAt: '2026-01-01T12:00:00.000Z' }],
      refusedHosts: ['new.example'],
      recent: [
        { at: '2026-01-01T11:00:00.000Z', sessionId: 's', sessionName: '<b>mine</b>', type: 'idle', requestId: 'abcdef12-0000', result: 'accepted', attempts: [200] },
      ],
      hourly: { sent: 1, max: 60, cappedUntil: null },
    },
  };
  document.body.innerHTML = `${MODAL}<button id="bell" class="hidden"></button>`;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url, body });
    if (method !== 'GET' && refuse) return json({ error: refuse }, 400);
    if (url.startsWith('/api/sessions/')) {
      const payload = { session_id: 'the-id', session_name: 'mine', request_id: 'r', wait_type: 'question', timestamp: 't' };
      return json({ on: body?.on ?? false, blocked: null, enabled: false, payload });
    }
    return json(view);
  }));
});
afterEach(() => vi.unstubAllGlobals());

const open = async () => {
  const setting = new AlertsSetting();
  await setting.refresh();
  return setting;
};

describe('Settings → Alerts', () => {
  it('shows the settings, the connection and the last alerts, with names as text', async () => {
    await open();
    expect(el('setting-alerts-enabled').checked).toBe(true);
    expect(el('setting-alerts-idle-seconds').value).toBe('10');
    expect(document.querySelector('.alerts-state')!.classList.contains('ok')).toBe(true);
    const recent = el('setting-alerts-recent');
    expect(recent.querySelector('b')).toBeNull();
    expect(recent.textContent).toContain('<b>mine</b>');
    expect(recent.textContent).toContain('abcdef12');
    expect(recent.textContent).toContain('Delivered');
  });

  it('says next to the permission switch that reporting is not approving', () => {
    expect(el('setting-alerts-permission').closest('.setting-item')!.textContent).toMatch(/not to approve/);
  });

  it('saves only what changed, and stays open with the reason when refused', async () => {
    const setting = await open();
    requests = [];
    expect(await setting.save()).toBe(true);
    expect(requests).toEqual([]);
    el('setting-alerts-enabled').checked = false;
    el('setting-alerts-idle').checked = false;
    el('setting-alerts-idle-seconds').value = '';
    refuse = 'Idle seconds must be a whole number';
    expect(await setting.save()).toBe(false);
    expect(requests).toEqual([{ method: 'PUT', url: '/api/alerts', body: { enabled: false, kinds: { idle: false }, idleSeconds: null } }]);
    expect(el('setting-alerts-error').textContent).toBe(refuse);
  });

  it('allows a refused host, removes an allowed one and sends a test, each at once', async () => {
    await open();
    requests = [];
    const press = async (selector: string) => {
      document.querySelector<HTMLElement>(selector)!.click();
      await flush();
    };
    await press('[data-host="new.example"]');
    await press('[data-host="ok.example"]');
    await press('#setting-alerts-test');
    expect(requests.map((r) => [r.url, r.body])).toEqual([
      ['/api/alerts/hosts', { host: 'new.example', allow: true }],
      ['/api/alerts/hosts', { host: 'ok.example', allow: false }],
      ['/api/alerts/test', {}],
    ]);
  });

  it('names the first thing that stops an alert', () => {
    expect(connectionProblem(view)).toBeNull();
    view.status.hourly.cappedUntil = '2026-01-01T12:00:00.000Z';
    expect(connectionProblem(view)).toMatch(/Held back: 60 alerts/);
    view.status.subscriptions = [];
    expect(connectionProblem(view)).toMatch(/nobody is subscribed/);
    view.status.tunnel = { state: 'not-set-up', detail: 'Missing: its key.' };
    expect(connectionProblem(view)).toBe('Tunnel not set up. Missing: its key.');
    view.status.listener = { state: 'error', port: 4391, error: 'Port 4391 is in use by another program' };
    expect(connectionProblem(view)).toMatch(/in use/);
    view.settings.enabled = false;
    expect(connectionProblem(view)).toBe('Off.');
    expect(resultText({ result: 'failed', attempts: [500, 'timeout'] })).toBe('Failed (500, timeout)');
  });
});

describe('the bell', () => {
  const session = (over: Partial<SessionInfo>) => ({ id: 's', alerts: false, alertsBlocked: null, ...over }) as SessionInfo;

  it('shows only for a session that can be opted in, lit while it is', () => {
    let current: SessionInfo | undefined;
    const bell = new SessionAlertsButton(el<HTMLButtonElement>('bell'), () => current);
    const shown = (s: SessionInfo | undefined) => {
      current = s;
      bell.update();
      return !el('bell').classList.contains('hidden');
    };
    expect(shown(undefined)).toBe(false);
    expect(shown(session({ alertsBlocked: 'started' }))).toBe(false);
    expect(shown(session({}))).toBe(true);
    expect(el('bell').getAttribute('aria-pressed')).toBe('false');
    expect(shown(session({ alerts: true }))).toBe(true);
    expect(el('bell').getAttribute('aria-pressed')).toBe('true');
  });

  it('opens a dialog with exactly what is sent, and switches it there', async () => {
    void showSessionAlerts('the/id');
    await flush();
    const modal = document.querySelector('.session-alerts-modal')!;
    expect([...modal.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(['session_id', 'session_name', 'request_id', 'wait_type', 'timestamp']);
    expect(modal.textContent).toContain('Alerts are off in Settings');
    const box = modal.querySelector<HTMLInputElement>('input')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(requests.at(-1)).toEqual({ method: 'PUT', url: '/api/sessions/the%2Fid/alerts', body: { on: true } });
    refuse = 'No';
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    await flush();
    expect(box.checked).toBe(true);
    expect(modal.querySelector('.setting-error')!.textContent).toBe('No');
    modal.querySelector<HTMLElement>('[data-cancel]')!.click();
    expect(document.querySelector('.session-alerts-modal')).toBeNull();
  });
});
