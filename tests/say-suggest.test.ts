import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { AccountRefusedError } from '../src/server/accounts.js';
import { RunAbortedError, toolArgs } from '../src/server/agent/claude-run.js';
import { lastExchange, readLastExchange } from '../src/server/say/last-exchange.js';
import { registerSayRoutes, type SayRouteDeps } from '../src/server/say/routes.js';
import { BadAnswerError, parseSuggestion, suggestPrompt, type SayRun } from '../src/server/say/suggest.js';
import { KNOWN_TERMS, termSlug } from '../src/shared/say-it-right.js';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/** Say It Right's server half: what Haiku is given, and what its answer must pass to be shown. */

// As Haiku wrote them while the panel was designed.
const CARD = JSON.stringify({
  word: 'smooth',
  options: [
    { term: 'Ease-out', id: 'ease-out', means: 'Fast start, long soft landing' },
    { term: 'OKLab interpolation', id: null, means: 'Even blend, no muddy grey midpoint' },
    { term: 'Motion blur', id: null, means: 'Fast parts smear as they move', tune: [0, 100, 40, 10, '%'] },
  ],
});
const SENTENCE = 'make the card slide in smooth';
const answer = (...options: unknown[]) => JSON.stringify({ word: 'smooth', options });

/** No words chosen or ignored yet. */
const NO_WORDS = { chosenBefore: () => [], mayUnderline: () => true, underlined: () => {}, used: () => {}, ignored: () => {} };

describe('checking the answer', () => {
  it('keeps the word as the sentence spells it and takes a known term’s name and numbers from our list', () => {
    const read = parseSuggestion('```json\n' + CARD.replace('"word":"smooth"', '"word":"Smooth"') + '\n```', SENTENCE);
    expect(read.word).toBe('smooth');
    const known = KNOWN_TERMS.find((t) => t.id === 'ease-out');
    expect(read.options[0]).toEqual({ term: known?.name, id: 'ease-out', means: 'Fast start, long soft landing', drawn: null, tune: known?.tune ?? null });
    expect(read.options[1]).toMatchObject({ id: null, tune: null });
    expect(read.options[2].tune).toEqual({ min: 0, max: 100, start: 40, step: 10, unit: '%' });
  });

  it('refuses a word that is not in the sentence, or only inside another', () => {
    expect(() => parseSuggestion(CARD, 'make the card slide in nicely')).toThrow(BadAnswerError);
    expect(() => parseSuggestion(CARD, 'a smoother card')).toThrow(BadAnswerError);
    expect(() => parseSuggestion('sorry, no', SENTENCE)).toThrow(BadAnswerError);
  });

  it('says nothing is vague', () => {
    expect(parseSuggestion('{"word":null}', SENTENCE)).toEqual({ word: null, options: [] });
  });

  it('gives an unknown id no picture', () => {
    expect(parseSuggestion(answer({ term: 'Whip pan', id: 'whip-pan', means: 'x' }), SENTENCE).options[0]).toMatchObject({ term: 'Whip pan', id: null });
  });

  it('drops a term holding markup, brackets or nothing to name a file by, and joins a broken line', () => {
    const bad = ['<img src=x onerror=alert(1)>', 'Soft (edge)', '"quoted"', '../x', '', 'a'.repeat(41)];
    expect(() => parseSuggestion(answer(...bad.map((term) => ({ term, means: 'x' }))), SENTENCE)).toThrow(BadAnswerError);
    // An escape sequence would end the paste and act as keys.
    const { options } = parseSuggestion(answer({ term: 'Soft\nedge', means: 'a\u001b[201~b' }), SENTENCE);
    expect(options[0]).toMatchObject({ term: 'Soft edge', means: 'a [201~b' });
  });

  it('drops numbers that cannot be tuned, and never the term', () => {
    for (const tune of [[10, 0, 5, 1, 'ms'], [0, 10, 5, 0, 'ms'], [0, 10, 5, 1, '<b>'], ['0', 10, 5, 1, 'ms'], 'x']) {
      expect(parseSuggestion(answer({ term: 'Feather', means: 'x', tune }), SENTENCE).options[0].tune).toBeNull();
    }
  });

  it('shows each term once and six at most', () => {
    const many = ['Rim light', 'rim  light', ...Array.from({ length: 9 }, (_, i) => `Term ${i}`)].map((term) => ({ term, means: 'x' }));
    const { options } = parseSuggestion(answer(...many), SENTENCE);
    expect(options).toHaveLength(6);
    expect(new Set(options.map((o) => termSlug(o.term))).size).toBe(6);
  });

  it('takes a second set without a matching word, minus what was offered', () => {
    const read = parseSuggestion(CARD.replace('"smooth"', '"elsewhere"'), SENTENCE, { second: true, offered: ['Ease-out'] });
    expect(read.word).toBeNull();
    expect(read.options.map((o) => o.term)).toEqual(['OKLab interpolation', 'Motion blur']);
    expect(parseSuggestion('{"word":null,"options":[]}', SENTENCE, { second: true }).options).toEqual([]);
  });
});

