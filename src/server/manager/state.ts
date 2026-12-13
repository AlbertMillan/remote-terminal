import type { FactoryManagerInfo } from '../../shared/protocol.js';

/**
 * The manager as the factory feed carries it (`FactorySummary.manager`). A leaf: board.ts
 * reads it, app.ts installs the provider that knows the session manager, so the factory's
 * data layer never imports the sessions. Null (no provider) in tests and tools.
 */

let provider: (() => FactoryManagerInfo | null) | null = null;

export function setManagerInfoProvider(fn: (() => FactoryManagerInfo | null) | null): void {
  provider = fn;
}

export function managerInfo(): FactoryManagerInfo | null {
  try {
    return provider ? provider() : null;
  } catch {
    return null;
  }
}
