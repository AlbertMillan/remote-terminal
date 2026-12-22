// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { flush } from './helpers/page-work.js';

/** The DOM tests' `flush()`: it waits for the work itself, however long that takes. */

/** Later than any fixed number of zero-length timers would wait. */
const late = () => new Promise((r) => setTimeout(r, 30));

/** A body that arrives after the response does. */
const slowBody = (text: string) =>
  new Response(
    new ReadableStream({
      async start(controller) {
        await late();
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    })
  );

afterEach(() => vi.unstubAllGlobals());

describe('flush', () => {
  it('waits for a slow answer, its body and the request that follows from it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        await late();
        return slowBody(JSON.stringify({ url }));
      })
    );
    const got: string[] = [];
    const load = async (url: string) => got.push(((await (await fetch(url)).json()) as { url: string }).url);
    void load('/first').then(() => load('/second'));
    await flush();
    expect(got).toEqual(['/first', '/second']);
  });

  it('is done when a request fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { await late(); throw new TypeError('Failed to fetch'); }));
    let failed = false;
    void fetch('/x').catch(() => (failed = true));
    await flush();
    expect(failed).toBe(true);
  });

  it('leaves a held request unanswered and waits for the rest', async () => {
    let answer!: (r: Response) => void;
    const put = new Promise<Response>((r) => (answer = r));
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => (init?.method === 'PUT' ? put : late().then(() => new Response('{}'))))
    );
    const done: string[] = [];
    void fetch('/x', { method: 'PUT' }).then(() => done.push('put'));
    void fetch('/x').then(() => done.push('get'));
    await flush({ held: (_url, init) => init?.method === 'PUT' });
    expect(done).toEqual(['get']);
    answer(new Response('{}'));
    await flush();
    expect(done).toEqual(['get', 'put']);
  });
});
