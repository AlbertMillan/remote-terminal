/**
 * Building markup from data. The client renders by template string into `innerHTML`, and a
 * page with a shell behind it can't afford one forgotten escape: text from git, PROJECT.md,
 * a terminal or another tailnet device would run as script.
 *
 * So markup is a type. `html` escapes every interpolation unless it is already `SafeHtml`
 * (another `html` result, or `raw()` for trusted constants such as icons), and `setHtml` is
 * the one sink, taking `SafeHtml` only. ESLint refuses a direct `innerHTML` write anywhere
 * else (eslint.config.js). A value forgotten in the wrong form shows up as escaped text on
 * screen, never as markup.
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
};

/** Escapes text for element content **and** quoted attributes alike. */
export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

/** Same as escapeHtml; kept so attribute call sites read as what they are. */
export const escapeAttr = escapeHtml;

/** Markup already built safely. Only `html` and `raw` make one. */
export class SafeHtml {
  /** @internal Use `html` or `raw`. */
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

/**
 * What a template may interpolate: `false` (so `${cond && html`…`}` works) but never `true`
 * or `boolean`. A bare flag such as `aria-expanded="${open}"` would render nothing and drop
 * the attribute's value, so the compiler refuses it: write `${String(open)}`.
 */
export type HtmlValue = SafeHtml | string | number | false | null | undefined | readonly HtmlValue[];

function render(value: HtmlValue): string {
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escapeHtml(String(value));
}

/**
 * A template whose interpolations are escaped. Arrays are joined (so `${items.map(...)}`
 * needs no `.join('')`), and `null`/`undefined`/`false` render nothing, so
 * `${cond && html`…`}` works.
 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new SafeHtml(out);
}

/** Trusted markup as is: constants written in this codebase (icons), never data. */
export function raw(markup: string): SafeHtml {
  return new SafeHtml(markup);
}

/** Joins fragments, escaping any plain string among them. */
export function joinHtml(parts: readonly HtmlValue[], separator: SafeHtml | string = ''): SafeHtml {
  const sep = render(separator);
  return new SafeHtml(parts.map(render).join(sep));
}

/** The one markup sink. */
export function setHtml(el: Element, markup: SafeHtml): void {
  // eslint-disable-next-line no-restricted-syntax -- the sink itself
  el.innerHTML = markup.value;
}

/**
 * `setHtml` for markup rendered again and again over itself (a push every 2 s while a merge
 * verifies): the same result, but nodes that haven't changed stay, so an open `<details>` or
 * `<select>`, a text selection, the focus and an inner scroll survive. Nodes are matched by
 * position, and one with another id or data attribute is replaced, never turned into it.
 * A field ends with the value its markup says, as with `setHtml`; only a `<details>` keeps
 * the state the user left it in, so markup can't open or close one that is already there.
 */
export function patchHtml(el: Element, markup: SafeHtml): void {
  const next = document.createElement('template');
  setHtml(next, markup);
  patchChildren(el, next.content);
}

function patchChildren(from: Element, to: Node): void {
  const old = [...from.childNodes];
  const wanted = [...to.childNodes];
  wanted.forEach((node, i) => {
    const current = old[i];
    if (!current) from.appendChild(node);
    else if (!sameNode(current, node)) from.replaceChild(node, current);
    else if (current instanceof Element) patchElement(current, node as Element);
    else if (current.nodeValue !== node.nodeValue) current.nodeValue = node.nodeValue;
  });
  for (const extra of old.slice(wanted.length)) extra.remove();
}

/** The same element as before: its tag, and what names it (id, type, data attributes). */
function sameNode(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
  if (!(a instanceof Element)) return true;
  const named = (el: Element) =>
    [...el.attributes]
      .filter((x) => x.name === 'id' || x.name === 'type' || x.name.startsWith('data-'))
      .map((x) => `${x.name}=${x.value}`)
      .sort()
      .join('\n');
  return named(a) === named(b as Element);
}

function patchElement(current: Element, next: Element): void {
  const keepsOpen = (name: string) => name === 'open' && current.tagName === 'DETAILS';
  for (const { name } of [...current.attributes]) if (!next.hasAttribute(name) && !keepsOpen(name)) current.removeAttribute(name);
  for (const { name, value } of [...next.attributes]) {
    if (current.getAttribute(name) !== value && !keepsOpen(name)) current.setAttribute(name, value);
  }
  if (current.tagName === 'TEXTAREA') {
    const [field, value] = [current as HTMLTextAreaElement, (next as HTMLTextAreaElement).value];
    if (field.value !== value) field.value = value;
    return;
  }
  patchChildren(current, next);
  // What was typed or picked lives in the property, which the attributes no longer move.
  if (current.tagName === 'SELECT') {
    const [field, value] = [current as HTMLSelectElement, (next as HTMLSelectElement).value];
    if (field.value !== value) field.value = value;
  } else if (current.tagName === 'INPUT') {
    const field = current as HTMLInputElement;
    if (field.type === 'checkbox' || field.type === 'radio') field.checked = next.hasAttribute('checked');
    else {
      // A file input's value can only be cleared.
      const value = field.type === 'file' ? '' : (next.getAttribute('value') ?? '');
      if (field.value !== value) field.value = value;
    }
  }
}

/** Like `insertAdjacentHTML`, for `SafeHtml` only. */
export function insertHtml(el: Element, position: InsertPosition, markup: SafeHtml): void {
  // eslint-disable-next-line no-restricted-syntax -- the sink itself
  el.insertAdjacentHTML(position, markup.value);
}
