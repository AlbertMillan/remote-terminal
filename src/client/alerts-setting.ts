import { failureMessage, jsonPost, requestJson, type ApiResult } from './api.js';
import { html, setHtml, type SafeHtml } from './html-utils.js';

/**
 * Settings → Alerts (docs/alerts.md): the master switch, the kinds and the idle seconds are
 * saved with the modal's Save; Allow, Remove and the test alert act at once. The connection and
 * the last alerts are as of opening the tab or the last action. Server: src/server/alerts/routes.ts.
 */

type Kind = 'question' | 'permission' | 'idle';

export interface AlertsView {
  settings: { enabled: boolean; kinds: Record<Kind, boolean>; idleSeconds: number; allowedHosts: string[] };
  idleSecondsRange: { min: number; max: number };
  available: boolean;
  status: {
    listener: { state: 'off' | 'listening' | 'error'; port: number | null; error: string | null };
    tunnel: { state: 'off' | 'not-set-up' | 'starting' | 'ready' | 'restarting'; detail: string | null } | null;
    subscriptions: { host: string; expiresAt: string }[];
    refusedHosts: string[];
    recent: {
      at: string;
      sessionId: string;
      sessionName: string;
      type: Kind;
      requestId: string;
      result: 'sending' | 'accepted' | 'failed' | 'stopped' | 'no-subscriber' | 'capped';
      attempts: (number | string)[];
    }[];
    hourly: { sent: number; max: number; cappedUntil: string | null };
  };
}

const KINDS: Kind[] = ['question', 'permission', 'idle'];
const TYPE_LABEL: Record<Kind, string> = { question: 'Question', permission: 'Permission', idle: 'Finished' };
const REQUEST_TIMEOUT_MS = 15_000;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** One alert's outcome in words, with what each attempt got when it didn't simply arrive. */
export function resultText({ result, attempts }: Pick<AlertsView['status']['recent'][number], 'result' | 'attempts'>): string {
  const tried = attempts.length > 0 ? ` (${attempts.join(', ')})` : '';
  switch (result) {
    case 'sending':
      return 'Sending…';
    case 'accepted':
      return attempts.length > 1 ? `Delivered${tried}` : 'Delivered';
    case 'failed':
      return `Failed${tried}`;
    case 'stopped':
      return `Not sent: no longer waiting${tried}`;
    case 'no-subscriber':
      return 'Not sent: nobody subscribed';
    case 'capped':
      return 'Not sent: hourly limit';
  }
}

/** What stands between a wait and Carmille, first thing first; null when nothing does. */
export function connectionProblem({ settings, available, status }: AlertsView): string | null {
  if (!settings.enabled) return 'Off.';
  if (!available) return 'This server is an isolated one without an alert port: it sends nothing.';
  if (status.listener.state !== 'listening') return status.listener.error ?? 'Not listening.';
  if (status.tunnel && status.tunnel.state !== 'ready') {
    const what = { off: 'Tunnel off', 'not-set-up': 'Tunnel not set up', starting: 'Tunnel connecting', restarting: 'Tunnel down, starting again' }[status.tunnel.state];
    return status.tunnel.detail ? `${what}. ${status.tunnel.detail}` : `${what}.`;
  }
  if (status.subscriptions.length === 0) return 'Connected, but nobody is subscribed: ask Carmille to subscribe in ChatGPT.';
  if (status.hourly.cappedUntil) return `Held back: ${status.hourly.max} alerts in an hour. Goes on at ${time(status.hourly.cappedUntil)}.`;
  return null;
}

export class AlertsSetting {
  private saved: AlertsView | null = null;
  private loadId = 0;
  private wired = false;

  private el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  private enabled = () => this.el<HTMLInputElement>('setting-alerts-enabled');
  private idle = () => this.el<HTMLInputElement>('setting-alerts-idle-seconds');
  private kind = (kind: Kind) => this.el<HTMLInputElement>(`setting-alerts-${kind}`);

  private setError(text: string): void {
    const status = this.el('setting-alerts-error');
    if (status) status.textContent = text;
  }

  private wire(): void {
    if (this.wired) return;
    this.wired = true;
    this.el('setting-alerts-test')?.addEventListener('click', () => void this.act('/api/alerts/test', {}, 'Could not send a test alert'));
    this.el('setting-alerts-connection')?.addEventListener('click', (e) => {
      const button = (e.target as HTMLElement).closest<HTMLElement>('[data-host]');
      if (!button) return;
      void this.act('/api/alerts/hosts', { host: button.dataset.host, allow: button.dataset.allow === 'true' }, 'Could not change the host');
    });
  }

