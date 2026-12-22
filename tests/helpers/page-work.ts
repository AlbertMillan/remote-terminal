import type { Mock } from 'vitest';

/**
 * `flush()` for DOM tests: waits for what the page is doing, instead of for a number of
 * timer ticks. What a click starts is a request, the reading of its answer and whatever
 * promises follow, so it waits for every request made to the stubbed `fetch` (a `vi.fn`)
 * and every body read, until a turn of the event loop brings no new one.
 */

/** Taken at import, so a test that fakes the timers afterwards still gets a real turn. */
const realSetImmediate = globalThis.setImmediate;
/** One turn of the event loop: every promise already able to continue has done so. */
const turn = () => new Promise<void>((r) => void realSetImmediate(r));

const reads: Promise<unknown>[] = [];
const PATCHED = Symbol.for('page-work.patched');

function trackBodyReads(): void {
  const proto = Response.prototype as unknown as Record<string | symbol, unknown>;
  if (Object.prototype.hasOwnProperty.call(proto, PATCHED)) return;
  proto[PATCHED] = true;
  for (const name of ['json', 'text', 'blob', 'arrayBuffer']) {
    const real = proto[name] as (this: Response) => Promise<unknown>;
    proto[name] = function (this: Response) {
      const reading = real.call(this);
      reads.push(reading);
      return reading;
    };
  }
}

export interface FlushOptions {
  /**
   * Requests the test is holding back and answers later: not waited for, since that
   * would never end. A request held but not named here times the test out.
   */
  held?: (url: string, init?: RequestInit) => boolean;
}

export async function flush({ held }: FlushOptions = {}): Promise<void> {
  const { mock } = fetch as unknown as Mock<typeof fetch>;
  if (!mock) throw new Error('flush() needs fetch stubbed with vi.fn');
  let seen = -1;
  for (;;) {
    await turn();
    const count = mock.calls.length + reads.length;
    if (count === seen) return;
    seen = count;
    const asked = mock.results.filter((_, i) => !held?.(String(mock.calls[i][0]), mock.calls[i][1]));
    await Promise.allSettled([...asked.map((r) => r.value), ...reads]);
  }
}

trackBodyReads();
