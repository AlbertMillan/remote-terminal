import { html, joinHtml, patchHtml, raw, setHtml, type SafeHtml } from './html-utils.js';
import { requestJson, failureMessage } from './api.js';
import { AddAttachments, pastesText } from './factory-add-attachments.js';
import { dragHasFiles, filesFromTransfer } from './pasted-file.js';
import { isClaimAction, renderClaimActions, runClaimAction } from './factory-claims.js';
import { formatCost, formatTokens, shortAge } from './format.js';
import { copyText } from './clipboard.js';
import { BOARD_COLUMNS, boardColumn, type BoardColumn, cardHeadline, cardState, copyIdOf, isDefaultModel, modelLabel, stepBar, unitModel } from './factory-workflow.js';
import { renderBuildReports, renderFixRounds, renderReportGate, renderRuns, renderStepper } from './factory-metrics.js';
import { MockupDrawer, isMockupPark } from './factory-mockup.js';
import { renderMarkdown } from './factory-markdown.js';
import { ManagerLog, renderManagerAsk, renderManagerChip, renderManagerOn, type LogFilter } from './factory-manager-log.js';
import { isFailurePark, renderCardStatus, renderFailureLine, renderPauseBar, renderPauseSwitch } from './factory-status.js';
import { liveVerify, renderVerifyCard, renderVerifyDrawer } from './factory-verify.js';
import {
  renderTriageColumn,
  renderTriageHead,
  renderTriageItem,
  renderTriageList,
  SEVERITY_LABEL,
  TriageSettler,
  triageRows,
  triageSource,
  triageWalk,
  withoutSettled,
  type AcceptSize,
  type TriageFilter,
} from './factory-triage.js';
// Re-exported: the board's tests and older callers import them from here.
export { renderInline, renderMarkdown } from './factory-markdown.js';
import {
  assignmentOf,
  canSplitByHand,
  initialDraft,
  laneLabel,
  renderSplitEditor,
  renderSplitVerdict,
  type LaneDraft,
} from './factory-lanes.js';
import type {
  FactoryBoard,
  FactoryBoardUnit,
  FactoryMergeSummary,
  FactoryQuestion,
  FactoryReport,
  FactoryBacklogItem,
  FactoryCheckFinding,
  FactoryCheckResult,
  FactoryCheckSeverity,
  FactoryDiffAreas,
  FactoryLimitInfo,
  FactoryUnitMetrics,
} from '../shared/protocol.js';

/**
 * The factory board (project/code-factory.md, item 7): the main-area view the
 * Factory overlay's "Open board" leads to. Six columns — intake, ready,
 * running, review, merging, done today — and a drawer per card: an escalated
 * review with its summary page (Approve / Request changes / Open diff), a
 * shaping question with its options and default, a triage card (accept /
 * backlog / dismiss), a running track's features, a merge entry with its
 * resolver or park state. Add work files free-form text through intake, and
 * the morning report says what landed, what stalls and what it cost since you
 * last opened the board.
 *
 * Data: GET /api/factory/board, fetched on open and again on every pushed
 * `factory.summary` while the board is on screen — never polled. `render()`
 * replaces the board and the drawer wholesale; drafts (a note, an answer, Add
 * work's text) are captured before and restored after, with the focus.
 *
 * Routes it calls that the factory's other half serves: POST /api/factory/add,
 * /api/factory/items/:id/answer and /api/factory/triage/:id. Its own (server
 * factory/board-routes.ts): board, report, summary, diff, release, merge retry.
 */

/** When this browser last opened the board: the morning report counts from here. */
export const LAST_OPENED_KEY = 'factoryBoardLastOpened';

/** A unit drawer's view; `lanes` is Split by hand (factory-lanes.ts). */
type UnitView = 'main' | 'summary' | 'diff' | 'changes' | 'cancel' | 'lanes' | 'resolve';

/** The tabs of a unit's main view (project/factory-board-v2.md); Decision only while a review waits for you. */
type UnitTab = 'overview' | 'runs' | 'decision';

type Drawer =
  | { kind: 'unit'; key: string; view: UnitView; tab: UnitTab | null }
  | { kind: 'merge'; id: string }
  | { kind: 'backlog' }
  | { kind: 'cancelled' }
  | { kind: 'add' };

/**
 * What POST /api/factory/add answers (server factory/intake.ts): the features
 * it filed, all into the request's track. A refusal (400/422) carries `error`,
 * read by failureMessage() like every route's.
 */
interface AddResult {
  features: { id: string; title: string; requirements: string[]; mockupFirst: boolean; size: 'small' | 'normal' }[];
}

/** Add work's Depth: intake's guess, or an override. The values are the route's `size` (POST /api/factory/add). */
const ADD_SIZES: { value: string; label: string; title: string }[] = [
  { value: 'auto', label: 'Auto', title: 'Intake picks Quick or Thorough per item' },
  { value: 'small', label: 'Quick', title: 'Skips shaping, self-review and the summary; review still runs' },
  { value: 'normal', label: 'Thorough', title: 'Every step' },
];

/** Add work's project list: the name, plus the folder's last two segments where two projects share it. */
export function projectLabels(projects: { cwd: string; name: string }[]): string[] {
  const tail = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).slice(-2).join(cwd.includes('\\') ? '\\' : '/');
  return projects.map((p) => {
    const same = projects.filter((o) => o.name === p.name);
    if (same.length < 2) return p.name;
    // Two checkouts can share even those (C:\a\x\y, D:\b\x\y): then the whole path.
    return `${p.name} · ${same.filter((o) => tail(o.cwd) === tail(p.cwd)).length > 1 ? p.cwd : tail(p.cwd)}`;
  });
}

/** How often the open board re-renders so the cards' ages keep counting. */
const AGE_TICK_MS = 60_000;

const SMALL_TITLE ='Small item: no shaping, self-review or summary; the reviewer still checks it';

interface Notice {
  text: string;
  error: boolean;
}

export interface FactoryBoardHost {
  /** Take the main area: hide the terminal, welcome screen, Projects and Overview views. */
  takeMainArea(): void;
  /** Leave: back to the terminal of the attached session, or the welcome screen. */
  returnToMain(): void;
  /** The overlay hides while the board is up; re-check after a change. */
  syncOverlay(): void;
  /** Show a session's terminal (a claimed unit's "Open terminal"); a parked one is revived. */
  openSession?(sessionId: string): void;
  /** The session's row is still in the sidebar. */
  sessionExists?(sessionId: string): boolean;
  /** The folder on screen: the open project's, else the attached session's (may be a track's worktree). */
  currentFolder?(): string | null;
  /** Settings, on its Factory tab: the header's agents chip and the ⋯ menu's Settings open it. */
  openSettings?(): void;
  /** A new terminal session in `cwd` (the drawer's Live block, "open a terminal here"). */
  openTerminal?(cwd: string, name: string): void;
}

/** The phone board's one column (project/factory-board-trims.md): the switcher's choices. */
export type PhoneColumn = 'tri' | 'you' | 'run' | 'done';

const PHONE_COLUMNS: { id: PhoneColumn; label: string; empty: string }[] = [
  { id: 'tri', label: 'Triage', empty: 'Nothing to triage.' },
  { id: 'you', label: 'Needs you', empty: 'Nothing needs you.' },
  { id: 'run', label: 'Running', empty: 'Nothing running.' },
  { id: 'done', label: 'Done', empty: 'Nothing merged today.' },
];

/** What the needs bar's Next walks: a unit's drawer, or a loose merge entry's. */
type NeedsEntry = { kind: 'unit'; key: string } | { kind: 'merge'; id: string };

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: the report then counts from this visit only.
  }
}

/**
 * The one string the answer route takes: a single answer as given; several,
 * each labelled by its question (as the job board joined its answers).
 */
export function joinAnswers(questions: FactoryQuestion[], answers: string[]): string | null {
  if (answers.length === 0 || answers.some((a) => !a.trim())) return null;
  if (answers.length === 1) return answers[0].trim();
  return answers.map((a, i) => `${i + 1}) ${questions[i]?.question ?? ''}\n   ${a.trim()}`).join('\n');
}

/** The features intake filed, as POST /api/factory/add answers them; malformed entries are dropped. */
export function readAddResult(data: Record<string, unknown>): AddResult {
  const list = (Array.isArray(data.features) ? data.features : []) as unknown[];
  const features = list
    .filter((f): f is Record<string, unknown> => !!f && typeof f === 'object' && typeof (f as Record<string, unknown>).featureId === 'string')
    .map((f) => ({
      id: f.featureId as string,
      title: typeof f.title === 'string' ? f.title : (f.featureId as string),
      requirements: Array.isArray(f.requirements) ? f.requirements.filter((r): r is string => typeof r === 'string') : [],
      mockupFirst: f.mockupFirst === true,
      size: f.size === 'small' ? ('small' as const) : ('normal' as const),
    }));
  return { features };
}

export class FactoryBoardView {
  private data: FactoryBoard | null = null;
  /** The board as fetched; `data` is it without the triage items just settled (foldTriage()). */
  private fetched: FactoryBoard | null = null;
  /** The triage list shows in the columns' place, with its filter. */
  private triageList = false;
  private triageFilter: TriageFilter = 'all';
  /** The size picked beside Accept, by unit key; absent is Auto. */
  private acceptSizes = new Map<string, AcceptSize>();
  private readonly settler = new TriageSettler({
    changed: () => this.render(),
    failed: (text) => {
      this.notice = { text, error: true };
      this.foldTriage();
      this.render();
    },
    sent: () => {
      if (this.visible) void this.load();
    },
  });
  private error: string | null = null;
  private visible = false;
  private drawer: Drawer | null = null;
  /** The parked merge entry whose Discard asks for its reason and a confirmation. */
  private discarding: string | null = null;
  /** What hide() closed, for resume(). */
  private left: { drawer: Drawer | null; triageList: boolean; triageFilter: TriageFilter } | null = null;
  private summaries = new Map<string, string>();
  private summariesLoading = new Set<string>();
  private diffs = new Map<string, { stat: string; patch: string; truncated: boolean }>();
  /** GET /api/factory/metrics per unit key: fetched when its drawer opens, never on a board push. */
  private metrics = new Map<string, FactoryUnitMetrics>();
  private metricsError = new Map<string, string>();
  private metricsAsked = new Set<string>();
  /** The brief's changes by area per `areasKey()`, or why they could not be read. */
  private areas = new Map<string, FactoryDiffAreas | string>();
  private areasLoading = new Set<string>();
  /** Review findings filed to triage from Decision, by `<check id>:<finding index>`. */
  private filedFindings = new Map<string, { featureId: string; filed: boolean }>();
  /** Fix rounds opened or closed by hand, by check id; the rest follow the default. */
  private roundsOpen = new Map<number, boolean>();
  private drafts = new Map<string, string>();
  /** Split by hand's lane per feature, by `<project>|<track>`, while its editor is open. */
  private laneDrafts = new Map<string, LaneDraft>();
  private busy = false;
  private notice: Notice | null = null;
  private report: FactoryReport | null = null;
  /** The manager's decision log, in place of the columns while open (factory-manager-log.ts). */
  private managerLog = new ManagerLog(() => this.render());
  /** The last report loaded, kept after it is dismissed: the header's "Since …" button reopens it. */
  private lastReport: FactoryReport | null = null;
  /** The header's ⋯ menu (Settings, Backlog, Refresh) is open. */
  private menuOpen = false;
  /** The one column a phone shows; null until the user picks one (then Needs you if any, else Running). */
  private phoneCol: PhoneColumn | null = null;
  private addResult: AddResult | null = null;
  /** Add work's images, kept in the browser until it files (factory-add-attachments.ts). */
  private readonly attachments = new AddAttachments();
  private projects: { cwd: string; name: string }[] = [];
  /** What was on screen when the board opened: Add work starts on its project. */
  private openedFrom: string | null = null;
  /** The project Add work chose by itself; the user's own pick differs from it and is kept. */
  private addDefault = '';
  /** Add work just opened: the next render puts the caret in its text box. */
  private focusAdd = false;
  private loading: Promise<void> | null = null;
  private reloadQueued = false;
  /** Which drawer (and tab) is drawn: the same one is patched, not replaced (render()). */
  private drawnDrawer = '';
  /** Re-renders the open board each minute (park history's ages); null while hidden. */
  private ageTicker: number | null = null;
  /** An item parked at its mockup step: its drawer part and `mockup-*` actions (factory-mockup.ts). */
  private readonly mockup = new MockupDrawer({
    render: () => this.render(),
    act: (label, call, done) => this.act(label, call, done),
    post: (url, body) => this.post(url, body),
    busy: () => this.busy,
    draft: (key) => this.drafts.get(key) ?? '',
    clearDraft: (key) => this.clearDraft(key),
    notify: (text) => {
      this.notice = { text, error: true };
      this.render();
    },
    markdown: renderMarkdown,
  });

  constructor(private readonly host: FactoryBoardHost) {}

  isVisible(): boolean {
    return this.visible;
  }

