import { getConfig, setFactoryConfig } from '../config.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('factory-seats');

/**
 * Settings → Factory's **Seats** (project/factory-seats.md): how many factory
 * agents run at once, across every project. A unit holds a seat only while its
 * agent runs (`claude-run.ts` admits seat runs); verify, merge and queued time
 * hold none. It replaced `factory.limits.seats`, `seatsPerProject` and the
 * factory's use of `projectLog.maxConcurrent`, which still caps the runs on the
 * default lane (session log, migration).
 *
 * Config `factory.seats`: `{ total, backToBack }`. Read on every admission and
 * dispatch pass, so a change applies without a restart.
 */
export interface FactorySeatSettings {
  /** Agents running at once, every project together. */
  total: number;
  /**
   * Back-to-back: a unit whose step just finished and whose next step needs an
   * agent takes the next free seat ahead of units that have not started, so its
   * prompt cache stays warm. Only for its current step chain (one claim).
   */
  backToBack: boolean;
}

export const DEFAULT_SEAT_SETTINGS: FactorySeatSettings = { total: 3, backToBack: true };

export const SEATS_RANGE = { min: 1, max: 20 } as const;

/** Where the setting lives in config.json: the board's `limits[]` names it. */
export const SEATS_SETTING_PATH = 'factory.seats.total';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const isTotal = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= SEATS_RANGE.min && v <= SEATS_RANGE.max;

/**
 * The settings in force. A config not migrated yet (no `factory.seats.total`)
 * still reads the old `factory.limits.seats`, so the value the user set is
 * what runs even before migrateSeatSettings() rewrites the file.
 */
export function factorySeatSettings(raw: unknown = getConfig().factory): FactorySeatSettings {
  const f = isObject(raw) ? raw : {};
  const seats = isObject(f.seats) ? f.seats : {};
  const limits = isObject(f.limits) ? f.limits : {};
  const d = DEFAULT_SEAT_SETTINGS;
  return {
    total: isTotal(seats.total) ? seats.total : isTotal(limits.seats) ? limits.seats : d.total,
    backToBack: typeof seats.backToBack === 'boolean' ? seats.backToBack : d.backToBack,
  };
}

/** A checked patch of `factory.seats`, or why it is refused. Every key is checked before any is kept. */
export function checkSeatsPatch(body: unknown): { patch: Partial<FactorySeatSettings> } | { error: string } {
  if (!isObject(body)) return { error: 'seats must be an object' };
  const patch: Partial<FactorySeatSettings> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'total') {
      if (!isTotal(value)) return { error: `seats.total must be a whole number from ${SEATS_RANGE.min} to ${SEATS_RANGE.max}` };
      patch.total = value;
    } else if (key === 'backToBack') {
      if (typeof value !== 'boolean') return { error: 'seats.backToBack must be true or false' };
      patch.backToBack = value;
    } else {
      return { error: `Unknown seats setting ${key}` };
    }
  }
  if (Object.keys(patch).length === 0) return { error: 'Nothing to change: send seats.total or seats.backToBack' };
  return { patch };
}

/**
 * Move an old config to `factory.seats` once: Seats = the old `limits.seats`
 * (its default when it was never set), then drop `limits.seats` and
 * `limits.seatsPerProject` from the file. Every other key stays as written.
 * True when it rewrote the config. Never throws: a config it cannot write keeps
 * working through factorySeatSettings()'s fallback to the old key.
 */
export function migrateSeatSettings(): boolean {
  const f = getConfig().factory;
  const limits = isObject(f?.limits) ? f.limits : {};
  const hasOld = 'seats' in limits || 'seatsPerProject' in limits;
  const hasNew = isObject(f?.seats) && 'total' in f.seats;
  if (!hasOld) return false;
  try {
    if (!hasNew) setFactoryConfig('seats', { total: factorySeatSettings().total });
    // undefined values leave the file (JSON.stringify drops them).
    setFactoryConfig('limits', { seats: undefined, seatsPerProject: undefined });
    logger.info({ total: factorySeatSettings().total }, 'factory: moved the seat limits to Settings → Factory → Seats');
    return true;
  } catch (error) {
    logger.warn({ error: (error as Error).message }, 'factory: could not migrate the seat limits; the old value still applies');
    return false;
  }
}
