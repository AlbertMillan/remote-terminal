import { raw, type SafeHtml } from './html-utils.js';
import type { KnownTermId } from '../shared/say-it-right.js';

/**
 * The ready-made pictures of Say It Right's cards (project/say-it-right.md), one per known term:
 * what the term looks like at the value chosen with ↑/↓. The type makes a term without a picture,
 * or a picture without a term, a compile error.
 *
 * Markup is built from this file's constants and a number, so it is `raw()`. Ids come from the
 * term, which is at most once on screen: a counter would change them on every redraw, and
 * `patchHtml` would then replace a picture in the middle of its motion.
 */

type Picture = (value: number) => string;
type Rgb = readonly [number, number, number];

const INK = '#c0caf5';
const BLUE = '#7aa2f7';
const AMBER = '#e0af68';
const LINE = '#414868';
const DARK = '#16161e';

const svg = (body: string, background = DARK, box = '240 150'): string =>
  `<svg viewBox="0 0 ${box}" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><rect width="100%" height="100%" fill="${background}"/>${body}</svg>`;
const rect = (x: number, y: number, w: number, h: number, fill: string, r = 0, more = ''): string =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}" ${more}/>`;
const path = (d: string, fill: string, more = ''): string => `<path d="${d}" fill="${fill}" ${more}/>`;
const polygon = (points: string, fill: string): string => `<polygon points="${points}" fill="${fill}"/>`;

// --- Movement ----------------------------------------------------------------

type Curve = (t: number) => number;
const expoOut: Curve = (t) => (t >= 1 ? 1 : 1 - 2 ** (-10 * t));

const CURVES = {
  linear: (t) => t,
  'ease-in-out': (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2),
  'ease-out': expoOut,
  spring: (t) => (t >= 1 ? 1 : 1 - Math.exp(-6 * t) * Math.cos(13 * t)),
  anticipation: (t) => 2.3 * t ** 3 - 1.3 * t ** 2,
  stagger: expoOut,
} satisfies Partial<Record<KnownTermId, Curve>>;

const isCurve = (id: KnownTermId): id is keyof typeof CURVES => id in CURVES;
const along = (p: number): string => `${20 + p * 56}%`;

/** A block at the end of its path, over one tick per equal slice of time: close ticks are slow. */
function movement(id: keyof typeof CURVES): string {
  const ticks = Array.from({ length: 11 }, (_, i) => `<i style="left:${along(CURVES[id](i / 10))}"></i>`).join('');
  const blocks = id === 'stagger' ? [0, 1, 2].map((r) => `<b style="left:${along(1)};height:14px;top:${12 + r * 18}px"></b>`).join('') : `<b style="left:${along(1)}"></b>`;
  return `<span class="say-mv">${ticks}${blocks}</span>`;
}

// --- Hits --------------------------------------------------------------------

const HIT =
  `<g class="say-hit"><path d="M30 112H214" stroke="${LINE}" stroke-width="2"/>${rect(92, 64, 36, 46, BLUE, 7, 'class="say-hitter"')}` +
  `${rect(130, 64, 36, 46, AMBER, 7, 'class="say-struck"')}${path('M130 46l4 11 11-5-5 11 9 5-12 2-3 11-6-10-11 3 6-9-7-8 11-1z', '#fff', 'class="say-spark" opacity="0"')}</g>`;
const hit = (): string => svg(HIT);

const HIT_MS = 2300;
const HIT_FRAMES = 115;
/** When the blow lands, in seconds. */
const CONTACT = 0.45;

interface HitFrame {
  hitter: number;
  struck: number;
  spark: boolean;
  white: boolean;
  shake: number;
}

/** The scene `s` seconds in. `value` is the term's own: ms held, px thrown, px shaken, ms of flash. */
function hitFrame(id: KnownTermId, value: number, s: number): HitFrame {
  const since = s - CONTACT;
  const hold = id === 'hitstop' ? value / 1000 : 0;
  if (since < 0) return { hitter: -64 + 64 * (s / CONTACT) ** 3, struck: 0, spark: false, white: false, shake: 0 };
  const after = Math.max(0, since - hold);
  const back = s > 1.95;
  return {
    hitter: back ? -64 : -64 * (1 - 2 ** (-5 * after)),
    struck: back ? 0 : (id === 'knockback' ? value : 9) * (1 - 2 ** (-11 * after)),
    spark: since < 0.07 + hold,
    white: id === 'hit-flash' && since < value / 1000,
    shake: id === 'screen-shake' && since < 0.45 ? (1 - since / 0.45) * value * 1.3 : 0,
  };
}

