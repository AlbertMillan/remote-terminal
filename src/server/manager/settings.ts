import { getConfig, setFactoryConfig } from '../config.js';
import { accountNames, defaultAccount } from '../accounts.js';

/**
 * Settings → Factory → Manager (project/factory-manager.md), stored in `config.json` under
 * `factory.manager` through setFactoryConfig(). Always the user's: no agent route writes
 * them, and the manager's instructions forbid the board's HTTP route (docs/factory-manager.md,
 * "Known limit").
 */

export type ManagerMockups = 'ask' | 'approve';
export type ManagerQuestions = 'ask' | 'answer';

export interface ManagerSettings {
  /** On: the manager session runs and is revived at every boot. Off: parked (`idle`). */
  enabled: boolean;
  /** The Claude account its session runs under (accounts.ts); `personal` by default. */
  account: string;
  /** Actions it may take on one item before it must escalate (feature 5). */
  interventionsPerItem: number;
  /** A waiting mockup: ask the user with its opinion, or approve it itself. */
  mockups: ManagerMockups;
  /** A shaping question: ask the user with its suggestion, or answer it itself. */
  questions: ManagerQuestions;
  /** Paused: events keep queueing, its factory actions are refused, no wake-up is typed. */
  paused: boolean;
}

export const INTERVENTIONS_RANGE = { min: 1, max: 10 } as const;
export const DEFAULT_INTERVENTIONS = 2;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The account it runs under when none is set: `personal` when configured, else the default one. */
export function defaultManagerAccount(): string {
  return accountNames().includes('personal') ? 'personal' : defaultAccount();
}

const isInterventions = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= INTERVENTIONS_RANGE.min && v <= INTERVENTIONS_RANGE.max;

/** The settings in force, defaults filled and bad values dropped. */
export function managerSettings(raw: unknown = getConfig().factory?.manager): ManagerSettings {
  const r = isObject(raw) ? raw : {};
  const account = typeof r.account === 'string' && accountNames().includes(r.account) ? r.account : defaultManagerAccount();
  return {
    enabled: r.enabled === true,
    account,
    interventionsPerItem: isInterventions(r.interventionsPerItem) ? r.interventionsPerItem : DEFAULT_INTERVENTIONS,
    mockups: r.mockups === 'approve' ? 'approve' : 'ask',
    questions: r.questions === 'answer' ? 'answer' : 'ask',
    paused: r.paused === true,
  };
}

export type ManagerSettingsPatch = Partial<Pick<ManagerSettings, 'account' | 'interventionsPerItem' | 'mockups' | 'questions'>>;

/** A checked patch of the user-editable keys (not on/off or pause: they have routes of their own). */
export function checkManagerPatch(body: unknown): { patch: ManagerSettingsPatch } | { error: string } {
  if (!isObject(body)) return { error: 'Send a JSON object' };
  const patch: ManagerSettingsPatch = {};
  for (const key of Object.keys(body)) {
    if (!['account', 'interventionsPerItem', 'mockups', 'questions'].includes(key)) return { error: `Unknown manager setting ${key}` };
  }
  if (body.account !== undefined) {
    if (typeof body.account !== 'string' || !accountNames().includes(body.account)) {
      return { error: `account must be one of ${accountNames().join(', ')}` };
    }
    patch.account = body.account;
  }
  if (body.interventionsPerItem !== undefined) {
    if (!isInterventions(body.interventionsPerItem)) {
      return { error: `interventionsPerItem must be a whole number from ${INTERVENTIONS_RANGE.min} to ${INTERVENTIONS_RANGE.max}` };
    }
    patch.interventionsPerItem = body.interventionsPerItem;
  }
  if (body.mockups !== undefined) {
    if (body.mockups !== 'ask' && body.mockups !== 'approve') return { error: 'mockups must be ask or approve' };
    patch.mockups = body.mockups;
  }
  if (body.questions !== undefined) {
    if (body.questions !== 'ask' && body.questions !== 'answer') return { error: 'questions must be ask or answer' };
    patch.questions = body.questions;
  }
  if (Object.keys(patch).length === 0) return { error: 'Nothing to change: send account, interventionsPerItem, mockups or questions' };
  return { patch };
}

export function saveManagerSettings(patch: Partial<ManagerSettings>): void {
  setFactoryConfig('manager', patch as Record<string, unknown>);
}