  attach(): void {
    const root = document.getElementById('factory-board-view');
    root?.addEventListener('click', (event) => void this.onClick(event));
    // Add work's images: the picker, a paste into its drawer, a drop anywhere on the
    // board while it is open. Not only on the drawer: the board stays visible beside
    // it, and a drop the page doesn't take makes the browser navigate to the image.
    const adding = () => this.drawer?.kind === 'add';
    const addDrawer = () => document.getElementById('factory-drawer');
    root?.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement;
      // Split by hand: a feature moved to another lane, or held; the warnings follow.
      const laneFor = (input as HTMLElement).dataset?.laneFor;
      if (laneFor) {
        const u = this.drawer?.kind === 'unit' ? this.unit(this.drawer.key) : undefined;
        const draft = u ? this.laneDrafts.get(`${u.projectCwd}|${u.trackName}`) : undefined;
        if (draft) {
          draft[laneFor] = input.value;
          this.render();
        }
        return;
      }
      if (!input.matches?.('[data-fb-files]')) return;
      this.attachImages(Array.from(input.files ?? []));
      input.value = '';
    });
    root?.addEventListener('paste', (event) => {
      if (!adding() || !(event.target as HTMLElement).closest?.('#factory-drawer')) return;
      // Text wins: Office copies a bitmap of the text beside it (pastesText).
      if (pastesText(event.clipboardData)) return;
      const files = filesFromTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      this.attachImages(files);
    });
    root?.addEventListener('dragover', (event) => {
      if (!adding() || !dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      addDrawer()?.classList.add('fb-dropping');
    });
    root?.addEventListener('dragleave', (event) => {
      if (!(event.relatedTarget as HTMLElement | null)?.closest?.('#factory-drawer')) {
        addDrawer()?.classList.remove('fb-dropping');
      }
    });
    root?.addEventListener('drop', (event) => {
      if (!adding() || !dragHasFiles(event.dataTransfer)) return;
      event.preventDefault();
      addDrawer()?.classList.remove('fb-dropping');
      this.attachImages(filesFromTransfer(event.dataTransfer));
    });
    // On the document: a click re-renders the drawer and drops the focus to <body>, outside
    // the board, where a listener on the board never hears the key. Settings, open over the
    // board, takes its own Escape.
    document.addEventListener('keydown', (event) => {
      const settings = document.getElementById('settings-modal');
      const settingsOpen = !!settings && !settings.classList.contains('hidden');
      if (event.key === 'Escape' && this.visible && this.menuOpen && !settingsOpen) {
        this.menuOpen = false;
        this.render();
      } else if (event.key === 'Escape' && this.visible && this.drawer && !settingsOpen) {
        this.drawer = null;
        this.render();
      }
    });
    // A triage action still in its undo window goes out before the page does. A phone kills a
    // background tab with no pagehide, so hiding the page counts as leaving it.
    const leave = () => void this.settler.flush(true);
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') leave();
    });
    // The ⋯ menu closes on a click anywhere else, the board's own clicks included (onClick).
    document.addEventListener('click', (event) => {
      if (!this.menuOpen || (event.target as HTMLElement | null)?.closest?.('#factory-board-view')) return;
      this.menuOpen = false;
      this.render();
    });
  }

  /** Open the board, with a unit's drawer, or Add work. */
  async show(unitKey?: string, add = false): Promise<void> {
    const wasVisible = this.visible;
    this.visible = true;
    // Before takeMainArea(), which clears the selected project.
    if (!wasVisible) this.openedFrom = this.host.currentFolder?.() ?? null;
    this.host.takeMainArea();
    document.getElementById('factory-board-view')?.classList.remove('hidden');
    // A phone hides the terminal's key bar while the board is up (styles.css, body.fb-board-open).
    document.body.classList.add('fb-board-open');
    this.host.syncOverlay();
    if (unitKey) this.openUnit(unitKey);
    else if (add) this.openAdd();
    // The cards' ages ("build · 12m") and the pause bar's minutes keep counting between pushes.
    if (this.ageTicker === null) this.ageTicker = window.setInterval(() => this.render(), AGE_TICK_MS);
    this.render();
    const loads: Promise<void>[] = [this.load()];
    if (!wasVisible) loads.push(this.loadReport());
    await Promise.all(loads);
  }

  /** Open a triage item over the triage list, whose other rows ‹ › then walk. */
  async showInTriage(unitKey: string): Promise<void> {
    this.triageList = true;
    this.triageFilter = 'all';
    await this.show(unitKey);
  }

  /**
   * Open the board as hide() left it: the same drawer and list (Alt+F, factory-shortcut.ts).
   * With `unitKey`, on that unit's drawer; left on it already, its tab and half-written note stay.
   */
  async resume(unitKey?: string): Promise<void> {
    const left = this.visible ? null : this.left;
    if (unitKey && !(left?.drawer?.kind === 'unit' && left.drawer.key === unitKey)) return this.show(unitKey);
    if (left) {
      ({ drawer: this.drawer, triageList: this.triageList, triageFilter: this.triageFilter } = left);
      // As on any opening: fresh runs, and the caret back in Add work's text.
      if (left.drawer?.kind === 'unit') this.metricsAsked.delete(left.drawer.key);
      if (left.drawer?.kind === 'add') this.focusAdd = true;
    }
    await this.show();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.left = { drawer: this.drawer, triageList: this.triageList, triageFilter: this.triageFilter };
    if (this.ageTicker !== null) window.clearInterval(this.ageTicker);
    this.ageTicker = null;
    this.drawer = null;
    this.notice = null;
    this.menuOpen = false;
    this.triageList = false;
    this.triageFilter = 'all';
    // Its Undo goes with the board.
    void this.settler.flush();
    document.getElementById('factory-board-view')?.classList.add('hidden');
    document.body.classList.remove('fb-board-open', 'fb-drawer-open');
    this.host.syncOverlay();
  }

  /** A factory write was pushed: the open board fetches the detail again. */
  onSummary(): void {
    if (this.visible) void this.load();
  }

  async load(): Promise<void> {
    if (this.loading) {
      this.reloadQueued = true;
      return this.loading;
    }
    this.loading = (async () => {
      const arrived = this.settler.fetching();
      const res = await requestJson<FactoryBoard>('/api/factory/board');
      if (res.ok) {
        this.fetched = res.data;
        arrived();
        this.foldTriage();
        this.error = null;
      } else {
        this.error = failureMessage(res, 'Could not load the factory board');
      }
      this.render();
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
    if (this.reloadQueued) {
      this.reloadQueued = false;
      await this.load();
    }
  }

  /** The morning report since the last visit; this visit becomes the next one's start. */
  private async loadReport(): Promise<void> {
    const since = readStorage(LAST_OPENED_KEY);
    writeStorage(LAST_OPENED_KEY, new Date().toISOString());
    this.report = null;
    if (!since || Number.isNaN(Date.parse(since))) return;
    const res = await requestJson<FactoryReport>(`/api/factory/report?since=${encodeURIComponent(since)}`);
    if (!res.ok) return;
    const r = res.data;
    if (r.landed.length > 0 || r.stalls.length > 0 || r.totalTokens > 0) this.report = this.lastReport = r;
    this.render();
  }

  /** A unit's drawer, on its default tab; its runs and checks are fetched afresh. */
  private openUnit(key: string): void {
    this.drawer = { kind: 'unit', key, view: 'main', tab: null };
    // Asked again on every open: a drawer shows the runs as of when you opened it.
    this.metricsAsked.delete(key);
  }

  /** Called from render(), so a drawer opened before the board loaded still gets its metrics. */
  private ensureMetrics(unit: FactoryBoardUnit): void {
    if (this.metricsAsked.has(unit.key)) return;
    this.metricsAsked.add(unit.key);
    void this.loadMetrics(unit);
    void this.managerLog.loadUnit(unit.key, unit.projectCwd, unit.unitId);
  }

  /**
   * File review findings into triage (POST /api/factory/followups), at most
   * FOLLOWUPS_PER_REQUEST per request as the route takes them. Each filed id is kept
   * so its finding shows "Filed to triage as …" instead of the button.
   */
  private async fileFollowups(unit: FactoryBoardUnit, check: FactoryCheckResult, indexes: number[]): Promise<void> {
    const picked = indexes.filter((i) => check.findings[i] && check.findings[i].severity !== 'critical' && !this.filedFindings.has(findingKey(check, i)));
    if (this.busy || picked.length === 0) return;
    this.busy = true;
    this.notice = null;
    this.render();
    let filed = 0;
    let failure: string | null = null;
    for (let at = 0; at < picked.length && !failure; at += FOLLOWUPS_PER_REQUEST) {
      const chunk = picked.slice(at, at + FOLLOWUPS_PER_REQUEST);
      const res = await this.post('/api/factory/followups', {
        cwd: unit.projectCwd,
        // The feature the check reviewed (a track reviewed per feature), else the unit's: the
        // follow-up's discovered-from edges name only what it was found on.
        from: check.featureId ? [check.featureId] : unit.featureIds,
        unitId: unit.unitId,
        stage: check.step,
        items: chunk.map((i) => followupOf(check.findings[i])),
      });
      if (!res.ok) {
        failure = failureMessage(res, 'Filing the follow-ups failed');
        break;
      }
      for (const r of readFiledWork(res.data)) {
        const i = chunk[r.index];
        if (i === undefined) continue;
        this.filedFindings.set(findingKey(check, i), { featureId: r.featureId, filed: r.filed });
        filed++;
      }
    }
    this.busy = false;
    this.notice = failure
      ? { text: filed > 0 ? `${failure} (${filed} filed before it)` : failure, error: true }
      : { text: filed === 1 ? 'Filed to triage' : `${filed} follow-ups filed to triage`, error: false };
    this.render();
    if (filed > 0) await this.load();
  }

  private async loadMetrics(unit: FactoryBoardUnit): Promise<void> {
    const res = await requestJson<FactoryUnitMetrics>(
      `/api/factory/metrics?cwd=${encodeURIComponent(unit.projectCwd)}&unit=${encodeURIComponent(unit.unitId)}`
    );
    if (res.ok && isUnitMetrics(res.data)) {
      this.metrics.set(unit.key, res.data);
      this.metricsError.delete(unit.key);
    } else {
      this.metricsError.set(unit.key, res.ok ? 'The runs came back in a shape this page does not read' : failureMessage(res, 'Could not load the runs'));
    }
    // A triage item's earlier runs arrive just after ‹ › opened it.
    const step = (document.activeElement as HTMLElement | null)?.dataset?.step;
    this.render();
    if (step) this.focusPager(step);
  }

  private openAdd(): void {
    this.drawer = { kind: 'add' };
    this.addResult = null;
    this.focusAdd = true;
    // With nothing typed it opens on the current project again; a half-written item keeps its project.
    if (!this.drafts.get('add:text')) this.drafts.delete('add:cwd');
    void this.loadProjects();
  }

  private attachImages(files: File[]): void {
    if (this.busy || files.length === 0) return;
    const refused = this.attachments.add(files);
    this.notice = refused.length > 0 ? { text: `Not attached: ${refused.join('; ')}`, error: true } : null;
    this.render();
  }

  private async loadProjects(): Promise<void> {
    const from = this.openedFrom;
    const res = await requestJson<{ registry?: { projects?: { cwd: string; name?: string }[] }; current?: { cwd: string; name?: string } }>(
      `/api/projects/registry${from ? `?for=${encodeURIComponent(from)}` : ''}`
    );
    const current = res.ok ? res.data.current : undefined;
    const fromRegistry = res.ok ? (res.data.registry?.projects ?? []) : [];
    const seen = new Map<string, string>();
    for (const p of fromRegistry) seen.set(p.cwd, p.name || p.cwd.split(/[\\/]/).filter(Boolean).pop() || p.cwd);
    for (const u of this.data?.units ?? []) if (!seen.has(u.projectCwd)) seen.set(u.projectCwd, u.projectName);
    if (current && !seen.has(current.cwd)) seen.set(current.cwd, current.name || current.cwd.split(/[\\/]/).filter(Boolean).pop() || current.cwd);
    this.projects = [...seen].map(([cwd, name]) => ({ cwd, name }));
    // What the form showed while this loaded is read back first: a project picked meanwhile stays.
    this.captureDrafts();
    const shown = this.drafts.get('add:cwd') ?? '';
    if (!shown || shown === this.addDefault) {
      this.addDefault = current?.cwd ?? this.projects[0]?.cwd ?? '';
      this.drafts.set('add:cwd', this.addDefault);
      // render() reads the select again before it redraws it.
      document.querySelector('#factory-drawer [data-draft="add:cwd"]')?.remove();
    }
    this.render();
  }

  // --- Actions -------------------------------------------------------------

  private unit(key: string): FactoryBoardUnit | undefined {
    return this.data?.units.find((u) => u.key === key);
  }

  private async act(label: string, call: () => Promise<{ ok: boolean; status: number; data: { error?: string } }>, done?: () => void): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.notice = null;
    this.render();
    const res = await call();
    this.busy = false;
    if (res.ok) {
      this.notice = { text: label, error: false };
      done?.();
    } else {
      this.notice = { text: failureMessage(res, `${label} failed`), error: true };
    }
    this.render();
    if (res.ok) await this.load();
  }

  /** `keepalive`: the request outlives the page that sends it. */
  private post(url: string, body?: object, keepalive = false) {
    return requestJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      ...(keepalive ? { keepalive } : {}),
    });
  }

  // --- Triage (factory-triage.ts) --------------------------------------------

  private foldTriage(): void {
    if (this.fetched) this.data = withoutSettled(this.fetched, this.settler.keys());
  }

  /** ‹ ›: the previous or next row of the list, over whatever the drawer covers. */
  private stepTriage(key: string, step: number): void {
    const { rows, at } = triageWalk(this.data?.units ?? [], this.triageFilter, key);
    const next = at < 0 ? undefined : rows[at + step];
    if (!next) return;
    this.openUnit(next.unit.key);
    this.notice = null;
    this.render();
    const drawer = document.getElementById('factory-drawer');
    if (!drawer) return;
    drawer.scrollTop = 0;
    this.focusPager(String(step));
  }

  /** A render replaced ‹ ›: keep the focus on the one that had it, or on the other at either end. */
  private focusPager(step: string): void {
    const pager = [...document.querySelectorAll<HTMLButtonElement>('#factory-drawer [data-fb="triage-step"]')];
    (pager.find((b) => b.dataset.step === step && !b.disabled) ?? pager.find((b) => !b.disabled))?.focus({ preventScroll: true });
  }

  /** `settle` takes the open item out of triage; the drawer goes on to the one that takes its place. */
  private advanceTriage(key: string, settle: () => void): void {
    const { at, filter } = triageWalk(this.data?.units ?? [], this.triageFilter, key);
    settle();
    this.foldTriage();
    // Closed, or another item opened, while a resolve was on its way: leave it there.
    if (this.drawer?.kind !== 'unit' || this.drawer.key !== key) return;
    const rows = triageRows(this.data?.units ?? [], filter);
    // A held item is in no list (at -1): settling it goes back to the board.
    const next = at < 0 ? undefined : rows[Math.min(at, rows.length - 1)];
    if (next) this.openUnit(next.unit.key);
    else this.drawer = null;
    const drawer = document.getElementById('factory-drawer');
    if (drawer) drawer.scrollTop = 0;
  }

  private async onClick(event: Event): Promise<void> {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>('[data-unit-key]');
    const mergeCard = target.closest<HTMLElement>('[data-merge-card]');
    const action = target.closest<HTMLElement>('[data-fb]');
    // Any click but the ⋯ button itself closes its menu; a menu item still runs.
    if (this.menuOpen && action?.dataset.fb !== 'more') {
      this.menuOpen = false;
      // Rendered now: Settings and Back act without rendering the board again.
      this.render();
      if (!action && !card && !mergeCard) return;
    }
    if (action) return this.onAction(action);
    if (card) {
      this.openUnit(card.dataset.unitKey as string);
      this.notice = null;
      return this.render();
    }
    if (mergeCard) {
      this.drawer = { kind: 'merge', id: mergeCard.dataset.mergeCard as string };
      this.notice = null;
      return this.render();
    }
  }

  private async onAction(el: HTMLElement): Promise<void> {
    const kind = el.dataset.fb;
    const drawer = this.drawer;
    const unit = drawer?.kind === 'unit' ? this.unit(drawer.key) : undefined;
    const featureId = unit?.featureIds[0];
    if (kind?.startsWith('mockup-')) {
      this.captureDrafts();
      return this.mockup.onAction(kind, unit);
    }
    switch (kind) {
      case 'back':
        this.hide();
        this.host.returnToMain();
        return;
      case 'add':
        this.openAdd();
        return this.render();
      case 'close':
        // Add work's images stay with its draft text: reopening it finds both.
        this.drawer = null;
        this.discarding = null;
        this.notice = null;
        return this.render();
      case 'add-attach':
        document.querySelector<HTMLInputElement>('#factory-drawer [data-fb-files]')?.click();
        return;
      case 'remove-attach':
        this.attachments.remove(Number(el.dataset.index));
        return this.render();
      case 'dismiss-report':
        this.report = null;
        return this.render();
      case 'show-report':
        this.report = this.lastReport;
        return this.render();
      case 'manager-log':
        if (this.managerLog.open) this.managerLog.hide();
        else this.managerLog.show();
        return this.render();
      case 'log-back':
        this.managerLog.hide();
        return this.render();
      case 'manager-pause': {
        const paused = el.dataset.paused === 'true';
        return this.act(paused ? 'Paused the manager' : 'Resumed the manager', () => this.post('/api/factory/manager/pause', { paused }));
      }
      case 'ask-answer':
      case 'ask-suggestion': {
        const id = Number(el.dataset.askId);
        const ask = unit?.managerAsks;
        if (!ask || ask.id !== id) return;
        this.captureDrafts();
        const answer = kind === 'ask-suggestion' ? (ask.suggestion ?? '') : (this.drafts.get(`ask:${id}`) ?? '').trim();
        if (!answer) {
          this.notice = { text: 'Write your answer first', error: true };
          return this.render();
        }
        return this.act('Answered: the manager picks it up from here', async () => {
          const res = await this.post('/api/factory/manager/answer', { id, answer });
          this.drafts.delete(`ask:${id}`);
          return res;
        });
      }
      case 'log-filter':
        this.managerLog.setFilter((el.dataset.filter as LogFilter) ?? 'all');
        return this.render();
      case 'more':
        this.menuOpen = !this.menuOpen;
        return this.render();
      case 'next': {
        // The next unit (or merge) that needs you, after the one open: oldest wait first.
        const list = this.data ? needsYouList(this.data) : [];
        if (list.length === 0) return;
        const at = list.findIndex((e) =>
          e.kind === 'unit' ? drawer?.kind === 'unit' && drawer.key === e.key : drawer?.kind === 'merge' && drawer.id === e.id
        );
        const next = list[(at + 1) % list.length];
        this.notice = null;
        if (next.kind === 'unit') this.openUnit(next.key);
        else this.drawer = { kind: 'merge', id: next.id };
        return this.render();
      }
      case 'phone-col':
        this.phoneCol = (el.dataset.col as PhoneColumn) ?? null;
        return this.render();
      case 'open-terminal': {
        const path = unit?.detail.worktreePath;
        if (!unit || !path || !this.host.openTerminal) return;
        this.hide();
        this.host.returnToMain();
        this.host.openTerminal(path, unit.isTrack ? unit.trackName : (featureId ?? unit.title));
        return;
      }
      case 'refresh':
        return this.load();
      case 'view':
        if (drawer?.kind === 'unit') {
          drawer.view = (el.dataset.view as UnitView) ?? 'main';
          if (drawer.view === 'summary' && unit) void this.loadSummary(unit);
          if (drawer.view === 'diff' && unit) void this.loadDiff(unit);
          if (drawer.view === 'lanes' && unit && this.data) {
            this.laneDrafts.set(`${unit.projectCwd}|${unit.trackName}`, initialDraft(this.data.units, unit));
          }
        }
        return this.render();
      case 'tab':
        if (drawer?.kind === 'unit') {
          drawer.view = 'main';
          drawer.tab = (el.dataset.tab as UnitTab) ?? 'overview';
        }
        return this.render();
      case 'toggle-round': {
        const id = Number(el.dataset.roundId);
        this.roundsOpen.set(id, el.getAttribute('aria-expanded') !== 'true');
        return this.render();
      }
      case 'copy': {
        const text = el.dataset.copy ?? '';
        if (!text) return;
        const ok = await copyText(text);
        this.notice = { text: ok ? `Copied ${text}` : 'Could not copy: the browser refused', error: !ok };
        return this.render();
      }
      case 'settings':
        this.host.openSettings?.();
        return;
      case 'approve':
        if (!unit || !featureId) return;
        return this.act('Approved: it goes to the merge queue', () =>
          this.post(`/api/factory/items/${featureId}/release`, { cwd: unit.projectCwd, outcome: 'approved' })
        );
      case 'ask-agent': {
        // A briefed session beside the review (server ask-agent.ts); the unit stays parked.
        if (!unit || !featureId) return;
        let opened: string | null = null;
        return this.act(
          'Asked an agent: its terminal is open',
          async () => {
            const res = await this.post(`/api/factory/items/${featureId}/ask`, { cwd: unit.projectCwd });
            if (res.ok) opened = (res.data as { sessionId?: string }).sessionId ?? null;
            return res;
          },
          () => {
            if (!opened) return;
            this.hide();
            this.host.openSession?.(opened);
          }
        );
      }
      case 'send-changes': {
        if (!unit || !featureId) return;
        this.captureDrafts();
        const note = (this.drafts.get(`changes:${unit.key}`) ?? '').trim();
        if (!note) {
          this.notice = { text: 'Say what to change first.', error: true };
          return this.render();
        }
        return this.act(
          'Sent back with your changes',
          () => this.post(`/api/factory/items/${featureId}/release`, { cwd: unit.projectCwd, outcome: 'changes', note }),
          () => {
            this.drafts.delete(`changes:${unit.key}`);
            if (this.drawer?.kind === 'unit') this.drawer.view = 'main';
          }
        );
      }
      case 'release': {
        if (!unit || !featureId) return;
        // The optional note (renderReleaseNote): the next agent run reads it; a release to
        // merge only records it. Empty, the request is the one Release always sent.
        this.captureDrafts();
        const note = (this.drafts.get(`release:${unit.key}`) ?? '').trim();
        return this.act(
          reportGated(unit) ? 'Released to merge' : 'Released for another round',
          () => this.post(`/api/factory/items/${featureId}/release`, note ? { cwd: unit.projectCwd, note } : { cwd: unit.projectCwd }),
          () => {
            // The render re-reads drafts from the page, so the field goes too, not only its draft.
            this.drafts.delete(`release:${unit.key}`);
            for (const el of document.querySelectorAll<HTMLTextAreaElement>('#factory-board-view textarea.fb-release-note')) el.value = '';
          }
        );
      }
      case 'retry': {
        // A failure park (failed launch, timeout, killed): the parked step runs again.
        if (!unit || !featureId) return;
        const step = unit.park?.step ?? 'the step';
        return this.act(`Retrying ${step}`, () => this.post(`/api/factory/items/${featureId}/release`, { cwd: unit.projectCwd }), () => {
          // Back to the board: its card shows it running again.
          this.drawer = null;
        });
      }
      case 'pause': {
        const paused = !this.data?.dispatch.pause;
        return this.act(paused ? 'Paused: running steps finish, nothing new starts' : 'Resumed', () => this.post('/api/factory/pause', { paused }));
      }
      case 'answer': {
        if (!unit || !featureId) return;
        this.captureDrafts();
        const questions = unit.detail.questions;
        const answers = questions.map((q) => this.answerFor(unit.key, q));
        const answer = joinAnswers(questions, answers);
        if (answer === null) {
          this.notice = { text: 'Answer every question first.', error: true };
          return this.render();
        }
        return this.act(
          'Answered: shaping goes on',
          () => this.post(`/api/factory/items/${featureId}/answer`, { cwd: unit.projectCwd, answer }),
          () => {
            for (const q of questions) {
              this.drafts.delete(`choice:${unit.key}:${q.id}`);
              this.drafts.delete(`other:${unit.key}:${q.id}`);
            }
          }
        );
      }
      case 'triage': {
        if (!unit || !featureId) return;
        const verb = el.dataset.action as 'accept' | 'backlog' | 'dismiss' | 'merge' | 'separate';
        const url = `/api/factory/triage/${featureId}`;
        // Read now: an accept in its undo window is sent later, when another item is open.
        const size = verb === 'accept' ? this.acceptSizes.get(unit.key) : undefined;
        const body = { cwd: unit.projectCwd, action: verb, ...(size && size !== 'auto' ? { size } : {}) };
        if (unit.held && verb === 'accept') {
          return this.act('Released: the factory takes it from here', () => this.post(url, body));
        }
        if (verb === 'merge' || verb === 'separate') {
          const n = (unit.filed?.duplicates.length ?? 0) + 1;
          // Merge keeps this item and dismisses the duplicates waiting with it (server triage.ts):
          // one just dismissed or accepted here must reach the server first, or it is merged too.
          return this.act(verb === 'merge' ? `${n} reports merged into ${featureId}` : `${featureId} is on its own`, async () => {
            await this.settler.flush();
            return this.post(url, body);
          });
        }
        const done = verb === 'accept' ? 'Accepted' : verb === 'backlog' ? 'Backlogged' : 'Dismissed';
        this.notice = null;
        this.advanceTriage(unit.key, () =>
          this.settler.settle(unit.key, `${done} ${featureId}`, async (leaving) => {
            const res = await this.post(url, body, leaving);
            return res.ok ? null : `${featureId}: ${failureMessage(res, `${verb} failed`)}`;
          })
        );
        return this.render();
      }
      case 'undo': {
        const key = this.settler.undo();
        this.foldTriage();
        if (key) this.openUnit(key);
        return this.render();
      }
      case 'triage-list':
      case 'triage-board': {
        this.triageList = kind === 'triage-list';
        this.triageFilter = 'all';
        this.render();
        const board = document.getElementById('factory-board-body');
        if (board) board.scrollTop = 0;
        return;
      }
      case 'triage-size':
        if (unit) this.acceptSizes.set(unit.key, (el.dataset.size as AcceptSize) ?? 'auto');
        return this.render();
      case 'triage-filter':
        this.triageFilter = (el.dataset.filter as TriageFilter) ?? 'all';
        return this.render();
      case 'triage-step':
        if (drawer?.kind === 'unit') this.stepTriage(drawer.key, Number(el.dataset.step));
        return;
      case 'resolve': {
        // Closes it as already done outside the factory: its line is ticked, the note says how (server triage.ts).
        if (!unit || !featureId) return;
        this.captureDrafts();
        const note = (this.drafts.get(`resolve:${unit.key}`) ?? '').trim();
        if (!note) {
          this.notice = { text: 'Say how it was resolved first (e.g. "fixed in 61d487e").', error: true };
          return this.render();
        }
        return this.act(
          // The drawer goes on to the next item, so the notice names this one.
          `Resolved ${featureId}: ${note}`,
          () => this.post(`/api/factory/triage/${featureId}`, { cwd: unit.projectCwd, action: 'resolve', note }),
          () => {
            this.drafts.delete(`resolve:${unit.key}`);
            this.advanceTriage(unit.key, () => this.settler.drop(unit.key));
          }
        );
      }
      case 'open-backlog':
        this.drawer = { kind: 'backlog' };
        this.notice = null;
        return this.render();
      case 'open-cancelled':
        this.drawer = { kind: 'cancelled' };
        this.notice = null;
        return this.render();
      case 'reopen-item': {
        const item = this.data?.cancelled?.find((c) => c.featureId === el.dataset.featureId && c.projectCwd === el.dataset.cwd);
        if (!item) return;
        return this.act(`Back in triage: ${item.title}`, () => this.post(`/api/factory/items/${item.featureId}/reopen`, { cwd: item.projectCwd }));
      }
      case 'backlog-item': {
        const item = this.data?.backlog?.find((b) => b.featureId === el.dataset.featureId && b.projectCwd === el.dataset.cwd);
        if (!item) return;
        const verb = el.dataset.action === 'send' ? 'send' : 'triage';
        return this.act(verb === 'send' ? `Sent to the factory: ${item.title}` : `Back in triage: ${item.title}`, () =>
          this.post(`/api/factory/backlog/${item.featureId}`, { cwd: item.projectCwd, action: verb })
        );
      }
      case 'file-followup': {
        if (!unit) return;
        const review = this.metrics.get(unit.key);
        const check = review ? latestReview(review) : undefined;
        if (!check) return;
        const which = el.dataset.index === 'all' ? fileable(check, this.filedFindings).map((x) => x.index) : [Number(el.dataset.index)];
        return this.fileFollowups(unit, check, which);
      }
      case 'apply-lanes': {
        if (!unit) return;
        const draft = this.laneDrafts.get(`${unit.projectCwd}|${unit.trackName}`);
        if (!draft) return;
        return this.act(
          `Split "${unit.trackName}" as you set it`,
          () => this.post('/api/factory/tracks/lanes', { cwd: unit.projectCwd, track: unit.trackName, assignment: assignmentOf(draft) }),
          () => {
            this.laneDrafts.delete(`${unit.projectCwd}|${unit.trackName}`);
            // The unit's key changes with its lane: the drawer closes on the new board.
            this.drawer = null;
          }
        );
      }
      case 'cancel-unit':
        if (!unit || !featureId) return;
        return this.act(
          `Cancelled ${unit.isTrack ? `"${unit.trackName}"` : featureId}`,
          () => this.post(`/api/factory/items/${featureId}/cancel`, { cwd: unit.projectCwd }),
          () => {
            this.drawer = null;
          }
        );
      case 'discard-merge-ask': {
        this.discarding = el.dataset.mergeId ?? null;
        this.notice = null;
        return this.render();
      }
      case 'discard-merge-keep': {
        this.discarding = null;
        return this.render();
      }
      case 'discard-merge': {
        const id = el.dataset.mergeId;
        if (!id) return;
        this.captureDrafts();
        const reason = (this.drafts.get(`discard:${id}`) ?? '').trim();
        if (!reason) {
          this.notice = { text: 'Say why it is discarded first.', error: true };
          return this.render();
        }
        return this.act('Merge entry discarded', () => this.post(`/api/factory/merges/${encodeURIComponent(id)}/discard`, { reason }), () => {
          this.drafts.delete(`discard:${id}`);
          this.discarding = null;
          if (this.drawer?.kind === 'merge') this.drawer = null;
        });
      }
      case 'retry-merge': {
        const id = el.dataset.mergeId;
        if (!id) return;
        return this.act('Merge queued again', () => this.post(`/api/factory/merges/${encodeURIComponent(id)}/retry`));
      }
      case 'send-back-merge': {
        // Its unit leaves the merge queue for a fix turn with the note (server unit-commands.ts sendBackMerge).
        const id = el.dataset.mergeId;
        if (!id) return;
        this.captureDrafts();
        const note = (this.drafts.get(`send-back:${id}`) ?? '').trim();
        if (!note) {
          this.notice = { text: 'Say what the builder should fix first.', error: true };
          return this.render();
        }
        return this.act('Sent back to the builder', () => this.post(`/api/factory/merges/${encodeURIComponent(id)}/send-back`, { note }), () => {
          this.clearDraft(`send-back:${id}`);
          if (this.drawer?.kind === 'merge') this.drawer = null;
        });
      }
      case 'submit-add': {
        this.captureDrafts();
        const cwd = this.drafts.get('add:cwd') || this.projects[0]?.cwd;
        const text = (this.drafts.get('add:text') ?? '').trim();
        const track = (this.drafts.get('add:track') ?? '').trim();
        const mockupFirst = this.drafts.get('add:mockup') === 'on';
        const size = this.drafts.get('add:size') || 'auto';
        const hold = this.drafts.get('add:hold') === 'on';
        if (!cwd || !text) {
          this.notice = { text: 'Pick a project and describe the work.', error: true };
          return this.render();
        }
        if (this.busy) return;
        this.busy = true;
        this.notice = null;
        this.render();
        let attachments: string[] = [];
        try {
          attachments = await this.attachments.upload();
        } catch (error) {
          this.busy = false;
          this.notice = { text: (error as Error).message, error: true };
          return this.render();
        }
        const res = await this.post('/api/factory/add', {
          cwd,
          text,
          ...(track ? { track } : {}),
          ...(mockupFirst ? { mockupFirst } : {}),
          // Auto leaves intake's guess; Quick ('small') or Thorough ('normal') overrides it.
          ...(size === 'small' || size === 'normal' ? { size } : {}),
          ...(hold ? { hold } : {}),
          ...(attachments.length ? { attachments } : {}),
        });
        this.busy = false;
        if (res.ok) {
          this.addResult = readAddResult(res.data as Record<string, unknown>);
          this.clearDraft('add:text');
          this.clearDraft('add:hold');
          this.attachments.clear();
          const n = this.addResult.features.length;
          this.notice = { text: `Added ${n} item${n === 1 ? '' : 's'}${hold ? ' · held' : ''}`, error: false };
        } else {
          // 404: an uploaded image was swept before the add named it; the retry sends them again.
          if (res.status === 404) this.attachments.forgetUploads();
          this.notice = { text: failureMessage(res, 'Add work failed'), error: true };
        }
        this.render();
        return;
      }
      default:
        // Take over / Open terminal / Return to factory / Done (factory-claims.ts).
        if (unit && kind && isClaimAction(kind)) {
          return runClaimAction(kind, {
            unit,
            act: (label, call, done) => this.act(label, call, done),
            post: (url, body) => this.post(url, body),
            openSession: (id) => {
              this.hide();
              this.host.openSession?.(id);
            },
          });
        }
    }
  }

  /** The chosen option (or the default), or the typed answer when "Other" is chosen. */
  private answerFor(key: string, q: FactoryQuestion): string {
    const choice = this.drafts.get(`choice:${key}:${q.id}`) ?? q.default ?? '';
    if (choice === '__other') return this.drafts.get(`other:${key}:${q.id}`) ?? '';
    return choice;
  }

  private async loadSummary(unit: FactoryBoardUnit): Promise<void> {
    // Called from render() too: every render before the answer must not start another fetch.
    if (this.summaries.has(unit.key) || this.summariesLoading.has(unit.key)) return;
    this.summariesLoading.add(unit.key);
    try {
      const res = await requestJson<{ markdown: string }>(
        `/api/factory/summary?cwd=${encodeURIComponent(unit.projectCwd)}&unit=${encodeURIComponent(unit.unitId)}`
      );
      this.summaries.set(unit.key, res.ok ? res.data.markdown : `(${failureMessage(res, 'Could not load the summary page')})`);
    } finally {
      this.summariesLoading.delete(unit.key);
    }
    this.render();
  }

  private async loadDiff(unit: FactoryBoardUnit): Promise<void> {
    const res = await requestJson<{ stat: string; patch: string; truncated: boolean }>(
      `/api/factory/diff?cwd=${encodeURIComponent(unit.projectCwd)}&unit=${encodeURIComponent(unit.unitId)}`
    );
    this.diffs.set(unit.key, res.ok ? res.data : { stat: failureMessage(res, 'Could not diff the unit'), patch: '', truncated: false });
    this.render();
  }

  // --- Drafts ----------------------------------------------------------------

  private clearDraft(key: string): void {
    this.drafts.delete(key);
    // render() captures drafts from the DOM first: a box still holding the text would bring it back.
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('#factory-board-view [data-draft]')) {
      if (el.dataset.draft !== key) continue;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = false;
      else el.value = '';
    }
  }

  private captureDrafts(): void {
    const root = document.getElementById('factory-board-view');
    if (!root) return;
    for (const el of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-draft]')) {
      if (el instanceof HTMLInputElement && el.type === 'radio') {
        if (el.checked) this.drafts.set(el.dataset.draft as string, el.value);
      } else if (el instanceof HTMLInputElement && el.type === 'checkbox') {
        this.drafts.set(el.dataset.draft as string, el.checked ? 'on' : '');
      } else {
        this.drafts.set(el.dataset.draft as string, el.value);
      }
    }
  }

  // --- Rendering -------------------------------------------------------------

  render(): void {
    if (!document.getElementById('factory-board-view')) return;
    // Drafts and the caret survive a wholesale render (a push lands while you type).
    this.captureDrafts();
    const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const focusDraft = active?.dataset?.draft;
    const selection = focusDraft && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;

    this.renderStatus();
    this.renderHeaderActions();
    // A phone's drawer is full screen: the fixed menu button hides under it (styles.css).
    document.body.classList.toggle('fb-drawer-open', this.visible && !!this.drawer);
    const body = document.getElementById('factory-board-body');
    // Patched, not replaced: a merge verifying pushes every 2 s, over whatever you have open.
    if (body) patchHtml(body, this.renderBody());
    const drawer = document.getElementById('factory-drawer');
    if (drawer) {
      drawer.classList.toggle('hidden', !this.drawer);
      document.getElementById('factory-drawer-backdrop')?.classList.toggle('hidden', !this.drawer);
      // A mockup needs room: the drawer widens while it shows one.
      const shown = this.drawer?.kind === 'unit' && this.drawer.view === 'main' ? this.unit(this.drawer.key) : undefined;
      const mockup = !!shown && isMockupPark(shown);
      drawer.classList.toggle('fb-wide', mockup);
      const markup = this.drawer ? this.renderDrawer() : html``;
      // The same drawer again is patched: replacing it closes its Output, drops a text
      // selection, and reloads a mockup's frame. Another drawer (or tab) starts fresh.
      const shownDrawer = JSON.stringify(this.drawer);
      if (shownDrawer === this.drawnDrawer) patchHtml(drawer, markup);
      else setHtml(drawer, markup);
      this.drawnDrawer = shownDrawer;
    }
    this.renderUndo();

    if (focusDraft) {
      // Matched by dataset, not a selector: the key holds a project path.
      const again = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('#factory-board-view [data-draft]')].find(
        (el) => el.dataset.draft === focusDraft
      );
      if (again && again.type !== 'radio') {
        again.focus({ preventScroll: true });
        if (selection && selection[0] !== null) again.setSelectionRange(selection[0], selection[1]);
      }
    }
    if (this.focusAdd) {
      this.focusAdd = false;
      if (this.drawer?.kind === 'add') document.querySelector<HTMLTextAreaElement>('#factory-drawer [data-draft="add:text"]')?.focus({ preventScroll: true });
    }
  }

  /** "Dismissed f-nq6tvr · Undo", over the drawer or the board; replaced only when its text changes, to keep the focus. */
  private renderUndo(): void {
    const el = document.getElementById('factory-undo');
    if (!el) return;
    const label = this.settler.undoable();
    el.classList.toggle('hidden', !label);
    el.classList.toggle('in-drawer', !!this.drawer);
    // The drawer's buttons scroll clear of the toast.
    document.getElementById('factory-drawer')?.classList.toggle('fb-undoing', !!label);
    if (el.querySelector('span')?.textContent === (label ?? undefined)) return;
    setHtml(el, label ? html`<span>${label}</span><button type="button" class="btn-secondary fb-sm" data-fb="undo">Undo</button>` : html``);
  }

  /**
   * The header (project/factory-board-trims.md): the "3/15" agents chip, whose tooltip
   * lists the other limits and which opens Settings; today's tokens per model; the Pause switch.
   */
  private renderStatus(): void {
    const el = document.getElementById('factory-board-status');
    if (!el) return;
    const d = this.data;
    if (!d) return setHtml(el, html``);
    setHtml(el, html`${renderAgentsChip(d)}${renderTokensToday(d)}${renderPauseSwitch(d.dispatch, this.busy)}${renderManagerChip(d.manager)}`);
  }

  /** "Since yesterday · 4", shown once a report has loaded, and the ⋯ menu (Settings, Backlog, Cancelled, Refresh). */
  private renderHeaderActions(): void {
    const since = document.getElementById('factory-board-since');
    if (since) {
      const r = this.lastReport;
      since.classList.toggle('hidden', !r);
      if (r) {
        since.textContent = `Since ${sinceLabel(r.since)} · ${r.landed.length + r.stalls.length}`;
        since.title = 'What landed, stalled and cost since you last opened the board';
        since.setAttribute('aria-pressed', String(!!this.report));
      }
    }
    document.getElementById('factory-board-more')?.setAttribute('aria-expanded', String(this.menuOpen));
    const menu = document.getElementById('factory-board-menu');
    if (menu) {
      menu.classList.toggle('hidden', !this.menuOpen);
      setHtml(
        menu,
        this.menuOpen
          ? html`${this.lastReport && html`<button type="button" role="menuitem" class="fb-menu-phone" data-fb="show-report">Since ${sinceLabel(this.lastReport.since)} · ${this.lastReport.landed.length + this.lastReport.stalls.length}</button>`}
              <button type="button" role="menuitem" data-fb="settings">Settings</button>
              <button type="button" role="menuitem" data-fb="open-backlog">Backlog (${this.data?.backlog?.length ?? 0})</button>
              <button type="button" role="menuitem" data-fb="open-cancelled">Cancelled (${this.data?.cancelled?.length ?? 0})</button>
              <button type="button" role="menuitem" data-fb="refresh">Refresh</button>`
          : html``
      );
    }
  }

  /** "2 need you | 25 to triage" and Next; on a phone, the switcher of its one column under it. */
  private renderNeeds(d: FactoryBoard): SafeHtml {
    const you = needsYouList(d).length;
    const triage = d.units.filter((u) => u.triage && !u.held).length;
    const phone = this.shownPhoneColumn(d);
    const count = (c: PhoneColumn) => phoneCount(d, c);
    return html`<div class="fb-needs" role="status">
        <span class="fb-needs-you${you > 0 ? ' on' : ''}"><b>${you}</b> need${you === 1 ? 's' : ''} you</span>${renderManagerOn(d.manager)}<span class="fb-needs-sep" aria-hidden="true"></span><span><b>${triage}</b> to triage</span>
        <span class="fb-grow"></span>
        <button type="button" class="btn-secondary fb-next" data-fb="next" title="Open the next item that needs you" ${you === 0 ? 'disabled' : ''}>Next</button>
      </div>
      <div class="fb-colsw" role="group" aria-label="Column">${PHONE_COLUMNS.map(
        (c) => html`<button type="button" data-fb="phone-col" data-col="${c.id}" aria-pressed="${String(c.id === phone)}">${c.label}<span>${count(c.id)}</span></button>`
      )}</div>`;
  }

  /** The phone's column: the one picked, else Needs you while anything does, else Running. */
  private shownPhoneColumn(d: FactoryBoard): PhoneColumn {
    return this.phoneCol ?? (needsYouList(d).length > 0 ? 'you' : 'run');
  }

  private renderBody(): SafeHtml {
    if (this.error && !this.data) return html`<div class="fb-empty fb-error">${this.error}</div>`;
    if (!this.data) return html`<div class="fb-empty">Loading the factory…</div>`;
    const d = this.data;
    const unitMergeIds = new Set(d.units.map((u) => u.mergeId).filter(Boolean));
    // Entries with no unit on the board: a session's Land, or a unit already gone.
    const looseMerges = d.merges.filter((m) => !unitMergeIds.has(m.id));
    return html`
      ${renderPauseBar(d.dispatch)}
      ${this.report ? this.renderReport(this.report) : ''}
      ${this.notice && !this.drawer ? html`<div class="fb-notice${this.notice.error ? ' error' : ''}">${this.notice.text}</div>` : ''}
      ${this.managerLog.open ? this.managerLog.render(d.manager) : this.triageList ? renderTriageList(d.units, this.triageFilter, this.drawer?.kind === 'unit' ? this.drawer.key : null) : this.renderColumns(d, looseMerges)}`;
  }

  private renderColumns(d: FactoryBoard, looseMerges: FactoryMergeSummary[]): SafeHtml {
    return html`${this.renderNeeds(d)}
      <div class="fb-scroll"><div class="fb-columns" data-phone-col="${this.shownPhoneColumn(d)}">
        ${BOARD_COLUMNS.map((col) => {
          const inCol = d.units.filter((u) => boardColumn(u) === col.id);
          const held = inCol.filter((u) => u.held);
          const units = inCol.filter((u) => !u.held);
          const merges = looseMerges.filter((m) => (col.id === 'done' ? m.status === 'merged' : col.id === 'merging' && m.status !== 'merged'));
          const n = units.length + merges.length;
          return html`<section class="fb-col" data-column="${col.id}">
            <h3>${col.label} <em>${columnCount(col.id, units, n)}${held.length > 0 && ` · ${held.length} held`}</em></h3>
            ${held.map((u) => this.renderHeldCard(u))}
            ${n + held.length === 0 && html`<div class="fb-col-empty">${EMPTY_COLUMN[col.id]}</div>`}
            ${col.id === 'triage' ? n > 0 && renderTriageColumn(units) : units.map((u) => this.renderCard(u))}
            ${merges.map((m) => this.renderMergeCard(m))}
          </section>`;
        })}
        ${PHONE_COLUMNS.map((c) => phoneCount(d, c.id) === 0 && html`<div class="fb-col-empty fb-phone-empty" data-phone="${c.id}">${c.empty}</div>`)}
      </div></div>`;
  }

  /**
   * A card: status dot and short status, title, the workflow's step bar, the current
   * step's model and a copy-id icon. A div holding two buttons (open, copy), since a
   * button can't hold another; a click anywhere but the copy icon opens the drawer.
   */
  /**
   * The backlog: items kept for later. They left the factory and stay pending lines in
   * PROJECT.md; Send to factory queues one, Back to triage returns it to the column.
   */
  private renderBacklog(): SafeHtml {
    const items = this.data?.backlog ?? [];
    return html`<span class="fb-path">Backlog</span><h3>Backlog</h3>
      <div class="fb-chips"><span class="fb-chip">${items.length} item${items.length === 1 ? '' : 's'}</span></div>
      <p class="fb-path">Backlogged work leaves the factory and stays a pending feature in PROJECT.md. It runs only when you send it back.</p>
      ${items.length === 0
        ? html`<div class="fb-col-empty">Nothing in the backlog. Backlog a triage card to see it here.</div>`
        : html`<ul class="fb-backlog">${items.map((b) => this.renderBacklogItem(b))}</ul>`}`;
  }

  private renderBacklogItem(b: FactoryBacklogItem): SafeHtml {
    const ids = [b.featureId, ...b.filed.duplicates];
    return html`<li>
      <b>${b.title}</b>
      <span class="fb-path">${ids.join(' · ')} · ${b.projectName} · backlogged ${shortAge(b.backloggedAt)} ago</span>
      <span class="fb-muted">${triageSource(b.filed)}</span>
      <span class="fb-acts">
        <button type="button" class="btn-primary" data-fb="backlog-item" data-action="send" data-feature-id="${b.featureId}" data-cwd="${b.projectCwd}" ${this.busy ? 'disabled' : ''}>Send to factory</button>
        <button type="button" class="btn-secondary" data-fb="backlog-item" data-action="triage" data-feature-id="${b.featureId}" data-cwd="${b.projectCwd}" ${this.busy ? 'disabled' : ''}>Back to triage</button>
      </span>
    </li>`;
  }

  /** Cancelled items (⋯ menu): Reopen puts one back in triage under the same id, its runs and findings kept. */
  private renderCancelled(): SafeHtml {
    const items = this.data?.cancelled ?? [];
    return html`<h3>Cancelled</h3>
      ${items.length === 0
        ? html`<div class="fb-col-empty">Nothing cancelled.</div>`
        : html`<ul class="fb-backlog">${items.map(
            (c) => html`<li>
              <b>${c.title}</b>
              <span class="fb-path">${c.featureId} · ${c.projectName} · cancelled ${shortAge(c.cancelledAt)} ago</span>
              <span class="fb-acts"><button type="button" class="btn-secondary" data-fb="reopen-item" data-feature-id="${c.featureId}" data-cwd="${c.projectCwd}" title="Back to triage with its history" ${this.busy ? 'disabled' : ''}>Reopen</button></span>
            </li>`
          )}</ul>`}`;
  }

  /** A held item, above the folded triage: it waits for Release, not to be judged, so it is in no count or group there. */
  private renderHeldCard(u: FactoryBoardUnit): SafeHtml {
    const open = this.drawer?.kind === 'unit' && this.drawer.key === u.key;
    return html`<div class="fb-card triage held${open ? ' open' : ''}" data-unit-key="${u.key}" data-phone="tri">
      <button type="button" class="fb-hit" aria-label="Open ${u.title}"></button>
      <span class="fb-tri-top"><span class="fb-chip fb-badge held">⏸ Held</span></span>
      <span class="fb-title">${u.title}</span>
      <span class="fb-card-foot"><span class="fb-proj">${u.projectName}</span>${copyButton(u.featureIds[0] ?? u.unitId)}</span>
    </div>`;
  }

  private renderCard(u: FactoryBoardUnit): SafeHtml {
    const open = this.drawer?.kind === 'unit' && this.drawer.key === u.key;
    const state = cardState(u);
    const tier = unitModel(u);
    const model = modelLabel(tier);
    const simple = state === 'done' || state === 'ready';
    // One status line per card: a verify running before a merge takes the place of "Merge queue".
    const verify = u.column === 'merging' ? liveVerify(this.data?.merges.find((m) => m.id === u.mergeId)) : null;
    // No action buttons and no repeated text (project/factory-board-trims.md): the id alone on
    // top, no "Merged" line in Done, the model only when it is not the default, and the long
    // sub-lines (stall, resolution, full checks, how the track split) live in the drawer.
    return html`<div class="fb-card ${state}${u.stalled ? ' stalled' : ''}${open ? ' open' : ''}" data-unit-key="${u.key}" data-phone="${phoneColumnOf(u)}">
      <button type="button" class="fb-hit" aria-label="Open ${u.title}"></button>
      <span class="fb-src">${cardId(u)}</span>
      <span class="fb-title">${u.title}</span>
      ${verify ? renderVerifyCard(verify) : state !== 'done' && (renderCardStatus(u, state) ?? html`<span class="fb-st"><span class="fb-dot ${state}"></span><span class="fb-st-text">${cardHeadline(u)}</span>${state === 'you' && html`<span class="fb-st-right">${shortAge(u.updatedAt)}</span>`}</span>`)}
      ${!simple && stepBar(u)}
      <span class="fb-card-foot">${u.detail?.reportBlocking && html`<span class="fb-rep-mark" title="Its newest build report leaves work open: the merge waits for you">report</span>`}${!simple && model && !isDefaultModel(tier) && html`<span class="fb-model ${tier ?? ''}">${model}</span>`}${u.small && html`<span class="fo-id" title="${SMALL_TITLE}">small</span>`}${u.lane !== null && u.lane !== undefined && html`<span class="fo-id">${laneLabel(u)}</span>`}<span class="fb-proj">${u.projectName}</span>${copyButton(copyIdOf(u))}</span>
    </div>`;
  }

  private renderMergeCard(m: FactoryMergeSummary): SafeHtml {
    const state = m.status === 'parked' ? 'you' : m.status === 'merged' ? 'done' : 'merge';
    const verify = liveVerify(m);
    return html`<div class="fb-card ${state}" data-merge-card="${m.id}" data-phone="${m.status === 'parked' ? 'you' : m.status === 'merged' ? 'done' : 'run'}">
      <button type="button" class="fb-hit" aria-label="Open ${m.title}"></button>
      ${!verify && html`<span class="fb-st"><span class="fb-dot ${state}"></span><span class="fb-st-text">${m.kind === 'session-land' ? 'Land' : 'Merge queue'} · ${m.status}</span></span>`}
      <span class="fb-title">${m.title}</span>
      ${renderVerifyCard(verify)}
      ${!verify && m.detail && html`<span class="fb-sub">${m.detail}</span>`}
      <span class="fb-card-foot"><span class="fb-proj">${m.projectName}</span>${copyButton(m.featureIds.join(' '))}</span>
    </div>`;
  }

  private renderReport(r: FactoryReport): SafeHtml {
    return html`<section class="fb-report" aria-label="Since you last looked">
      <div class="fb-report-head"><h3>Since you last looked <span class="fb-path">${shortAge(r.since)} ago</span></h3>
        <button type="button" class="fb-x" data-fb="dismiss-report" aria-label="Dismiss the report">×</button></div>
      <div class="fb-report-grid">
        <div><h4>Landed (${r.landed.length})</h4>${r.landed.length > 0
          ? html`<ul>${r.landed.map((m) => html`<li>${m.title} <span class="fb-path">${m.projectName}${m.mergeSha ? ` · ${m.mergeSha.slice(0, 7)}` : ''}</span></li>`)}</ul>`
          : html`<p class="fb-path">Nothing merged.</p>`}</div>
        <div><h4>Stalls (${r.stalls.length})</h4>${r.stalls.length > 0
          ? html`<ul>${r.stalls.map((u) => html`<li><button type="button" class="fb-link" data-unit-key="${u.key}">${u.title}</button> <span class="fb-path">${u.stalled}</span></li>`)}</ul>`
          : html`<p class="fb-path">Nothing stuck.</p>`}</div>
        <div><h4>Tokens · ${formatTokens(r.totalTokens)}</h4>${r.tokens.length > 0
          ? html`<ul>${r.tokens.slice(0, 8).map((t) => html`<li>${t.title} <span class="fb-path">${t.projectName} · ${formatTokens(t.tokens)}</span></li>`)}</ul>`
          : html`<p class="fb-path">No factory runs.</p>`}</div>
      </div>
    </section>`;
  }

  // --- Drawers -------------------------------------------------------------

  private renderDrawer(): SafeHtml {
    const d = this.drawer;
    const close = html`<button type="button" class="fb-x" data-fb="close" aria-label="Close">×</button>`;
    const notice = this.notice ? html`<div class="fb-notice${this.notice.error ? ' error' : ''}">${this.notice.text}</div>` : '';
    if (!d) return html``;
    if (d.kind === 'add') return html`${close}${this.renderAdd()}${notice}`;
    if (d.kind === 'backlog') return html`${close}${this.renderBacklog()}${notice}`;
    if (d.kind === 'cancelled') return html`${close}${this.renderCancelled()}${notice}`;
    if (d.kind === 'merge') {
      const m = this.data?.merges.find((x) => x.id === d.id);
      return html`${close}${m ? this.renderMerge(m, true) : html`<p class="fb-path">This merge entry is no longer listed.</p>`}${notice}`;
    }
    const u = this.unit(d.key);
    if (!u) {
      return html`${close}${this.data ? html`<p class="fb-path">This unit is no longer on the board.</p>` : html`<p class="fb-path">Loading…</p>`}`;
    }
    return html`${close}${this.renderUnit(u, d.view, d.tab)}${notice}`;
  }

  private renderUnit(u: FactoryBoardUnit, view: UnitView, tab: UnitTab | null): SafeHtml {
    const isLane = u.lane !== null && u.lane !== undefined;
    if (u.triage) return this.renderTriage(u, view);
    const metrics = this.metrics.get(u.key);
    const kind = isLane ? `Lane ${u.lane} of ${u.split?.lanes ?? '?'}` : u.isTrack ? 'Track' : 'Item';
    // One cost chip (project/factory-board-trims.md): no status chip repeating the card or
    // the park line, no "Opus · 1 agent, own worktree" (the stepper names the model).
    const head = html`<div class="fb-dhead"><span class="fb-path">${kind} · ${u.projectName}</span>${copyButton(copyIdOf(u), u.isTrack ? u.unitId : (u.featureIds[0] ?? u.unitId))}</div>
      <h3>${u.title}</h3>
      <div class="fb-chips">
        ${metrics && metrics.totals.runs > 0 && html`<span class="fb-chip fb-cost">${formatCost(metrics.totals.costUsd)}${metrics.totals.unpriced ? ' + unpriced' : ''} · ${metrics.totals.runs} run${metrics.totals.runs === 1 ? '' : 's'}</span>`}
        ${u.reviewer === 'agent' && html`<span class="fb-chip v">reviewer agent checking</span>`}
        ${u.waitsFor.length > 0 && html`<span class="fb-chip">waits for ${u.waitsFor.join(', ')}</span>`}
        ${u.small && html`<span class="fb-chip" title="${SMALL_TITLE}">${u.smallFullChecks ? 'small item · full checks' : 'small item'}</span>`}
      </div>
      ${u.stalled && html`<div class="fb-verdict">Stalled: ${u.stalled}</div>`}
      ${u.small && u.smallFullChecks && html`<div class="fb-verdict">Got the self-review and summary back: ${u.smallFullChecks}</div>`}
      ${u.resolution && html`<div class="fb-verdict fb-resolved">Resolved: ${u.resolution}</div>`}
      ${this.renderAsk(u)}
      ${this.managerLog.drawerLines(u.key)}`;

    if (view === 'summary') {
      const text = this.summaries.get(u.key);
      return html`${head}<div class="fb-tabs">${this.viewButton('main', 'Back')}</div>
        <h4>Summary page</h4>${text === undefined ? html`<p class="fb-path">Loading…</p>` : html`<div class="fb-md">${renderMarkdown(text)}</div>`}`;
    }
    if (view === 'diff') {
      const diff = this.diffs.get(u.key);
      return html`${head}<div class="fb-tabs">${this.viewButton('main', 'Back')}</div>
        ${diff === undefined
          ? html`<p class="fb-path">Loading the diff…</p>`
          : html`<pre class="fb-pre">${diff.stat}</pre><pre class="fb-pre fb-diff">${diff.patch}</pre>${diff.truncated && html`<p class="fb-path">Cut short; the worktree has the rest.</p>`}`}`;
    }
    if (view === 'changes') {
      return html`${head}<h4>What should change?</h4>
        <textarea class="fb-textarea" rows="6" data-draft="changes:${u.key}" placeholder="The fix step reads this as the review's findings">${this.drafts.get(`changes:${u.key}`) ?? ''}</textarea>
        <div class="fb-acts">
          <button type="button" class="btn-primary" data-fb="send-changes" ${this.busy ? 'disabled' : ''}>Send back</button>
          ${this.viewButton('main', 'Cancel')}
        </div>`;
    }

    if (view === 'lanes') {
      const draft = this.laneDrafts.get(`${u.projectCwd}|${u.trackName}`);
      if (!draft || !this.data || !canSplitByHand(this.data.units, u)) {
        return html`${head}<p class="fb-path">It has started, so it can no longer be split by hand.</p>
          <div class="fb-acts">${this.viewButton('main', 'Back')}</div>`;
      }
      return html`${head}${renderSplitEditor(this.data.units, u, draft, this.busy)}`;
    }

    if (view === 'cancel') {
      const what = isLane ? 'lane' : u.isTrack ? 'track' : 'item';
      return html`${head}<h4>Cancel this ${what}?</h4>
        <p>${u.status === 'in_progress' ? 'Its agent is stopped first. ' : ''}${u.isTrack ? 'Its features leave' : 'It leaves'} the factory,
        and ${u.isTrack ? 'their lines stay' : 'its line stays'} unticked in PROJECT.md. ${u.isTrack && !isLane
          ? 'The track keeps its worktree and branch, with every commit made so far.'
          : 'Its worktree and branch are removed, with any work in them.'}${u.mergeStatus === 'parked' ? ' Its parked merge is dropped.' : ''}</p>
        <div class="fb-acts">
          <button type="button" class="btn-primary" data-fb="cancel-unit" ${this.busy ? 'disabled' : ''}>Cancel ${what}</button>
          ${this.viewButton('main', 'Keep it')}
        </div>`;
    }

    if (isMockupPark(u)) {
      // Only the mockup: the Live block's ages would change the drawer, and reload the frame, every minute.
      return joinHtml([head, this.mockup.render(u), cancellable(u) ? html`<div class="fb-acts">${this.viewButton('cancel', 'Cancel item')}</div>` : html``]);
    }

    this.ensureMetrics(u);
    const tabs: [UnitTab, string][] = [['overview', 'Overview'], ['runs', 'Runs']];
    if (hasDecision(u) || reportGated(u)) tabs.unshift(['decision', 'Decision']);
    const picked = tab && tabs.some(([t]) => t === tab) ? tab : tabs[0][0];
    const nav = html`<nav class="fb-tabnav" role="tablist">${tabs.map(
      ([t, label]) => html`<button type="button" role="tab" class="fb-tab${t === picked ? ' on' : ''}" aria-selected="${String(t === picked)}" data-fb="tab" data-tab="${t}">${label}</button>`
    )}</nav>`;
    const body = picked === 'runs' ? renderRuns(this.metrics.get(u.key), this.metricsError.get(u.key), unitLogUrl(u)) : picked === 'decision' ? (reportGated(u) ? this.renderGateDecision(u) : this.renderDecision(u)) : this.renderOverview(u);
    // A failure park's line sits above the tabs, so Retry shows on every tab.
    return html`${head}${renderFailureLine(u, this.busy)}${nav}<div class="fb-tabbody">${body}</div>`;
  }

  /** A triage item (factory-triage.ts), or its Resolve form. */
  private renderAsk(u: FactoryBoardUnit): SafeHtml {
    return renderManagerAsk(u.managerAsks, u.managerAsks ? (this.drafts.get(`ask:${u.managerAsks.id}`) ?? '') : '', this.busy);
  }

  private renderTriage(u: FactoryBoardUnit, view: UnitView): SafeHtml {
    const units = this.data?.units ?? [];
    const head = html`${renderTriageHead(u, units, this.triageFilter, copyButton)}${this.renderAsk(u)}`;
    if (view !== 'resolve') {
      // A reopened item ran before: its findings and runs sit under the decision.
      this.ensureMetrics(u);
      const past = this.metrics.get(u.key);
      return html`${head}${renderTriageItem(u, units, this.busy, this.acceptSizes.get(u.key))}
        ${past && past.checks.length > 0 && renderFixRounds(past, this.roundsOpen)}
        ${past && past.runs.length > 0 && html`<div class="fb-sec-head"><h4>Earlier runs</h4></div>${renderRuns(past, undefined, unitLogUrl(u))}`}`;
    }
    return html`${head}<h4>Resolve as already done</h4>
      <p class="fb-path">For work already fixed outside the factory. Its PROJECT.md line is kept and ticked, and it moves to Done.</p>
      <label class="fb-label">How was it resolved?
        <input type="text" class="fb-input" maxlength="500" data-draft="resolve:${u.key}" value="${this.drafts.get(`resolve:${u.key}`) ?? ''}" placeholder="fixed in 61d487e">
      </label>
      <div class="fb-acts">
        <button type="button" class="btn-primary" data-fb="resolve" ${this.busy ? 'disabled' : ''}>Resolve</button>
        ${this.viewButton('main', 'Cancel')}
      </div>`;
  }

  /** Overview: where it is (stepper and feature ids), what holds it, fix rounds, then live facts and actions. */
  private renderOverview(u: FactoryBoardUnit): SafeHtml {
    const isLane = u.lane !== null && u.lane !== undefined;
    const metrics = this.metrics.get(u.key);
    const parts: SafeHtml[] = [renderStepper(u, metrics)];
    if (u.featureIds.length > 1 || u.isTrack || u.features.length > 0) parts.push(renderFeatureList(u, isLane));
    parts.push(renderSplitVerdict(u));
    if (u.detail.questions.length > 0 && u.needsYou) {
      parts.push(this.renderQuestions(u));
    } else if (u.column === 'merging') {
      const m = this.data?.merges.find((x) => x.id === u.mergeId);
      parts.push(m ? this.renderMerge(m, false) : html`<p class="fb-path">Handed to the merge queue.</p>`);
    } else if (reportGated(u)) {
      parts.push(html`<div class="fb-verdict"><b>Parked before merge</b>: its build report leaves work open. Decision says which criteria block.</div>`);
    } else if (u.status === 'parked' && !hasDecision(u) && !isFailurePark(u)) {
      parts.push(html`<div class="fb-verdict"><b>Parked</b> at ${u.step ?? 'setup'}</div>
        ${u.detail.parkReason && html`<pre class="fb-pre">${u.detail.parkReason}</pre>`}
        ${this.renderReleaseNote(u, 'Optional: a note for the next run that works on the code (never a review or check)')}
        <div class="fb-acts">
          <button type="button" class="btn-primary" data-fb="release" ${this.busy ? 'disabled' : ''}>Release for another round</button>
          ${u.detail.worktreePath && this.viewButton('diff', 'Open diff')}
        </div>`);
    }
    parts.push(renderBuildReports(u, metrics, u.detail.reportsSince ?? null));
    parts.push(html`<section class="fb-sec">${renderFixRounds(metrics, this.roundsOpen, this.metricsError.get(u.key))}</section>`);

    parts.push(renderClaimActions(u, this.busy, (id) => this.host.sessionExists?.(id) ?? false));
    // The Live block, with copy for path, branch and sha, a terminal in the worktree and the
    // unit's lines of the server log (GET /api/factory/log, server factory/unit-log.ts).
    const none = html`<span></span>`;
    const path = u.detail.worktreePath;
    const sha = u.detail.lastCommit?.slice(0, 10);
    parts.push(html`<h4>Live</h4><dl class="fb-kv fb-live">
      <dt>Step</dt><dd>${u.step ?? '—'}</dd>${none}
      <dt>Heartbeat</dt><dd>${u.claim ? (u.claim.live ? 'your terminal' : 'terminal closed') : u.heartbeatAt ? `${shortAge(u.heartbeatAt)} ago` : '—'}</dd>${none}
      <dt>Tokens</dt><dd>${formatTokens(u.tokens)}</dd>${none}
      ${path && html`<dt>Worktree</dt><dd class="fb-mono">${path}</dd><span class="fb-live-acts">${copyButton(path, undefined, 'Copy the worktree path')}${this.host.openTerminal && html`<button type="button" class="fb-copy" data-fb="open-terminal" title="Open a terminal in the worktree" aria-label="Open a terminal in the worktree">›_</button>`}</span>`}
      ${u.detail.branch && html`<dt>Branch</dt><dd class="fb-mono">${u.detail.branch}</dd><span class="fb-live-acts">${copyButton(u.detail.branch, undefined, 'Copy the branch name')}</span>`}
      ${sha && html`<dt>Last commit</dt><dd class="fb-mono">${sha}</dd><span class="fb-live-acts">${copyButton(u.detail.lastCommit ?? sha, undefined, 'Copy the commit sha')}</span>`}
      <dt>Log</dt><dd>server.log · this unit</dd><span class="fb-live-acts"><a class="fb-copy" href="${unitLogUrl(u)}" target="_blank" rel="noopener" title="Open the server log filtered to this unit" aria-label="Open the server log filtered to this unit">↗</a></span>
    </dl>`);
    const extra: SafeHtml[] = [];
    if (u.detail.hasSummary && !hasDecision(u)) extra.push(this.viewButton('summary', 'Summary page'));
    if (u.detail.worktreePath && !u.needsYou) extra.push(this.viewButton('diff', 'Open diff'));
    if (this.data && canSplitByHand(this.data.units, u)) extra.push(this.viewButton('lanes', 'Split by hand…'));
    if (cancellable(u)) extra.push(this.viewButton('cancel', isLane ? 'Cancel lane' : u.isTrack ? 'Cancel track' : 'Cancel item'));
    if (extra.length > 0) parts.push(html`<div class="fb-acts">${extra}</div>`);
    return joinHtml(parts);
  }

  /** The optional note sent with Release (project/factory-agent-commands.md); kept as a draft across renders. */
  private renderReleaseNote(u: FactoryBoardUnit, placeholder: string): SafeHtml {
    return html`<textarea class="fb-textarea fb-release-note" rows="2" maxlength="8000" data-draft="release:${u.key}" aria-label="Note with the release" placeholder="${placeholder}">${this.drafts.get(`release:${u.key}`) ?? ''}</textarea>`;
  }

  /** Decision, when the report gate parked the merge: which criteria block, and Release to merge anyway. */
  private renderGateDecision(u: FactoryBoardUnit): SafeHtml {
    return html`${renderReportGate(u.detail.reportGate, this.metrics.get(u.key), u.detail.parkReason, this.metricsError.get(u.key))}
      ${this.renderReleaseNote(u, 'Optional: why it can merge anyway (kept in its park history)')}
      <div class="fb-acts">
        <button type="button" class="btn-primary" data-fb="release" ${this.busy ? 'disabled' : ''}>Release to merge</button>
        ${u.detail.worktreePath && this.viewButton('diff', 'Open diff')}
        ${cancellable(u) && this.viewButton('cancel', u.isTrack ? 'Cancel track' : 'Cancel item')}
      </div>`;
  }

  /**
   * Decision, while a review waits for you, as a one-screen brief
   * (project/factory-escalation-brief.md): why and how long, the reviewer's verdict and
   * only the open findings, the changes by area, one primary action. The worker's
   * summary page follows. Nothing here runs an agent: the areas are numstat.
   */
  private renderDecision(u: FactoryBoardUnit): SafeHtml {
    const metrics = this.metrics.get(u.key);
    const review = metrics ? latestReview(metrics) : undefined;
    const reasons = escalationReasons(u.detail.parkReason);
    const waited = waitedFor(waitingSince(u), Date.now());
    // Sorted by severity, each keeping its index in the check: File follow-up names it by that.
    const findings = review
      ? review.findings.map((f, index) => ({ f, index })).sort((a, b) => SEVERITY_RANK[a.f.severity] - SEVERITY_RANK[b.f.severity])
      : [];
    const openFindings = review ? findings.filter(({ index }) => !this.filedFindings.has(findingKey(review, index))) : [];
    // Filed ones leave the list (only open findings show) for one line; an Inbox duplicate says so.
    const filedIds = review
      ? findings.flatMap(({ index }) => {
          const r = this.filedFindings.get(findingKey(review, index));
          return r ? [r.filed ? r.featureId : `${r.featureId} (already in the Inbox)`] : [];
        })
      : [];
    const fileableCount = review ? fileable(review, this.filedFindings).length : 0;
    return html`<div class="fb-why-line" role="note"><span>${reasons.length > 0 ? reasons.join(' · ') : 'Waiting for your review'}</span>${waited && html`<span class="fb-why-sep"></span><span>waiting ${waited}</span>`}</div>
      ${review
        ? html`<div class="fb-sec-head"><h4>Reviewer</h4><span class="fb-grow"></span>${fileableCount > 1 && html`<button type="button" class="btn-secondary fb-sm" data-fb="file-followup" data-index="all" ${this.busy ? 'disabled' : ''}>File all ${fileableCount} non-critical</button>`}</div>
          <div class="fb-brief-verdict${review.verdict === 'changes' ? ' back' : ''}"><b>${VERDICT_LABEL[review.verdict] ?? review.verdict}</b><span class="fb-path">${openFindings.length === 0 ? 'No open findings' : `${openFindings.length} open finding${openFindings.length === 1 ? '' : 's'}`}</span></div>
          ${openFindings.length > 0 && html`<ul class="fb-findings">${openFindings.map(
            ({ f, index }) => html`<li><span class="fb-sev ${f.severity}">${SEVERITY_LABEL[f.severity]}</span><span class="fb-finding-body"><b>${f.title}</b>${f.file && html`<span class="fb-path">${f.file}${f.line !== null ? `:${f.line}` : ''}</span>`}${f.detail && html`<span class="fb-muted">${f.detail}</span>`}</span>${f.severity !== 'critical' && html`<button type="button" class="btn-secondary fb-sm" data-fb="file-followup" data-index="${index}" ${this.busy ? 'disabled' : ''}>File follow-up</button>`}</li>`
          )}</ul>`}
          ${filedIds.length > 0 && html`<p class="fb-filed">✓ Filed to triage: ${filedIds.join(', ')}</p>`}`
        : u.detail.verdict && html`<div class="fb-sec-head"><h4>Reviewer</h4></div><pre class="fb-pre">${u.detail.verdict}</pre>`}
      ${u.detail.worktreePath && this.renderAreas(u)}
      <div class="fb-acts">
        <button type="button" class="btn-primary" data-fb="approve" ${this.busy ? 'disabled' : ''}>Approve</button>
        <button type="button" class="btn-secondary" data-fb="view" data-view="changes">Send back…</button>
        <button type="button" class="btn-secondary" data-fb="ask-agent" ${this.busy ? 'disabled' : ''} title="Open a terminal session that starts with this brief">Ask an agent</button>
        ${cancellable(u) && this.viewButton('cancel', u.isTrack ? 'Cancel track' : 'Cancel item')}
      </div>
      ${u.detail.hasSummary && this.inlineSummary(u)}`;
  }

  /** The brief's Changed: lines per area (GET /api/factory/areas), the raw diff one button away. */
  private renderAreas(u: FactoryBoardUnit): SafeHtml {
    const got = this.areas.get(areasKey(u));
    if (got === undefined) void this.loadAreas(u);
    const head = html`<div class="fb-sec-head"><h4>Changed</h4>${got && typeof got !== 'string' && html`<span class="fb-path">${got.totalLines} lines · ${got.totalFiles} files</span>`}<span class="fb-grow"></span><button type="button" class="btn-secondary fb-sm" data-fb="view" data-view="diff">Open diff</button></div>`;
    if (got === undefined) return html`${head}<p class="fb-path">Loading…</p>`;
    if (typeof got === 'string') return html`${head}<p class="fb-path">${got}</p>`;
    if (got.areas.length === 0) return html`${head}<p class="fb-path">No changes against ${got.range.split('...')[0]}.</p>`;
    return html`${head}${renderAreaRows(got)}`;
  }

  private async loadAreas(u: FactoryBoardUnit): Promise<void> {
    // Called from render(): every render before the answer must not start another fetch.
    const key = areasKey(u);
    if (this.areas.has(key) || this.areasLoading.has(key)) return;
    this.areasLoading.add(key);
    try {
      const res = await requestJson<FactoryDiffAreas>(
        `/api/factory/areas?cwd=${encodeURIComponent(u.projectCwd)}&unit=${encodeURIComponent(u.unitId)}`
      );
      this.areas.set(key, res.ok && Array.isArray(res.data.areas) ? res.data : failureMessage(res, 'Could not read the changes'));
    } finally {
      this.areasLoading.delete(key);
    }
    this.render();
  }

  /** The summary page inline under an escalated review: what you read before approving. */
  private inlineSummary(u: FactoryBoardUnit): SafeHtml {
    const text = this.summaries.get(u.key);
    if (text === undefined) void this.loadSummary(u);
    return html`<h4>Worker's report</h4>${text === undefined ? html`<p class="fb-path">Loading…</p>` : html`<div class="fb-md">${renderMarkdown(text)}</div>`}`;
  }

  private renderQuestions(u: FactoryBoardUnit): SafeHtml {
    return html`<div class="fb-verdict"><b>Shaping needs an answer</b>${u.reason ? html`: ${u.reason}` : ''}</div>
      ${u.detail.questions.map((q) => {
        const chosen = this.drafts.get(`choice:${u.key}:${q.id}`) ?? q.default ?? '';
        const name = `choice:${u.key}:${q.id}`;
        return html`<fieldset class="fb-question"><legend>${q.question}</legend>
          ${q.options.map(
            (o) => html`<label><input type="radio" name="${name}" value="${o}" data-draft="${name}" ${o === chosen ? 'checked' : ''}> ${o}${o === q.default ? html` <span class="fb-path">(default)</span>` : ''}</label>`
          )}
          <label><input type="radio" name="${name}" value="__other" data-draft="${name}" ${chosen === '__other' || (q.options.length === 0) ? 'checked' : ''}> Other:</label>
          <input type="text" class="fb-input" data-draft="other:${u.key}:${q.id}" value="${this.drafts.get(`other:${u.key}:${q.id}`) ?? ''}" placeholder="Your answer">
        </fieldset>`;
      })}
      <div class="fb-acts"><button type="button" class="btn-primary" data-fb="answer" ${this.busy ? 'disabled' : ''}>Answer</button></div>`;
  }

  private renderMerge(m: FactoryMergeSummary, withHead: boolean): SafeHtml {
    return html`${withHead && html`<span class="fb-path">${m.kind === 'session-land' ? 'Land' : 'Merge'} · ${m.projectName}</span><h3>${m.title}</h3>`}
      <h4>Merge queue</h4>
      <dl class="fb-kv">
        <dt>Status</dt><dd>${m.status}</dd>
        <dt>Branch</dt><dd class="fb-mono">${m.branch}</dd>
        ${m.mergeSha && html`<dt>Merge commit</dt><dd class="fb-mono">${m.mergeSha.slice(0, 10)}</dd>`}
        <dt>Updated</dt><dd>${shortAge(m.updatedAt)} ago</dd>
      </dl>
      ${renderVerifyDrawer(m.verify, copyButton)}
      ${m.detail && html`<div class="fb-verdict">${m.status === 'parked' ? html`<b>Parked</b>: ` : ''}${m.detail}</div>`}
      ${m.conflictPaths.length > 0 && html`<h4>Conflicts the resolver could not settle</h4><ul>${m.conflictPaths.map((p) => html`<li class="fb-mono">${p}</li>`)}</ul>`}
      ${m.status === 'parked' && html`<div class="fb-acts"><button type="button" class="btn-primary" data-fb="retry-merge" data-merge-id="${m.id}" ${this.busy ? 'disabled' : ''}>Retry merge</button>${this.canDiscard(m) && this.discarding !== m.id && html`<button type="button" data-fb="discard-merge-ask" data-merge-id="${m.id}" ${this.busy ? 'disabled' : ''}>Discard</button>`}</div>`}
      ${m.status === 'parked' && m.sendBack && html`<h4>Send back to the builder</h4>
        <p>The builder gets a fix turn with your note and the failing output, then checks and review again, and a new merge entry.</p>
        <textarea class="fb-input" rows="2" data-draft="send-back:${m.id}" placeholder="What should the builder fix? (required)">${this.drafts.get(`send-back:${m.id}`) ?? ''}</textarea>
        <div class="fb-acts"><button type="button" class="btn-primary" data-fb="send-back-merge" data-merge-id="${m.id}" ${this.busy ? 'disabled' : ''}>Send back to the builder</button></div>`}
      ${m.status === 'parked' && this.canDiscard(m) && this.discarding === m.id && html`<h4>Discard this merge entry?</h4>
        <p>It leaves the board for good. The branch and worktree stay as they are, and Retry merge is gone with it.</p>
        <textarea class="fb-input" rows="2" data-draft="discard:${m.id}" placeholder="Why is it discarded?">${this.drafts.get(`discard:${m.id}`) ?? ''}</textarea>
        <div class="fb-acts"><button type="button" class="btn-primary" data-fb="discard-merge" data-merge-id="${m.id}" ${this.busy ? 'disabled' : ''}>Discard entry</button><button type="button" data-fb="discard-merge-keep">Keep it</button></div>`}`;
  }

  /** A live unit waiting on this entry needs it (Cancel the unit instead); the server refuses it too.
   *  In a unit drawer the viewed unit is usually that unit, so the button shows there only once it is done. */
  private canDiscard(m: FactoryMergeSummary): boolean {
    return !(this.data?.units ?? []).some((u) => u.mergeId === m.id && u.column !== 'done');
  }

  private renderAdd(): SafeHtml {
    const cwd = this.drafts.get('add:cwd') ?? this.projects[0]?.cwd ?? '';
    const size = this.drafts.get('add:size') || 'auto';
    const labels = projectLabels(this.projects);
    const result = this.addResult;
    return html`<h3>Add work</h3>
      <div class="fb-add-grid">
        <label class="fb-label">Project
          <select class="fb-input" data-draft="add:cwd">${this.projects.map((p, i) => html`<option value="${p.cwd}" ${p.cwd === cwd ? 'selected' : ''}>${labels[i]}</option>`)}</select>
        </label>
        <label class="fb-label">Track
          <input type="text" class="fb-input" data-draft="add:track" value="${this.drafts.get('add:track') ?? ''}" placeholder="Inbox">
        </label>
      </div>
      <label class="fb-label">What to do
        <textarea class="fb-textarea" rows="8" data-draft="add:text" placeholder="e.g.&#10;- fork loses the window title&#10;- android push should retry on 503">${this.drafts.get('add:text') ?? ''}</textarea>
      </label>
      ${this.attachments.render(this.busy)}
      <div class="fb-add-opts">
        <span class="fb-add-depth"><span id="fb-add-depth">Depth</span>
          <span class="fb-add-seg" role="radiogroup" aria-labelledby="fb-add-depth">${ADD_SIZES.map(
            (o) => html`<label title="${o.title}"><input type="radio" name="add:size" value="${o.value}" data-draft="add:size" ${o.value === size ? 'checked' : ''}><span>${o.label}</span></label>`
          )}</span></span>
        <label class="fb-check" title="Build a clickable mockup to approve first"><input type="checkbox" data-draft="add:mockup" ${this.drafts.get('add:mockup') === 'on' ? 'checked' : ''}> Mockup first</label>
        <label class="fb-check" title="Filed to Triage; nothing runs until you release it"><input type="checkbox" data-draft="add:hold" ${this.drafts.get('add:hold') === 'on' ? 'checked' : ''}> Hold</label>
      </div>
      <div class="fb-acts fb-add-acts">
        <button type="button" class="btn-secondary" data-fb="close">Cancel</button>
        <button type="button" class="btn-primary" data-fb="submit-add" ${this.busy ? 'disabled' : ''}>${this.busy ? 'Adding…' : 'Add work'}</button>
      </div>
      ${result && html`<h4>Intake filed</h4>${result.features.length > 0
        ? html`<ul class="fb-intake">${result.features.map(
            (f) => html`<li><span class="fo-id">${f.id}</span> ${f.title}${f.mockupFirst ? html` <span class="fb-path">· mockup first</span>` : ''}${f.size === 'small' ? html` <span class="fb-path">· quick</span>` : ''}${f.requirements.length > 0
              ? html`<ul>${f.requirements.map((r) => html`<li class="fb-path">requirement: ${r}</li>`)}</ul>`
              : ''}</li>`
          )}</ul>`
        : html`<p class="fb-path">Nothing was filed.</p>`}`}`;
  }

  private viewButton(view: UnitView, label: string): SafeHtml {
    return html`<button type="button" class="btn-secondary" data-fb="view" data-view="${view}">${label}</button>`;
  }
}

