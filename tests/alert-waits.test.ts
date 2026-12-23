import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WaitDetector, meaningOf, stillWaiting, type Conditions } from '../src/server/alerts/waits.js';
import type { ClaudeReading } from '../src/server/sessions/claude-registry.js';

/** One alert per wait, and only for a wait that began while watching (project/carmille-alerts.md). */

const START = 1_800_000_000_000;
let now: number;
let typedAt: number | null;
let kinds: Conditions['kinds'];
let unknown: ReturnType<typeof vi.fn>;
let detector: WaitDetector;
let reading: ClaudeReading | null;

/** Claude's status changes now. */
const becomes = (status: string, waitingFor: string | null = null, pid = 100) => {
  reading = { pid, status, waitingFor, since: now };
};
const look = (id = 's') => detector.observe(id, reading, { now, lastKeystroke: typedAt, idleMs: 10_000, kinds });
/** Every 2 s for `seconds`, as the server does. */
const pass = (seconds: number) => {
  const waits = [];
  for (let t = 0; t < seconds; t += 2) {
    now += 2000;
    const wait = look();
    if (wait) waits.push(wait);
  }
  return waits;
};

beforeEach(() => {
  now = START;
  typedAt = null;
  kinds = { question: true, permission: true, idle: true };
  unknown = vi.fn();
  detector = new WaitDetector(unknown);
  becomes('idle');
  pass(4);
});

describe('WaitDetector', () => {
  it.each([
    ['question', 'input needed'],
    ['permission', 'permission prompt'],
  ])('alerts once for a %s, at once, dated when it began', (type, waitingFor) => {
    becomes('busy');
    pass(4);
    becomes('waiting', waitingFor);
    const began = now;
    const waits = pass(120);
    expect(waits).toEqual([{ sessionId: 's', type, since: began, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  });

  it('gives each wait its own request id', () => {
    becomes('waiting', 'input needed');
    const [first] = pass(4);
    becomes('busy');
    pass(4);
    becomes('waiting', 'input needed');
    const [second] = pass(4);
    expect(second.requestId).not.toBe(first.requestId);
  });

  it('alerts a finished turn once, 10 s after it ended', () => {
    becomes('busy');
    pass(4);
    becomes('idle');
    const ended = now;
    expect(pass(8)).toEqual([]);
    expect(pass(2)).toMatchObject([{ type: 'idle', since: ended }]);
    expect(pass(600)).toEqual([]);
  });

  it('alerts for a turn too short to be seen working', () => {
    now += 1500;
    becomes('idle');
    const ended = now;
    expect(pass(8)).toEqual([]);
    expect(pass(4)).toMatchObject([{ type: 'idle', since: ended }]);
    // One that left a command running, and ended for good later.
    now += 1500;
    becomes('shell');
    expect(pass(20)).toEqual([]);
    now += 1500;
    becomes('idle');
    expect(pass(20)).toHaveLength(1);
  });

  it('does not take leaving a menu it does not know for a finished turn', () => {
    becomes('waiting', 'a menu');
    pass(4);
    becomes('idle');
    expect(pass(60)).toEqual([]);
  });

  it('counts the 10 s from the last keystroke', () => {
    becomes('busy');
    pass(4);
    becomes('idle');
    pass(8);
    typedAt = now;
    expect(pass(8)).toEqual([]);
    expect(pass(2)).toHaveLength(1);
  });

  it('says nothing of a Claude that has just started, nor of one started after a turn was killed', () => {
    expect(pass(60)).toEqual([]);
    becomes('busy');
    pass(4);
    becomes('idle', null, 200);
    expect(pass(60)).toEqual([]);
  });

  it('takes a turn that ended in a dialog as finished', () => {
    becomes('waiting', 'permission prompt');
    pass(4);
    becomes('idle');
    expect(pass(20)).toMatchObject([{ type: 'idle' }]);
  });

  it.each([
    ['waiting', 'input needed'],
    ['waiting', 'permission prompt'],
    ['idle', null],
  ])('counts what already waits when it starts watching as seen (%s, %s)', (status, waitingFor) => {
    becomes(status, waitingFor);
    now += 5000;
    detector = new WaitDetector();
    expect(pass(60)).toEqual([]);
    // Opted in again: the same.
    detector.watch('s', now);
    expect(pass(60)).toEqual([]);
  });

  it('is not idle while a command it left in the background runs, and is once that ended', () => {
    becomes('busy');
    pass(4);
    becomes('shell');
    expect(pass(60)).toEqual([]);
    expect(unknown).not.toHaveBeenCalled();
    becomes('busy');
    pass(2);
    becomes('idle');
    expect(pass(20)).toHaveLength(1);
  });

  it('does not alert on a status it does not know, and reports each once', () => {
    becomes('pondering');
    expect(pass(20)).toEqual([]);
    becomes('waiting', 'a new dialog');
    expect(pass(20)).toEqual([]);
    becomes('waiting', 'constructor');
    expect(pass(4)).toEqual([]);
    expect(unknown.mock.calls.map(([v]) => [v.status, v.waitingFor])).toEqual([
      ['pondering', null],
      ['waiting', 'a new dialog'],
      ['waiting', 'constructor'],
    ]);
  });

  it('does not repeat a wait after a read that failed', () => {
    becomes('waiting', 'input needed');
    const same = reading;
    expect(pass(4)).toHaveLength(1);
    reading = null;
    pass(4);
    reading = same;
    expect(pass(10)).toEqual([]);
  });

  it('says nothing of a kind that is off, nor when it is switched on during the wait', () => {
    kinds.question = false;
    becomes('waiting', 'input needed');
    expect(pass(10)).toEqual([]);
    kinds.question = true;
    expect(pass(10)).toEqual([]);
  });

  it('starts over for a session that went away and came back', () => {
    becomes('waiting', 'input needed');
    detector.keepOnly([]);
    expect(pass(10)).toEqual([]);
  });
});

it('stillWaiting is about that very wait', () => {
  const wait = { sessionId: 's', type: 'question' as const, since: 5, requestId: 'r' };
  const r: ClaudeReading = { pid: 1, status: 'waiting', waitingFor: 'input needed', since: 5 };
  expect(stillWaiting(wait, r)).toBe(true);
  expect(stillWaiting(wait, { ...r, since: 6 })).toBe(false);
  expect(stillWaiting(wait, { ...r, waitingFor: 'permission prompt' })).toBe(false);
  expect(stillWaiting(wait, { ...r, status: 'busy' })).toBe(false);
  expect(stillWaiting(wait, null)).toBe(false);
  expect(meaningOf({ ...r, waitingFor: null })).toBe('unknown');
});
