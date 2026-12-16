import { vi } from 'vitest';
import { BugContext } from '../../src/client/bug-context.js';
import { BugReporter } from '../../src/client/bug-report.js';
import type { fakeServer } from './fake-capture.js';

/**
 * Waits for what the bug reporter is doing, instead of for a number of event-loop turns: a
 * click or a key starts one of these methods without handing back its promise, so they are
 * spied on. An async method added to the reporter that nothing here awaits goes in the list.
 */
const REPORTER = ['trigger', 'another', 'record', 'finishRecording', 'attachFiles', 'file', 'copyShot'] as const;

type Method = (this: unknown, ...args: unknown[]) => Promise<unknown>;

export function trackBugReportWork(server?: ReturnType<typeof fakeServer>) {
  const working = new Set<Promise<unknown>>();
  /** Filings the server holds back: waiting for one before `release()` would never end. */
  const held = new Set<Promise<unknown>>();
  const spies: { mockRestore(): void }[] = [];

  const track = (proto: object, name: string) => {
    const methods = proto as Record<string, Method>;
    const real = methods[name];
    spies.push(
      vi.spyOn(methods, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        const running = real.apply(this, args);
        const set = name === 'file' && server?.hold ? held : working;
        set.add(running);
        const over = () => void (working.delete(running), held.delete(running));
        running.then(over, over);
        return running;
      })
    );
  };
  for (const name of REPORTER) track(BugReporter.prototype, name);
  track(BugContext.prototype, 'readBuild');

  /** Resolves once nothing the reporter started is still running, held filings aside. */
  const settle = async (): Promise<void> => {
    while (working.size > 0) await Promise.allSettled([...working]);
  };
  return {
    settle,
    /** Lets the held report be answered, and waits for what follows from the answer. */
    async release(): Promise<void> {
      if (!server) throw new Error('no server to release');
      // The hold begins only once the images are uploaded.
      await vi.waitFor(() => expect(server.fetch).toHaveBeenCalledWith('/api/factory/report', expect.anything()));
      server.release();
      for (const filing of held) working.add(filing);
      held.clear();
      await settle();
    },
    restore(): void {
      for (const spy of spies.splice(0)) spy.mockRestore();
    },
  };
}