// --- Interface ---------------------------------------------------------------

/** A small session card, as on the factory board: the styles are the term's doing. */
const miniCard = ({ card = '', title = '', label = '' }: { card?: string; title?: string; label?: string } = {}): string =>
  `<span class="say-mini" style="${card}"><strong style="${title}">Fix seat count</strong><span style="${label}">Opus</span><span>12m</span></span>`;

const STATS = [['HP', '1240'], ['Armour', '86'], ['Block', '22%'], ['Speed', '3.1'], ['Taunt', '4 s']];
const statRows = (rows: string[][]): string => rows.map(([name, value]) => `<span><em>${name}</em>${value}</span>`).join('');
const statCard = (body: string, aligned = false): string => `<span class="say-stats${aligned ? ' aligned' : ''}"><strong>Bulwark</strong>${body}</span>`;

const button = (radius: number, padding = 14): string =>
  svg(
    rect(74 - padding, 64 - padding * 0.6, 92 + padding * 2, 22 + padding * 1.2, BLUE, radius) +
      `<text x="120" y="81" font-size="16" font-weight="600" text-anchor="middle" fill="${DARK}">Start match</text>`
  );

// --- Colour ------------------------------------------------------------------

const stops = (list: [at: number, colour: string, opacity?: number][]): string =>
  list.map(([at, colour, opacity = 1]) => `<stop offset="${at}" stop-color="${colour}" stop-opacity="${opacity}"/>`).join('');
const band = (id: KnownTermId, list: Parameters<typeof stops>[0]): string =>
  `<defs><linearGradient id="say-${id}">${stops(list)}</linearGradient></defs>${rect(30, 30, 180, 90, `url(#say-${id})`)}`;

/** Four colours across; noise in a fixed 4×4 pattern hides the steps between them. */
function dithering(strength: number): string {
  const pattern = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
  let cells = '';
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 30; x++) {
      const noise = (strength / 100) * (pattern[(y % 4) * 4 + (x % 4)] / 16 - 0.47);
      const level = Math.max(0, Math.min(3, Math.round((x / 29) * 3 + noise))) / 3;
      cells += rect(x * 8, 27 + y * 8, 8.3, 8.3, `rgb(${36 + level * 86},${40 + level * 122},${59 + level * 188})`);
    }
  }
  return svg(cells);
}

// --- Light in a room ---------------------------------------------------------

interface Room {
  wall?: string;
  side?: string;
  sky?: string;
  hill?: string;
  lamp?: string;
  /** Drawn over the room, under the lamp's shade. */
  over?: string;
  /** The lamp's reach, as a radius. */
  glow?: number;
}

const veil = (colour: string, opacity: number): string => rect(0, 0, 400, 300, colour, 0, `opacity="${opacity}"`);

function room(id: KnownTermId, o: Room = {}, last = ''): string {
  const lamp = [[0, '#ffd98a', 0.95], [0.45, '#ffb84d', 0.45], [1, '#ff9d2e', 0]] as Parameters<typeof stops>[0];
  return svg(
    `<defs><radialGradient id="say-${id}">${stops(lamp)}</radialGradient></defs>` +
      path('M0 0h70v200L0 236z', o.side ?? '#cfcbc4') +
      rect(262, 34, 104, 104, '#f6f1e6') +
      rect(268, 40, 92, 92, o.sky ?? '#a9cbe0') +
      path('M268 104q30-22 50-8t42-6v42h-92z', o.hill ?? '#7fa276') +
      path('M314 40v92M268 86h92', 'none', 'stroke="#f6f1e6" stroke-width="5"') +
      path('M0 236l70-36h330v100H0z', '#b08a5e') +
      path('M44 213h356M18 227h382M0 246h400M0 270h400', 'none', 'stroke="#8f6c46" stroke-width="1.5"') +
      rect(120, 152, 170, 52, '#58705f', 10) + rect(128, 186, 154, 34, '#6f8a78', 7) +
      rect(108, 172, 26, 56, '#6f8a78', 9) + rect(276, 172, 26, 56, '#58705f', 9) +
      path('M92 110v122', 'none', 'stroke="#2c2c33" stroke-width="4"') +
      '<ellipse cx="92" cy="234" rx="15" ry="4" fill="#2c2c33"/>' +
      (o.over ?? '') +
      path('M76 78h32l10 34H66z', o.lamp ?? '#d9d3c4') +
      (o.glow ? `<circle cx="92" cy="112" r="${o.glow}" fill="url(#say-${id})"/>` : '') +
      last,
    o.wall ?? '#e3e0da',
    '400 300'
  );
}

