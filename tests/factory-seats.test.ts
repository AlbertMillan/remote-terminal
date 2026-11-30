import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/**
 * Seats (project/factory-seats.md): the seat pool in claude-run.ts that admits
 * factory agent runs, and the migration of an old config's seat limits.
 */

const dataDir = makeTmpDataDir('factory-seats');
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig, setFactoryConfig, getConfig } = await import('../src/server/config.js');
const { runSeated, seatState, refillSeats, onSeatFreed, onSeatsChanged, RunAbortedError } = await import('../src/server/agent/claude-run.js');
const { factorySeatSettings, migrateSeatSettings, DEFAULT_SEAT_SETTINGS } = await import('../src/server/factory/seats.js');

/** A task that resolves when told to, so admission can be asserted exactly. */
function gate() {
  let begun = false;
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  return {
    task: async () => {
      begun = true;
      await held;
      return 'done';
    },
    release,
    started: () => begun,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function writeConfig(body: unknown) {
  writeFileSync(configPath, JSON.stringify(body));
  loadConfig();
}

function setSeats(total: number) {
  setFactoryConfig('seats', { total });
  refillSeats();
}

describe('the seat pool', () => {
  beforeEach(() => writeConfig({ persistence: { dataDir } }));

  it('runs at most Seats agents at once, across folders, and admits the next when one ends', async () => {
    setSeats(2);
    const g = [gate(), gate(), gate()];
    const runs = g.map((x, i) => runSeated(x.task, { holder: `u${i}` }, `C:\\wt\\${i}`));
    await settle();
    expect(g.map((x) => x.started())).toEqual([true, true, false]);
    expect(seatState()).toEqual({ total: 2, used: 2, holders: ['u0', 'u1'], waiting: ['u2'] });
    g[0].release();
    await runs[0];
    await settle();
    expect(g[2].started()).toBe(true);
    expect(seatState().waiting).toEqual([]);
    g[1].release();
    g[2].release();
    await Promise.all(runs);
    expect(seatState()).toMatchObject({ used: 0, holders: [], waiting: [] });
  });

  it('serialises runs in one folder even with a seat free; another folder goes ahead of it', async () => {
    setSeats(3);
    const a = gate();
    const b = gate();
    const c = gate();
    const ra = runSeated(a.task, { holder: 'a' }, 'C:\\wt\\one');
    const rb = runSeated(b.task, { holder: 'b' }, 'c:/wt/one/');
    const rc = runSeated(c.task, { holder: 'c' }, 'C:\\wt\\two');
    await settle();
    expect([a.started(), b.started(), c.started()]).toEqual([true, false, true]);
    a.release();
    await ra;
    await settle();
    expect(b.started()).toBe(true);
    b.release();
    c.release();
    await Promise.all([rb, rc]);
  });

  it('drops a run aborted while it waits, at once, and never starts it', async () => {
    setSeats(1);
    const a = gate();
    const b = gate();
    const ac = new AbortController();
    const ra = runSeated(a.task, { holder: 'a' }, 'C:\\wt\\a');
    const rb = runSeated(b.task, { holder: 'b' }, 'C:\\wt\\b', ac.signal);
    await settle();
    expect(seatState().waiting).toEqual(['b']);
    ac.abort();
    await expect(rb).rejects.toBeInstanceOf(RunAbortedError);
    expect(seatState().waiting).toEqual([]);
    a.release();
    await ra;
    await settle();
    expect(b.started()).toBe(false);
  });

  it('admits every waiter a raised Seats makes room for, and says when a seat frees', async () => {
    setSeats(1);
    const g = [gate(), gate(), gate()];
    const runs = g.map((x, i) => runSeated(x.task, { holder: `u${i}` }, `C:\\wt\\${i}`));
    await settle();
    expect(g.filter((x) => x.started())).toHaveLength(1);
    setSeats(3);
    await settle();
    expect(g.every((x) => x.started())).toBe(true);
    let freed = 0;
    const off = onSeatFreed(() => freed++);
    g[0].release();
    await runs[0];
    await settle();
    expect(freed).toBe(1);
    off();
    g[1].release();
    g[2].release();
    await Promise.all(runs);
    expect(freed).toBe(1);
  });
});

describe('seat notifications', () => {
  beforeEach(() => writeConfig({ persistence: { dataDir } }));

  it('says when a run is queued, admitted, dropped and ended, so the board is pushed', async () => {
    setSeats(1);
    let changes = 0;
    const off = onSeatsChanged(() => changes++);
    const a = gate();
    const ra = runSeated(a.task, { holder: 'a' }, 'C:\\wt\\a');
    expect(changes).toBe(1); // admitted at once
    const ac = new AbortController();
    const rb = runSeated(gate().task, { holder: 'b' }, 'C:\\wt\\b', ac.signal);
    expect(changes).toBe(2); // queued
    ac.abort();
    await expect(rb).rejects.toBeInstanceOf(RunAbortedError);
    expect(changes).toBe(3); // dropped
    a.release();
    await ra;
    await settle();
    expect(changes).toBe(4); // ended
    off();
  });

  it('a listener that throws never fails the run or stops the others', async () => {
    setSeats(1);
    const offBad = onSeatFreed(() => {
      throw new Error('listener broke');
    });
    let heard = 0;
    const offGood = onSeatFreed(() => heard++);
    const offChanged = onSeatsChanged(() => {
      throw new Error('listener broke');
    });
    const a = gate();
    const b = gate();
    const ra = runSeated(a.task, { holder: 'a' }, 'C:\\wt\\a');
    const rb = runSeated(b.task, { holder: 'b' }, 'C:\\wt\\b');
    a.release();
    await expect(ra).resolves.toBe('done');
    await settle();
    // The next waiter was still admitted, and the other listener still heard it.
    expect(b.started()).toBe(true);
    expect(heard).toBe(1);
    b.release();
    await rb;
    offBad();
    offGood();
    offChanged();
  });
});

describe('migrating an old config', () => {
  it('reads the old limits.seats until migrated, then moves it to factory.seats keeping every other value', () => {
    writeConfig({
      persistence: { dataDir },
      projectLog: { maxConcurrent: 2 },
      factory: { review: { mode: 'me' }, limits: { seats: 5, seatsPerProject: 2, pauseWhenParked: 4, coldResumeAfterMinutes: 30 }, lanes: { split: 'never' }, runs: { summaryModel: 'haiku' } },
    });
    expect(factorySeatSettings()).toEqual({ total: 5, backToBack: DEFAULT_SEAT_SETTINGS.backToBack });
    expect(migrateSeatSettings()).toBe(true);
    const onDisk = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(onDisk).toEqual({
      persistence: { dataDir },
      projectLog: { maxConcurrent: 2 },
      factory: { review: { mode: 'me' }, limits: { pauseWhenParked: 4, coldResumeAfterMinutes: 30 }, lanes: { split: 'never' }, runs: { summaryModel: 'haiku' }, seats: { total: 5 } },
    });
    expect(getConfig().factory?.limits).toEqual({ pauseWhenParked: 4, coldResumeAfterMinutes: 30 });
    loadConfig();
    expect(factorySeatSettings().total).toBe(5);
    // Once: nothing left to move.
    expect(migrateSeatSettings()).toBe(false);
  });

  it('gives Seats its default when the old total was never set or is unusable', () => {
    writeConfig({ persistence: { dataDir }, factory: { limits: { seats: 0, seatsPerProject: 1 } } });
    expect(migrateSeatSettings()).toBe(true);
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).factory).toEqual({ limits: {}, seats: { total: DEFAULT_SEAT_SETTINGS.total } });
  });

  it('keeps a Seats already set and only drops the old keys', () => {
    writeConfig({ persistence: { dataDir }, factory: { limits: { seats: 9 }, seats: { total: 2, backToBack: false } } });
    expect(factorySeatSettings()).toEqual({ total: 2, backToBack: false });
    expect(migrateSeatSettings()).toBe(true);
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).factory).toEqual({ limits: {}, seats: { total: 2, backToBack: false } });
  });

  it('leaves a config with no old keys untouched', () => {
    writeConfig({ persistence: { dataDir } });
    expect(migrateSeatSettings()).toBe(false);
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual({ persistence: { dataDir } });
    expect(factorySeatSettings()).toEqual(DEFAULT_SEAT_SETTINGS);
  });
});
