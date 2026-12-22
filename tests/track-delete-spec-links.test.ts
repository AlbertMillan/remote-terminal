import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { testRepo } from './helpers/test-repo.js';

// `specFile`'s lookups, recorded: the only `realpathSync.native` calls on a linked folder.
const lookups = vi.hoisted(() => [] as string[]);
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const realpathSync = Object.assign((path: string) => actual.realpathSync(path), {
    native: (path: string) => {
      lookups.push(path);
      return actual.realpathSync.native(path);
    },
  });
  return { ...actual, realpathSync };
});

const dataDir = mkdtempSync(join(tmpdir(), 'cr-tdel-links-data-'));
const configPath = join(dataDir, 'config.json');
writeFileSync(configPath, JSON.stringify({ persistence: { dataDir } }));
process.env.CLAUDE_REMOTE_CONFIG = configPath;

const { loadConfig } = await import('../src/server/config.js');
const { initDatabase, closeDatabase } = await import('../src/server/db/schema.js');
const { planTrackDelete } = await import('../src/server/projects/track-delete.js');

loadConfig();
initDatabase();
const repo = mkdtempSync(join(tmpdir(), 'cr-tdel-links-repo-'));
const link = join(repo, 'linked');

afterAll(() => {
  unlinkSync(link); // before the recursive delete, which must not go through it
  closeDatabase();
  rmSync(repo, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Delete track, other references to its specs', () => {
  it('resolves each link once however many specs the track has, through a linked folder', async () => {
    testRepo(repo, {
      'PROJECT.md': `## Track: Alpha
- [ ] \`f-aaaaaa\` One → project/a.md
- [ ] \`f-bbbbbb\` Two → project/b.md
- [ ] \`f-cccccc\` Three → project/c.md

## Track: Beta
- [ ] \`f-dddddd\` Four → linked/a.md
- [ ] \`f-eeeeee\` Five → linked/a.md
`,
      'project/a.md': 'a\n',
      'project/b.md': 'b\n',
      'project/c.md': 'c\n',
    });
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'linked\nSESSION-LOG.md\n');
    symlinkSync(join(repo, 'project'), link, 'junction');
    writeFileSync(
      join(repo, 'SESSION-LOG.md'),
      `<!-- claude-remote-phases
[{ "group": "Gamma", "source": "linked/b.md", "items": [] }]
-->
`
    );
    lookups.length = 0;

    const plan = await planTrackDelete({ cwd: repo }, 'Alpha', []);

    expect(plan.specs.map((s) => [s.path, s.referencedBy])).toEqual([
      ['project/a.md', ['f-dddddd in "Beta"', 'f-eeeeee in "Beta"']],
      ['project/b.md', ['SESSION-LOG group "Gamma"']],
      ['project/c.md', []],
    ]);
    // `linked/a.md` and `linked/b.md`: one lookup each.
    expect(lookups.filter((p) => p === link)).toHaveLength(2);
  });
});