describe('the last exchange', () => {
  const line = (type: string, text: string, extra = {}) => JSON.stringify({ type, message: { content: [{ type: 'text', text }] }, ...extra });

  it('is the last prompt a person typed and all that was answered', () => {
    expect(lastExchange([
      line('user', 'old'), line('assistant', 'old answer'),
      line('user', 'show the model on each card'),
      line('assistant', 'Looking.'),
      line('user', 'sub task', { isSidechain: true }),
      line('user', '<command-name>/clear</command-name>'),
      line('user', 'a caveat', { isMeta: true }),
      line('assistant', 'Done.'),
      '{"type":"user","mess',
    ])).toEqual({ person: 'show the model on each card', agent: 'Looking. Done.' });
    expect(lastExchange([])).toBeNull();
  });

  it('is found past a long answer at the end of the file, and a missing file is none', async () => {
    const path = join(makeTmpDataDir('say-exchange'), 't.jsonl');
    writeFileSync(path, [line('user', 'the question'), line('assistant', 'x'.repeat(400_000))].join('\n'));
    expect(await readLastExchange(path)).toMatchObject({ person: 'the question' });
    expect(await readLastExchange(`${path}.none`)).toBeNull();
  });
});

describe('the prompt', () => {
  it('names every known picture and adds the parts it is given', () => {
    const first = suggestPrompt({ sentence: SENTENCE, exchange: null });
    for (const { id } of KNOWN_TERMS) expect(first).toContain(id);
    expect(first).not.toContain('LAST EXCHANGE:');
    const second = suggestPrompt({ sentence: SENTENCE, exchange: { person: 'p', agent: '' }, offered: ['Spring'], notQuite: 'stops dead' });
    expect(second).toContain('LAST EXCHANGE:\nPerson: p\nAgent: (still working)');
    expect(second).toMatch(/ALREADY OFFERED: Spring\n\nNOT QUITE: stops dead$/);
  });

  it('runs with no tools: an empty --tools has to survive the shell', () => {
    expect(toolArgs([])).toEqual(['--tools', '""']);
    expect(toolArgs(['Read', 'Edit'])).toEqual(['--allowedTools', 'Read,Edit', '--tools', 'Read,Edit']);
  });
});

describe('POST /api/say/suggest', () => {
  let app: FastifyInstance;
  afterEach(() => app.close());

  function boot(suggest: SayRouteDeps['suggest']): FastifyInstance {
    const cwd = makeTmpDataDir('say-routes');
    mkdirSync(cwd, { recursive: true });
    app = Fastify();
    registerSayRoutes(app, {
      session: (id) => (id === 's1' ? { cwd, projectCwd: cwd, account: 'personal', claudeSessionId: null } : null),
      exchange: async () => ({ person: 'about the cards', agent: 'ok' }),
      suggest,
      draw: async () => '',
      words: NO_WORDS,
    });
    return app;
  }
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/say/suggest', payload });

  it('answers with the checked options, read with the last exchange and under the session’s account', async () => {
    const suggest = vi.fn(async (_run: SayRun) => CARD);
    boot(suggest);
    const res = await post({ sessionId: 's1', sentence: SENTENCE });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ word: 'smooth', options: [{ id: 'ease-out' }, {}, {}] });
    expect(suggest.mock.calls[0][0]).toMatchObject({ account: 'personal', sessionId: 's1', prompt: expect.stringContaining('Person: about the cards') });
  });

  it('refuses no sentence, one too long and an unknown session without asking Claude', async () => {
    const suggest = vi.fn(async () => CARD);
    boot(suggest);
    expect((await post({ sessionId: 's1', sentence: '  ' })).statusCode).toBe(400);
    expect((await post({ sessionId: 's1', sentence: 'x'.repeat(7000) })).statusCode).toBe(400);
    expect((await post({ sessionId: 'other', sentence: SENTENCE })).statusCode).toBe(404);
    expect(suggest).not.toHaveBeenCalled();
  });

  it('gives a reason, not the error, when the answer is unusable or the account is refused', async () => {
    boot(async () => 'no json');
    const bad = await post({ sessionId: 's1', sentence: SENTENCE });
    expect([bad.statusCode, bad.json().error]).toEqual([502, 'Claude’s answer made no sense']);
    await app.close();
    boot(async () => { throw new Error('C:\\secret path'); });
    expect((await post({ sessionId: 's1', sentence: SENTENCE })).json().error).toBe('Claude could not be asked');
    await app.close();
    const refusal = Object.assign(Object.create(AccountRefusedError.prototype) as AccountRefusedError, { message: 'Log in again', status: 409 });
    boot(async () => { throw refusal; });
    expect((await post({ sessionId: 's1', sentence: SENTENCE })).json().error).toBe('Log in again');
  });

  it('aborts the run a newer request of the same session replaces', async () => {
    let calls = 0;
    boot(({ signal }) => ++calls > 1 ? Promise.resolve(CARD) : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new RunAbortedError()))));
    const first = post({ sessionId: 's1', sentence: SENTENCE });
    await vi.waitFor(() => expect(calls).toBe(1));
    expect((await post({ sessionId: 's1', sentence: SENTENCE })).statusCode).toBe(200);
    expect((await first).statusCode).toBe(409);
  });
});