/** A review waits for you: the drawer opens on Decision. */
export function hasDecision(u: FactoryBoardUnit): boolean {
  // A failure park (a review that never started) has no verdict to decide on: Retry instead.
  return u.column === 'review' && u.needsYou && !u.triage && u.detail.questions.length === 0 && !isFailurePark(u);
}

/**
 * The merge is parked on blocking build reports (steps.ts `reportGate()`): the drawer
 * opens on Decision. `?? []`: a server from before the field sends none.
 */
export function reportGated(u: FactoryBoardUnit): boolean {
  return u.status === 'parked' && (u.detail.reportGate ?? []).length > 0;
}

/** The newest reviewer verdict (a whole track's review included); self-reviews are the Overview's. */
export function latestReview(m: FactoryUnitMetrics): FactoryCheckResult | undefined {
  return [...m.checks].reverse().find((c) => c.step === 'review' || c.step === 'track-review');
}

const VERDICT_LABEL: Record<string, string> = { approve: 'Approve', changes: 'Changes requested', pass: 'Pass' };

/** The areas fetched for a unit at its last commit: a fix round's commit asks again. */
function areasKey(u: FactoryBoardUnit): string {
  return `${u.key}@${u.detail.lastCommit ?? ''}`;
}

/** "8h 12m", "2d 3h", "45m": how long a review has waited; '' when unknown. */
export function waitedFor(since: string | null | undefined, now: number): string {
  const t = since ? Date.parse(since) : NaN;
  if (Number.isNaN(t)) return '';
  const mins = Math.max(0, Math.floor((now - t) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** One row per area: its folder, its lines and a bar scaled to the largest. */
export function renderAreaRows(d: FactoryDiffAreas): SafeHtml {
  const max = Math.max(1, ...d.areas.map((a) => a.lines));
  return html`<ul class="fb-areas">${d.areas.map(
    (a) => html`<li class="${a.other ? 'other' : ''}"><span class="${a.other ? 'fb-path' : 'fb-mono'}" title="${a.files} file${a.files === 1 ? '' : 's'}">${a.area}</span><span class="fb-area-n">${a.lines}</span><span class="fb-area-bar"><i style="width:${Math.round((a.lines / max) * 100)}%"></i></span></li>`
  )}</ul>`;
}

const SEVERITY_RANK: Record<FactoryCheckSeverity, number> = { critical: 0, important: 1, nice: 2 };

/** What POST /api/factory/followups takes per request (server triage.ts MAX_DISCOVERED_PER_STEP). */
export const FOLLOWUPS_PER_REQUEST = 5;

export function findingKey(check: FactoryCheckResult, index: number): string {
  return `${check.id}:${index}`;
}

/** A finding as a follow-up: its title, detail, severity and place. */
export function followupOf(f: FactoryCheckFinding): Record<string, unknown> {
  return {
    title: f.title,
    ...(f.detail ? { detail: f.detail } : {}),
    severity: f.severity,
    ...(f.file ? { file: f.file, ...(f.line !== null ? { line: f.line } : {}) } : {}),
  };
}

/** The findings File follow-up offers: not critical (a critical one blocks the approve) and not filed yet. */
export function fileable(check: FactoryCheckResult, filed: Map<string, unknown>): { finding: FactoryCheckFinding; index: number }[] {
  return check.findings.map((finding, index) => ({ finding, index })).filter((x) => x.finding.severity !== 'critical' && !filed.has(findingKey(check, x.index)));
}

/**
 * What the followups route answers: per item its `index`, the `featureId` filed (or
 * the Inbox feature that already had its title, `filed: false`) and any `duplicateOf`.
 * Read field by field, as readAddResult reads the add route's: malformed entries drop.
 */
export function readFiledWork(data: unknown): { index: number; featureId: string; filed: boolean; duplicateOf?: string }[] {
  if (!Array.isArray(data)) return [];
  return data
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && Number.isInteger((r as Record<string, unknown>).index) && typeof (r as Record<string, unknown>).featureId === 'string')
    .map((r) => ({
      index: r.index as number,
      featureId: r.featureId as string,
      filed: r.filed !== false,
      ...(typeof r.duplicateOf === 'string' ? { duplicateOf: r.duplicateOf } : {}),
    }));
}

/** A metrics answer with the arrays the drawer walks; anything else reads as a failure. */
export function isUnitMetrics(data: unknown): data is FactoryUnitMetrics {
  const m = data as FactoryUnitMetrics | null;
  return !!m && Array.isArray(m.runs) && Array.isArray(m.checks) && Array.isArray(m.steps) && !!m.totals;
}

const COPY_ICON = raw(
  '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15V5a2 2 0 0 1 2-2h10"></path></svg>'
);

/** The copy-id icon; `label` shows the id beside it (the drawer's), cards show the icon only. */
export function copyButton(text: string, label?: string, title = `Copy ${text}`): SafeHtml | '' {
  if (!text) return '';
  return html`<button type="button" class="fb-copy${label ? ' labelled' : ''}" data-fb="copy" data-copy="${text}" title="${title}" aria-label="${title}">${label && html`<span>${label}</span>`}${COPY_ICON}</button>`;
}

/** A card's top line: the item's id, or "track" for a track or lane (its title names it). */
export function cardId(u: FactoryBoardUnit): string {
  return u.isTrack ? 'track' : (u.featureIds[0] ?? u.unitId);
}

/** When a unit began to wait for you: its park's start (park history), not its last update. */
function waitingSince(u: FactoryBoardUnit): string {
  return u.park?.since ?? u.since ?? u.updatedAt;
}

/** The server log filtered to the unit and its features (GET /api/factory/log), opened in a new tab. */
function unitLogUrl(u: FactoryBoardUnit): string {
  return `/api/factory/log?unit=${encodeURIComponent(u.unitId)}&features=${encodeURIComponent(u.featureIds.join(','))}`;
}

/** A unit the needs bar counts: a decision or question (not triage, counted apart), or a parked merge. */
function needsYou(u: FactoryBoardUnit): boolean {
  return !u.triage && u.column !== 'done' && (u.needsYou || (u.column === 'merging' && u.mergeStatus === 'parked'));
}

/** What needs you, longest waiting first: units, then loose merge entries (a session's Land) that parked. */
export function needsYouList(d: FactoryBoard): NeedsEntry[] {
  const unitMergeIds = new Set(d.units.map((u) => u.mergeId).filter(Boolean));
  const units = d.units.filter(needsYou).sort((a, b) => waitingSince(a).localeCompare(waitingSince(b)));
  const merges = d.merges.filter((m) => m.status === 'parked' && !unitMergeIds.has(m.id));
  return [...units.map((u) => ({ kind: 'unit' as const, key: u.key })), ...merges.map((m) => ({ kind: 'merge' as const, id: m.id }))];
}

/** The phone column a unit's card shows in. */
export function phoneColumnOf(u: FactoryBoardUnit): PhoneColumn {
  if (u.triage) return 'tri';
  if (u.column === 'done') return 'done';
  return needsYou(u) ? 'you' : 'run';
}

/** How many cards the phone column holds, loose merge entries included. */
function phoneCount(d: FactoryBoard, c: PhoneColumn): number {
  const unitMergeIds = new Set(d.units.map((u) => u.mergeId).filter(Boolean));
  const merges = d.merges.filter((m) => !unitMergeIds.has(m.id));
  const mergeCol = (m: FactoryMergeSummary): PhoneColumn => (m.status === 'parked' ? 'you' : m.status === 'merged' ? 'done' : 'run');
  return d.units.filter((u) => phoneColumnOf(u) === c).length + merges.filter((m) => mergeCol(m) === c).length;
}

/** "14:05" today, "yesterday", else "9 Dec": when the report counts from, in local time. */
export function sinceLabel(iso: string, now = new Date()): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return 'last visit';
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(t)) / 86_400_000);
  if (days <= 0) return t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (days === 1) return 'yesterday';
  return t.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

