import { defineConfig } from 'vitest/config';
import { ALL_TESTS, INTEGRATION_TESTS, basePlugins, baseTest } from './vitest.shared';

// The fast set: everything except the integration suites (see vitest.shared.ts).
// Those run only through `npm run test:integration` (vitest.integration.config.ts).
export default defineConfig({
  plugins: basePlugins,
  test: {
    ...baseTest,
    include: ALL_TESTS,
    exclude: [...baseTest.exclude, ...INTEGRATION_TESTS],
    // The most processes one test file may start: past it the file fails, naming its count
    // (tests/helpers/process-count.ts). Measured 2026-12-12: 94 and 65 in the two heaviest
    // files, 16 in the next, none in most. Don't raise it for one file: make that file start
    // fewer, or move it to INTEGRATION_TESTS.
    provide: { processLimit: 100 },
  },
});
