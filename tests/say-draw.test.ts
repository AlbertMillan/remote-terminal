import { readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { getConfig, loadConfig } from '../src/server/config.js';
import { BadPictureError, checkPicture } from '../src/server/say/draw.js';
import { registerSayRoutes } from '../src/server/say/routes.js';
import { makeTmpDataDir } from './helpers/tmp-data-dir.js';

/** Drawing a missing picture: what may be saved, under which name, and when at all. */

const svg = (body: string, root = 'viewBox="0 0 240 150"') => `<svg ${root}>${body}</svg>`;
const SHAPE = '<rect width="240" height="150" fill="#16161e"/>';

/** No words chosen or ignored yet. */
const NO_WORDS = { chosenBefore: () => [], mayUnderline: () => true, underlined: () => {}, used: () => {}, ignored: () => {} };

describe('checking a drawing', () => {
  it('keeps shapes, gradients, uses and CSS motion, and writes the namespace an <img> needs', () => {
    const body =
      `<defs><linearGradient id="a"><stop offset="0" stop-color="#fff"/></linearGradient><g id="b"><circle r="4"/></g></defs><!-- a note -->` +
      `<style>.m{animation:go 1s infinite}@keyframes go{50%{transform:translate(4px)}}</style><g class='m' fill="url(#a)"><use xlink:href="#b" x="3"/></g>`;
    const out = checkPicture('Here it is:\n```svg\n' + svg(body, 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 150"') + '\n```');
    expect(out).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 240 150">/);
    expect(out).toContain('<use href="#b" x="3"/>');
    expect(out).toContain('animation:go 1s infinite');
    expect(out).toContain('prefers-reduced-motion');
    expect(out).not.toContain('a note');
  });

  it.each([
    ['a script', '<script>alert(1)</script>'],
    ['an event handler', '<rect onload="alert(1)" width="1" height="1"/>'],
    ['an event handler set by an animation', '<rect width="1"/><animate attributeName="onclick" to="x"/>'],
    ['foreignObject', '<foreignObject><p>x</p></foreignObject>'],
    ['an image', '<image href="https://example.com/a.png"/>'],
    ['a link', '<a href="https://example.com"><rect width="1"/></a>'],
    ['a use of another file', '<use href="https://example.com/a.svg#b"/>'],
    ['a data link', '<use href="data:image/svg+xml,x"/>'],
    ['an encoded link', '<use href="&#104;ttps://example.com"/>'],
    ['a fill from elsewhere', '<rect fill="url(https://example.com/#a)"/>'],
    ['a style loading a font', `${SHAPE}<style>@import "x";</style>`],
    ['a style with an escaped url', `${SHAPE}<style>rect{fill:\\75rl(//example.com)}</style>`],
    ['a doctype', '<!DOCTYPE svg><rect width="1"/>'],
    ['CDATA', `${SHAPE}<style><![CDATA[a{}]]></style>`],
    ['two pictures', `${SHAPE}</svg><svg viewBox="0 0 1 1">${SHAPE}`],
    ['a nested picture', `${svg(SHAPE)}`],
    ['an unclosed tag', `<g>${SHAPE}`],
    ['crossed tags', `<g><defs></g></defs>${SHAPE}`],
    ['an unquoted value', '<rect width=1 height="1"/>'],
    ['the same attribute twice', '<rect width="1" width="2"/>'],
    ['a stray ampersand', '<title>a & b</title><rect width="1"/>'],
    ['nothing in it', '<g></g>'],
    ['too much', '<rect width="1"/>'.repeat(4000)],
  ])('refuses %s', (_, body) => {
    expect(() => checkPicture(svg(body))).toThrow(BadPictureError);
  });

  it('refuses an answer without a picture, or one without a size', () => {
    expect(() => checkPicture('I cannot draw that.')).toThrow(BadPictureError);
    expect(() => checkPicture(svg(SHAPE, 'width="10"'))).toThrow(BadPictureError);
  });
});

describe('the routes', () => {
  let dir: string;
  let app: FastifyInstance;
  let replies: (() => Promise<string>)[];
  let prompts: string[];
  const previous = process.env.CLAUDE_REMOTE_CONFIG;

  function configure(sayItRight?: object): void {
    process.env.CLAUDE_REMOTE_CONFIG = join(dir, 'config.json');
    writeFileSync(process.env.CLAUDE_REMOTE_CONFIG, JSON.stringify({ persistence: { dataDir: dir }, ...(sayItRight ? { sayItRight } : {}) }));
    loadConfig();
  }

  beforeEach(() => {
    dir = makeTmpDataDir('say-draw');
    configure();
    replies = [];
    prompts = [];
    app = Fastify();
    registerSayRoutes(app, {
      session: (id) => (id === 's1' ? { cwd: dir, projectCwd: dir, account: 'personal', claudeSessionId: null } : null),
      exchange: async () => null,
      suggest: async () => JSON.stringify({ word: 'smooth', options: [{ term: 'Motion blur', means: 'x' }, { term: 'Ease-out', id: 'ease-out', means: 'x' }] }),
      words: NO_WORDS,
      draw: async ({ prompt }) => {
        prompts.push(prompt);
        return (replies.shift() ?? (async () => svg(SHAPE)))();
      },
    });
  });

  afterEach(async () => {
    await app.close();
    if (previous === undefined) delete process.env.CLAUDE_REMOTE_CONFIG;
    else process.env.CLAUDE_REMOTE_CONFIG = previous;
  });

  const draw = (term: string, more = {}) =>
    app.inject({ method: 'POST', url: '/api/say/draw', payload: { sessionId: 's1', term, means: 'Fast parts smear', sentence: 'make it smooth', ...more } });
  const suggest = async () => (await app.inject({ method: 'POST', url: '/api/say/suggest', payload: { sessionId: 's1', sentence: 'make it smooth' } })).json();
  const files = () => readdirSync(join(dir, 'say-it-right', 'pictures'));

  it('is on by default; drawn once, the picture comes with the term ever after, served without scripts', async () => {
    expect(await suggest()).toMatchObject({ canDraw: true, options: [{ drawn: null }, { drawn: null }] });
    const res = await draw('Motion blur');
    expect(res.statusCode).toBe(200);
    expect(prompts[0]).toContain('TERM: Motion blur\nMEANS: Fast parts smear');
    expect(files()).toEqual(['motion-blur.svg']);
    expect((await suggest()).options[0].drawn).toBe(res.json().drawn);
    const picture = await app.inject({ url: '/api/say/pictures/motion-blur.svg?v=1' });
    expect(picture.headers['content-type']).toContain('image/svg+xml');
    expect(picture.headers['content-security-policy']).toMatch(/default-src 'none'.*sandbox/);
    expect(picture.body).toBe(readFileSync(join(dir, 'say-it-right', 'pictures', 'motion-blur.svg'), 'utf8'));
  });

  it('refuses while the setting is off, and still offers what was drawn', async () => {
    await draw('Motion blur');
    configure({ drawPictures: false });
    expect(getConfig().sayItRight?.drawPictures).toBe(false);
    expect((await draw('Rack focus')).statusCode).toBe(403);
    expect(prompts).toHaveLength(1);
    expect(await suggest()).toMatchObject({ canDraw: false, options: [{ drawn: expect.any(Number) }, {}] });
    // Only `true` turns it on.
    configure({ drawPictures: 'yes' });
    expect((await draw('Rack focus')).statusCode).toBe(403);
  });

  it('never lets a term or a URL name another file', async () => {
    for (const term of ['../x', '..\\x', '/etc/x', 'C:\\x', '<b>', '']) expect((await draw(term)).statusCode).toBe(400);
    expect(prompts).toEqual([]);
    writeFileSync(join(dir, 'secret.svg'), 'secret');
    for (const url of ['..%2F..%2Fsecret.svg', '..%5C..%5Csecret.svg', '%5C%5Chost%5Cshare%5Cx.svg', 'secret', 'A.svg', 'x.svg.tmp']) {
      expect((await app.inject({ url: `/api/say/pictures/${url}` })).statusCode).toBe(404);
    }
  });

  it('draws one at a time per term, and keeps the old picture when the new one is refused', async () => {
    let finish = (_: string) => {};
    replies = [() => new Promise((done) => { finish = done; })];
    const both = [draw('Motion blur'), draw('motion  Blur')];
    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    finish(svg(SHAPE));
    const [a, b] = await Promise.all(both);
    expect(a.json()).toEqual(b.json());
    expect(prompts).toHaveLength(1);

    const before = readFileSync(join(dir, 'say-it-right', 'pictures', 'motion-blur.svg'), 'utf8');
    replies = [async () => svg('<script>x</script>')];
    const bad = await draw('Motion blur');
    expect([bad.statusCode, bad.json().error]).toEqual([502, 'it uses <script>, which is not allowed']);
    expect(files()).toEqual(['motion-blur.svg']);
    expect(readFileSync(join(dir, 'say-it-right', 'pictures', 'motion-blur.svg'), 'utf8')).toBe(before);
    // And the term can be drawn again after a failure.
    expect((await draw('Motion blur')).statusCode).toBe(200);
  });
});
