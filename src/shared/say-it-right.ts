/**
 * Say It Right (project/say-it-right.md): what the server offers and the panel shows.
 *
 * Types and one constant list, no imports: both bundles read it. `KNOWN_TERMS` is the only
 * list of the terms with a ready-made picture: Haiku is told these ids, its answer is checked
 * against them, and the client's pictures are typed by them, so the three can't drift.
 */

/** The number a professional gives with the term: `400 ms`, tuned with ↑/↓. */
export interface SayTune {
  min: number;
  max: number;
  start: number;
  step: number;
  /** `ms`, `%`, `px apart`; empty for a bare number (a font weight). */
  unit: string;
}

export interface SayOption {
  /** As a professional writes it, capital first. */
  term: string;
  /** A ready-made picture (`KNOWN_TERMS`), or null. */
  id: KnownTermId | null;
  /** What it does to the thing described, in a few plain words. */
  means: string;
  tune: SayTune | null;
  /** When Claude drew its picture (the version in its URL), or null without one. Never set beside `id`. */
  drawn: number | null;
}

/** `POST /api/say/suggest`'s answer. */
export interface SaySuggestion {
  /** The vague word, spelled as in the sentence; null when nothing there is vague. */
  word: string | null;
  options: SayOption[];
  /** Settings → "Draw missing pictures": whether a card offers to draw one. */
  canDraw: boolean;
}

/** The most cards one answer shows. */
export const MAX_OPTIONS = 6;
/** The longest sentence read. A longer prompt is refused rather than cut: a cut could drop the word. */
export const MAX_SENTENCE = 6000;
/** The longest "None of these?" text. */
export const MAX_OWN_WORDS = 90;

interface KnownTerm {
  id: string;
  name: string;
  /** Where the term applies, as Haiku is told. */
  use: string;
  tune?: SayTune;
}

const tune = (min: number, max: number, start: number, step: number, unit: string): SayTune => ({ min, max, start, step, unit });
const DURATION = tune(150, 900, 400, 50, 'ms');

const MOTION = 'Movement only, never for colour or still things';
const HITS = 'Hits in a game';
const INTERFACE = 'Interface only, never for rooms, characters or objects';
const COLOUR = 'Colour fills and edges';
const LIGHT = 'Light in a room or scene';
const SHAPE = 'Characters and objects, never for interface';

