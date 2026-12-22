import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { declaredCommands } from '../src/server/qa/declared-commands.js';
import { defaultEngineDeps } from '../src/server/factory/deps.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cr-declared-'));
  mkdirSync(join(dir, 'project'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const plan = (verify: string) => writeFileSync(join(dir, 'PROJECT.md'), `---\nname: x\n${verify}---\n\n## Track: A\n`);
const qa = (commands: string) => writeFileSync(join(dir, 'project', 'QA.md'), `---\ndriver: commands\n${commands}---\n`);

describe('declaredCommands', () => {
  it("the factory's verify step runs what QA.md declares when PROJECT.md declares nothing", () => {
    plan('');
    qa('commands:\n  - npm run verify\n');
    expect(defaultEngineDeps().verifyCommands(dir)).toEqual(['npm run verify']);
  });

  it('joins both files, QA.md first, each command once', () => {
    plan('verify:\n  - npm test\n  - npm run lint\n');
    qa('commands:\n  - npm test\n  - npm run e2e\n');
    expect(declaredCommands(dir)).toEqual(['npm test', 'npm run e2e', 'npm run lint']);
  });

  it('is empty when neither file is there', () => {
    expect(declaredCommands(dir)).toEqual([]);
  });
});
