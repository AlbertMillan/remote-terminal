import { failureMessage, requestJson } from './api.js';
import { openDialog } from './dialog.js';
import { html } from './html-utils.js';
import type { SessionInfo } from './session-types.js';

/**
 * "Alert Carmille" in the open session's header: a bell, and the dialog that switches it and
 * shows exactly what an alert from this session holds (docs/alerts.md). The server builds that
 * payload with the code that sends it, and says which sessions can't be opted in.
 */

interface SessionAlertsView {
  on: boolean;
  blocked: string | null;
  /** The master switch in Settings → Alerts. */
  enabled: boolean;
  payload: Record<string, string>;
}

/** The parts that are this session's own; the rest of the example changes with every wait. */
const FIXED = ['session_id', 'session_name'];

export class SessionAlertsButton {
  constructor(
    private readonly button: HTMLButtonElement,
    private readonly current: () => SessionInfo | undefined
  ) {
    button.addEventListener('click', () => {
      const session = this.current();
      if (session) void showSessionAlerts(session.id);
    });
  }

  /** The session on screen, or its opt-in, changed. */
  update(): void {
    const session = this.current();
    // An older server sends neither field: no bell.
    const show = !!session && typeof session.alerts === 'boolean' && !session.alertsBlocked;
    this.button.classList.toggle('hidden', !show);
    const on = session?.alerts === true;
    this.button.classList.toggle('alerts-on', on);
    this.button.setAttribute('aria-pressed', String(on));
    this.button.title = on ? 'Alert Carmille: on' : 'Alert Carmille when this session waits';
  }
}

export async function showSessionAlerts(sessionId: string): Promise<void> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/alerts`;
  const loaded = await requestJson<SessionAlertsView>(url);
  const { modal, close, closed } = openDialog<void>(
    'session-alerts-modal',
    loaded.ok
      ? html`
      <div class="modal-content" role="dialog" aria-modal="true" aria-label="Alert Carmille">
        <h3>Alert Carmille</h3>
        <label class="session-alerts-switch"><input type="checkbox" ${loaded.data.on && html`checked`}> Alert Carmille when this session waits for me</label>
        ${!loaded.data.enabled && html`<p class="session-alerts-note">Alerts are off in Settings → Alerts: nothing is sent until you switch them on.</p>`}
        <p class="session-alerts-note">Each alert sends exactly this to Carmille's ChatGPT, and nothing else:</p>
        <dl class="session-alerts-payload">${Object.entries(loaded.data.payload).map(
          ([field, value]) => html`<dt>${field}</dt><dd>${value}${!FIXED.includes(field) && html` <span class="session-alerts-example">example</span>`}</dd>`
        )}</dl>
        <p class="session-alerts-note">The name is sent as it stands in the sidebar. Never the question, the command, the folder or any output.</p>
        <div class="setting-error" role="status" aria-live="polite"></div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-cancel>Close</button></div>
      </div>`
      : html`
      <div class="modal-content" role="dialog" aria-modal="true" aria-label="Alert Carmille">
        <h3>Alert Carmille</h3>
        <div class="setting-error" role="status">${failureMessage(loaded, 'Could not read this session’s alerts')}</div>
        <div class="modal-actions"><button type="button" class="btn-secondary" data-cancel>Close</button></div>
      </div>`,
    undefined
  );
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });
  const box = modal.querySelector<HTMLInputElement>('input[type="checkbox"]');
  box?.addEventListener('change', () => {
    void (async () => {
      box.disabled = true;
      const result = await requestJson<SessionAlertsView>(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ on: box.checked }),
      });
      // The row's bell follows from the server's `session.updated`.
      box.disabled = false;
      if (!result.ok) box.checked = !box.checked;
      const status = modal.querySelector('.setting-error');
      if (status) status.textContent = result.ok ? '' : failureMessage(result, 'Could not change it');
    })();
  });
  await closed;
}