const FEATURE_STATE: Record<string, string> = { done: 'done', now: 'building', todo: 'queued' };

/** The Overview's features: a state dot, the id with its copy icon on one line, the title. */
function renderFeatureList(u: FactoryBoardUnit, isLane: boolean): SafeHtml {
  const byId = new Map(u.features.map((f) => [f.id, f]));
  const ids = [...u.featureIds, ...u.features.map((f) => f.id).filter((id) => !u.featureIds.includes(id))];
  return html`<h4 class="fb-flist-h">Features · ${ids.length}${isLane ? html` <span class="fb-path">this lane, its own worktree</span>` : ''}</h4>
    <ul class="fb-flist">${ids.map((id) => {
      const f = byId.get(id);
      const state = f?.state ?? '';
      return html`<li class="${state}"><span class="fb-fl-dot ${state}" title="${FEATURE_STATE[state] ?? ''}"></span><span class="fb-fl-id"><code>${id}</code>${copyButton(id)}</span><span class="fb-fl-title">${f?.title ?? ''}</span></li>`;
    })}</ul>`;
}

const EMPTY_COLUMN: Record<BoardColumn, string> = {
  triage: 'Nothing to triage.',
  ready: 'Nothing ready.',
  progress: 'Nothing in progress.',
  review: 'Nothing in review.',
  merging: 'Queue empty.',
  done: 'Nothing merged today.',
};

