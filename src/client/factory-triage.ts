import { html, type SafeHtml } from './html-utils.js';
import { clock } from './factory-metrics.js';
import { renderMarkdown } from './factory-markdown.js';
import type { FactoryBoard, FactoryBoardUnit, FactoryCheckSeverity, FactoryFiled, FactoryReporter } from '../shared/protocol.js';

/**
 * Triage on the factory board (project/factory-triage-list.md): the column folded
 * into counts by source, the list grouped by source with duplicates folded into one
 * ×N row, and the drawer that steps through that list. Markup and the fold only;
 * the board (factory-board.ts) holds the state and sends the actions.
 */

export type TriageFilter = 'all' | 'important' | 'dup';

/** One row of the list: an item, with the other members of its duplicate group behind it. */
export interface TriageRow {
  /** The most severe member: what the row shows and opens. */
  unit: FactoryBoardUnit;
  /** Every member waiting in triage, `unit` first. */
  members: FactoryBoardUnit[];
}

export interface TriageGroup {
  label: string;
  projectCwd: string;
  projectName: string;
  /** Items, each folded duplicate counted, so the groups add up to the column's count. */
  count: number;
  rows: TriageRow[];
}

export const SEVERITY_LABEL: Record<FactoryCheckSeverity, string> = { critical: 'Critical', important: 'Important', nice: 'Nice' };
const SEVERITIES: FactoryCheckSeverity[] = ['critical', 'important', 'nice'];

/** Critical first; an item with no severity (a feature, not a finding) last. */
function severityRank(u: FactoryBoardUnit): number {
  const s = u.filed?.severity;
  return s ? SEVERITIES.indexOf(s) : SEVERITIES.length;
}

/** "src/a.ts:12", or the file alone. */
export function filedPlace(f: FactoryFiled): string {
  if (!f.file) return '';
  return f.line !== null ? `${f.file}:${f.line}` : f.file;
}

/** The place as a row shows it: the file's name and line, without its folders. */
function shortPlace(f: FactoryFiled): string {
  return filedPlace(f).split('/').pop() ?? '';
}

/** The unit a report came from, as the board names it: a track by name, an item by id. */
function unitName(unitId: string | null): string {
  if (!unitId) return '';
  return unitId.startsWith('track:') ? unitId.slice('track:'.length) : unitId.startsWith('lane:') ? unitId.split(':').slice(1).join(' lane ') : unitId;
}

/** Where an item came from, which groups the list: "Review of X", the unit or session that filed it, "Added by you". */
export function triageGroupLabel(f: FactoryFiled | null): string {
  if (!f) return 'No source recorded';
  const first = f.reporters[0];
  if (f.source === 'review') return `Review of ${unitName(first?.unitId ?? null) || first?.fromFeatures.join(', ') || 'a unit'}`;
  if (f.source === 'bug') return 'Bug reports';
  if (f.source === 'intake') return 'Added by you';
  // An old row names no unit, only the feature it was found on.
  return first?.sessionName ?? (unitName(first?.unitId ?? null) || (first?.fromFeatures.length ? `Found on ${first.fromFeatures.join(', ')}` : 'An agent'));
}

/** A backlog item's context line: the reporters of a duplicate group, then where the issue is. */
export function triageSource(f: FactoryFiled): string {
  const place = shortPlace(f);
  if (f.reporters.length > 1) {
    const who = [...new Set(f.reporters.map((r) => r.sessionName ?? (unitName(r.unitId) || r.source)))];
    return [who.join(', '), place].filter(Boolean).join(' · ');
  }
  return place || (f.reporters[0]?.fromFeatures.length ? `found on ${f.reporters[0].fromFeatures.join(', ')}` : '');
}

/** One report in a line: source, unit and step, the session that filed it. */
export function reporterLine(r: FactoryReporter): string {
  const what = r.source === 'review' ? 'review' : r.source === 'intake' ? 'Add work' : r.source === 'bug' ? 'bug report' : 'filed by an agent';
  const where = [unitName(r.unitId), r.stage].filter(Boolean).join(' · ');
  const session = r.sessionName ? `session ${r.sessionName}` : '';
  return [what, where, session].filter(Boolean).join(' · ');
}

