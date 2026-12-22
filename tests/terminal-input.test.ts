import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { terminalInputKind, type TerminalInputKind } from '../src/shared/terminal-input.js';

// The Android app's TerminalInputTest reads the same file.
const examples = JSON.parse(readFileSync('tests/fixtures/protocol/terminal-input.json', 'utf8')) as Record<TerminalInputKind, string[]>;

describe('terminalInputKind', () => {
  for (const kind of ['auto', 'mouse', 'typed'] as const) {
    it(`reads these as ${kind}`, () => {
      for (const data of examples[kind]) expect(terminalInputKind(data), JSON.stringify(data)).toBe(kind);
    });
  }
});
