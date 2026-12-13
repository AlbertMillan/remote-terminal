import { requestJson } from './api.js';
import type { FactoryManagerInfo } from '../shared/protocol.js';

/**
 * Settings → Factory → Manager (project/factory-manager.md): on/off, account, interventions per
 * item, mockups and shaping questions. On/off acts at once (it starts or parks a terminal); the
 * rest is saved with the modal's Save, like every other setting. Server: src/server/manager/routes.ts.
 */

interface ManagerSettingsView {
  enabled: boolean;
  account: string;
  interventionsPerItem: number;
  mockups: 'ask' | 'approve';
  questions: 'ask' | 'answer';
  paused: boolean;
}

/** GET /api/factory/manager and every write answer with this. */
export interface ManagerView {
  settings: ManagerSettingsView;
  session: { id: string; running: boolean; account: string } | null;
  info: (FactoryManagerInfo & { spendToday?: { costUsd: number | null; tokens: number; note?: string } | null }) | null;
  accounts: string[];
  interventionsRange: { min: number; max: number };
}

const REQUEST_TIMEOUT_MS = 15_000;

/** The one-line status beside the power button. */
export function managerStatusText(view: ManagerView): string {
  if (!view.session) return view.settings.enabled ? 'On, starting…' : 'No manager yet.';
  if (!view.settings.enabled) return 'Off: its terminal is parked.';
  if (!view.session.running) return 'On, but its terminal is not running (Play in the sidebar brings it back).';
  if (view.settings.paused) return `Paused, under the ${view.session.account} account.`;
  return `On, under the ${view.session.account} account.`;
}

export class ManagerSetting {
  private saved: ManagerView | null = null;
  private loadId = 0;
  private wired = false;

  private el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  private radios = (name: string) => [...document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)];

  private setStatus(text: string): void {
    const status = this.el('setting-manager-status');
    if (status) status.textContent = text;
  }

  private wire(): void {
    if (this.wired) return;
    this.wired = true;
    this.el<HTMLButtonElement>('setting-manager-power')?.addEventListener('click', () => void this.power());
  }

  private show(view: ManagerView): void {
    this.saved = view;
    this.setStatus(managerStatusText(view));
    const power = this.el<HTMLButtonElement>('setting-manager-power');
    if (power) {
      power.disabled = false;
      power.textContent = view.settings.enabled ? 'Turn off' : view.session ? 'Turn on' : 'Start the manager';
    }
    const box = this.el('setting-manager-accounts');
    if (box) {
      box.textContent = '';
      for (const name of view.accounts) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'manager-account';
        input.value = name;
        input.checked = name === view.settings.account;
        label.append(input, ` ${name}`);
        box.appendChild(label);
      }
    }
    const interventions = this.el<HTMLInputElement>('setting-manager-interventions');
    if (interventions) {
      interventions.min = String(view.interventionsRange.min);
      interventions.max = String(view.interventionsRange.max);
      interventions.value = String(view.settings.interventionsPerItem);
      interventions.disabled = false;
    }
    for (const r of this.radios('manager-mockups')) {
      r.checked = r.value === view.settings.mockups;
      r.disabled = false;
    }
    for (const r of this.radios('manager-questions')) {
      r.checked = r.value === view.settings.questions;
      r.disabled = false;
    }
  }

  /** Called when the Settings modal opens. */
  async refresh(): Promise<void> {
    this.wire();
    const id = ++this.loadId;
    this.saved = null;
    try {
      const res = await fetch('/api/factory/manager', { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const view = (await res.json()) as ManagerView;
      if (id === this.loadId) this.show(view);
    } catch {
      if (id === this.loadId) this.setStatus('Could not read the manager settings from the server.');
    }
  }

  /** On or off, at once: it starts or parks a terminal. */
  private async power(): Promise<void> {
    const saved = this.saved;
    if (!saved) return;
    const power = this.el<HTMLButtonElement>('setting-manager-power');
    if (power) power.disabled = true;
    this.setStatus(saved.settings.enabled ? 'Turning off…' : 'Starting…');
    const result = await requestJson<ManagerView>('/api/factory/manager/power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on: !saved.settings.enabled }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (result.ok && 'settings' in result.data) {
      this.show(result.data);
      return;
    }
    if (power) power.disabled = false;
    this.setStatus(result.data.error || (result.status === 0 ? 'Could not reach the server.' : `Refused (HTTP ${result.status}).`));
  }

  /** What changed, saved with the modal. False when refused: the modal stays open to say why. */
  async save(): Promise<boolean> {
    const saved = this.saved;
    if (!saved) return true;
    const changes: Record<string, unknown> = {};
    const account = this.radios('manager-account').find((r) => r.checked)?.value;
    if (account && account !== saved.settings.account) changes.account = account;
    const interventions = this.el<HTMLInputElement>('setting-manager-interventions');
    if (interventions) {
      const raw = interventions.value.trim();
      if (raw === '' || Number(raw) !== saved.settings.interventionsPerItem) changes.interventionsPerItem = raw === '' ? null : Number(raw);
    }
    const mockups = this.radios('manager-mockups').find((r) => r.checked)?.value;
    if (mockups && mockups !== saved.settings.mockups) changes.mockups = mockups;
    const questions = this.radios('manager-questions').find((r) => r.checked)?.value;
    if (questions && questions !== saved.settings.questions) changes.questions = questions;
    if (Object.keys(changes).length === 0) return true;
    const result = await requestJson<ManagerView>('/api/factory/manager', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (result.ok && 'settings' in result.data) {
      this.show(result.data);
      return true;
    }
    this.setStatus(result.data.error || (result.status === 0 ? 'Could not reach the server to save the manager settings.' : `Could not save the manager settings (HTTP ${result.status}).`));
    return false;
  }
}