const lampLit = (id: KnownTermId, glow: number, last = ''): string => room(id, { over: veil('#1b1830', 0.55), glow, lamp: '#ffe9b0' }, last);

// --- Characters and objects --------------------------------------------------

const PLUME = 'M119 27Q126 4 164 12Q150 19 143 40Q131 27 119 27Z';
const BODY = 'M52 152Q55 118 97 107Q120 116 143 107Q185 118 188 152Z';
const HELMET = 'M92 70Q91 27 120 25Q149 27 148 70L147 92Q135 105 120 105Q105 105 93 92Z';
const VISOR = 'M99 63h42v7h-18v24h-6V70H99z';

/** A knight's bust; a light behind shows past its edge, as far as `width`. */
function rimLight(width: number): string {
  const bust = (plume: string, body: string, helmet: string) => path(PLUME, plume) + path(BODY, body) + path(HELMET, helmet);
  return svg(
    `<defs><clipPath id="say-rim-light"><path d="${PLUME}"/><path d="${BODY}"/><path d="${HELMET}"/></clipPath></defs>` +
      bust('#ffd79a', '#ffd79a', '#ffd79a') +
      `<g clip-path="url(#say-rim-light)"><g transform="translate(${-width} ${width * 0.55})">${bust('#3b2230', '#232a41', '#2d3550')}${path(VISOR, '#0d0e16')}</g></g>`,
    '#141620'
  );
}

/** A soldier with a plume, a shield and a spear, filled in black. */
const SILHOUETTE = svg(
  '<g fill="#17141c"><path d="M102 62L138 62L128.500 94L136 138H123L120 104L117 138H104L111.500 94Z"/><rect x="107" y="34" width="26" height="28" rx="7.500"/>' +
    '<ellipse cx="93" cy="66" rx="18" ry="10.500"/><ellipse cx="147" cy="66" rx="18" ry="10.500"/><path d="M120 36Q129 11 160 20Q142 27 126 40Z"/>' +
    '<path d="M66 66h35v43q0 17 -17.500 26q-17.500 -9.500 -17.500 -26z"/><path d="M152 66h7v30h-7z"/><path d="M153 27l4 -8l4 8v65h7v5h-22v-5h7z"/></g>',
  '#cdb68c'
);

/** A figure measured in its own heads. */
function proportion(heads: number): string {
  const top = 12;
  const height = 126;
  const head = height / heads;
  const width = head * 0.82;
  const shoulder = 17 + ((8 - heads) / 5) * 3;
  const waist = top + head + (height - head) * 0.46;
  const arm = (waist - top - head) * 1.05;
  const marks = Array.from({ length: Math.floor(heads + 0.01) + 1 }, (_, i) => rect(44, top + i * head, 152, 1, LINE)).join('');
  return svg(
    marks +
      rect(120 - width / 2, top, width, head, '#b4bfda', width * 0.3) +
      rect(120 - width * 0.34, top + head * 0.48, width * 0.68, Math.max(2, head * 0.13), '#1a1b26') +
      path(`M${120 - shoulder} ${top + head + 1}H${120 + shoulder}L${120 + shoulder * 0.62} ${waist}H${120 - shoulder * 0.62}Z`, '#7f8bab') +
      rect(113 - shoulder, top + head + 2, 6, arm, '#5c6788', 3) + rect(121 + shoulder, top + head + 2, 6, arm, '#5c6788', 3) +
      rect(120 - shoulder * 0.62, waist, shoulder * 0.56, top + height - waist, '#5c6788', 2) +
      rect(120 + shoulder * 0.06, waist, shoulder * 0.56, top + height - waist, '#4a5472', 2)
  );
}