/** A column header's count; In progress and Review say what kind. */
function columnCount(col: BoardColumn, units: FactoryBoardUnit[], n: number): string {
  if (col === 'progress' && units.length > 0) {
    // An unclaimed unit (waiting on another item, given back by Pause) has no run either, so
    // its run state is `between` too; only a claimed one can be verifying.
    const waits = (u: FactoryBoardUnit) => cardState(u) === 'verify' && u.status === 'open';
    const by = (s: string) => units.filter((u) => cardState(u) === s && !waits(u)).length;
    const kinds: [number, string][] = [
      [by('working'), 'working'],
      [by('queued'), 'queued'],
      [by('verify'), 'verifying'],
      [units.filter(waits).length, 'waiting'],
    ];
    return kinds.filter(([count]) => count > 0).map(([count, what]) => `${count} ${what}`).join(' · ') || String(n);
  }
  if (col === 'review' && units.length > 0) {
    const you = units.filter((u) => u.needsYou).length;
    const agent = units.length - you;
    return [agent > 0 ? `${agent} reviewing` : '', `${you} your call`].filter(Boolean).join(' · ');
  }
  return String(n);
}

/**
 * The reasons a review was escalated, one per chip. The reviewer step joins them with
 * "; " on the park reason's first line (`review: escalated: a; b`, factory/review-step.ts),
 * followed by the verdict; no payload carries them apart.
 */