/** "10 Dec · 20:24", local time; '' when unknown. */
export function filedWhen(iso: string | undefined): string {
  const d = new Date(iso ?? '');
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} · ${clock(iso as string)}`;
}

/** The item's ids: its own, then its duplicates', as the copy icon copies them. */
export function triageIds(u: FactoryBoardUnit): string[] {
  const own = u.featureIds[0] ?? u.unitId;
  return [own, ...(u.filed?.duplicates ?? []).filter((id) => id !== own)];
}

// --- The fold ------------------------------------------------------------------

/**
 * The triage items grouped by source, each duplicate group one row under its most
 * severe member's source. Groups with the worst item first, then the larger ones;
 * the drawer's ‹ › walks the rows in this same order. Held items are in none of them:
 * the board shows those as cards of their own, to release rather than judge.
 */
export function triageGroups(units: FactoryBoardUnit[], filter: TriageFilter = 'all'): TriageGroup[] {
  const items = units.filter((u) => u.triage && !u.held).sort((a, b) => severityRank(a) - severityRank(b));
  const idKey = (u: FactoryBoardUnit, id: string) => `${u.projectCwd}|${id}`;
  const byId = new Map(items.map((u) => [idKey(u, u.featureIds[0] ?? u.unitId), u]));
  const folded = new Set<FactoryBoardUnit>();
  const groups = new Map<string, TriageGroup>();
  for (const unit of items) {
    if (folded.has(unit)) continue;
    const members = triageIds(unit)
      .map((id) => byId.get(idKey(unit, id)))
      .filter((m): m is FactoryBoardUnit => !!m && !folded.has(m));
    for (const m of members) folded.add(m);
    if (filter === 'important' && severityRank(unit) > SEVERITIES.indexOf('important')) continue;
    if (filter === 'dup' && triageIds(unit).length < 2) continue;
    const label = triageGroupLabel(unit.filed);
    const key = `${unit.projectCwd}|${label}`;
    const group = groups.get(key) ?? { label, projectCwd: unit.projectCwd, projectName: unit.projectName, count: 0, rows: [] };
    group.rows.push({ unit, members });
    group.count += members.length;
    groups.set(key, group);
  }
  const worst = (g: TriageGroup) => severityRank(g.rows[0].unit);
  return [...groups.values()].sort((a, b) => worst(a) - worst(b) || b.count - a.count);
}

/** The list as one run of rows, in the order it shows them. */
export function triageRows(units: FactoryBoardUnit[], filter: TriageFilter): TriageRow[] {
  return triageGroups(units, filter).flatMap((g) => g.rows);
}

/** The rows ‹ › walks: the filtered list, or the whole one when the open item is not in it. */
export function triageWalk(units: FactoryBoardUnit[], filter: TriageFilter, key: string): { rows: TriageRow[]; at: number; filter: TriageFilter } {
  const find = (f: TriageFilter) => {
    const rows = triageRows(units, f);
    return { rows, at: rows.findIndex((r) => r.members.some((m) => m.key === key)), filter: f };
  };
  const shown = find(filter);
  return shown.at >= 0 || filter === 'all' ? shown : find('all');
}

/**
 * The board without the triage items the user just settled: an accept or dismiss
 * still in its undo window, or one sent whose board has not come back yet. They
 * leave their duplicates' ×N too.
 */
export function withoutSettled(data: FactoryBoard, settled: ReadonlySet<string>): FactoryBoard {
  const gone = data.units.filter((u) => u.triage && settled.has(u.key));
  if (gone.length === 0) return data;
  const goneIds = new Set(gone.map((u) => `${u.projectCwd}|${u.featureIds[0] ?? u.unitId}`));
  return {
    ...data,
    units: data.units
      .filter((u) => !gone.includes(u))
      .map((u) =>
        u.filed && u.filed.duplicates.some((id) => goneIds.has(`${u.projectCwd}|${id}`))
          ? { ...u, filed: { ...u.filed, duplicates: u.filed.duplicates.filter((id) => !goneIds.has(`${u.projectCwd}|${id}`)) } }
          : u
      ),
  };
}

// --- Markup --------------------------------------------------------------------

function severityBadge(u: FactoryBoardUnit): SafeHtml {
  const s = u.filed?.severity;
  if (s) return html`<span class="fb-sev ${s}">${SEVERITY_LABEL[s]}</span>`;
  return u.filed?.source === 'bug' ? html`<span class="fb-sev bug">Bug</span>` : html`<span class="fb-sev">Feature</span>`;
}

/** Where a row's item is: a finding's file, or how many images a bug report came with. */
function rowPlace(u: FactoryBoardUnit): string {
  if (u.filed?.source !== 'bug') return u.filed ? shortPlace(u.filed) : '';
  const n = u.detail.filedImages.length;
  return n > 0 ? `${n} image${n === 1 ? '' : 's'}` : '';
}

function dupBadge(u: FactoryBoardUnit): SafeHtml | '' {
  const ids = triageIds(u);
  return ids.length > 1 ? html`<span class="fb-dup" title="${ids.join(', ')}">×${ids.length}</span>` : '';
}

/** The board's Triage column: counts by source, then by severity, and the way to the list. */
export function renderTriageColumn(units: FactoryBoardUnit[]): SafeHtml {
  const groups = triageGroups(units).sort((a, b) => b.count - a.count);
  const severities = SEVERITIES.map((s) => ({ s, n: units.filter((u) => u.filed?.severity === s).length })).filter((x) => x.n > 0);
  return html`<div class="fb-tri" data-phone="tri">
    <ul>${groups.map((g) => html`<li title="${g.label} · ${g.projectName}"><span>${g.label}</span><b>${g.count}</b></li>`)}</ul>
    ${severities.length > 0 && html`<div class="fb-tri-sev">${severities.map(({ s, n }) => html`<span class="fb-sev ${s}">${n} ${SEVERITY_LABEL[s]}</span>`)}</div>`}
    <button type="button" class="btn-secondary fb-sm" data-fb="triage-list">Open list →</button>
  </div>`;
}

const FILTERS: { id: TriageFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'important', label: 'Important' },
  { id: 'dup', label: '×N' },
];

/** The list that takes the columns' place: a row per item under its source, and the filter. */
export function renderTriageList(units: FactoryBoardUnit[], filter: TriageFilter, openKey: string | null): SafeHtml {
  const triage = units.filter((u) => u.triage && !u.held);
  const groups = triageGroups(triage, filter);
  // The project only says something when there is more than one; two folders of one name show their parent's too.
  const projects = new Map(triage.map((u) => [u.projectCwd, u.projectName]));
  const projectLabel = (g: TriageGroup) =>
    [...projects.values()].filter((name) => name === g.projectName).length > 1 ? g.projectCwd.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : g.projectName;
  const row = ({ unit: u, members }: TriageRow) => html`<button type="button" class="fb-trow${members.some((m) => m.key === openKey) ? ' open' : ''}" data-unit-key="${u.key}">
      ${severityBadge(u)}<span class="fb-trow-title">${u.title}</span><code title="${u.filed ? filedPlace(u.filed) : ''}">${rowPlace(u)}</code><span class="fb-trow-dup">${dupBadge(u)}</span>
    </button>`;
  return html`<div class="fb-tl">
    <div class="fb-tl-head">
      <button type="button" class="btn-secondary fb-sm" data-fb="triage-board">← Board</button>
      <h3>Triage <em>${triage.length}</em></h3>
      <span class="fb-grow"></span>
      <div class="fb-seg" role="group" aria-label="Filter">${FILTERS.map(
        (f) => html`<button type="button" data-fb="triage-filter" data-filter="${f.id}" aria-pressed="${String(f.id === filter)}">${f.label}</button>`
      )}</div>
    </div>
    ${groups.length === 0 && html`<div class="fb-col-empty">${triage.length === 0 ? 'Nothing to triage.' : filter === 'dup' ? 'No ×N items.' : 'Nothing important.'}</div>`}
    ${groups.map((g) => html`<section class="fb-tg"><h4>${g.label} <em>${g.count}</em>${projects.size > 1 && html`<span class="fb-path">${projectLabel(g)}</span>`}</h4>${g.rows.map(row)}</section>`)}
  </div>`;
}

type CopyButton = (text: string, label?: string, title?: string) => SafeHtml | '';

/** The drawer's crumb and title: ‹ n of m ›, the source, the ids, when it was filed. */
export function renderTriageHead(u: FactoryBoardUnit, units: FactoryBoardUnit[], filter: TriageFilter, copyButton: CopyButton): SafeHtml {
  const { rows, at } = triageWalk(units, filter, u.key);
  const ids = triageIds(u);
  const own = u.filed?.reporters[0];
  const when = filedWhen(own?.at);
  return html`<div class="fb-dhead fb-tri-head">
      ${!u.held && html`<span class="fb-pager"><button type="button" class="btn-secondary fb-sm" data-fb="triage-step" data-step="-1" aria-label="Previous" ${at <= 0 ? 'disabled' : ''}>‹</button><span>${at + 1} of ${rows.length}</span><button type="button" class="btn-secondary fb-sm" data-fb="triage-step" data-step="1" aria-label="Next" ${at < 0 || at >= rows.length - 1 ? 'disabled' : ''}>›</button></span>`}
      <span class="fb-path" title="${own ? reporterLine(own) : ''}">${triageGroupLabel(u.filed)} · ${u.projectName}</span>
      ${copyButton(ids.join(' '), ids.length > 1 ? `${ids[0]} ×${ids.length}` : ids[0])}
    </div>
    <h3>${u.title}</h3>
    ${when && html`<div class="fb-chips"><span class="fb-chip">${when}</span></div>`}`;
}

function renderImages(u: FactoryBoardUnit, images: string[]): SafeHtml | '' {
  if (images.length === 0) return '';
  const url = (image: string) =>
    `/api/factory/items/${encodeURIComponent(u.featureIds[0] ?? u.unitId)}/images/${encodeURIComponent(image)}?cwd=${encodeURIComponent(u.projectCwd)}`;
  return html`<div class="fb-imgs">${images.map(
    (image, i) => html`<a href="${url(image)}" target="_blank" rel="noopener" data-image="${image}" aria-label="Image ${i + 1} of ${images.length}, full size"><img src="${url(image)}" alt="" loading="lazy"></a>`
  )}</div>`;
}

/** A bug report as it was filed: the description as written (no markdown), its images, its context. */
function renderReport(u: FactoryBoardUnit, text: string): SafeHtml {
  const { filedImages: images, filedContext: context } = u.detail;
  return html`<p class="fb-tri-report">${text}</p>
    ${renderImages(u, images)}
    ${context.length > 0 && html`<details class="br-ctx" open><summary>Context</summary><dl>${context.map((c) => html`<dt>${c.label}</dt><dd>${c.value}</dd>`)}</dl></details>`}`;
}

/** The size an accept is sent with; `auto` keeps the one the item was filed with. */
export type AcceptSize = 'auto' | 'small' | 'normal';

const SIZES: { id: AcceptSize; label: string; title: string }[] = [
  { id: 'auto', label: 'Auto', title: 'The size it was filed with' },
  { id: 'small', label: 'Quick', title: 'Skips shaping, self-review and the summary; review still runs' },
  { id: 'normal', label: 'Full', title: 'Every step' },
];

/** The drawer's body: the finding, its reports once merged, the other items of its group, the actions. */
export function renderTriageItem(u: FactoryBoardUnit, units: FactoryBoardUnit[], busy: boolean, size: AcceptSize = 'auto'): SafeHtml {
  const filed = u.filed;
  const detail = u.detail.filedDetail ?? '';
  const images = u.detail.filedImages ?? [];
  const others = triageIds(u).slice(1);
  const off = busy ? 'disabled' : '';
  return html`${u.held && html`<p>Nothing runs until you release it.</p>`}
    ${(filed?.severity || filed?.file || detail || images.length > 0) && html`<div class="fb-sec-head"><h4>The issue</h4></div>
      ${(filed?.severity || filed?.file) && html`<div class="fb-chips">${filed?.severity && severityBadge(u)}${filed?.file && html`<code class="fb-tri-file">${filedPlace(filed)}</code>`}</div>`}
      ${detail && filed?.source === 'bug'
        ? renderReport(u, detail)
        : html`${detail && html`<div class="fb-md fb-tri-body">${renderMarkdown(detail)}</div>`}${renderImages(u, images)}`}`}
    ${(u.detail.filedMergedImages ?? []).map(
      (m) => html`<div class="fb-sec-head"><h4>Images from merged <code>${m.featureId}</code>${m.title && ` ${m.title}`}</h4></div>
      ${renderImages(u, m.images)}`
    )}
    ${filed && filed.reporters.length > 1 && html`<div class="fb-sec-head"><h4>${filed.reporters.length} reports</h4></div>
      <ul class="fb-reports">${filed.reporters.map(
        (r) => html`<li><span class="fb-path">${filedWhen(r.at)}</span><span>${reporterLine(r)}</span><span class="fb-path">${r.featureId}</span></li>`
      )}</ul>`}
    ${others.length > 0 && html`<div class="fb-sec-head"><h4>×${others.length + 1}</h4></div>
      <div class="fb-tri-dups"><ul>${others.map((id) => {
        const other = units.find((x) => x.triage && x.projectCwd === u.projectCwd && x.featureIds[0] === id);
        return html`<li>${other ? html`<button type="button" class="fb-link" data-unit-key="${other.key}"><b>${id}</b> ${other.title}</button>` : html`<b>${id}</b>`}</li>`;
      })}</ul>
        <div class="fb-tri-dup-acts">
          <button type="button" class="btn-secondary fb-sm" data-fb="triage" data-action="merge" ${off}>Merge into this one</button>
          <button type="button" class="btn-secondary fb-sm" data-fb="triage" data-action="separate" ${off}>Not a duplicate</button>
        </div></div>`}
    <div class="fb-acts">
      <button type="button" class="btn-primary" data-fb="triage" data-action="accept" ${off}>${u.held ? 'Release' : 'Accept'}</button>
      <div class="fb-seg" role="group" aria-label="Size">${SIZES.map(
        (s) => html`<button type="button" data-fb="triage-size" data-size="${s.id}" title="${s.title}" aria-pressed="${String(s.id === size)}">${s.label}</button>`
      )}</div>
      <button type="button" class="btn-secondary" data-fb="triage" data-action="backlog" ${off}>Backlog</button>
      <button type="button" class="btn-secondary" data-fb="view" data-view="resolve">Resolve…</button>
      <span class="fb-grow"></span>
      <button type="button" class="btn-secondary fb-danger" data-fb="triage" data-action="dismiss" ${off}>Dismiss</button>
    </div>`;
}

// --- Settling with an undo -------------------------------------------------------

/** How long the toast offers Undo before the action is sent. */
export const UNDO_MS = 10_000;

interface SettlerHost {
  /** What is hidden changed: fold the board again and render. */
  changed(): void;
  /** The server refused: the item is back in triage, and the user has to know why. */
  failed(message: string): void;
  /** Sent: fetch the board. */
  sent(): void;
}

/**
 * Accept, Backlog and Dismiss with an undo. The item leaves the board at once, but
 * the request waits until the toast goes, the next item is settled or the board
 * closes: a dismiss deletes the item's PROJECT.md line in a commit and an accept may
 * start an agent within seconds, so undoing after the request could not put back
 * exactly what was there. Leaving the page sends it (`leaving`: the request must
 * outlive the page).
 */
export class TriageSettler {
  private pending: { key: string; label: string; send: (leaving: boolean) => Promise<string | null> } | null = null;
  /** Items hidden from triage: undoable, on their way, or sent but not yet in a fetched board. */
  private readonly settled = new Set<string>();
  /** Those of `settled` the server has answered: a board asked for since then is right about them. */
  private readonly answered = new Set<string>();
  private inFlight: Promise<unknown> = Promise.resolve();
  private timer: number | null = null;

  constructor(private readonly host: SettlerHost) {}

  /** The toast's text while an action can still be undone; null otherwise. */
  undoable(): string | null {
    return this.pending?.label ?? null;
  }

  /** Unit keys to leave out of triage (withoutSettled()). */
  keys(): ReadonlySet<string> {
    return this.settled;
  }

  /** Hide an item now and send it later. `send` resolves to a refusal's message, or null. */
  settle(key: string, label: string, send: (leaving: boolean) => Promise<string | null>): void {
    void this.flush();
    this.pending = { key, label, send };
    this.settled.add(key);
    this.timer = window.setTimeout(() => void this.flush(), UNDO_MS);
  }

  /** Hide an item whose action was already sent (Resolve, which has no undo). */
  drop(key: string): void {
    this.settled.add(key);
    this.answered.add(key);
  }

  /** Take the pending action back; returns the item's key. */
  undo(): string | null {
    const p = this.take();
    if (p) this.settled.delete(p.key);
    return p?.key ?? null;
  }

  /** Send the pending action now. Resolves once every one sent so far is answered. */
  async flush(leaving = false): Promise<void> {
    const p = this.take();
    if (p) {
      const sent = p.send(leaving).then((refused) => {
        if (refused === null) {
          this.answered.add(p.key);
          return this.host.sent();
        }
        this.settled.delete(p.key);
        this.host.failed(refused);
      });
      this.inFlight = Promise.all([this.inFlight, sent]);
      this.host.changed();
    }
    await this.inFlight;
  }

  /**
   * Call as a board is asked for, and what it returns once that board is in: it stops
   * hiding the items answered before the ask, so one sent back to triage shows again.
   * A board asked for earlier may still hold an item as it was.
   */
  fetching(): () => void {
    const known = [...this.answered];
    return () => {
      for (const key of known) {
        this.answered.delete(key);
        this.settled.delete(key);
      }
    };
  }

  private take(): TriageSettler['pending'] {
    const p = this.pending;
    this.pending = null;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    return p;
  }
}