  /** Called when the Settings modal opens. */
  async refresh(): Promise<void> {
    this.wire();
    const id = ++this.loadId;
    this.saved = null;
    this.setError('');
    for (const input of [this.enabled(), this.idle(), ...KINDS.map(this.kind)]) if (input) input.disabled = true;
    const result = await requestJson<AlertsView>('/api/alerts', { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (id !== this.loadId) return;
    if (!result.ok || !('settings' in result.data)) {
      this.setError(failureMessage(result, 'Could not read the alert settings'));
      return;
    }
    this.showFields(result.data);
    this.showStatus(result.data);
  }

  private showFields(view: AlertsView): void {
    this.saved = view;
    const set = (input: HTMLInputElement | null, apply: (i: HTMLInputElement) => void) => {
      if (!input) return;
      apply(input);
      input.disabled = false;
    };
    set(this.enabled(), (i) => (i.checked = view.settings.enabled));
    for (const kind of KINDS) set(this.kind(kind), (i) => (i.checked = view.settings.kinds[kind]));
    set(this.idle(), (i) => {
      i.min = String(view.idleSecondsRange.min);
      i.max = String(view.idleSecondsRange.max);
      i.value = String(view.settings.idleSeconds);
    });
  }

  private showStatus(view: AlertsView): void {
    const { settings, status } = view;
    const problem = connectionProblem(view);
    const rows: SafeHtml[] = [
      html`<p class="alerts-state${problem ? '' : ' ok'}">${problem ?? 'Ready: Carmille is told when an opted-in session waits.'}</p>`,
      ...status.refusedHosts.map(
        (host) => html`<p class="alerts-host">ChatGPT asked for alerts at <code>${host}</code>, which is not allowed yet. <button type="button" class="btn-secondary" data-host="${host}" data-allow="true">Allow</button></p>`
      ),
      ...status.subscriptions.map((s) => html`<p class="alerts-host">Subscribed at <code>${s.host}</code>, until ${time(s.expiresAt)} unless renewed.</p>`),
      ...settings.allowedHosts.map(
        (host) => html`<p class="alerts-host">Allowed: <code>${host}</code> <button type="button" class="btn-secondary" data-host="${host}" data-allow="false">Remove</button></p>`
      ),
    ];
    const connection = this.el('setting-alerts-connection');
    if (connection) setHtml(connection, html`${rows}`);
    const test = this.el<HTMLButtonElement>('setting-alerts-test');
    if (test) test.disabled = status.listener.state !== 'listening';
    const recent = this.el('setting-alerts-recent');
    if (recent) {
      setHtml(
        recent,
        status.recent.length === 0
          ? html`<p class="alerts-host">None since the server started.</p>`
          : html`<table><thead><tr><th>Time</th><th>Session</th><th>Type</th><th>Request</th><th>Result</th></tr></thead><tbody>${status.recent.map(
              (a) => html`<tr><td>${time(a.at)}</td><td>${a.sessionName}</td><td>${TYPE_LABEL[a.type]}</td><td title="${a.requestId}">${a.requestId.slice(0, 8)}</td><td>${resultText(a)}</td></tr>`
            )}</tbody></table>`
      );
    }
  }

  /** Allow, Remove or the test: at once, leaving the fields the user may be editing. */
  private async act(url: string, body: Record<string, unknown>, failure: string): Promise<void> {
    this.setError('');
    const result = await requestJson<AlertsView>(url, { ...jsonPost(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS * 4) });
    if (this.refused(result, failure)) return;
    this.showStatus(result.data);
  }

  private refused(result: ApiResult<object>, failure: string): boolean {
    if (result.ok && 'settings' in result.data) return false;
    this.setError(failureMessage(result, failure));
    return true;
  }

  /** What changed, saved with the modal. False when refused: the modal stays open to say why. */
  async save(): Promise<boolean> {
    const { saved } = this;
    if (!saved) return true;
    const changes: Record<string, unknown> = {};
    const enabled = this.enabled()?.checked;
    if (enabled !== undefined && enabled !== saved.settings.enabled) changes.enabled = enabled;
    const kinds = Object.fromEntries(
      KINDS.flatMap((k) => {
        const on = this.kind(k)?.checked;
        return on !== undefined && on !== saved.settings.kinds[k] ? [[k, on]] : [];
      })
    );
    if (Object.keys(kinds).length > 0) changes.kinds = kinds;
    const raw = this.idle()?.value.trim();
    // An emptied field is a change the server refuses, not one to skip.
    if (raw !== undefined && (raw === '' || Number(raw) !== saved.settings.idleSeconds)) changes.idleSeconds = raw === '' ? null : Number(raw);
    if (Object.keys(changes).length === 0) return true;
    this.setError('');
    const result = await requestJson<AlertsView>('/api/alerts', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (this.refused(result, 'Could not save the alert settings')) return false;
    this.showFields(result.data);
    this.showStatus(result.data);
    return true;
  }
}
