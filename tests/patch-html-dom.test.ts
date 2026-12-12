// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { html, patchHtml, setHtml, type SafeHtml } from '../src/client/html-utils.js';

/** patchHtml: what setHtml would give, with everything unchanged left in place. */

let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
});

const same = (markup: SafeHtml) => {
  const fresh = document.createElement('div');
  setHtml(fresh, markup);
  expect(root.innerHTML).toBe(fresh.innerHTML);
};

describe('patchHtml', () => {
  it('ends with the same markup as setHtml, whatever was there', () => {
    const steps = [
      html`<h4>Tests</h4><p class="a">one</p>`,
      html`<h4 title="x">Tests</h4><p>two <b>2</b></p><ul><li>a</li><li>b</li></ul>`,
      html`text only`,
      html`<ul><li data-k="b">b</li></ul>`,
      html``,
    ];
    for (const markup of steps) {
      patchHtml(root, markup);
      same(markup);
    }
  });

  it('keeps unchanged nodes, an Output the user opened, and one they closed', () => {
    const view = (time: string) =>
      html`<span class="t">${time}</span><details id="o"><summary>Output</summary><pre>log</pre></details><details id="p" open><summary>x</summary></details>`;
    setHtml(root, view('1s'));
    const pre = root.querySelector('pre')!;
    const log = pre.firstChild;
    root.querySelector<HTMLDetailsElement>('#o')!.open = true;
    root.querySelector<HTMLDetailsElement>('#p')!.open = false;
    patchHtml(root, view('2s'));
    expect(root.querySelector('.t')!.textContent).toBe('2s');
    expect(root.querySelector('pre')).toBe(pre);
    expect(pre.firstChild).toBe(log);
    expect(root.querySelector<HTMLDetailsElement>('#o')!.open).toBe(true);
    expect(root.querySelector<HTMLDetailsElement>('#p')!.open).toBe(false);
  });

  it('never turns one card into another', () => {
    setHtml(root, html`<div data-unit-key="a"><details><summary>A</summary></details></div>`);
    const a = root.firstElementChild;
    root.querySelector('details')!.open = true;
    patchHtml(root, html`<div data-unit-key="b"><details><summary>B</summary></details></div>`);
    expect(root.firstElementChild).not.toBe(a);
    expect(root.querySelector('details')!.open).toBe(false);
  });

  it("sets a field to what its markup says, typed or not, and leaves one that already says it", () => {
    const form = (text: string, pick: string, on: boolean) => html`<textarea>${text}</textarea><input type="text" value="${text}"><input type="checkbox" ${on ? 'checked' : ''}><select>${['x', 'y'].map((v) =>
      v === pick ? html`<option value="${v}" selected>${v}</option>` : html`<option value="${v}">${v}</option>`
    )}</select>`;
    setHtml(root, form('', 'x', false));
    const area = root.querySelector('textarea')!;
    const [input, box] = [...root.querySelectorAll('input')];
    const select = root.querySelector('select')!;
    area.value = 'typed';
    input.value = 'typed';
    box.checked = true;
    select.value = 'y';
    // The caller captured the drafts, so the markup carries them: nothing moves.
    patchHtml(root, form('typed', 'y', true));
    expect([area.value, input.value, box.checked, select.value]).toEqual(['typed', 'typed', true, 'y']);
    expect(root.querySelector('select')).toBe(select);
    // Sent: the drafts are cleared, though the first markup said the same.
    patchHtml(root, form('', 'x', false));
    expect([area.value, input.value, box.checked, select.value]).toEqual(['', '', false, 'x']);
  });
});
