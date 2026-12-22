import { html, joinHtml, setHtml, type SafeHtml } from './html-utils.js';
import { failureMessage, jsonPost, requestJson } from './api.js';
import { timeAgo } from './format.js';
import { openTrackDeleteDialog } from './track-delete-dialog.js';
import { openBranchNowDialog } from './track-branch-now-dialog.js';
import { installTrackDependencies } from './track-picker.js';
import { BUILD_CHANGED_EVENT } from './server-restart.js';
import { formatUsageCost, hasSpend, projectUsageTooltip, type ProjectUsage } from './usage-format.js';
import type { FactorySummary } from '../shared/protocol.js';
import { factorySignature, refreshPillAges } from './project-factory-status.js';
import {
  isDoneTrack,
  renderAddRow,
  renderBoardControls,
  renderCollapseAll,
  renderHiddenDone,
  renderNoIndex,
  renderOrphanBranches,
  renderProgress,
  renderQaCard,
  renderTrack,
  specKey,
  trackKey,
  unbranchedFor,
  type UnbranchedWork,
} from './project-feature-board.js';
import {
  isPhaseGroupActivation,
  setPhaseGroupCollapsed,
  togglePhaseGroup,
} from './phase-group.js';

/**
 * Client for the project workspace: the canonical PROJECT.md board.
 *
 * Mirrors the server types in src/server/projects/. Every mutation echoes the
 * `revision` it last read; a 409 means the file changed underneath (a hand
 * edit, an agent pass) and the board reloads rather than clobbering it.
 */

export type FeatureStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface Feature {
  id: string;
  status: FeatureStatus;
  priority: number | null;
  title: string;
  spec: string | null;
}

export interface WorkspaceTrack {
  name: string;
  features: Feature[];
  /** The track's own branch while it is being implemented (docs/track-branches.md). */
  branch: { name: string; worktreePath: string; baseBranch: string } | null;
  /**
   * A branched track's lines live in its worktree's PROJECT.md: this is that
   * file's revision, sent on writes to its features. Null: main's file.
   */
  revision?: string | null;
  /** Lines main's PROJECT.md also has for this branched track ("both copies"). */
  alsoOnMain?: number;
  /** Branched, but the worktree has no section for it. */
  planMissing?: boolean;
  /** Branched, but the worktree folder is gone. */
  worktreeMissing?: boolean;
  /** Running sessions in the track's worktree, which Land closes. */
  openSessions?: number;
  /** Commits on the base branch this branched track lacks. */
  behind?: number;
  /** Paths merging the base in would conflict on (plan files excluded); null: unknown. */
  wouldConflict?: string[] | null;
  /** The worktree has a merge in progress. */
  mergeInProgress?: boolean;
}

/** The Land confirmation, naming the worktree sessions Land will close. */
export function landConfirmText(track: string, openSessions: number): string {
  const closing =
    openSessions > 0
      ? ` ${openSessions} open session${openSessions === 1 ? '' : 's'} in its worktree will be closed.`
      : '';
  return `Land "${track}"? Its branch is merged, its worktree removed, and the project rebuilt.${closing}`;
}

/** The Abort merge confirmation, naming what is lost. */
export function abortMergeConfirmText(track: string): string {
  return (
    `Abort the merge in "${track}"? Any conflict resolution and other uncommitted changes made during the merge ` +
    `will be discarded.`
  );
}

/** The Update from main confirmation, naming the branch merged in. */
export function updateConfirmText(track: string, baseBranch: string): string {
  return (
    `Merge ${baseBranch} into "${track}"? It runs in the track's worktree and keeps the track's plan. ` +
    `Code conflicts abort it with nothing changed. Run the tests in the track's session afterwards.`
  );
}

/**
 * The revision of the file a write lands in: a branched track's own (its
 * worktree's PROJECT.md), main's otherwise. Pass the track a feature sits in,
 * or the track a new feature goes to.
 */
export function revisionFor(project: WorkspaceProject, track: WorkspaceTrack | undefined): string {
  return track?.revision ?? project.revision;
}

function trackOf(project: WorkspaceProject, featureId: string): WorkspaceTrack | undefined {
  return project.tracks.find((t) => t.features.some((f) => f.id === featureId));
}

export interface VcsCapabilities {
  kind: 'git' | 'plastic' | 'none';
  canDispatch: boolean;
  needsInit: boolean;
  canPush: boolean;
  note: string | null;
}

export interface FeatureCounts {
  total: number;
  done: number;
  in_progress: number;
  pending: number;
  blocked: number;
}

export interface QaDoc {
  driver: 'commands' | 'playwright' | 'unity' | 'manual';
  commands: string[];
  body: string;
  exists: boolean;
}

export interface WorkspaceProject {
  cwd: string;
  name: string;
  nested: string[];
  registered: boolean;
  /** Starred in the sidebar; pinned above the rest of the list. */
  favorite: boolean;
  /**
   * The account new sessions default to and jobs run under: `own` is this
   * project's setting; without one, `effective` is a parent's or the configured.
   */
  account: { own: string | null; effective: string; source: 'project' | 'parent' | 'default' };
  vcs: VcsCapabilities;
  hasDoc: boolean;
  revision: string;
  docPath: string;
  status: string | null;
  verify: string[];
  tracks: WorkspaceTrack[];
  /** Unlanded track branches whose heading is gone from PROJECT.md. */
  orphanBranches: { trackName: string; branch: string; worktreePath: string }[];
  counts: FeatureCounts;
  lastActivity: string | null;
  lastModified: string | null;
  transcriptCount: number;
  /** Everything the project spent, from the usage ledger; null before any is read. */
  usage?: ProjectUsage | null;
}

const FEATURE_STATUSES: FeatureStatus[] = ['pending', 'in_progress', 'done', 'blocked'];