/** A block seen from the front, its edges cut `b` wide. */
function bevel(b: number): string {
  const [x, y, X, Y] = [72, 27, 168, 123];
  return svg(
    '<ellipse cx="122" cy="128" rx="62" ry="7" fill="#0b0b11"/>' +
      polygon(`${x},${y} ${X},${y} ${X - b},${y + b} ${x + b},${y + b}`, '#e3e9f8') +
      polygon(`${x},${y} ${x + b},${y + b} ${x + b},${Y - b} ${x},${Y}`, '#b4bfda') +
      polygon(`${X},${y} ${X},${Y} ${X - b},${Y - b} ${X - b},${y + b}`, '#5c6788') +
      polygon(`${x},${Y} ${x + b},${Y - b} ${X - b},${Y - b} ${X},${Y}`, '#414a68') +
      polygon(`${x + b},${y + b} ${X - b},${y + b} ${X - b},${Y - b} ${x + b},${Y - b}`, '#8490ae')
  );
}

/** A ball made of that many flat sides, each shaded by the way it faces. */
function subdivision(sides: number): string {
  const corner = (i: number) => {
    const angle = ((i + 0.5) / sides) * 2 * Math.PI;
    return [120 + 52 * Math.sin(angle), 75 - 52 * Math.cos(angle)];
  };
  return svg(
    Array.from({ length: sides }, (_, i) => {
      const [a, b] = [corner(i), corner(i + 1)];
      const light = 0.5 - 0.5 * Math.cos(Math.atan2((a[1] + b[1]) / 2 - 75, (a[0] + b[0]) / 2 - 120) + 2.3);
      const shade: Rgb = [90 + light * 110, 102 + light * 110, 140 + light * 95];
      return path(`M120 75L${a}L${b}z`, `rgb(${shade})`, `stroke="rgb(${shade})"`);
    }).join('')
  );
}

// --- The pictures ------------------------------------------------------------

const PICTURES: Record<KnownTermId, Picture> = {
  linear: () => movement('linear'),
  'ease-in-out': () => movement('ease-in-out'),
  'ease-out': () => movement('ease-out'),
  spring: () => movement('spring'),
  anticipation: () => movement('anticipation'),
  stagger: () => movement('stagger'),
  'squash-and-stretch': (v) => {
    const a = v / 100;
    const ball = (cx: number, cy: number, rx: number, ry: number, more = '') => `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${BLUE}" ${more}/>`;
    return svg(
      path('M20 124H220', 'none', `stroke="${LINE}" stroke-width="2"`) +
        ball(62, 94 - a * 20, 26 * (1 - a * 0.6), 26 * (1 + a), 'opacity=".5"') +
        ball(156, 123 - 26 * (1 - a), 26 * (1 + a), 26 * (1 - a))
    );
  },
  hitstop: hit,
  'screen-shake': hit,
  knockback: hit,
  'hit-flash': hit,
  'font-weight': (v) => miniCard({ label: `font-weight:${v};color:${INK}` }),
  'accent-colour': () => miniCard({ label: `color:${AMBER}` }),
  scale: (v) => miniCard({ label: `font-size:${v}px;line-height:1.2;color:${INK}` }),
  contrast: (v) => miniCard({ label: 'color:#fff', card: `color:rgb(154 165 206/${v / 100})`, title: `color:rgb(192 202 245/${(v + 15) / 100})` }),
  placement: () => miniCard({ label: `order:-1;color:${INK}` }),
  badge: () => miniCard({ label: `justify-self:start;background:#3d4563;color:${INK};border-radius:4px;padding:0 6px` }),
  'flat-design': () => miniCard({ card: 'border:0' }),
  elevation: (v) => miniCard({ card: `border:0;background:#343b58;box-shadow:0 ${v / 2}px ${v}px #000` }),
  'type-scale': (v) => miniCard({ card: 'border:0;background:none', title: `font-size:${v}px;line-height:1.05;font-weight:700` }),
  'white-space': (v) => miniCard({ card: `padding:${v * 0.8}px ${v}px;gap:${v / 2}px` }),
  monochrome: () => miniCard({ label: `color:${BLUE};font-weight:700`, card: 'background:#26272e;border-color:#3a3b44;color:#8b8d98', title: 'color:#d8d9de' }),
  'corner-radius': (v) => button(v),
  padding: (v) => button(4, v),
  alignment: () => statCard(statRows(STATS), true),
  proximity: (v) => statCard(`${statRows(STATS.slice(0, 3))}<s style="height:${v}px"></s>${statRows(STATS.slice(3))}`),
  gradient: () => svg(band('gradient', [[0, BLUE], [1, '#bb7af7']])),
  dithering,
  feathering: (v) => {
    const edge = Math.max(0.001, v / 170);
    return svg(band('feathering', [[0, BLUE, 0], [edge, BLUE], [1 - edge, BLUE], [1, BLUE, 0]]));
  },
  saturation: (v) => svg([220, 95, 35, 350].map((hue, i) => rect(24 + i * 49, 40, 43, 70, `hsl(${hue} ${v}% 62%)`, 7)).join('')),
  'colour-temperature': (v) => room('colour-temperature', { over: veil('#ff8a1f', (4600 - v) / 7000) }),
  'low-key-lighting': (v) => room('low-key-lighting', { over: path('M0 0h400v300H0z M268 40v92h92v-92z', '#14121f', `fill-rule="evenodd" opacity="${v / 100}"`) }),
  'practical-lights': (v) => lampLit('practical-lights', v),
  'golden-hour': (v) =>
    room('golden-hour', { sky: '#f7b267', hill: '#8a6a4a', over: veil('#ff9d4a', 0.2) + path('M268 60l92 70L250 300H60z', '#ffcf7a', `opacity="${v / 100}"`) }),
  'warm-palette': () => room('warm-palette', { wall: '#c98a66', side: '#b07350' }),
  vignette: (v) =>
    lampLit(
      'vignette',
      60,
      `<defs><radialGradient id="say-vignette-edge"><stop offset=".35" stop-opacity="0"/><stop offset="1" stop-opacity="${v / 100}"/></radialGradient></defs>${rect(-80, -60, 560, 420, 'url(#say-vignette-edge)')}`
    ),
  'rim-light': rimLight,
  silhouette: () => SILHOUETTE,
  proportion,
  bevel,
  subdivision,
};

