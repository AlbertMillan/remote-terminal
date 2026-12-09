import { html, joinHtml, type SafeHtml } from './html-utils.js';

/**
 * The factory board's markdown: an agent's own short text (a summary page, a build
 * report), rendered with every character escaped. Its own module so the drawer's
 * metrics parts (factory-metrics.ts) use it without importing the board.
 */

/**
 * A line's inline markdown: `code` and **bold** (also __bold__), everything
 * escaped. An unclosed marker stays as typed.
 */
export function renderInline(text: string): SafeHtml {
  const parts: SafeHtml[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__/g;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > at) parts.push(html`${text.slice(at, m.index)}`);
    parts.push(m[1] !== undefined ? html`<code>${m[1]}</code>` : html`<b>${m[2] ?? m[3]}</b>`);
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push(html`${text.slice(at)}`);
  return joinHtml(parts);
}

/**
 * A summary page's markdown, as blocks: headings, bullets, paragraphs and
 * fenced code, with inline code and bold (renderInline). The page is the agent's
 * own short text, so this is all it needs; everything is escaped (html``),
 * nothing is trusted.
 */
export function renderMarkdown(text: string): SafeHtml {
  const out: SafeHtml[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  const flush = () => {
    if (list.length > 0) out.push(html`<ul>${list.map((li) => html`<li>${renderInline(li)}</li>`)}</ul>`);
    list = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (code) {
      if (/^```/.test(line)) {
        out.push(html`<pre class="fb-pre">${code.join('\n')}</pre>`);
        code = null;
      } else code.push(line);
      continue;
    }
    if (/^```/.test(line)) {
      flush();
      code = [];
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      out.push(html`<h4>${renderInline(heading[1])}</h4>`);
    } else if (bullet) {
      list.push(bullet[1]);
    } else if (line.trim()) {
      flush();
      out.push(html`<p>${renderInline(line)}</p>`);
    } else flush();
  }
  flush();
  if (code) out.push(html`<pre class="fb-pre">${code.join('\n')}</pre>`);
  return joinHtml(out);
}