/** localStorage key holding the folded tracks, as an array of `trackKey()` strings. */
const COLLAPSED_TRACKS_KEY = 'pw.collapsedTracks';
/** localStorage key for "Hide done tracks": '0' shows them; on by default. */
const HIDE_DONE_KEY = 'pw.hideDoneTracks';

function loadHideDone(): boolean {
  try {
    return localStorage.getItem(HIDE_DONE_KEY) !== '0';
  } catch {
    return true;
  }
}

function saveHideDone(hide: boolean): void {
  try {
    localStorage.setItem(HIDE_DONE_KEY, hide ? '1' : '0');
  } catch {
    /* private browsing or a full quota — the toggle still works for this session. */
  }
}

/** "Spent $1,218": whole dollars with separators once cents stop mattering. */
export function spendLabel(usage: ProjectUsage): string {
  const cost = usage.total.costUsd;
  const amount = cost >= 100 ? `$${Math.round(cost).toLocaleString('en-US')}` : formatUsageCost(usage.total);
  return `Spent ${amount}`;
}

function loadCollapsedTracks(): string[] {
  try {
    const raw = localStorage.getItem(COLLAPSED_TRACKS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function saveCollapsedTracks(keys: Set<string>): void {
  try {
    localStorage.setItem(COLLAPSED_TRACKS_KEY, JSON.stringify([...keys]));
  } catch {
    /* private browsing or a full quota — folding still works for this session. */
  }
}

/** Favourites first; `sort` is stable, so each group keeps the server's recency order. */
export function favoritesFirst<T extends { favorite: boolean }>(board: T[]): T[] {
  return [...board].sort((a, b) => Number(b.favorite) - Number(a.favorite));
}

/** True for the row the favourites divider goes under: only when a rest follows. */
export function isLastFavorite(ordered: { favorite: boolean }[], i: number): boolean {
  const next = ordered[i + 1];
  return ordered[i].favorite && next !== undefined && !next.favorite;
}

/** Close every open ⋯ menu inside `root`. */
function closeMenus(root: HTMLElement): void {
  for (const menu of root.querySelectorAll<HTMLElement>('.pw-menu:not([hidden])')) {
    menu.hidden = true;
    menu.parentElement?.querySelector('.pw-kebab')?.setAttribute('aria-expanded', 'false');
  }
}

export class ProjectWorkspace {
  private board: WorkspaceProject[] = [];
  private selectedCwd: string | null = null;
  /** Track requests (Update, Land, …) awaiting their answer; each reloads the board when it comes. */
  private trackRequestsInFlight = 0;
  /** Projects whose migration run produced nothing, so the button offers Retry. */
  private failedMigrations = new Map<string, string>();
  private busy = new Set<string>();
  /** QA contract per project, loaded with the detail view. */
  private qaDocs = new Map<string, QaDoc | null>();
  private qaBusy = new Set<string>();
  /**
   * Specs the user has opened, keyed `cwd|featureId`.
   *
   * A feature's spec is a file on disk that the board only ever pointed at
   * through a tooltip. `undefined` means not fetched, `null` means fetched and
   * unreadable — the two say different things to the reader.
   */
  private specs = new Map<string, string | null>();
  /**
   * Work on main guessed per unbranched track, by project. Fetched once per
   * render of a project and dropped on reload(), so the board always renders
   * from state — the fetch re-renders when it lands.
   */
  private unbranched = new Map<string, UnbranchedWork | 'loading'>();
  /**
   * Tracks whose delete plan is loading, keyed `cwd|track`. Planning reads the
   * git history and the track's transcripts — about a second — so the button
   * says so rather than looking dead. State, not a DOM patch: every render
   * replaces the board.
   */
  private planning = new Set<string>();
  /**
   * Tracks the user has folded away, keyed by (cwd, track). Held here rather
   * than in the DOM because every mutation re-renders the whole board, and
   * persisted so a long index doesn't unfold itself on every reload.
   */
  private collapsedTracks = new Set<string>(loadCollapsedTracks());
  /** Projects whose star toggle is still being saved. */
  private favoriteBusy = new Set<string>();
  /** The configured account names (`GET /api/accounts`); null until loaded. */
  private accountNames: string[] | null = null;
  private accountNamesLoading = false;
  /** Projects whose account change is still being saved. */
  private accountBusy = new Set<string>();
  private flashTimer: number | null = null;
  /** Open session clicks still waiting on a branch or an install, keyed by (cwd, track). */
  private openingTrack = new Set<string>();
  /** "Hide done tracks", remembered per browser. */
  private hideDoneTracks = loadHideDone();
  /** The last pushed `factory.summary`: the status pills on tracks and features. */
  private factory: FactorySummary | null = null;
  /** What the open project showed of it, so an unrelated push doesn't re-render. */
  private factoryShown = '';

  constructor(
    private readonly onSelect: (cwd: string) => void,
    private readonly onOpenSession: (cwd: string) => void,
    /** Open a terminal in a track's worktree; `notice` is shown at its top. */
    private readonly onOpenTrackSession: (worktreePath: string, trackName: string, notice?: string) => void,
    /** Open the factory board, on a unit's drawer when a key is given. Absent: no factory links. */
    private readonly onOpenFactory?: (unitKey?: string) => void
  ) {
    // The header's Account select is re-rendered with the badges, so it is
    // listened to by delegation rather than per render.
    document.addEventListener('change', (event) => {
      const select = event.target as HTMLElement | null;
      if (!(select instanceof HTMLSelectElement) || !select.matches('[data-project-account]')) return;
      const cwd = select.dataset.cwd;
      if (cwd) void this.setAccount(cwd, select.value || null);
    });
  }

  getProject(cwd: string): WorkspaceProject | undefined {
    return this.board.find((p) => p.cwd === cwd);
  }

  getBoard(): WorkspaceProject[] {
    return this.board;
  }

  setSelected(cwd: string | null): void {
    this.selectedCwd = cwd;
  }

  // --- Loading -----------------------------------------------------------

  async loadBoard(): Promise<void> {
    const listEl = document.getElementById('project-list');
    try {
      const res = await fetch('/api/projects');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { projects: WorkspaceProject[] };
      this.board = data.projects || [];
      this.renderList();
    } catch (error) {
      if (listEl) {
        setHtml(
          listEl,
          html`<li class="project-empty">Couldn't load projects: ${error instanceof Error ? error.message : String(error)}</li>`
        );
      }
    }
  }

  // --- Sidebar list ------------------------------------------------------

  renderList(): void {
    const listEl = document.getElementById('project-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (this.board.length === 0) {
      setHtml(listEl, html`<li class="project-empty">No projects found.</li>`);
      return;
    }

    const ordered = favoritesFirst(this.board);
    for (const [i, project] of ordered.entries()) {
      const li = document.createElement('li');
      li.className = 'project-item';
      if (this.selectedCwd === project.cwd) li.classList.add('active');
      if (isLastFavorite(ordered, i)) li.classList.add('last-favorite');

      const dot = document.createElement('span');
      dot.className = `project-status-dot ${this.statusClass(project)}`;
      dot.title = project.hasDoc
        ? `${project.counts.done}/${project.counts.total} done`
        : 'No project index yet';
      li.appendChild(dot);

      const body = document.createElement('div');
      body.className = 'project-item-body';

      const meta: string[] = [];
      if (project.lastActivity) meta.push(timeAgo(project.lastActivity));
      else if (project.lastModified) meta.push(`~${timeAgo(project.lastModified)}`);
      if (project.vcs.kind !== 'git') meta.push(project.vcs.kind === 'none' ? 'no repo' : 'plastic');
      if (project.nested.length > 0) meta.push(`+${project.nested.length} dirs`);
      if (!project.hasDoc) meta.push('no index');

      setHtml(
        body,
        html`
        <div class="project-item-name">${project.name}</div>
        <div class="project-item-meta">${meta.join(' · ')}</div>`
      );
      li.appendChild(body);

      if (project.hasDoc && project.counts.total > 0) {
        const badges = document.createElement('div');
        badges.className = 'project-badges';
        const { blocked, in_progress: active, total, done } = project.counts;
        setHtml(
          badges,
          html`${blocked > 0 && html`<span class="project-badge blockers" title="Blocked">! ${blocked}</span>`}${
            active > 0 && html`<span class="project-badge open" title="In progress">◐ ${active}</span>`
          }<span class="project-badge" title="Features done">${done}/${total}</span>`
        );
        li.appendChild(badges);
      }

      const star = document.createElement('button');
      star.type = 'button';
      star.className = `project-fav-btn${project.favorite ? ' on' : ''}`;
      // A class, not `disabled`: a click on a disabled button may reach the row
      // and open the project. toggleFavorite() ignores it while busy.
      star.classList.toggle('busy', this.favoriteBusy.has(project.cwd));
      star.textContent = project.favorite ? '★' : '☆';
      star.title = project.favorite ? 'Remove from favourites' : 'Add to favourites';
      // Fixed name: aria-pressed carries the state, and a label that flips with
      // it reads backwards ("Remove from favourites, pressed").
      star.setAttribute('aria-label', 'Favourite');
      star.setAttribute('aria-pressed', String(project.favorite));
      star.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.toggleFavorite(project);
      });
      li.appendChild(star);

      li.addEventListener('click', () => this.onSelect(project.cwd));
      listEl.appendChild(li);
    }
  }

  /**
   * Star or unstar a project. Applied optimistically so the row moves at once,
   * and rolled back if the server refuses — a star that silently didn't save
   * would reappear unstarred on the next device.
   */
  private async toggleFavorite(project: WorkspaceProject): Promise<void> {
    // One request per project at a time: two in flight can land in either
    // order, and a failed first one would roll back over the second click.
    const { cwd } = project;
    if (this.favoriteBusy.has(cwd)) return;
    this.favoriteBusy.add(cwd);
    const previous = project.favorite;
    project.favorite = !previous;
    this.renderList();
    const result = await requestJson('/api/projects/favorite', jsonPost({ cwd, favorite: !previous }));
    if (!result.ok) {
      const message = failureMessage(result, 'Could not save favourite.');
      console.error('Failed to save favourite:', message);
      this.flash(message);
      // A reload while the request was out replaces the board, so roll back the
      // row that is on screen now, not the object this call started with.
      const current = this.getProject(cwd);
      if (current) current.favorite = previous;
    }
    this.favoriteBusy.delete(cwd);
    this.renderList();
  }

  /**
   * Status dot. Unlike the old board this reflects the project's own declared
   * state and its feature progress, falling back to recency only when there is
   * no index to read.
   */
  private statusClass(project: WorkspaceProject): string {
    if (!project.hasDoc) return 'nolog';
    if (project.counts.blocked > 0) return 'blocked';
    if (project.counts.in_progress > 0) return 'fresh';
    if (project.counts.total > 0 && project.counts.done === project.counts.total) return 'shipped';
    return 'recent';
  }

  // --- Detail: features --------------------------------------------------

  /** Render the feature board for a project into `container`. */
  renderFeatures(container: HTMLElement, cwd: string): void {
    const project = this.getProject(cwd);
    if (!project) {
      container.innerHTML = '';
      return;
    }

    if (!project.hasDoc) {
      setHtml(
        container,
        renderNoIndex(project, this.failedMigrations.get(project.cwd), this.busy.has(project.cwd))
      );
      return;
    }

    this.factoryShown = factorySignature(this.factory, project.cwd);
    const shown = this.hideDoneTracks
      ? project.tracks.filter((t) => !isDoneTrack(project, t, this.factory))
      : project.tracks;
    const tracks = joinHtml([
      ...shown.map((track) =>
        renderTrack(project, track, this.collapsedTracks, this.planning, this.unbranched, this.specs, this.factory)
      ),
      renderHiddenDone(project, project.tracks.length - shown.length),
      renderOrphanBranches(project),
    ]);
    this.ensureUnbranched(project);
    const empty =
      project.counts.total === 0
        ? html`<div class="project-empty">No features yet — add the first one below.</div>`
        : '';

    setHtml(
      container,
      html`
      <div class="pw-features">
        <div class="pw-subhead">
          <h3 class="project-log-subhead">Features</h3>
          <div class="pw-subhead-right">
            ${renderProgress(project)}
            ${renderBoardControls(project, this.hideDoneTracks, !!this.onOpenFactory)}
            ${renderCollapseAll(project, this.collapsedTracks)}
          </div>
        </div>
        ${tracks}${empty}
        ${renderAddRow(project)}
        ${renderQaCard(project, this.qaDocs.get(project.cwd), this.qaBusy.has(project.cwd))}
      </div>`
    );
  }

  /** Load a project's QA contract for the detail view. */
  async loadQa(cwd: string): Promise<void> {
    try {
      const res = await fetch(`/api/projects/qa?cwd=${encodeURIComponent(cwd)}`);
      const data = (await res.json()) as { doc: QaDoc | null };
      this.qaDocs.set(cwd, data.doc);
    } catch {
      this.qaDocs.set(cwd, null);
    }
    this.refreshDetail(cwd);
  }

  /** Draft a QA doc for the user to edit and approve. */
  async generateQa(cwd: string): Promise<void> {
    if (this.qaBusy.has(cwd)) return;
    this.qaBusy.add(cwd);
    this.refreshDetail(cwd);
    try {
      const res = await fetch('/api/projects/qa/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd }),
      });
      const data = (await res.json()) as {
        outcome?: string;
        detail?: string | null;
        doc?: QaDoc | null;
      };
      if (data.outcome === 'error') {
        this.flash(data.detail || 'Could not draft a QA doc.');
      } else {
        if (data.detail) this.flash(data.detail);
        this.qaDocs.set(cwd, data.doc ?? null);
      }
    } catch (error) {
      this.flash(error instanceof Error ? error.message : 'Could not draft a QA doc.');
    } finally {
      this.qaBusy.delete(cwd);
      this.refreshDetail(cwd);
    }
  }

  /**
   * Fold or unfold one track. The fold itself is a class toggle on the group —
   * re-rendering the board would rebuild every feature row and throw away the
   * focused head for a change CSS already handles. The set is updated alongside
   * so the fold survives the *next* re-render, whatever triggers it.
   */
  private toggleTrack(head: HTMLElement, cwd: string, track: string): void {
    const collapsed = togglePhaseGroup(head);
    const key = trackKey(cwd, track);
    if (collapsed) this.collapsedTracks.add(key);
    else this.collapsedTracks.delete(key);
    saveCollapsedTracks(this.collapsedTracks);
    this.syncCollapseAll(head, cwd);
  }

  /** Fold every track at once, or unfold them all if they are already folded. */
  private toggleAllTracks(button: HTMLElement, cwd: string): void {
    const heads = this.trackHeads(button, cwd);
    if (heads.length === 0) return;
    const collapse = !heads.every((h) => h.closest('.phase-group')?.classList.contains('collapsed'));
    for (const head of heads) {
      setPhaseGroupCollapsed(head, collapse);
      const key = trackKey(cwd, head.dataset.track || '');
      if (collapse) this.collapsedTracks.add(key);
      else this.collapsedTracks.delete(key);
    }
    saveCollapsedTracks(this.collapsedTracks);
    this.syncCollapseAll(button, cwd);
  }

  /**
   * The track heads of one project, found from any element inside its board.
   * Scoped to that board and matched on cwd as well as track: only one project
   * renders at a time today, but a lookup that relies on it is a trap.
   */
  private trackHeads(origin: HTMLElement, cwd: string): HTMLElement[] {
    const root = origin.closest('.pw-features') || origin.ownerDocument;
    return [...root.querySelectorAll<HTMLElement>('.pw-track-head')].filter(
      (h) => h.dataset.cwd === cwd
    );
  }

  /**
   * Keep the Collapse all / Expand all button honest after a fold. It is the
   * one thing on the board that a class toggle can't update on its own.
   */
  private syncCollapseAll(origin: HTMLElement, cwd: string): void {
    const button = origin
      .closest('.pw-features')
      ?.querySelector<HTMLElement>('.pw-collapse-all');
    if (!button) return;
    const heads = this.trackHeads(origin, cwd);
    const allCollapsed =
      heads.length > 0 &&
      heads.every((h) => h.closest('.phase-group')?.classList.contains('collapsed'));
    button.textContent = allCollapsed ? 'Expand all' : 'Collapse all';
    button.title = `${allCollapsed ? 'Expand' : 'Collapse'} every track`;
  }

  /**
   * Open or close a feature's spec.
   *
   * Served by /api/projects/detail, which already resolves a named feature's
   * spec through the registry guard — it had simply never had a caller.
   */
  async toggleSpec(cwd: string, featureId: string): Promise<void> {
    const key = specKey(cwd, featureId);
    if (this.specs.has(key)) {
      this.specs.delete(key);
      this.refreshDetail(cwd);
      return;
    }
    try {
      const res = await fetch(
        `/api/projects/detail?cwd=${encodeURIComponent(cwd)}&feature=${encodeURIComponent(featureId)}`
      );
      const data = (await res.json()) as { spec: string | null };
      this.specs.set(key, data.spec);
    } catch {
      this.specs.set(key, null);
    }
    this.refreshDetail(cwd);
  }

  // --- Mutations ---------------------------------------------------------

  /**
   * Send a mutation, then reload the board so the next edit carries a fresh
   * revision. A 409 means someone else wrote the file first; the reload shows
   * their version rather than forcing ours over it.
   */
  private async mutate(
    path: string,
    method: 'POST' | 'PATCH' | 'DELETE',
    body: Record<string, unknown>
  ): Promise<boolean> {
    const result = await requestJson<{ conflict?: boolean }>(path, { ...jsonPost(body), method });
    if (result.status === 409) {
      // Two kinds: the file moved underneath (`conflict`), or the project is
      // busy — a branched track's file is written under the project lock,
      // so a Land in progress refuses the write with its own reason.
      const { conflict, error } = result.data;
      await this.reload();
      this.flash(conflict || !error ? 'PROJECT.md changed on disk — reloaded. Try again.' : error);
      return false;
    }
    if (!result.ok) {
      this.flash(failureMessage(result, 'Request failed'));
      return false;
    }
    await this.reload();
    return true;
  }

  async addFeature(cwd: string, title: string, priority: string, track?: string): Promise<boolean> {
    const project = this.getProject(cwd);
    if (!project || !title.trim()) return false;
    // No track: the server adds to main's first track, so main's revision.
    const target = track ? project.tracks.find((t) => t.name === track) : undefined;
    return this.mutate('/api/projects/feature', 'POST', {
      cwd,
      revision: revisionFor(project, target),
      title: title.trim(),
      ...(priority ? { priority: Number(priority) } : {}),
      ...(track ? { track } : {}),
    });
  }

  /** Set a feature's status, picked from its ⋯ menu. */
  async setStatus(cwd: string, id: string, status: FeatureStatus): Promise<boolean> {
    const project = this.getProject(cwd);
    const feature = project?.tracks.flatMap((t) => t.features).find((f) => f.id === id);
    if (!project || !feature || feature.status === status) return false;
    return this.mutate('/api/projects/feature', 'PATCH', {
      cwd,
      revision: revisionFor(project, trackOf(project, id)),
      id,
      status,
    });
  }

  /** A `factory.summary` was pushed: re-render the open project only if its pills changed. */
  onFactorySummary(summary: FactorySummary): void {
    this.factory = summary;
    const cwd = this.selectedCwd;
    if (!cwd) return;
    if (factorySignature(summary, cwd) === this.factoryShown) return refreshPillAges(document.body, summary, cwd);
    this.refreshDetail(cwd);
  }

  private setHideDone(hide: boolean): void {
    this.hideDoneTracks = hide;
    saveHideDone(hide);
    if (this.selectedCwd) this.refreshDetail(this.selectedCwd);
  }

  async renameFeature(cwd: string, id: string, title: string): Promise<boolean> {
    const project = this.getProject(cwd);
    if (!project || !title.trim()) return false;
    return this.mutate('/api/projects/feature', 'PATCH', {
      cwd,
      revision: revisionFor(project, trackOf(project, id)),
      id,
      title: title.trim(),
    });
  }

  /**
   * Ensure the track's branch exists and has its dependencies, then open a
   * terminal in its worktree. A failed install still opens it, saying why:
   * the session can fix the install or work without tests.
   */
  async openTrackSession(cwd: string, track: string): Promise<void> {
    // An install can take tens of seconds; a second click meanwhile would
    // open a second session once it finished.
    const key = `${cwd}|${track}`;
    if (this.openingTrack.has(key)) return;
    this.openingTrack.add(key);
    try {
      const data = await this.trackRequest<{ branch: { worktreePath: string }; needsInstall?: boolean }>(
        '/api/projects/track/branch',
        { cwd, track }
      );
      if (!data) return;
      let notice: string | undefined;
      if (data.needsInstall) {
        this.flash('Installing dependencies…', 0);
        notice = await installTrackDependencies(cwd, track);
        this.flash(notice ? 'Dependency install failed — opening the session anyway.' : 'Dependencies installed.');
      }
      this.onOpenTrackSession(data.branch.worktreePath, track, notice);
    } finally {
      this.openingTrack.delete(key);
    }
    await this.reload();
  }

  /** Fetch the guessed work on main once for this project, then re-render. */
  private ensureUnbranched(project: WorkspaceProject): void {
    if (!project.vcs.canDispatch || this.unbranched.has(project.cwd)) return;
    this.unbranched.set(project.cwd, 'loading');
    void fetch(`/api/projects/unbranched-work?cwd=${encodeURIComponent(project.cwd)}`)
      .then(async (res) => (res.ok ? ((await res.json()) as { tracks: UnbranchedWork }).tracks : null))
      .catch(() => null)
      .then((tracks) => {
        if (tracks === null) {
          // Not known, so not kept as "none": the next render asks again.
          this.unbranched.delete(project.cwd);
          return;
        }
        this.unbranched.set(project.cwd, tracks);
        if (Object.keys(tracks).length > 0) this.refreshDetail(project.cwd);
      });
  }

  /** Confirm the guessed files, then move them into a new track branch. */
  async branchNow(cwd: string, track: string): Promise<void> {
    const work = unbranchedFor(this.unbranched, cwd, track);
    if (!work || work.files.length === 0) {
      this.flash('Nothing uncommitted to move — only commits, which Delete track offers.');
      return;
    }
    const detail = await openBranchNowDialog(cwd, track, work.files, work.commits);
    if (detail === null) return;
    await this.reload();
    this.flash(detail);
  }

  /** Show the delete plan; on confirm the dialog deletes, and the board reloads. */
  async deleteTrack(cwd: string, track: string): Promise<void> {
    const key = `${cwd}|${track}`;
    if (this.planning.has(key)) return;
    this.planning.add(key);
    this.refreshDetail(cwd);
    const deleted = await openTrackDeleteDialog(
      cwd,
      track,
      (m) => this.flash(m),
      () => {
        this.planning.delete(key);
        this.refreshDetail(cwd);
      }
    );
    if (deleted === null) return;
    await this.reload();
    // The only list of files to check is in this message: it must not time out.
    this.flash(deleted.detail, deleted.unrestored ? 0 : undefined);
  }

  /** Move the lines main still has for a branched track into its worktree. */
  async moveIntoBranch(cwd: string, track: string): Promise<void> {
    const data = await this.trackRequest<{ detail: string }>('/api/projects/track/move-into-branch', {
      cwd,
      track,
    });
    await this.reload();
    if (data) this.flash(data.detail);
  }

  /** Merge the track's base branch into its worktree (the server keeps the plan). */
  async updateTrack(cwd: string, track: string): Promise<void> {
    this.flash(`Updating "${track}" from main… If main changed the dependencies, they are reinstalled too, which can take minutes.`, 0);
    const data = await this.trackRequest<{ detail: string }>('/api/projects/track/update', { cwd, track });
    await this.reload();
    if (data) this.flash(data.detail);
  }

  /** `git merge --abort` in the track's worktree (the board's Abort merge). */
  async abortMerge(cwd: string, track: string): Promise<void> {
    const data = await this.trackRequest<{ detail: string }>('/api/projects/track/abort-merge', { cwd, track });
    await this.reload();
    if (data) this.flash(data.detail);
  }

  /**
   * ▶: the track's open features to the factory, Settings defaults, nothing overridden;
   * split into lanes when groups of them have no link. `oneAgent` keeps it whole.
   */
  async sendToFactory(cwd: string, track: string, oneAgent = false): Promise<void> {
    this.flash(`Sending "${track}" to the factory…`, 0);
    const data = await this.trackRequest<{
      queued: string[];
      plan: { branch: string; review: string; lanes?: { lane: number; featureIds: string[] }[]; atOnce?: number };
    }>('/api/factory/send', { cwd, track, ...(oneAgent ? { oneAgent: true } : {}) });
    await this.reload();
    if (data) {
      const n = data.queued.length;
      const lanes = data.plan.lanes ?? [];
      const shape =
        lanes.length > 1
          ? ` in ${lanes.length} lanes (${data.plan.atOnce ?? lanes.length} run at once)`
          : '';
      this.flash(
        `"${track}": ${n} feature${n === 1 ? '' : 's'} queued in the factory${shape} on ${data.plan.branch}, reviewed per ${data.plan.review}.`
      );
    }
  }

  async landTrack(cwd: string, track: string): Promise<void> {
    // The server builds the project after merging, so the reply can take a while.
    this.flash(`Landing "${track}" and rebuilding…`);
    const data = await this.trackRequest<{ detail: string }>('/api/projects/track/land', {
      cwd,
      track,
    });
    await this.reload();
    if (data) {
      this.flash(data.detail);
      // A Land of this server's own project leaves it behind its build.
      window.dispatchEvent(new window.Event(BUILD_CHANGED_EVENT));
    }
  }

  /**
   * POST to a track endpoint. Unlike mutate(), a 409 here is a refusal with its
   * own reason (a live job, a dirty worktree), not a stale PROJECT.md.
   */
  private async trackRequest<T>(path: string, body: Record<string, unknown>): Promise<T | null> {
    this.trackRequestsInFlight++;
    try {
      const result = await requestJson<T & object>(path, jsonPost(body));
      if (!result.ok) {
        this.flash(failureMessage(result, 'Request failed'));
        return null;
      }
      return result.data;
    } finally {
      this.trackRequestsInFlight--;
    }
  }

  /**
   * A track changed outside this client's requests (a session's Update from
   * main). Skipped while one of this client's own track requests is out: it
   * reloads once it answers, and the server announces before that.
   */
  onProjectsChanged(): void {
    if (this.trackRequestsInFlight > 0) return;
    void this.refresh();
  }

  async deleteFeature(cwd: string, id: string): Promise<boolean> {
    const project = this.getProject(cwd);
    if (!project) return false;
    return this.mutate('/api/projects/feature', 'DELETE', {
      cwd,
      revision: revisionFor(project, trackOf(project, id)),
      id,
    });
  }

  /** Run the one-time conversion of a project's plan docs into PROJECT.md. */
  async migrate(cwd: string): Promise<void> {
    if (this.busy.has(cwd)) return;
    this.busy.add(cwd);
    this.failedMigrations.delete(cwd);
    this.refreshDetail(cwd);
    try {
      const result = await requestJson<{ outcome?: string; detail?: string | null }>(
        '/api/projects/migrate',
        jsonPost({ cwd })
      );
      const { outcome, detail, error } = result.data;
      if (!result.ok || outcome === 'error') {
        this.failedMigrations.set(cwd, detail || error || 'Generation failed');
      } else if (detail) {
        this.flash(detail);
      }
    } finally {
      this.busy.delete(cwd);
      await this.reload();
    }
  }

  private refreshDetail(cwd: string): void {
    if (this.selectedCwd !== cwd) return;
    const container = document.getElementById('project-features');
    if (container) this.renderFeatures(container, cwd);
    const project = this.getProject(cwd);
    const badges = document.getElementById('project-badges-row');
    if (project && badges) setHtml(badges, this.renderHeaderBadges(project));
  }

  /**
   * Set or clear (null) the project's default account. Not optimistic: the
   * select shows what the server saved once the board reloads, and a refusal
   * re-renders it back to the stored value.
   */
  private async setAccount(cwd: string, account: string | null): Promise<void> {
    if (this.accountBusy.has(cwd)) return;
    this.accountBusy.add(cwd);
    try {
      const result = await requestJson('/api/projects/account', jsonPost({ cwd, account }));
      if (!result.ok) {
        const message = failureMessage(result, 'Could not save the project account.');
        console.error('Failed to save project account:', message);
        this.flash(message);
      }
    } finally {
      this.accountBusy.delete(cwd);
      await this.reload();
    }
  }

  /** Fetch the account names once, re-rendering the open header when they land. */
  private loadAccountNames(): void {
    if (this.accountNames || this.accountNamesLoading) return;
    this.accountNamesLoading = true;
    fetch('/api/accounts')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { accounts?: { name: string }[] } | null) => {
        if (data?.accounts) this.accountNames = data.accounts.map((a) => a.name);
      })
      .catch(() => {
        // The select keeps showing only the project's own value.
      })
      .finally(() => {
        this.accountNamesLoading = false;
        if (this.selectedCwd) this.refreshDetail(this.selectedCwd);
      });
  }

  /** The header's Account select: default first (naming what it resolves to), then each account. */
  private renderAccountBadge(project: WorkspaceProject): SafeHtml {
    if (!project.account) return html``; // a board from a server without accounts
    this.loadAccountNames();
    const { own, effective, source } = project.account;
    const fallback = own ? null : effective;
    const names = [...(this.accountNames ?? [])];
    if (own && !names.includes(own)) names.push(own);
    const options = [
      html`<option value=""${own ? '' : ' selected'}>${source === 'parent' ? 'Inherited' : 'Default'}${
        fallback ? ` (${fallback})` : ''
      }</option>`,
      ...names.map((n) => html`<option value="${n}"${n === own ? ' selected' : ''}>${n}</option>`),
    ];
    const title =
      "Claude account this project's new sessions default to and its factory runs use. " +
      'A new session can still pick another.';
    return html`<label class="pw-badge account" title="${title}">Account
      <select class="pw-account-select" data-project-account data-cwd="${project.cwd}"${
        this.accountBusy.has(project.cwd) ? ' disabled' : ''
      }>${options}</select></label>`;
  }

  /**
   * Reload the board AND re-render the open project. Every mutation must go
   * through this: reloading only the sidebar leaves the detail pane showing
   * pre-edit state with a stale revision, so the next edit would 409 against a
   * change the user just made themselves.
   */
  /** Reload after a change made elsewhere (a session-requested Land, say). */
  async refresh(): Promise<void> {
    await this.reload();
  }

  private async reload(): Promise<void> {
    if (this.selectedCwd) this.unbranched.delete(this.selectedCwd);
    await this.loadBoard();
    if (this.selectedCwd) this.refreshDetail(this.selectedCwd);
  }

  /**
   * Transient message in the detail header. `ms` 0 keeps it until the next
   * flash replaces it; an earlier flash's timer never hides a later one.
   */
  private flash(message: string, ms = 6000): void {
    const el = document.getElementById('project-flash');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    if (this.flashTimer !== null) window.clearTimeout(this.flashTimer);
    this.flashTimer = ms > 0 ? window.setTimeout(() => el.classList.add('hidden'), ms) : null;
  }

  // --- Event wiring ------------------------------------------------------

  /**
   * One delegated listener per container rather than per-row handlers, so a
   * re-render never leaks listeners.
   */
  attach(container: HTMLElement): void {
    // A click anywhere else closes an open ⋯ menu; so does Escape, as any menu does.
    container.ownerDocument.addEventListener('click', (event) => {
      if (!container.contains(event.target as Node)) closeMenus(container);
    });
    container.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const open = container.querySelector<HTMLElement>('.pw-menu:not([hidden])');
      if (!open) return;
      closeMenus(container);
      open.parentElement?.querySelector<HTMLElement>('.pw-kebab')?.focus();
    });

    container.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;

      // Checked before the heading: the ⋯ and the factory pill sit inside it.
      const kebab = target.closest('.pw-kebab') as HTMLElement | null;
      if (kebab) {
        const menu = kebab.nextElementSibling as HTMLElement | null;
        const opening = !!menu?.hidden;
        closeMenus(container);
        if (menu && opening) {
          menu.hidden = false;
          kebab.setAttribute('aria-expanded', 'true');
          menu.querySelector<HTMLElement>('.pw-menu-item:not([disabled])')?.focus();
        }
        return;
      }
      // An item acts below and the board re-renders; close its menu now regardless.
      if (target.closest('.pw-menu-item')) closeMenus(container);

      const factoryPill = target.closest('.pw-factory-status') as HTMLElement | null;
      if (factoryPill) {
        this.onOpenFactory?.(factoryPill.dataset.unitKey);
        return;
      }

      if (target.closest('.pw-open-factory')) {
        this.onOpenFactory?.();
        return;
      }

      if (target.closest('.pw-show-done')) {
        this.setHideDone(false);
        return;
      }

      const collapseAll = target.closest('.pw-collapse-all') as HTMLElement | null;
      if (collapseAll) {
        this.toggleAllTracks(collapseAll, collapseAll.dataset.cwd || '');
        return;
      }

      // Checked before the heading itself: these buttons sit inside it.
      const trackSession = target.closest('.pw-track-session') as HTMLElement | null;
      if (trackSession) {
        void this.openTrackSession(trackSession.dataset.cwd || '', trackSession.dataset.track || '');
        return;
      }

      const branchNowBtn = target.closest('.pw-track-branchnow') as HTMLElement | null;
      if (branchNowBtn) {
        void this.branchNow(branchNowBtn.dataset.cwd || '', branchNowBtn.dataset.track || '');
        return;
      }

      const moveInto = target.closest('.pw-track-moveinto') as HTMLElement | null;
      if (moveInto) {
        void this.moveIntoBranch(moveInto.dataset.cwd || '', moveInto.dataset.track || '');
        return;
      }

      const trackDelete = target.closest('.pw-track-delete') as HTMLElement | null;
      if (trackDelete) {
        void this.deleteTrack(trackDelete.dataset.cwd || '', trackDelete.dataset.track || '');
        return;
      }

      const trackFactory = target.closest('.pw-track-factory') as HTMLElement | null;
      if (trackFactory) {
        // Send ▶ always means "the factory, with my Settings defaults": no dialog. The ⋯
        // menu adds "Send as one agent", which skips splitting into lanes for this send.
        void this.sendToFactory(trackFactory.dataset.cwd || '', trackFactory.dataset.track || '', trackFactory.dataset.oneAgent === '1');
        return;
      }

      const trackUpdate = target.closest('.pw-track-update') as HTMLElement | null;
      if (trackUpdate) {
        const track = trackUpdate.dataset.track || '';
        const cwd = trackUpdate.dataset.cwd || '';
        const base = this.getProject(cwd)?.tracks.find((t) => t.name === track)?.branch?.baseBranch || 'main';
        if (confirm(updateConfirmText(track, base))) void this.updateTrack(cwd, track);
        return;
      }

      const abortMerge = target.closest('.pw-track-abort-merge') as HTMLElement | null;
      if (abortMerge) {
        const track = abortMerge.dataset.track || '';
        if (confirm(abortMergeConfirmText(track))) void this.abortMerge(abortMerge.dataset.cwd || '', track);
        return;
      }

      const trackLand = target.closest('.pw-track-land') as HTMLElement | null;
      if (trackLand) {
        const track = trackLand.dataset.track || '';
        const cwd = trackLand.dataset.cwd || '';
        // From the last board load: a session opened since is closed too, and
        // the Land result says how many were.
        const open = this.getProject(cwd)?.tracks.find((t) => t.name === track)?.openSessions ?? 0;
        if (confirm(landConfirmText(track, open))) {
          void this.landTrack(cwd, track);
        }
        return;
      }

      const trackHead = target.closest('.pw-track-head') as HTMLElement | null;
      if (trackHead) {
        this.toggleTrack(trackHead, trackHead.dataset.cwd || '', trackHead.dataset.track || '');
        return;
      }

      const setStatus = target.closest('.pw-set-status') as HTMLElement | null;
      if (setStatus) {
        const status = setStatus.dataset.status as FeatureStatus;
        if (FEATURE_STATUSES.includes(status)) {
          void this.setStatus(setStatus.dataset.cwd || '', setStatus.dataset.id || '', status);
        }
        return;
      }

      const rename = target.closest('.pw-rename') as HTMLElement | null;
      if (rename) {
        const title = rename.closest('.pw-feature')?.querySelector<HTMLElement>('.pw-title');
        if (title) this.promptRename(title);
        return;
      }

      const spec = target.closest('.pw-spec') as HTMLElement | null;
      if (spec) {
        void this.toggleSpec(spec.dataset.cwd || '', spec.dataset.id || '');
        return;
      }

      const del = target.closest('.pw-delete') as HTMLElement | null;
      if (del) {
        const row = del.closest('.pw-feature');
        const title = row?.querySelector('.pw-title')?.textContent || 'this feature';
        if (confirm(`Remove "${title}" from PROJECT.md?`)) {
          void this.deleteFeature(del.dataset.cwd || '', del.dataset.id || '');
        }
        return;
      }

      const qaGen = target.closest('.pw-qa-gen') as HTMLElement | null;
      if (qaGen) {
        void this.generateQa(qaGen.dataset.cwd || '');
        return;
      }

      const migrate = target.closest('.pw-migrate') as HTMLElement | null;
      if (migrate) {
        void this.migrate(migrate.dataset.cwd || '');
        return;
      }

      const title = target.closest('.pw-title') as HTMLElement | null;
      if (title) this.promptRename(title);
    });

    container.addEventListener('change', (event) => {
      const box = (event.target as HTMLElement).closest('.pw-hide-done') as HTMLInputElement | null;
      if (box) this.setHideDone(box.checked);
    });

    container.addEventListener('keydown', (event) => {
      if (!isPhaseGroupActivation(event.key)) return;
      // A focused action button inside the heading handles its own activation.
      if ((event.target as HTMLElement).closest('button')) return;
      const head = (event.target as HTMLElement).closest('.pw-track-head') as HTMLElement | null;
      if (!head) return;
      event.preventDefault();
      this.toggleTrack(head, head.dataset.cwd || '', head.dataset.track || '');
    });

    container.addEventListener('submit', (event) => {
      const form = (event.target as HTMLElement).closest('.pw-add') as HTMLFormElement | null;
      if (!form) return;
      event.preventDefault();
      const titleEl = form.querySelector('.pw-add-title') as HTMLInputElement | null;
      const priorityEl = form.querySelector('.pw-add-priority') as HTMLSelectElement | null;
      const trackEl = form.querySelector('.pw-add-track') as HTMLSelectElement | null;
      const title = titleEl?.value || '';
      if (!title.trim()) return;
      void this.addFeature(
        form.dataset.cwd || '',
        title,
        priorityEl?.value || '',
        trackEl?.value || undefined
      ).then((ok) => {
        if (ok && titleEl) titleEl.value = '';
      });
    });
  }

  private promptRename(title: HTMLElement): void {
    const current = title.textContent || '';
    const next = prompt('Rename feature', current);
    if (next !== null && next.trim() && next !== current) {
      void this.renameFeature(title.dataset.cwd || '', title.dataset.id || '', next);
    }
  }

  /** Header badges describing the project's VCS tier and dispatch eligibility. */
  renderHeaderBadges(project: WorkspaceProject): SafeHtml {
    const badges: SafeHtml[] = [];
    if (project.status) {
      badges.push(html`<span class="pw-badge status">${project.status}</span>`);
    }
    badges.push(
      html`<span class="pw-badge vcs ${project.vcs.kind}" title="${project.vcs.note || 'Git repository'}">${project.vcs.kind}</span>`
    );
    badges.push(this.renderAccountBadge(project));
    if (project.vcs.note) {
      badges.push(html`<span class="pw-badge warn" title="${project.vcs.note}">!</span>`);
    }
    if (project.nested.length > 0) {
      badges.push(
        html`<span class="pw-badge" title="${project.nested.join('\n')}">+${project.nested.length} dirs</span>`
      );
    }
    if (project.usage && hasSpend(project.usage.total)) {
      badges.push(
        html`<span class="pw-usage project" title="${projectUsageTooltip(project.usage)}">${spendLabel(project.usage)}</span>`
      );
    }
    return joinHtml(badges);
  }

  openSession(cwd: string): void {
    this.onOpenSession(cwd);
  }
}