export const KNOWN_TERMS = [
  { id: 'linear', name: 'Linear', use: MOTION, tune: DURATION },
  { id: 'ease-in-out', name: 'Ease-in-out', use: MOTION, tune: DURATION },
  { id: 'ease-out', name: 'Ease-out', use: MOTION, tune: DURATION },
  { id: 'spring', name: 'Spring', use: MOTION, tune: DURATION },
  { id: 'anticipation', name: 'Anticipation', use: MOTION, tune: DURATION },
  { id: 'stagger', name: 'Stagger', use: MOTION, tune: tune(30, 200, 90, 10, 'ms apart') },
  { id: 'squash-and-stretch', name: 'Squash and stretch', use: MOTION, tune: tune(5, 45, 30, 5, '%') },
  { id: 'hitstop', name: 'Hitstop', use: HITS, tune: tune(40, 280, 120, 20, 'ms') },
  { id: 'screen-shake', name: 'Screen shake', use: HITS, tune: tune(2, 12, 6, 1, 'px') },
  { id: 'knockback', name: 'Knockback', use: HITS, tune: tune(10, 60, 40, 5, 'px') },
  { id: 'hit-flash', name: 'Hit flash', use: HITS, tune: tune(40, 160, 100, 20, 'ms') },
  { id: 'font-weight', name: 'Font weight', use: INTERFACE, tune: tune(500, 800, 700, 100, '') },
  { id: 'accent-colour', name: 'Accent colour', use: INTERFACE },
  { id: 'scale', name: 'Scale', use: INTERFACE, tune: tune(12, 18, 15, 1, 'px') },
  { id: 'contrast', name: 'Contrast', use: INTERFACE, tune: tune(30, 70, 45, 5, '%') },
  { id: 'placement', name: 'Placement', use: INTERFACE },
  { id: 'badge', name: 'Badge', use: INTERFACE },
  { id: 'flat-design', name: 'Flat design', use: INTERFACE },
  { id: 'elevation', name: 'Elevation', use: INTERFACE, tune: tune(4, 24, 14, 2, 'px') },
  { id: 'type-scale', name: 'Type scale', use: INTERFACE, tune: tune(16, 24, 19, 1, 'px') },
  { id: 'white-space', name: 'White space', use: INTERFACE, tune: tune(8, 18, 14, 2, 'px') },
  { id: 'monochrome', name: 'Monochrome', use: INTERFACE },
  { id: 'corner-radius', name: 'Corner radius', use: INTERFACE, tune: tune(0, 20, 10, 2, 'px') },
  { id: 'padding', name: 'Padding', use: INTERFACE, tune: tune(4, 28, 18, 2, 'px') },
  { id: 'alignment', name: 'Alignment', use: INTERFACE },
  { id: 'proximity', name: 'Proximity', use: INTERFACE, tune: tune(8, 24, 14, 2, 'px') },
  { id: 'gradient', name: 'Gradient', use: COLOUR },
  { id: 'dithering', name: 'Dithering', use: COLOUR, tune: tune(0, 100, 100, 10, '%') },
  { id: 'feathering', name: 'Feathering', use: COLOUR, tune: tune(0, 60, 36, 6, 'px') },
  { id: 'saturation', name: 'Saturation', use: COLOUR, tune: tune(0, 100, 60, 10, '%') },
  { id: 'colour-temperature', name: 'Colour temperature', use: LIGHT, tune: tune(2200, 4000, 2700, 100, 'K') },
  { id: 'low-key-lighting', name: 'Low-key lighting', use: LIGHT, tune: tune(40, 80, 62, 4, '% shadow') },
  { id: 'practical-lights', name: 'Practical lights', use: LIGHT, tune: tune(90, 230, 170, 20, 'cm reach') },
  { id: 'golden-hour', name: 'Golden hour', use: LIGHT, tune: tune(10, 60, 35, 5, '%') },
  { id: 'warm-palette', name: 'Warm palette', use: LIGHT },
  { id: 'vignette', name: 'Vignette', use: LIGHT, tune: tune(0, 90, 60, 10, '%') },
  { id: 'rim-light', name: 'Rim light', use: SHAPE, tune: tune(0, 8, 6, 1, 'px') },
  { id: 'silhouette', name: 'Silhouette', use: SHAPE },
  { id: 'proportion', name: 'Proportion', use: SHAPE, tune: tune(3, 8, 6, 1, 'heads tall') },
  { id: 'bevel', name: 'Bevel', use: SHAPE, tune: tune(0, 26, 14, 2, 'px') },
  { id: 'subdivision', name: 'Subdivision', use: SHAPE, tune: tune(4, 32, 12, 4, 'sides') },
] as const satisfies readonly KnownTerm[];

export type KnownTermId = (typeof KNOWN_TERMS)[number]['id'];

/** `Hit flash` → `hit-flash`: how a term is looked up, whatever its case and separators. Only `a-z0-9-`. */
export function termSlug(term: string): string {
  return term
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** Where a drawn picture is served. Only ever an `<img>`'s `src`: it is untrusted markup. */
export function pictureUrl(term: string, drawn: number): string {
  return `/api/say/pictures/${termSlug(term)}.svg?v=${drawn}`;
}

/** The known term behind an id or a written term, or null. */
export function knownTerm(idOrTerm: string): (KnownTerm & { id: KnownTermId }) | null {
  const slug = termSlug(idOrTerm);
  return KNOWN_TERMS.find((t) => t.id === slug) ?? null;
}
