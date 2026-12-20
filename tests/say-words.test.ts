import { writeFileSync } from 'fs';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { loadConfig } from '../src/server/config.js';
import { closeDatabase, getDatabase, initDatabase } from '../src/server/db/schema.js';
import { registerSayRoutes } from '../src/server/say/routes.js';
import type { SayRun } from '../src/server/say/suggest.js';
import { sayWords } from '../src/server/say/words.js';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/** What became of each vague word, and the limits on the underline that come from it. */

const dir = makeTmpDataDir('say-words');
const configPath = join(dir, 'config.json');
const previous = process.env.CLAUDE_REMOTE_CONFIG;
const configure = (sayItRight: object) => {
  writeFileSync(configPath, JSON.stringify({ persistence: { dataDir: dir }, sayItRight }));
  loadConfig();
};
process.env.CLAUDE_REMOTE_CONFIG = configPath;
configure({ underlineWords: true });
initDatabase();

afterAll(() => {
  closeDatabase();
  if (previous === undefined) delete process.env.CLAUDE_REMOTE_CONFIG;
  else process.env.CLAUDE_REMOTE_CONFIG = previous;
});

const SENTENCE = 'make the card slide in smooth';
let app: FastifyInstance;
const suggest = vi.fn(async (_run: SayRun) => JSON.stringify({ word: 'smooth', options: [{ term: 'Motion blur', means: 'x' }] }));

beforeEach(() => {
  configure({ underlineWords: true });
  suggest.mockClear();
  getDatabase().exec('DELETE FROM say_words; DELETE FROM say_underlines');
  app = Fastify();
  registerSayRoutes(app, {
    session: (id) => ({ cwd: dir, projectCwd: id === 'elsewhere' ? 'C:/other' : 'C:/project', account: 'personal', claudeSessionId: null }),
    exchange: async () => null,
    suggest,
    draw: async () => '',
    words: sayWords,
  });
});
afterEach(() => app.close());

const ask = (sessionId: string, underline?: string) =>
  app.inject({ method: 'POST', url: '/api/say/suggest', payload: { sessionId, sentence: SENTENCE, ...(underline ? { underline } : {}) } });
const tell = (sessionId: string, event: string, term?: string) =>
  app.inject({ method: 'POST', url: '/api/say/word', payload: { sessionId, word: 'Smooth', event, term } });

describe('the words', () => {
  it('underlines once per session', async () => {
    expect((await ask('a', 'smooth')).json().word).toBe('smooth');
    await tell('a', 'shown');
    expect((await ask('a', 'smooth')).json()).toMatchObject({ word: null, options: [] });
    expect(suggest).toHaveBeenCalledTimes(1);
    expect((await ask('b', 'smooth')).json().word).toBe('smooth');
    // Alt+W itself is never limited.
    expect((await ask('a')).json().word).toBe('smooth');
  });

  it('stays quiet for a word ignored twice, in that project', async () => {
    await tell('a', 'ignored');
    expect((await ask('b', 'smooth')).json().word).toBe('smooth');
    await tell('b', 'ignored');
    suggest.mockClear();
    expect((await ask('c', 'smooth')).json().word).toBeNull();
    expect(suggest).not.toHaveBeenCalled();
    expect((await ask('elsewhere', 'smooth')).json().word).toBe('smooth');
  });

  it('tells Haiku the term last chosen for a word, and counts own words without losing it', async () => {
    await tell('a', 'used', 'Spring');
    await tell('a', 'used', 'Ease-out');
    await tell('a', 'used'); // the person's own words
    await tell('elsewhere', 'used', 'Linear');
    await ask('b');
    expect(suggest.mock.calls[0][0].prompt).toContain('"smooth": Ease-out.');
    expect(suggest.mock.calls[0][0].prompt).not.toContain('Linear.');
    expect(getDatabase().prepare("SELECT used, ignored, last_term FROM say_words WHERE project_cwd = 'C:/project'").get()).toEqual({ used: 3, ignored: 0, last_term: 'Ease-out' });
    // Only a word of the sentence, whole.
    expect(sayWords.chosenBefore('C:/project', 'a smoother card')).toEqual([]);
  });

  it('underlines nothing Haiku did not mean, and nothing while the setting is off', async () => {
    expect((await ask('a', 'card')).json().word).toBeNull();
    configure({});
    suggest.mockClear();
    expect((await ask('a', 'smooth')).statusCode).toBe(403);
    expect(suggest).not.toHaveBeenCalled();
  });

  it('refuses an unknown event or no word', async () => {
    expect((await tell('a', 'other')).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/say/word', payload: { sessionId: 'a', event: 'used' } })).statusCode).toBe(400);
  });
});