export function escalationReasons(parkReason: string | null): string[] {
  const first = (parkReason ?? '').split('\n')[0].replace(/^review: (escalated: )?/, '').trim();
  return first ? first.split(/;\s+/).map((r) => r.trim()).filter(Boolean) : [];
}

/** "12/15" for a limit row, the value alone when nothing is measured against it. */
function limitLine(l: FactoryLimitInfo): string {
  const pct = l.key === 'fiveHourCapPct' || l.key === 'weeklyCapPct' ? '%' : '';
  return `${l.label}: ${l.used !== null ? `${l.used}${pct} of ` : ''}${l.value}${pct}${l.limiting ? ' (holding work back)' : ''}`;
}

/**
 * The header's agents chip (project/factory-board-trims.md): "3/15", agents running out of
 * at most (Factory seats, factory/board-seats.ts). Its tooltip says who waits behind whom
 * and lists every other limit; a hold shows as text too, since a tooltip can't be tapped.
 * A click opens Settings.
 */
export function renderAgentsChip(d: FactoryBoard): SafeHtml {
  const { paused, started } = d.dispatch;
  const { seats } = d;
  const used = Math.min(seats.used, seats.total);
  const title = (key: string) => d.units.find((u) => u.key === key)?.title ?? key;
  const limiting = d.limits.filter((l) => l.key !== 'seats' && l.limiting);
  const lines = [
    'Agents running / at most',
    seats.waiting.length > 0
      ? `${seats.waiting.map(title).join(', ')} waiting behind ${seats.holders.map(title).join(', ') || 'the seats in use'}.`
      : '',
    paused ? `Paused: ${paused}` : '',
    started ? '' : 'The dispatcher is off in this server',
    ...d.limits.map(limitLine),
    ...Object.values(d.dispatch.capped).map((why) => `Capped by plan usage: ${why}`),
  ].filter(Boolean);
  const state = seats.waiting.length > 0 ? 'waiting' : paused || !started ? 'held' : limiting.length > 0 ? 'capped' : 'ok';
  // Paused from the board: the switch beside the chip and the bar say so already.
  const text = paused
    ? d.dispatch.pause ? '' : 'paused'
    : !started
      ? 'dispatcher off'
      : seats.waiting.length > 0
        ? `${seats.waiting.length} waiting`
        : limiting.length > 0
          ? `${limiting[0].label.toLowerCase()} holds work`
          : '';
  return html`<button type="button" class="fb-agents ${state}" data-fb="settings" title="${lines.join('\n')}" aria-label="${used} of ${seats.total} agents running. ${lines.slice(1).join(' ')} Open Settings">
      <span class="fb-agents-dot${used > 0 ? ' on' : ''}"></span><b>${used}/${seats.total}</b>${text && html`<span>· ${text}</span>`}
    </button>`;
}

