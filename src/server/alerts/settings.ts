import { getConfig, setAlertsConfig } from '../config.js';
import type { TestTarget } from './callback.js';
import { WAIT_TYPES, type WaitType } from './waits.js';
import { readFileSync } from 'fs';

/** Settings → Alerts, kept in config.json's `alerts` section. */

export interface AlertSettings {
  /** The master switch: off, nothing listens, watches or tunnels. */
  enabled: boolean;
  kinds: Record<WaitType, boolean>;
  /** How long a finished turn waits, untouched, before it counts. */
  idleSeconds: number;
  /** Exact callback hostnames alerts may be sent to. */
  allowedHosts: string[];
}

export const IDLE_SECONDS_RANGE = { min: 5, max: 600 };
export const ALERT_PORT = 4391;

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const validIdleSeconds = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= IDLE_SECONDS_RANGE.min && (value as number) <= IDLE_SECONDS_RANGE.max;

/** Defaults filled in, bad values dropped. Only `true` switches the alerts on. */
export function alertSettings(raw: unknown = getConfig().alerts): AlertSettings {
  const { enabled, kinds, idleSeconds, allowedHosts } = isObject(raw) ? raw : {};
  const on = isObject(kinds) ? kinds : {};
  return {
    enabled: enabled === true,
    kinds: Object.fromEntries(WAIT_TYPES.map((t) => [t, on[t] !== false])) as Record<WaitType, boolean>,
    idleSeconds: validIdleSeconds(idleSeconds) ? idleSeconds : 10,
    allowedHosts: Array.isArray(allowedHosts) ? allowedHosts.filter((h): h is string => typeof h === 'string') : [],
  };
}

export function saveAlertSettings(patch: Partial<AlertSettings>): void {
  setAlertsConfig({ ...patch });
}

/** What an instance may open, by whether it is the user's own server. */
export interface AlertInstance {
  /** Null: no listener. */
  port: number | null;
  tunnel: boolean;
  testTarget: TestTarget | null;
}

/**
 * An isolated boot (QA) or a test run never takes the live server's port or its tunnel, or the
 * live one's events end here. QA names another port, and a mock receiver on loopback:
 * `alerts: { port, testCallback: { hostname: "x.test", port, caFile } }`. The user's own
 * server ignores both.
 */
export function alertInstance(raw: unknown = getConfig().alerts, env: NodeJS.ProcessEnv = process.env): AlertInstance {
  if (!env.CLAUDE_REMOTE_CONFIG && !env.VITEST) return { port: ALERT_PORT, tunnel: true, testTarget: null };
  const { port, testCallback } = isObject(raw) ? raw : {};
  const own = Number.isInteger(port) && port !== ALERT_PORT ? (port as number) : null;
  return { port: own, tunnel: false, testTarget: own === null ? null : testTargetFrom(testCallback) };
}

function testTargetFrom(value: unknown): TestTarget | null {
  if (!isObject(value)) return null;
  const { hostname, port, caFile } = value;
  if (typeof hostname !== 'string' || !Number.isInteger(port) || typeof caFile !== 'string') return null;
  return { hostname, port: port as number, ca: readFileSync(caFile) };
}
