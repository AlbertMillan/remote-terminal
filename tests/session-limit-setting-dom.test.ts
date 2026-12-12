// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionLimitSetting } from '../src/client/session-limit-setting.js';
import { SettingsModal, type SettingsModalHost } from '../src/client/settings-modal.js';

/**
 * Settings → Sessions → Maximum sessions: a value in the server's config, edited from a
 * modal whose other settings apply only on Save. What the field shows has to match what
 * the server holds, through refusals, an unreachable server, overlapping loads and a
 * modal closed while its save is still in flight.
 */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const view = (maxSessions: number, counted = 3, maxPerParent = 5) => ({
  maxSessions, range: { min: 1, max: 100 }, counted, maxPerParent, maxPerParentRange: { min: 0, max: 20 },
});

/** Let awaited fetches and their .json() settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

const input = () => document.getElementById('setting-max-sessions') as HTMLInputElement;
const status = () => document.getElementById('setting-session-limits-status')?.textContent ?? '';
const counted = () => document.getElementById('setting-max-sessions-counted')?.textContent ?? '';
const modal = () => document.getElementById('settings-modal') as HTMLElement;

beforeEach(() => {
  document.body.innerHTML = `
    <button id="settings-btn"></button>
    <div id="settings-modal" class="modal hidden">
      <div class="modal-content">
        <div id="notification-permission-status"></div>
        <input type="checkbox" id="setting-browser-notifications">
        <input type="checkbox" id="setting-visual-badges">
        <input type="checkbox" id="setting-notify-input">
        <input type="checkbox" id="setting-notify-completed">
        <input type="checkbox" id="setting-factory-overlay">
        <div id="setting-factory-overlay-placement">
          <input type="radio" name="factory-overlay-placement" value="below">
          <input type="radio" name="factory-overlay-placement" value="header">
        </div>
        <span id="setting-max-sessions-counted"></span>
        <input type="number" id="setting-max-sessions" disabled>
        <div id="setting-session-limits-status"></div>
        <button id="settings-cancel"></button>
        <button id="settings-save"></button>
      </div>
    </div>`;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SessionLimitSetting', () => {
  it('loads the limit and the count it is checked against', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(view(30, 7))));
    await new SessionLimitSetting().refresh();
    expect(input().value).toBe('30');
    expect(input().disabled).toBe(false);
    expect(counted()).toBe('Counted now: 7.');
  });

  it('keeps the modal open and shows the reason when the server refuses a save', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? json({ error: 'The session limit must be a whole number from 1 to 100' }, 400)
        : json(view(30))
    );
    vi.stubGlobal('fetch', fetchMock);
    const setting = new SessionLimitSetting();
    await setting.refresh();
    input().value = '500';
    expect(await setting.save()).toBe(false);
    expect(status()).toBe('The session limit must be a whole number from 1 to 100');
    // Still unsaved: Save again sends it again rather than treating 500 as the saved value.
    expect(await setting.save()).toBe(false);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(2);
  });

  it('says so when the server cannot be reached, for a load and for a save', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(view(30))));
    const setting = new SessionLimitSetting();
    await setting.refresh();

    input().value = '40';
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(await setting.save()).toBe(false);
    expect(status()).toBe('Could not reach the server to save the session limits.');

    await setting.refresh();
    expect(input().disabled).toBe(true);
    expect(input().value).toBe('');
    expect(status()).toBe('Could not read the session limits from the server.');
    // Never loaded: Save leaves the limit alone and lets the other settings through.
    expect(await setting.save()).toBe(true);
  });

  it('bounds every request with a timeout, and says a timed-out save may not have landed', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      if (init?.method === 'PUT') throw new DOMException('signal timed out', 'TimeoutError');
      return json(view(30));
    }));
    const setting = new SessionLimitSetting();
    await setting.refresh();
    input().value = '40';
    expect(await setting.save()).toBe(false);
    expect(status()).toBe('The server did not answer in time; the session limits may not have been saved.');
    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('does not let an older load overwrite a newer one', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const answers = [first, second];
    vi.stubGlobal('fetch', vi.fn(() => answers.shift()!.promise));
    const setting = new SessionLimitSetting();
    const older = setting.refresh();
    const newer = setting.refresh();
    second.resolve(json(view(25, 4)));
    await newer;
    first.resolve(json(view(10, 9)));
    await older;
    expect(input().value).toBe('25');
    expect(counted()).toBe('Counted now: 4.');
  });

  it('reloads only after a save still in flight has been answered', async () => {
    const put = deferred<Response>();
    let limit = 30;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return Promise.resolve(json(view(limit)));
      return put.promise.then((response) => {
        limit = 45;
        return response;
      });
    }));
    const setting = new SessionLimitSetting();
    await setting.refresh();
    input().value = '45';
    const saving = setting.save();
    // Reopened before the server answered: it must not show the limit from before the save.
    const reload = setting.refresh();
    await flush();
    expect(input().disabled).toBe(true);
    put.resolve(json(view(45)));
    expect(await saving).toBe(true);
    await reload;
    expect(input().value).toBe('45');
    expect(input().disabled).toBe(false);
  });
});

describe('SessionLimitSetting: started sessions per session', () => {
  const perParent = () => document.getElementById('setting-max-per-parent') as HTMLInputElement;

  beforeEach(() => {
    const field = document.createElement('input');
    field.type = 'number';
    field.id = 'setting-max-per-parent';
    field.disabled = true;
    document.querySelector('.modal-content')!.appendChild(field);
  });

  it('loads the limit and its range', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(view(30, 3, 4))));
    await new SessionLimitSetting().refresh();
    expect(perParent().value).toBe('4');
    expect(perParent().min).toBe('0');
    expect(perParent().max).toBe('20');
    expect(perParent().disabled).toBe(false);
  });

  it('sends only the limit that changed', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      json(init?.method === 'PUT' ? view(30, 3, 0) : view(30))
    );
    vi.stubGlobal('fetch', fetchMock);
    const setting = new SessionLimitSetting();
    await setting.refresh();
    perParent().value = '0';
    expect(await setting.save()).toBe(true);
    const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(JSON.parse(puts[0][1]!.body as string)).toEqual({ maxPerParent: 0 });
    // Saved: Save again sends nothing.
    expect(await setting.save()).toBe(true);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  describe('cross-account messaging', () => {
    const box = () => document.getElementById('setting-cross-account-messaging') as HTMLInputElement;
    beforeEach(() => {
      const field = document.createElement('input');
      field.type = 'checkbox';
      field.id = 'setting-cross-account-messaging';
      field.disabled = true;
      document.querySelector('.modal-content')!.appendChild(field);
    });

    it('loads the switch and sends it only when changed', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        json({ ...view(30), crossAccountMessaging: init?.method === 'PUT' })
      );
      vi.stubGlobal('fetch', fetchMock);
      const setting = new SessionLimitSetting();
      await setting.refresh();
      expect(box().disabled).toBe(false);
      expect(box().checked).toBe(false);
      expect(await setting.save()).toBe(true);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
      box().checked = true;
      expect(await setting.save()).toBe(true);
      const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0][1]!.body as string)).toEqual({ crossAccountMessaging: true });
    });

    it('stays disabled against a server that does not report it', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => json(view(30))));
      await new SessionLimitSetting().refresh();
      expect(box().disabled).toBe(true);
      expect(box().checked).toBe(false);
    });
  });

  it('leaves the field disabled against a server that does not report it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ maxSessions: 30, range: { min: 1, max: 100 }, counted: 2 })));
    const setting = new SessionLimitSetting();
    await setting.refresh();
    expect(input().disabled).toBe(false);
    expect(perParent().disabled).toBe(true);
    expect(perParent().value).toBe('');
  });
});

describe('SettingsModal', () => {
  function host(): SettingsModalHost & { setNotificationPreferences: ReturnType<typeof vi.fn>; factoryOverlay: { isEnabled: () => boolean; getPlacement: () => 'below'; setPreferences: ReturnType<typeof vi.fn> } } {
    return {
      notificationPreferences: () => ({ browserEnabled: true, visualEnabled: true, notifyOnInput: true, notifyOnCompleted: true }),
      setNotificationPreferences: vi.fn(),
      notificationPermission: () => 'granted',
      requestNotificationPermission: async () => 'granted',
      factoryOverlay: { isEnabled: () => true, getPlacement: () => 'below', setPreferences: vi.fn() },
      syncFactoryOverlay: vi.fn(),
      renderSessionList: vi.fn(),
      buildBehind: () => false,
    };
  }

  it('applies nothing local when closed while the limit is saving, and still records the save', async () => {
    const put = deferred<Response>();
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url !== '/api/server/settings') return Promise.resolve(json({}, 404));
      return init?.method === 'PUT' ? put.promise : Promise.resolve(json(view(30)));
    });
    vi.stubGlobal('fetch', fetchMock);
    const h = host();
    const settings = new SettingsModal(h);
    settings.bind();
    await settings.show();
    await flush();
    expect(modal().classList.contains('hidden')).toBe(false);

    input().value = '45';
    (document.getElementById('setting-browser-notifications') as HTMLInputElement).checked = false;
    document.getElementById('settings-save')!.click();
    expect((document.getElementById('settings-save') as HTMLButtonElement).disabled).toBe(true);
    document.getElementById('settings-cancel')!.click();
    expect(modal().classList.contains('hidden')).toBe(true);

    put.resolve(json(view(45)));
    await flush();
    await flush();
    expect(h.setNotificationPreferences).not.toHaveBeenCalled();
    expect(h.factoryOverlay.setPreferences).not.toHaveBeenCalled();
    expect((document.getElementById('settings-save') as HTMLButtonElement).disabled).toBe(false);
    // The server took 45: Save without touching the field sends nothing more.
    await settings.show();
    await flush();
    const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').length;
    expect(puts()).toBe(1);
    document.getElementById('settings-save')!.click();
    await flush();
    expect(puts()).toBe(1);
    expect(h.setNotificationPreferences).toHaveBeenCalledTimes(1);
    expect(modal().classList.contains('hidden')).toBe(true);
  });

  it('applies the local preferences and closes once the server accepts the limit', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
      if (url !== '/api/server/settings') return Promise.resolve(json({}, 404));
      return Promise.resolve(json(view(init?.method === 'PUT' ? 45 : 30)));
    }));
    const h = host();
    const settings = new SettingsModal(h);
    settings.bind();
    await settings.show();
    await flush();
    input().value = '45';
    document.getElementById('settings-save')!.click();
    await flush();
    await flush();
    expect(h.setNotificationPreferences).toHaveBeenCalledTimes(1);
    expect(h.factoryOverlay.setPreferences).toHaveBeenCalledWith(true, 'below');
    expect(modal().classList.contains('hidden')).toBe(true);
  });
});
