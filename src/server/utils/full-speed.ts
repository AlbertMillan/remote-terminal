import { join } from 'path';
import { pathToFileURL } from 'url';
import { createLogger } from './logger.js';
import { serverCheckoutRoot } from './skill-install.js';

const logger = createLogger('full-speed');

/** Booting matters more than speed: past this the server goes on while it settles. */
const WAIT_MS = 3000;

/**
 * Take this server, and every process started under it from now on, out of Windows'
 * efficiency mode. The server has no window, so without this every session, factory step,
 * build and test under it, in any project, runs on the slow cores (measured 16x slower).
 * Awaited before anything is spawned: a process started earlier stays slow, and so does all
 * it starts. Never throws. → docs/verify-speed.md
 */
export async function leaveEfficiencyMode(root = serverCheckoutRoot()): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const { cover, MARK } = (await import(pathToFileURL(join(root, 'scripts', 'full-speed.mjs')).href)) as {
      cover: () => Promise<string | null>;
      MARK: string;
    };
    // Left by a test run this server was started under, which ends before the server does.
    delete process.env[MARK];
    const error = await Promise.race([
      cover(),
      new Promise<string>((resolve) => (timer = setTimeout(() => resolve('no answer yet'), WAIT_MS))),
    ]);
    if (error) throw new Error(error);
    logger.info('Sessions, builds and tests run at full speed');
    return true;
  } catch (error) {
    logger.warn({ error: (error as Error).message }, "What this server starts stays in Windows' efficiency mode: slow");
    return false;
  } finally {
    clearTimeout(timer);
  }
}