/** "Opus 5.5" for `claude-opus-5-5`, and its family for the chip's colour; an unknown id as recorded. */
export function modelName(id: string): { label: string; family: string } {
  // The version ends at a date (`-20251001`), a context suffix (`[1m]`) or the end.
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=-|\[|$)/.exec(id);
  if (!m) return { label: id, family: '' };
  const family = m[1];
  return { label: `${family.charAt(0).toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`, family };
}

/** Today's factory tokens, a chip per model; one total chip before any run today. */
export function renderTokensToday(d: FactoryBoard): SafeHtml {
  // No raw UTC time in the tooltip (project/factory-board-trims.md): "today" is the server's day.
  const title = (tokens: number) => `Factory tokens today: ${formatTokens(tokens)}`;
  const byModel = d.tokensTodayByModel ?? [];
  if (byModel.length === 0) return html`<span class="fb-chip fb-tok" title="${title(d.tokensToday)}">today · ${formatTokens(d.tokensToday)}</span>`;
  return html`${byModel.map((t) => {
    const { label, family } = modelName(t.model);
    return html`<span class="fb-chip fb-tok ${family}" title="${title(t.tokens)}">${label} · ${formatTokens(t.tokens)}</span>`;
  })}`;
}

/**
 * Cancel is offered on any live unit no terminal session holds and no merge is
 * running for (server factory/cancel.ts refuses those too): a parked merge is dropped.
 */
export function cancellable(u: FactoryBoardUnit): boolean {
  if (u.triage || u.claim || u.status === 'done') return false;
  return !(u.column === 'merging' && u.mergeStatus !== 'parked');
}