/** The term's picture at `value` (0 for a term without one). */
export function sayPicture(id: KnownTermId, value: number): SafeHtml {
  // A number whatever the caller's data said: it is written into markup.
  return raw(PICTURES[id](Number(value) || 0));
}

/**
 * Plays a movement or a hit on its picture, at `value`; nothing for a still term or a person
 * who asked their system for less motion. A movement plays once, a hit repeats until its
 * picture goes. Called again it starts over.
 */
export function playPicture(picture: Element, id: KnownTermId, value: number): void {
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const play = (selector: string, frames: Record<string, string | number>[], options: { duration: number; delay?: number; iterations?: number }, index = 0) => {
    const el = picture.querySelectorAll(selector)[index];
    if (typeof el?.animate !== 'function') return;
    for (const old of el.getAnimations()) old.cancel();
    el.animate(frames, { fill: 'backwards', ...options });
  };
  if (isCurve(id)) {
    const frames = Array.from({ length: 31 }, (_, i) => ({ left: along(CURVES[id](i / 30)) }));
    const rows = id === 'stagger' ? 3 : 1;
    for (let row = 0; row < rows; row++) {
      play('.say-mv b', frames, id === 'stagger' ? { duration: 400, delay: 260 + row * value } : { duration: value, delay: 260 }, row);
    }
  } else if (PICTURES[id] === hit) {
    const scenes = Array.from({ length: HIT_FRAMES + 1 }, (_, i) => ({ i, frame: hitFrame(id, value, ((i / HIT_FRAMES) * HIT_MS) / 1000) }));
    const loop = { duration: HIT_MS, iterations: Infinity };
    play('.say-hitter', scenes.map(({ frame }) => ({ transform: `translateX(${frame.hitter}px)` })), loop);
    play('.say-struck', scenes.map(({ frame }) => ({ transform: `translateX(${frame.struck}px)`, fill: frame.white ? '#fff' : AMBER })), loop);
    play('.say-spark', scenes.map(({ frame }) => ({ opacity: frame.spark ? 1 : 0 })), loop);
    play('.say-hit', scenes.map(({ i, frame }) => ({ transform: `translate(${Math.sin(i * 1.5) * frame.shake}px, ${Math.cos(i * 1.2) * frame.shake * 0.6}px)` })), loop);
  }
}
