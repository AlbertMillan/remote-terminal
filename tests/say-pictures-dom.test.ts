// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { setHtml } from '../src/client/html-utils.js';
import { playPicture, sayPicture } from '../src/client/say-pictures.js';
import { KNOWN_TERMS, termSlug } from '../src/shared/say-it-right.js';

/** Say It Right's ready-made pictures: the compiler checks that every term has one, these that it works. */

const MOVING = ['linear', 'ease-in-out', 'ease-out', 'spring', 'anticipation', 'stagger', 'hitstop', 'screen-shake', 'knockback', 'hit-flash'];

afterEach(() => vi.unstubAllGlobals());

describe('ready-made pictures', () => {
  it('lists each term once, under the id its name gives', () => {
    expect(new Set(KNOWN_TERMS.map((t) => t.id)).size).toBe(KNOWN_TERMS.length);
    for (const t of KNOWN_TERMS) expect(termSlug(t.name)).toBe(t.id);
  });

  it.each(KNOWN_TERMS.map((t) => [t.id, t] as const))('%s draws over its whole range, with no broken number', (id, term) => {
    const tune = 'tune' in term ? term.tune : null;
    const drawn = (tune ? [tune.min, tune.start, tune.max] : [0]).map((v) => sayPicture(id, v).value);
    for (const markup of drawn) expect(markup).not.toMatch(/NaN|undefined|Infinity/);
    // A still picture shows its value; movement shows it by moving.
    if (tune && !MOVING.includes(id)) expect(drawn[0]).not.toBe(drawn[2]);
    const el = document.createElement('div');
    setHtml(el, sayPicture(id, tune?.start ?? 0));
    expect(el.childElementCount).toBe(1);
    // Ids are the page's: one that another term also used would take its colours.
    for (const named of el.querySelectorAll('[id]')) expect(named.id.startsWith(`say-${id}`)).toBe(true);
  });

  it('writes nothing but a number into the markup', () => {
    expect(sayPicture('bevel', '"><script>' as unknown as number).value).not.toContain('script');
  });

  it('plays the moving ones at their value, and none for a person who wants less motion', () => {
    const played: { duration?: number }[] = [];
    const el = document.createElement('div');
    const show = (id: (typeof KNOWN_TERMS)[number]['id'], value: number) => {
      setHtml(el, sayPicture(id, value));
      for (const child of el.querySelectorAll('*')) Object.assign(child, { getAnimations: () => [], animate: (_f: unknown, o: { duration: number }) => played.push(o) });
      playPicture(el, id, value);
      return played.splice(0);
    };
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    expect(show('ease-out', 450)).toMatchObject([{ duration: 450 }]);
    expect(show('stagger', 90)).toMatchObject([{ delay: 260 }, { delay: 350 }, { delay: 440 }]);
    expect(show('hitstop', 120)).toHaveLength(4);
    expect(show('bevel', 10)).toEqual([]);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(show('ease-out', 450)).toEqual([]);
  });
});
