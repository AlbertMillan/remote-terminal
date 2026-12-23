// Session and WebSocket management
import { pastedFilesText, uploadFailureMessage, uploadPastedFiles } from './pasted-file.js';
import { terminalManager, TerminalManager } from './terminal.js';
import { PipManager } from './pip-manager.js';
import { ProjectWorkspace } from './project-workspace.js';
import { RollupView } from './rollup-view.js';
import { FactoryOverlay } from './factory-overlay.js';
import { FactoryBoardView } from './factory-board.js';
import { FactoryClaims } from './factory-claims.js';
import { FactoryShortcut } from './factory-shortcut.js';
import { PlanUsageChip } from './plan-usage-chip.js';
import { AccountUsageModal } from './account-usage-modal.js';
import { ShortcutsModal } from './shortcuts-modal.js';
import { SessionSocket } from './session-socket.js';
import { CategoryModal, RenameModal } from './name-modals.js';
import { bindGlobalShortcuts, closeOnBackdrop } from './global-shortcuts.js';
import type { Where } from './bug-context.js';
import { BugReporter } from './bug-report.js';
import { BUILD_CHANGED_EVENT, BuildIndicator } from './server-restart.js';
import { SettingsModal } from './settings-modal.js';
import { CategoryStore } from './category-store.js';
import { SessionNotifications } from './session-notifications.js';
import { AccountMoves } from './account-moves.js';
import { showHeaderToast } from './header-toast.js';
import { ProjectLogView } from './project-log-view.js';
import { NewSessionModal, type CreateCwd } from './new-session-modal.js';
import { AccountRefusalModal, LoginRetries } from './account-refusal-modal.js';
import { StopRequests, currentAfterRevive, isLive } from './session-stop.js';
import { AccountMenu } from './account-menu.js';
import { SessionAlertsButton } from './session-alerts.js';
import { SessionListView, openMobileSidebar } from './session-list-view.js';
import { MobileNav } from './mobile-nav.js';
import { SayPanel } from './say-panel.js';
import { ViewerResync, isTerminalReply } from './viewer-resync.js';
import { CATCH_UP_RESET, type FactoryManagerInfo } from '../shared/protocol.js';
import type {
  SessionInfo,
  SessionMovedPayload,
  SessionClaudeNamesPayload,
  SessionWorkingPayload,
  SessionAccountWarningsPayload,
  SessionLoginEndedPayload,
  AccountRefusal,
  SessionReorderedPayload,
  ErrorPayload,
  ServerMessage,
  ConnectionStatus,
} from './session-types.js';

const SESSION_REATTACH_DELAY_MS = 100;

class SessionManager {
  /** The /ws connection: reconnects, numbers messages, answers requests (session-socket.ts). */
  private socket = new SessionSocket({
    onStatus: (status) => this.updateConnectionStatus(status),
    onOpen: () => this.handleSocketOpen(),
    onClose: () => this.handleSocketClose(),
    onMessage: (message) => this.handleMessage(message),
  });
  private sessions: Map<string, SessionInfo> = new Map();
  /** The sidebar's categories and the category.* messages (category-store.ts). */
  private categoryStore = new CategoryStore({
    send: (type, payload) => this.send(type, payload),
    render: () => this.renderSessionList(),
  });
  private currentSessionId: string | null = null;
  /** The factory manager from the last `factory.summary`: the sidebar's pinned row reads it. */
  private managerInfo: FactoryManagerInfo | null = null;
  private previousSessionId: string | null = null; // For reconnection (issue #7)
  private attachingSessionId: string | null = null; // Prevents duplicate attach requests
  /** Another viewer resized the session on screen: re-attach on our next use (viewer-resync.ts). */
  private viewerResync = new ViewerResync();
  private terminalMgr: TerminalManager; // Use imported module instead of window (issue #12)

  /** Badges, notification preferences and desktop notifications (session-notifications.ts). */
  private notifications = new SessionNotifications({
    send: (type, payload) => this.send(type, payload),
    session: (sessionId) => this.sessions.get(sessionId),
    currentSessionId: () => this.currentSessionId,
    attach: (sessionId) => this.attachToSession(sessionId),
    renderBadges: () => {
      this.renderSessionList();
      this.syncPip();
    },
    preferencesChanged: () => this.settingsModal.updateUI(),
    landed: (ok) => {
      // The track is gone from the board, or its worktree is back to take another look.
      void this.workspace.refresh();
      // A land of this server's own project leaves it behind its build.
      if (ok) window.dispatchEvent(new window.Event(BUILD_CHANGED_EVENT));
    },
  });
  private renameModal = new RenameModal((sessionId, name) => this.renameSession(sessionId, name));
  private categoryModal = new CategoryModal({
    create: (name) => this.categoryStore.create(name),
    rename: (categoryId, name) => this.categoryStore.rename(categoryId, name),
  });

  /** The sidebar session list: categories, drag/drop reordering, and session rows. */
  private sessionListView = new SessionListView({
    sessions: this.sessions,
    categories: this.categoryStore.categories,
    sessionNotifications: this.notifications.badges,
    getCurrentSessionId: () => this.currentSessionId,
    attachToSession: (sessionId) => this.attachToSession(sessionId),
    reviveSession: (sessionId) => this.reviveSession(sessionId),
    stopSession: (sessionId) => this.stopSession(sessionId),
    deleteSession: (sessionId) => this.deleteSession(sessionId),
    moveSession: (sessionId, categoryId) => this.moveSession(sessionId, categoryId),
    toggleCategory: (categoryId, collapsed) => this.categoryStore.toggle(categoryId, collapsed),
    deleteCategory: (categoryId) => this.categoryStore.remove(categoryId),
    showCategoryModal: (mode, category) => this.categoryModal.show(mode, category),
    reorderSessions: (updates) => this.send('session.reorder', { sessions: updates }),
    claimOf: (sessionId) => this.factoryClaims.badgeFor(sessionId),
    managerInfo: () => this.managerInfo,
  });

  /** Alt+W: professional terms for a vague word in the prompt (project/say-it-right.md). */
  private sayPanel = new SayPanel({
    // The board and the project views cover the terminal while its session stays attached.
    sessionId: () =>
      this.isAttached() && !document.getElementById('terminal-container')?.classList.contains('hidden') ? this.currentSessionId : null,
    screen: () => this.terminalMgr.screen(),
    grid: () => this.terminalMgr.grid(),
    send: (data) => this.sendToSession(data),
    paste: (text) => this.terminalMgr.paste(text),
    scrollToBottom: () => this.terminalMgr.scrollToBottom(),
    // Not on touch: focusing the terminal raises the keyboard.
    focusTerminal: () => { if (window.matchMedia?.('(hover: hover)').matches) this.terminalMgr.focus(); },
  });

  /** The mobile on-screen navigation bar. */
  private mobileNav = new MobileNav({
    hasCurrentSession: () => !!this.currentSessionId,
    sendTerminalData: (data) => this.sendTerminalData(data),
    fitTerminal: () => this.terminalMgr?.fit(),
    toggleSayPanel: () => this.sayPanel.toggle(),
  });

  // PiP manager
  private pipManager = new PipManager();

  /** The "New Session" modal: name/cwd fields, recent-path suggestions, the Track picker. */
  private newSessionModal = new NewSessionModal({
    createSession: (...args) => this.createSession(...args),
  });

  /** A launch the account preflight refused: Log in / Clean up (docs/accounts.md). */
  private accountRefusal = new AccountRefusalModal({
    logIn: (account, cleanup, retry) => this.startLogin(account, cleanup, retry),
  });
  /** How to send a launch (create, open, revive) again, by its message id, until it is answered. */
  private launchRetries = new Map<string, () => void>();
  /** session.stop requests in flight: a second click waits, a viewers refusal is retried. */
  private stopRequests = new StopRequests();
  /** The header's account chip (project/move-conversation-account.md); null until bound. */
  private accountMenu: AccountMenu | null = null;
  /** "Alert Carmille" for the session on screen (session-alerts.ts). */
  private alertsButton: SessionAlertsButton | null = null;
  /** Moving a session's conversation to another account (account-moves.ts). */
  private accountMoves = new AccountMoves({
    send: (type, payload) => this.send(type, payload),
    launchRetries: this.launchRetries,
    session: (sessionId) => this.sessions.get(sessionId),
    currentSessionId: () => this.currentSessionId,
    revive: (sessionId) => this.reviveSession(sessionId),
    render: () => this.renderSessionList(),
    menuFinished: () => this.accountMenu?.finished(),
    showRefusal: (refusal, retry) => this.accountRefusal.show(refusal, retry),
  });
  /** Launches waiting on a Log in session, retried once it exits (`session.loginEnded`). */
  private loginRetries = new LoginRetries();

  /** The keyboard shortcuts modal and the welcome-screen hints. */
  private shortcutsModal = new ShortcutsModal();

  /** Says when the running server is behind its build: a dot on the Settings gear and its Server tab. */
  private buildIndicator = new BuildIndicator();
  /** A notice for the session being created, until the server names its id. */
  private createNotice: { cwd: string; text: string } | null = null;
  /** Notices to write into a session's terminal on its first attach. */
  private attachNotices = new Map<string, string>();

  /**
   * The canonical PROJECT.md board. Owns the sidebar list and the feature
   * editor; the project-log view keeps the session-history half of the
   * detail view, which still reads SESSION-LOG.md.
   */
  private workspace = new ProjectWorkspace(
    (cwd) => this.projectLogView.showProjectLog(cwd),
    (cwd) => this.showNewSessionModal(cwd),
    (worktreePath, trackName, notice) => this.createSession(trackName, worktreePath, notice),
    // Read when clicked: factoryBoard is built below.
    (unitKey) => void this.factoryBoard.show(unitKey)
  );
  /** Cross-project overview; clicking a row opens that project. */
  private rollup = new RollupView((cwd) => this.projectLogView.showProjectLog(cwd));
  /**
   * The Factory panel over the main area (the Jobs overlay, reworked). Fed by
   * pushed `factory.summary` messages, so it stays current while a terminal is
   * in front of it; its cards and "Open board" lead to the board below.
   */
  private factoryOverlay = new FactoryOverlay({
    openBoard: (unitKey) => void this.factoryBoard.show(unitKey),
    addWork: () => void this.factoryBoard.show(undefined, true),
  });
  /** The factory board in the main area: columns, drawers, Add work, the morning report. */
  private factoryBoard = new FactoryBoardView({
    takeMainArea: () => this.giveMainAreaToBoard(),
    returnToMain: () => this.returnFromBoard(),
    syncOverlay: () => this.syncFactoryOverlay(),
    openSession: (id) => this.openClaimSession(id),
    // The drawer's Live block: a new terminal in the unit's worktree.
    openTerminal: (cwd, name) => this.createSession(name, cwd),
    sessionExists: (id) => this.sessions.has(id),
    currentFolder: () => this.projectLogView.selectedCwd() ?? this.sessions.get(this.currentSessionId ?? '')?.cwd ?? null,
    // Read when clicked: settingsModal is built below.
    openSettings: () => void this.settingsModal.show('factory'),
  });
  /** F2 and the sidebar's bug button. */
  private bugReporter = new BugReporter({
    openItem: (unitKey, inTriage) => void (inTriage ? this.factoryBoard.showInTriage(unitKey) : this.factoryBoard.show(unitKey)),
    where: () => this.whereForReport(),
  });
  /** Which session holds which factory unit: the header's Return to factory and the sidebar badge. */
  private factoryClaims = new FactoryClaims({
    onChange: () => this.sessionListView.render(),
    currentSessionId: () => this.currentSessionId,
    showError: (message) => showHeaderToast(message),
  });
  /** Alt+F and the header's Factory button: the board, and back to the session (factory-shortcut.ts). */
  private factoryShortcut = new FactoryShortcut({
    isBoardOpen: () => this.factoryBoard.isVisible(),
    openBoard: (unitKey) => void this.factoryBoard.resume(unitKey ?? undefined),
    closeBoard: () => {
      this.factoryBoard.hide();
      this.returnFromBoard();
      this.terminalMgr.focus();
    },
    heldUnitKey: () => this.factoryClaims.badgeFor(this.currentSessionId ?? '')?.unit.key ?? null,
  });
  /** Notifications, display, the session limits and Restart; after factoryOverlay and buildIndicator, which it is handed. */
  private settingsModal = new SettingsModal({
    buildBehind: () => this.buildIndicator.behind,
    notificationPreferences: () => this.notifications.preferences,
    setNotificationPreferences: (prefs) => this.notifications.setPreferences(prefs),
    notificationPermission: () => this.notifications.permission(),
    requestNotificationPermission: () => this.notifications.requestPermission(),
    factoryOverlay: this.factoryOverlay,
    syncFactoryOverlay: () => this.syncFactoryOverlay(),
    renderSessionList: () => this.renderSessionList(),
  });
  private planUsage = new PlanUsageChip();
  /** The per-account usage page, opened from the chip (docs/plan-usage.md); a discard refreshes the chip's counts. */
  private accountUsage = new AccountUsageModal(() => void this.planUsage.refresh());
  /** The Projects tab: the PROJECT.md board plus the SESSION-LOG.md history/plan-progress view. */
  private projectLogView = new ProjectLogView({
    workspace: this.workspace,
    rollup: this.rollup,
    detachCurrentSession: () => this.detachCurrentSession(),
    syncFactoryOverlay: () => this.syncFactoryOverlay(),
    hideFactoryBoard: () => this.factoryBoard.hide(),
    showNewSessionModal: (cwd) => this.showNewSessionModal(cwd),
    openHistorySession: (claudeSessionId, cwd, mode, account) => this.openHistorySession(claudeSessionId, cwd, mode, account),
  });

  constructor(terminal: TerminalManager = terminalManager) {
    this.terminalMgr = terminal;
    this.setupEventListeners();
    this.mobileNav.setupMobileNavigation();
    this.shortcutsModal.renderWelcomeShortcuts();
    this.setupPipButton();
    this.factoryOverlay.attach();
    this.factoryBoard.attach();
    this.bugReporter.attach();
    this.sayPanel.attach();
    this.planUsage.openBreakdown = () => void this.accountUsage.open(this.planUsage.latest());
    this.planUsage.onRender = (data, now) => this.accountUsage.update(data, now);
    this.planUsage.logIn = (account) => this.startLogin(account, false, () => void this.planUsage.refreshLogin(account));
    this.planUsage.attach();
    this.buildIndicator.start();
    this.socket.connect();
  }

  private setupEventListeners(): void {
    // Using this browser again after another viewer resized the session (viewer-resync.ts).
    const resync = () => this.resyncIfOutsized();
    window.addEventListener('focus', resync);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') resync();
    });
    const terminalContainer = document.getElementById('terminal-container');
    terminalContainer?.addEventListener('pointerdown', resync, { capture: true });
    terminalContainer?.addEventListener('wheel', resync, { capture: true, passive: true });

    // Mobile menu toggle
    const mobileMenuBtn = document.getElementById('mobile-menu-btn');
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebar-overlay');

    mobileMenuBtn?.addEventListener('click', () => {
      sidebar?.classList.toggle('open');
      overlay?.classList.toggle('open');
      mobileMenuBtn?.classList.toggle('hidden');
    });

    overlay?.addEventListener('click', () => {
      sidebar?.classList.remove('open');
      overlay?.classList.remove('open');
      mobileMenuBtn?.classList.remove('hidden');
    });

    // Desktop sidebar collapse toggle (restores persisted state on load)
    if (localStorage.getItem('sidebarCollapsed') === 'true') {
      document.getElementById('app')?.classList.add('sidebar-collapsed');
      document.getElementById('sidebar-toggle')?.setAttribute('aria-expanded', 'false');
    }
    document.getElementById('sidebar-toggle')?.addEventListener('click', () => this.toggleSidebar());

    // New session buttons
    document.getElementById('new-session-btn')?.addEventListener('click', () => this.showNewSessionModal());
    document.getElementById('add-category-btn')?.addEventListener('click', () => this.categoryModal.show('create'));
    document.getElementById('welcome-new-session-btn')?.addEventListener('click', () => this.showNewSessionModal());

    // Sidebar tabs (Sessions / Projects board)
    document.getElementById('tab-sessions')?.addEventListener('click', () => this.projectLogView.switchTab('sessions'));
    document.getElementById('tab-projects')?.addEventListener('click', () => this.projectLogView.switchTab('projects'));
    document.getElementById('refresh-projects-btn')?.addEventListener('click', () => this.projectLogView.loadProjectBoard());
    document.getElementById('overview-btn')?.addEventListener('click', () => {
      this.factoryBoard.hide();
      void this.rollup.show().then(() => this.syncFactoryOverlay());
    });
    document.getElementById('rollup-refresh-btn')?.addEventListener('click', () => void this.rollup.load());
    const rollupBody = document.getElementById('rollup-body');
    if (rollupBody) this.rollup.attach(rollupBody);
    document.getElementById('project-log-open-btn')?.addEventListener('click', () => this.projectLogView.openSessionForSelectedProject());
    document.getElementById('project-log-resync-btn')?.addEventListener('click', () => this.projectLogView.resyncSelectedProject());
    // Feature board interactions (delegated inside the workspace client).
    const featuresContainer = document.getElementById('project-features');
    if (featuresContainer) this.workspace.attach(featuresContainer);

    // History entries: open, delete, copy ids, fold phase groups (delegated).
    const phasesContainer = document.getElementById('project-log-entries');
    if (phasesContainer) this.projectLogView.attachEntries(phasesContainer);

    // New session modal
    document.getElementById('new-session-cancel')?.addEventListener('click', () => this.hideNewSessionModal());
    document.getElementById('new-session-confirm')?.addEventListener('click', () => void this.newSessionModal.createSessionFromModal());
    document.getElementById('session-name-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.newSessionModal.createSessionFromModal();
    });
    const cwdInput = document.getElementById('session-cwd-input') as HTMLInputElement | null;
    cwdInput?.addEventListener('keydown', (e) => this.newSessionModal.handleCwdInputKeydown(e));
    cwdInput?.addEventListener('input', (e) => {
      this.newSessionModal.onCwdInput(e);
      this.newSessionModal.trackPicker.schedule();
      this.newSessionModal.scheduleDefaultAccount();
    });
    document.getElementById('session-track-select')?.addEventListener('change', () => this.newSessionModal.trackPicker.sync());
    document.getElementById('session-track-new')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.newSessionModal.createSessionFromModal();
    });
    cwdInput?.addEventListener('focus', () => this.newSessionModal.renderCwdSuggestions());
    // Close the dropdown when focus leaves the field (delay lets a click on an
    // option register before we hide it).
    cwdInput?.addEventListener('blur', () => {
      setTimeout(() => this.newSessionModal.hideCwdSuggestions(), 150);
    });
    document.getElementById('session-cwd-verdict')?.addEventListener('change', (e) => this.newSessionModal.onVerdictChange(e));

    this.renameModal.bind();
    this.categoryModal.bind();

    // Delete history-entry modal
    document.getElementById('delete-entry-cancel')?.addEventListener('click', () => this.projectLogView.hideDeleteEntryModal());
    document.getElementById('delete-entry-confirm')?.addEventListener('click', () => this.projectLogView.confirmDeleteEntry());

    // Settings modal (settings-modal.ts)
    this.settingsModal.bind();

    // Keyboard shortcuts modal
    document.getElementById('shortcuts-btn')?.addEventListener('click', () => this.showShortcutsModal());
    document.getElementById('shortcuts-close')?.addEventListener('click', () => this.hideShortcutsModal());

    // Terminal header controls
    document.getElementById('rename-session-btn')?.addEventListener('click', () => this.showRenameModal());
    document.getElementById('terminate-session-btn')?.addEventListener('click', () => this.terminateCurrentSession());
    document.getElementById('fork-session-btn')?.addEventListener('click', () => this.forkCurrentSession());
    document.getElementById('keep-session-btn')?.addEventListener('click', () => this.keepCurrentForkSession());
    this.factoryClaims.attach();
    this.factoryShortcut.attach();
    const alertsBtn = document.getElementById('session-alerts-btn') as HTMLButtonElement | null;
    if (alertsBtn) {
      this.alertsButton = new SessionAlertsButton(alertsBtn, () =>
        this.currentSessionId ? this.sessions.get(this.currentSessionId) : undefined
      );
    }
    const accountChip = document.getElementById('session-account-btn') as HTMLButtonElement | null;
    const accountMenu = document.getElementById('session-account-menu');
    if (accountChip && accountMenu) {
      this.accountMenu = new AccountMenu(
        {
          current: () => (this.currentSessionId ? this.sessions.get(this.currentSessionId) : undefined),
          move: (sessionId, account) => this.accountMoves.change(sessionId, account),
        },
        accountChip,
        accountMenu
      );
    }

    bindGlobalShortcuts({
      closeModals: () => {
        this.hideNewSessionModal();
        this.renameModal.hide();
        this.categoryModal.hide();
        this.settingsModal.hide();
        this.hideShortcutsModal();
        this.projectLogView.hideDeleteEntryModal();
      },
      toggleShortcutsModal: () => this.toggleShortcutsModal(),
      showNewSessionModal: () => this.showNewSessionModal(),
      focusSessionFilter: () => this.focusSessionFilter(),
      navigateToSession: (direction) => this.navigateToSession(direction),
      toggleSidebar: () => this.toggleSidebar(),
      reportBug: () => void this.bugReporter.trigger(),
      toggleFactoryBoard: (typing) => this.factoryShortcut.toggle(typing),
      toggleSayPanel: () => this.sayPanel.toggle(),
    });

    closeOnBackdrop('new-session-modal', () => this.hideNewSessionModal());
    closeOnBackdrop('shortcuts-modal', () => this.hideShortcutsModal());
    closeOnBackdrop('delete-entry-modal', () => this.projectLogView.hideDeleteEntryModal());
  }

  private setupPipButton(): void {
    const pipBtn = document.getElementById('pip-session-btn');
    if (!pipBtn) return;

    // Hide if not supported
    if (!PipManager.isSupported()) {
      pipBtn.style.display = 'none';
      return;
    }

    pipBtn.addEventListener('click', () => this.openPip());
  }

  private openPip(): void {
    if (!this.currentSessionId) return;
    this.pipManager.open(this.currentSessionId, this.sessions, this.notifications.badges);
  }

  /** Alt+K: show the Sessions tab (and the sidebar, if folded or off-screen) and focus its filter. */
  private focusSessionFilter(): void {
    if (this.projectLogView.isProjectsTabActive()) this.projectLogView.switchTab('sessions');
    if (document.getElementById('app')?.classList.contains('sidebar-collapsed')) this.toggleSidebar();
    if (window.matchMedia?.('(max-width: 768px)').matches) openMobileSidebar();
    this.sessionListView.focusFilter();
  }

  /** A bug report's view and session (bug-context.ts): names and ids only, never what a terminal shows. */
  private whereForReport(): Where {
    const session = this.sessions.get(this.currentSessionId ?? '');
    const cwd = this.projectLogView.selectedCwd();
    const view = this.factoryBoard.isVisible()
      ? 'factory board'
      : this.rollup.isVisible()
        ? 'all projects'
        : cwd !== null
          ? `project ${cwd.split(/[\\/]/).pop()}`
          : session
            ? 'session'
            : 'welcome screen';
    return { view, session: session ? { id: session.id, name: session.name } : null };
  }

  private toggleSidebar(): void {
    const app = document.getElementById('app');
    if (!app) return;
    const collapsed = app.classList.toggle('sidebar-collapsed');
    localStorage.setItem('sidebarCollapsed', String(collapsed));
    const toggle = document.getElementById('sidebar-toggle');
    toggle?.setAttribute('aria-expanded', String(!collapsed));
    toggle?.setAttribute('title', collapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)');
    // Refit the terminal once the width transition has finished.
    setTimeout(() => this.terminalMgr?.fit(), 300);
  }

  /** Connected (or reconnected): load everything, then re-attach to the session open before (issue #7). */
  private handleSocketOpen(): void {
    void this.sessionListView.refreshAccountOrder();
    void this.accountMenu?.load();
    this.listSessions();
    this.categoryStore.list();
    this.notifications.requestPreferences();

    if (this.previousSessionId) {
      const sessionToReattach = this.previousSessionId;
      this.previousSessionId = null;
      // Delay slightly to allow session list to load first
      setTimeout(() => {
        if (this.sessions.has(sessionToReattach)) {
          console.log('Re-attaching to previous session:', sessionToReattach);
          this.attachToSession(sessionToReattach);
        }
      }, SESSION_REATTACH_DELAY_MS);
    }
  }

  /** The socket dropped; the socket reconnects by itself. */
  private handleSocketClose(): void {
    // Save current session for re-attachment on reconnect (issue #7)
    // Clear currentSessionId and attachingSessionId so reattach can proceed
    if (this.currentSessionId) {
      this.previousSessionId = this.currentSessionId;
      this.currentSessionId = null;
    }
    this.attachingSessionId = null;
    this.sayPanel.leaveSession();
    // The reconnect re-attaches from scratch, which replays the screen anyway.
    this.viewerResync.reset();
    // No answer is coming for a stop sent before the drop; keeping it would make the
    // next click on that session's Stop wait forever.
    this.stopRequests.clear();
    // Nor for an account move (account-moves.ts).
    this.accountMoves.clear();
    // Factory states from before the drop go stale silently -- no further push is
    // coming -- so show nothing until the server re-seeds us after auth.
    this.factoryOverlay.clear();
    this.factoryShortcut.update(null);
  }

  private send(type: string, payload?: any): string {
    return this.socket.send(type, payload);
  }

  private sendRequest(type: string, payload?: any): Promise<any> {
    return this.socket.request(type, payload);
  }

  private handleMessage(message: ServerMessage): void {
    // Each domain applies its own messages; what is left is the session list and terminal.
    if (
      this.categoryStore.handleMessage(message) ||
      this.notifications.handleMessage(message) ||
      this.accountMoves.handleMessage(message)
    ) {
      return;
    }
    switch (message.type) {
      case 'auth.success':
        this.handleAuthSuccess(message.payload);
        break;
      case 'auth.failure':
        this.handleAuthFailure(message.payload);
        break;
      case 'session.list':
        this.handleSessionList(message.payload);
        break;
      case 'session.created':
        this.trackLaunchAnswered(message.id, message.payload.session.id);
        this.handleSessionCreated(message.payload);
        break;
      case 'session.added':
        this.handleSessionAdded(message.payload);
        break;
      case 'session.updated':
        // With an id it answers a revive whose user has opened another session since.
        this.trackLaunchAnswered(message.id, message.payload.session.id);
        this.handleSessionUpdated(message.payload);
        break;
      case 'session.attached':
        this.handleSessionAttached(message.payload);
        break;
      case 'session.terminated':
        this.handleSessionTerminated(message.payload);
        break;
      case 'session.deleted':
        this.handleSessionDeleted(message.payload);
        break;
      case 'session.renamed':
        this.handleSessionRenamed(message.payload);
        break;
      case 'session.claudeNames':
        this.handleClaudeNames(message.payload);
        break;
      case 'session.working':
        this.handleWorking(message.payload);
        break;
      case 'session.accountWarnings':
        this.handleAccountWarnings(message.payload);
        break;
      case 'session.loginEnded':
        this.handleLoginEnded(message.payload);
        break;
      case 'session.moved':
        this.handleSessionMoved(message.payload);
        break;
      case 'session.reordered':
        this.handleSessionReordered(message.payload);
        break;
      case 'session.forked':
        this.handleSessionForked(message.payload);
        break;
      case 'session.stopped':
        this.stopRequests.answered(message.id);
        break;
      case 'session.kept':
        this.handleSessionKept(message.payload);
        break;
      case 'terminal.data':
        this.handleTerminalData(message.payload);
        break;
      case 'terminal.exit':
        this.handleTerminalExit(message.payload);
        break;
      case 'terminal.resized':
        this.handleTerminalResized(message.payload);
        break;
      case 'factory.summary':
        this.factoryOverlay.update(message.payload);
        this.factoryClaims.update(message.payload);
        this.factoryShortcut.update(message.payload);
        this.factoryBoard.onSummary();
        this.workspace.onFactorySummary(message.payload);
        this.onManagerInfo(message.payload.manager ?? null);
        break;
      case 'projects.changed':
        this.workspace.onProjectsChanged();
        break;
      case 'session.error':
        this.handleSessionError(message.payload, message.id);
        break;
      case 'error':
        console.error('Server error:', message.payload);
        break;
    }
  }

  /** A launch was answered: drop its retry, and start waiting on a Log in session's exit. */
  private trackLaunchAnswered(messageId: string | undefined, sessionId: string): void {
    if (!messageId) return;
    this.launchRetries.delete(messageId);
    this.loginRetries.created(messageId, sessionId);
  }

  /** A Log in session ended -- broadcast, so this arrives even after switching away from it. */
  private handleLoginEnded(payload: SessionLoginEndedPayload): void {
    this.loginRetries.ended(payload.sessionId);
  }

  private handleAccountWarnings(payload: SessionAccountWarningsPayload): void {
    for (const [id, session] of this.sessions) {
      session.accountWarning = payload.warnings[id] ?? null;
    }
    this.renderSessionList();
  }

  private handleSessionError(payload: ErrorPayload, messageId?: string): void {
    console.error('Session error:', payload.message);
    if (this.accountMoves.failed(messageId, payload)) return;
    const retry = messageId ? this.launchRetries.get(messageId) : undefined;
    // Another browser is viewing a session this stop would take down: ask, then insist.
    const stopping = this.stopRequests.refused(messageId, payload.code);
    if (stopping) {
      if (confirm(`${payload.message}. Stop it anyway?`)) this.stopSession(stopping, true);
      return;
    }
    if (messageId) {
      this.launchRetries.delete(messageId);
      this.loginRetries.failed(messageId);
    }
    // Release the in-flight attach flag. It is otherwise only cleared by a successful
    // session.attached or a socket close, so a rejected attach pins it to that session id
    // and every later attachToSession() for it early-returns -- leaving a live session
    // unreachable until the page is reloaded. The reconnect path hits this routinely: it
    // re-attaches to the previously attached session, which after a server restart is stale
    // and answers "Session not found", and reviving it afterwards then showed nothing.
    this.attachingSessionId = null;
    // A rejected session.create (too many sessions, say) never produces the
    // session its notice was for; held on, it would land on the next session
    // opened in that folder.
    this.createNotice = null;
    // Refused by the account preflight: say who is logged in against who is expected, and
    // offer to fix it from here. The launch is retried once the Log in session exits.
    if (payload.refusal && retry) {
      this.accountRefusal.show(payload.refusal, retry);
      return;
    }
    // Show error to user - for now use alert, could be improved with toast notification
    alert('Session error: ' + payload.message);
  }

  private handleAuthSuccess(payload: any): void {
    const userNameEl = document.getElementById('user-name');
    if (userNameEl) {
      userNameEl.textContent = payload.displayName || payload.loginName || 'Connected';
    }
  }

  private handleAuthFailure(payload: any): void {
    alert('Authentication failed: ' + payload.message);
    this.socket.close();
  }

  private handleSessionList(payload: { sessions: SessionInfo[] }): void {
    this.sessions.clear();
    for (const session of payload.sessions) {
      this.sessions.set(session.id, session);
    }
    this.renderSessionList();
    this.syncPip();
  }

  private handleSessionCreated(payload: { session: SessionInfo }): void {
    const notice = this.createNotice;
    if (notice && samePath(notice.cwd, payload.session.cwd)) {
      this.attachNotices.set(payload.session.id, notice.text);
      this.createNotice = null;
    }
    this.sessions.set(payload.session.id, payload.session);
    this.renderSessionList();
    this.syncPip();
    this.attachToSession(payload.session.id);
  }

  /** A session this browser did not ask for (an agent or another client started it): list it, never attach. */
  private handleSessionAdded(payload: { session: SessionInfo }): void {
    this.sessions.set(payload.session.id, payload.session);
    this.renderSessionList();
    this.syncPip();
  }

  /** A row changed server-side (its shell exited, or it was revived): refresh it in place, never attach. */
  private handleSessionUpdated(payload: { session: SessionInfo }): void {
    if (!this.sessions.has(payload.session.id)) return;
    this.sessions.set(payload.session.id, payload.session);
    this.renderSessionList();
    this.syncPip();
    // Stopped under us (here or in another browser): the server already detached this
    // connection. Keep the last output on screen and offer to resume it.
    if (payload.session.id !== this.currentSessionId) return;
    // Revived elsewhere while the prompt was up: offer the new terminal instead of Resume.
    if (!payload.session.attachable || this.stoppedPrompt()) this.showStoppedPrompt(payload.session);
  }

  /** Up while the session on screen is one this connection was detached from by a stop. */
  private stoppedPrompt(): Element | null {
    return document.querySelector('#terminal-container .session-stopped-prompt');
  }

  /** Over the stopped session's last output: its name and a Resume (or, revived, Open) button. */
  private showStoppedPrompt(session: SessionInfo): void {
    const container = document.getElementById('terminal-container');
    if (!container) return;
    this.stoppedPrompt()?.remove();
    const prompt = document.createElement('div');
    prompt.className = 'session-stopped-prompt';
    const text = document.createElement('p');
    text.textContent = `${session.name} ${session.attachable ? 'is running again' : 'was stopped'}.`;
    prompt.appendChild(text);
    if (session.attachable || session.revivable) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn-primary';
      if (session.attachable) {
        button.textContent = 'Open terminal';
        button.addEventListener('click', () => this.attachToSession(session.id));
      } else {
        button.textContent = session.claudeSessionId || session.codexSessionId ? 'Resume conversation' : 'Restart shell';
        button.addEventListener('click', () => this.reviveSession(session.id));
      }
      prompt.appendChild(button);
    }
    container.appendChild(prompt);
  }

  private handleSessionAttached(payload: { session: SessionInfo; scrollback: string }): void {
    // Guard against duplicate attach responses (e.g., from race conditions), unless this is
    // our own re-attach after another viewer resized the session (viewer-resync.ts).
    const { rebuild, linesFromBottom } = this.viewerResync.attached(payload.session.id, this.currentSessionId);
    const isAlreadyAttached = !rebuild;

    this.currentSessionId = payload.session.id;
    this.attachingSessionId = null; // Clear in-flight flag
    this.sessions.set(payload.session.id, payload.session);
    // The plan chip tags this session's account, and its project's jobs account (docs/plan-usage.md).
    // A Codex session is on no Claude account: none is tagged "attached".
    this.planUsage.setAccount(payload.session.agentKind === 'codex' ? null : payload.session.account, payload.session.cwd);

    this.notifications.dismiss(payload.session.id);

    this.renderSessionList();
    this.showTerminal(payload.session);

    // Skip terminal reinitialization if already attached to this session
    // This prevents duplicate terminals from race conditions
    if (isAlreadyAttached) {
      return;
    }

    // Initialize terminal
    const container = document.getElementById('terminal-container');
    if (container && this.terminalMgr) {
      // It is about the prompt of the terminal that goes now.
      this.sayPanel.leaveSession();
      // Dispose previous terminal to prevent duplicate event handlers
      this.terminalMgr.dispose();
      container.innerHTML = '';

      this.terminalMgr.initialize({
        container,
        onData: (data: string) => this.sendTerminalData(data),
        onResize: (cols: number, rows: number) => this.sendTerminalResize(cols, rows),
        onFiles: (files: File[]) => void this.pasteFiles(payload.session.id, files),
        sessionId: payload.session.id,
      });
      this.terminalMgr.setNavigateSessionCallback((dir) => this.navigateToSession(dir));
      this.terminalMgr.setNewSessionCallback(() => this.showNewSessionModal());
      this.terminalMgr.setFindSessionCallback(() => this.focusSessionFilter());
      this.terminalMgr.setFactoryBoardCallback(() => this.factoryShortcut.toggle());
      this.terminalMgr.setSayCallback(() => this.sayPanel.toggle());

      // Write scrollback at the session's original dimensions so escape
      // sequences (cursor positioning, line wrapping) render correctly.
      // Then fit to the current container and let xterm.js reflow -- once the snapshot is
      // parsed: xterm parses writes later but resizes at once, so a fit right after write()
      // would parse the snapshot at our size instead.
      if (payload.scrollback) {
        const sessionCols = payload.session.cols;
        const sessionRows = payload.session.rows;
        const currentDims = this.terminalMgr.getDimensions();

        if (sessionCols && sessionRows &&
            (sessionCols !== currentDims.cols || sessionRows !== currentDims.rows)) {
          this.terminalMgr.resize(sessionCols, sessionRows);
        }

        this.terminalMgr.write(payload.scrollback, () => {
          this.terminalMgr.fit();
          // A re-attach started by a scroll: back to about where the view was.
          this.terminalMgr.scrollUp(linesFromBottom);
        });
      }

      const notice = this.attachNotices.get(payload.session.id);
      if (notice) {
        this.attachNotices.delete(payload.session.id);
        this.terminalMgr.writeln(`\x1b[33m${notice.replace(/\r?\n/g, '\r\n')}\x1b[0m`);
      }

      // Send initial resize. With a snapshot at another size this is still the session's
      // (a no-op server-side); the fit after it is parsed sends ours.
      const dims = this.terminalMgr.getDimensions();
      this.sendTerminalResize(dims.cols, dims.rows);
    }
  }

  private handleSessionTerminated(payload: { sessionId: string }): void {
    const session = this.sessions.get(payload.sessionId);
    if (session) {
      session.status = 'terminated';
      this.sessions.set(payload.sessionId, session);
    }
    this.renderSessionList();
    this.syncPip();

    if (this.currentSessionId === payload.sessionId) {
      this.showWelcomeScreen();
    }
  }

  private handleSessionDeleted(payload: { sessionId: string }): void {
    this.sessions.delete(payload.sessionId);
    this.renderSessionList();
    this.syncPip();

    if (this.currentSessionId === payload.sessionId) {
      this.showWelcomeScreen();
    }
  }

  private handleSessionRenamed(payload: { sessionId: string; name: string }): void {
    const session = this.sessions.get(payload.sessionId);
    if (session) {
      session.name = payload.name;
      this.sessions.set(payload.sessionId, session);
    }
    this.renderSessionList();
    this.syncPip();

    if (this.currentSessionId === payload.sessionId) {
      const nameEl = document.getElementById('session-name');
      if (nameEl) nameEl.textContent = payload.name;
    }
  }

  // The full set each time: a session missing from it has no Claude running.
  private handleClaudeNames(payload: SessionClaudeNamesPayload): void {
    for (const [id, session] of this.sessions) {
      session.claudeName = payload.names[id] ?? null;
    }
    this.renderSessionList();
  }

  // The full set each time: a session missing from it is not working.
  private handleWorking(payload: SessionWorkingPayload): void {
    for (const [id, session] of this.sessions) {
      session.workingSince = payload.working[id] ?? null;
    }
    this.renderSessionList();
  }

  private handleSessionMoved(payload: SessionMovedPayload): void {
    const session = this.sessions.get(payload.sessionId);
    if (session) {
      session.categoryId = payload.categoryId;
      session.sortOrder = payload.sortOrder;
      this.sessions.set(payload.sessionId, session);
    }
    this.renderSessionList();
  }

  private handleSessionReordered(payload: SessionReorderedPayload): void {
    for (const s of payload.sessions) {
      const session = this.sessions.get(s.id);
      if (session) {
        session.sortOrder = s.sortOrder;
      }
    }
    this.renderSessionList();
  }

  private handleTerminalData(payload: { sessionId: string; data: string }): void {
    if (payload.sessionId !== this.currentSessionId || !this.terminalMgr) return;
    const ptySize = this.viewerResync.ptySize(this.currentSessionId);
    if (ptySize && payload.data.startsWith(CATCH_UP_RESET)) {
      // The server's catch-up snapshot is drawn at the PTY's size, which another viewer set:
      // replay it there, then reflow to ours without taking the size (that waits for our
      // next use, viewer-resync.ts).
      this.terminalMgr.resizeLocally(ptySize.cols, ptySize.rows);
      this.terminalMgr.write(payload.data, () => this.terminalMgr.fitLocally());
      return;
    }
    this.terminalMgr.write(payload.data);
  }

  private handleTerminalResized(payload: { sessionId: string; cols: number; rows: number }): void {
    const size = { cols: payload.cols, rows: payload.rows };
    this.viewerResync.resized(payload.sessionId, size, this.currentSessionId, this.terminalMgr.getDimensions());
  }

  /**
   * Re-attach the session on screen if another viewer resized it: the snapshot replays the
   * server's ScreenMirror (drawn at every size in order), and the attach then sends our size,
   * so the PTY comes back to this browser with clean scrollback.
   */
  private resyncIfOutsized(): void {
    const canAttach = !this.attachingSessionId && this.isAttached();
    const sessionId = this.viewerResync.take(this.currentSessionId, canAttach, this.terminalMgr.linesFromBottom());
    if (!sessionId) return;
    this.attachingSessionId = sessionId;
    this.send('session.attach', { sessionId });
  }

  private handleTerminalExit(payload: { sessionId: string; exitCode: number }): void {
    if (payload.sessionId === this.currentSessionId && this.terminalMgr) {
      this.terminalMgr.writeln(`\r\n[Process exited with code ${payload.exitCode}]`);
    }
  }

  /**
   * Keep the overlay where it belongs: docked into the terminal header when
   * that is the chosen placement and a header is on screen, and off entirely
   * while the Projects, Overview or factory board view is up -- each puts its
   * own actions in that corner, and the board shows these cards in full.
   */
  private syncFactoryOverlay(): void {
    const isVisible = (id: string): boolean =>
      !document.getElementById(id)?.classList.contains('hidden');
    this.factoryOverlay.setSuppressed(
      isVisible('project-log-view') || isVisible('rollup-view') || isVisible('factory-board-view')
    );
    this.factoryOverlay.applyPlacement();
  }

  /** The board takes the main area, as the Overview does; the session stays attached behind it. */
  private giveMainAreaToBoard(): void {
    this.sayPanel.leaveSession();
    this.rollup.hide();
    this.projectLogView.clearSelection();
    for (const id of ['terminal-container', 'terminal-header', 'welcome-screen', 'project-log-view']) {
      document.getElementById(id)?.classList.add('hidden');
    }
  }

  /** Back from the board: the attached session's terminal, else the welcome screen. */
  private returnFromBoard(): void {
    const session = this.currentSessionId ? this.sessions.get(this.currentSessionId) : undefined;
    if (session) {
      this.showTerminal(session);
      this.terminalMgr?.fit();
    } else {
      this.showWelcomeScreen();
    }
  }

  private updateConnectionStatus(status: ConnectionStatus): void {
    const statusEl = document.getElementById('connection-status');
    if (statusEl) {
      statusEl.className = `status ${status}`;
      statusEl.title = status.charAt(0).toUpperCase() + status.slice(1);
      const textEl = statusEl.querySelector('.status-text');
      if (textEl) {
        textEl.textContent = status.charAt(0).toUpperCase() + status.slice(1);
      }
    }
  }

  private navigateToSession(direction: 'prev' | 'next'): void {
    // The order the sidebar shows (visibleOrder()), so the keys never land on a folded
    // child or a stopped session.
    const sessionIds = this.sessionListView.visibleOrder();
    if (sessionIds.length === 0) return;

    const currentIndex = this.currentSessionId ? sessionIds.indexOf(this.currentSessionId) : -1;

    let nextIndex: number;
    if (currentIndex === -1) {
      nextIndex = direction === 'next' ? 0 : sessionIds.length - 1;
    } else if (direction === 'next') {
      nextIndex = (currentIndex + 1) % sessionIds.length;
    } else {
      nextIndex = (currentIndex - 1 + sessionIds.length) % sessionIds.length;
    }

    const targetId = sessionIds[nextIndex];
    if (targetId) this.attachToSession(targetId);
  }

  /** The manager's state or escalations changed: only then is the sidebar redrawn. */
  private onManagerInfo(info: FactoryManagerInfo | null): void {
    const changed = JSON.stringify(info) !== JSON.stringify(this.managerInfo);
    this.managerInfo = info;
    if (changed) this.renderSessionList();
  }

  private renderSessionList(): void {
    this.sessionListView.render();
    // A row's account, shell or children may have changed: the header chip follows.
    this.accountMenu?.update();
    this.alertsButton?.update();
  }

  private showTerminal(session: SessionInfo): void {
    this.factoryBoard.hide();
    this.projectLogView.clearSelection();
    document.getElementById('project-log-view')?.classList.add('hidden');
    document.getElementById('welcome-screen')?.classList.add('hidden');
    document.getElementById('terminal-container')?.classList.remove('hidden');
    document.getElementById('terminal-header')?.classList.remove('hidden');

    const nameEl = document.getElementById('session-name');
    if (nameEl) nameEl.textContent = session.name;

    this.updateForkControls(session);
    this.accountMenu?.update();
    this.alertsButton?.update();
    this.syncFactoryOverlay();
    this.factoryClaims.syncHeader();
  }

  /** A claimed unit's "Open terminal": attach a running session, revive a parked one. */
  private openClaimSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.attachable && s.status !== 'terminated') this.attachToSession(id);
    else this.reviveSession(id);
  }

  private updateForkControls(session?: SessionInfo): void {
    const keepBtn = document.getElementById('keep-session-btn');
    if (!keepBtn) return;
    const s = session ?? (this.currentSessionId ? this.sessions.get(this.currentSessionId) : undefined);
    if (s?.isFork) {
      keepBtn.classList.remove('hidden');
    } else {
      keepBtn.classList.add('hidden');
    }
  }

  private showWelcomeScreen(): void {
    this.currentSessionId = null;
    this.sayPanel.leaveSession();
    if (this.terminalMgr) {
      this.terminalMgr.dispose();
    }

    document.getElementById('terminal-container')?.classList.add('hidden');
    document.getElementById('terminal-header')?.classList.add('hidden');
    // Only reveal the welcome screen if the project-log view or the board isn't taking over.
    if (!this.projectLogView.hasSelection() && !this.factoryBoard.isVisible()) {
      document.getElementById('welcome-screen')?.classList.remove('hidden');
    }

    this.syncFactoryOverlay();
    this.renderSessionList();
  }

  // ── Project-log board ──────────────────────────────────────────────
  // The board itself (tabs, PROJECT.md workspace, SESSION-LOG.md history,
  // delete/backfill modals) lives in ProjectLogView (project-log-view.ts).
  // What stays here is "current session" ownership it calls back into.

  /** Detach the live terminal session (if any) so the project view can take over the main area. */
  private detachCurrentSession(): void {
    if (this.currentSessionId) {
      // A stopped one was detached by the server already, and a detach now would be refused.
      if (this.isAttached()) this.send('session.detach', { sessionId: this.currentSessionId });
      this.sayPanel.leaveSession();
      this.terminalMgr?.dispose();
      this.currentSessionId = null;
    }
  }

  private handleSessionForked(payload: { session: SessionInfo }): void {
    this.sessions.set(payload.session.id, payload.session);
    this.renderSessionList();
    this.syncPip();
    // session.attached arrives next from the server to do terminal setup
  }

  private handleSessionKept(payload: { sessionId: string }): void {
    const session = this.sessions.get(payload.sessionId);
    if (session) {
      session.isFork = false;
      this.sessions.set(payload.sessionId, session);
    }
    if (this.currentSessionId === payload.sessionId) {
      this.updateForkControls();
    }
    this.renderSessionList();
  }

  private async forkCurrentSession(): Promise<void> {
    if (!this.currentSessionId) return;
    const sourceId = this.currentSessionId;
    try {
      await this.sendRequest('session.fork', { sessionId: sourceId });
    } catch (error) {
      const refusal = (error as { refusal?: AccountRefusal }).refusal;
      if (refusal) {
        this.accountRefusal.show(refusal, () => {
          if (this.currentSessionId === sourceId) void this.forkCurrentSession();
        });
        return;
      }
      showHeaderToast(error instanceof Error ? error.message : 'Failed to fork session');
    }
  }

  /**
   * Upload pasted or dropped files and paste their server paths into the session they were
   * dropped on (pasted-file.ts), only while that session is still the one shown: typed into
   * another, the paths would land in the wrong prompt. Switched away, it says so instead.
   * The paths that saved are pasted even when others failed; the failures get one toast.
   */
  private async pasteFiles(sessionId: string, files: File[]): Promise<void> {
    const { paths, failures } = await uploadPastedFiles(sessionId, files);
    // One toast for everything that went wrong: a second would replace the first.
    const problems: string[] = [];
    if (paths.length) {
      if (this.currentSessionId === sessionId) this.terminalMgr?.paste(pastedFilesText(paths));
      else {
        const what = paths.length === 1 ? 'File' : `${paths.length} files`;
        problems.push(`${what} not pasted: the session changed before the upload finished. Drop ${paths.length === 1 ? 'it' : 'them'} again.`);
      }
    }
    if (failures.length) problems.push(uploadFailureMessage(failures));
    if (problems.length) showHeaderToast(problems.join(' '));
  }

  private keepCurrentForkSession(): void {
    if (!this.currentSessionId) return;
    this.send('session.keep', { sessionId: this.currentSessionId });
  }

  // Public methods

  listSessions(): void {
    this.send('session.list');
  }

  /**
   * `notice` is shown at the top of the new session's terminal, written
   * locally and never sent to the PTY: a track session whose dependency
   * install failed opens anyway and says so where the user is looking.
   */
  createSession(name?: string, cwd?: string, notice?: string, account?: string, createCwd?: CreateCwd, agent?: 'codex'): void {
    this.createNotice = notice && cwd ? { cwd, text: notice } : null;
    const id = this.send('session.create', {
      name,
      cwd,
      ...(account ? { account } : {}),
      ...(createCwd ? { createCwd } : {}),
      ...(agent ? { agent } : {}),
    });
    // A retry may create again: the folder exists by then, and is simply opened.
    this.launchRetries.set(id, () => this.createSession(name, cwd, notice, account, createCwd, agent));
  }

  /**
   * Open a Log in session for `account` (Clean up first deletes its org-pushed settings),
   * and run `retry` -- the refused launch -- once it exits: the server preflights it again.
   */
  private startLogin(account: string, cleanup: boolean, retry: () => void): void {
    const dims = this.terminalMgr.getDimensions();
    const id = this.send('session.create', { account, login: true, cleanup, cols: dims.cols, rows: dims.rows });
    this.loginRetries.requested(id, retry);
  }

  // Open a Claude session from a project's session history: `resume` continues the original
  // transcript, `fork` branches a copy. The server auto-attaches, so showTerminal() takes over.
  openHistorySession(claudeSessionId: string, cwd: string, mode: 'resume' | 'fork', account?: string): void {
    const id = this.send('session.open', { claudeSessionId, cwd, mode, ...(account ? { account } : {}) });
    this.launchRetries.set(id, () => this.openHistorySession(claudeSessionId, cwd, mode, account));
  }

  attachToSession(sessionId: string): void {
    // Revived elsewhere under the stopped prompt: live, but this connection is not attached,
    // so it is neither "already attached" nor something to detach from.
    if (this.stoppedPrompt() && isLive(this.sessions.get(this.currentSessionId ?? ''))) this.currentSessionId = null;
    // Prevent duplicate attach requests (e.g., double-clicks, rapid navigation)
    if (this.currentSessionId === sessionId) return;
    if (this.attachingSessionId === sessionId) return;

    // Detach from current session (a stopped one was detached by the server already)
    if (this.currentSessionId) {
      if (this.isAttached()) this.send('session.detach', { sessionId: this.currentSessionId });
      if (this.terminalMgr) {
        this.terminalMgr.dispose();
      }
    }

    this.attachingSessionId = sessionId;
    this.send('session.attach', { sessionId });
  }

  /**
   * Bring a stale session back in place. The server answers with session.created for the same
   * id, so handleSessionCreated updates the existing row and attaches -- no new row appears.
   */
  reviveSession(sessionId: string): void {
    // Forgets a stopped session still on screen, or the attach that follows early-returns.
    this.currentSessionId = currentAfterRevive(this.currentSessionId, sessionId);
    const dims = this.terminalMgr.getDimensions();
    const id = this.send('session.revive', { sessionId, cols: dims.cols, rows: dims.rows });
    this.launchRetries.set(id, () => this.reviveSession(sessionId));
  }

  /**
   * Stop a session (and the sessions it started) to resume later. The server refuses while
   * another browser views one of them; handleSessionError confirms and calls this with force.
   */
  stopSession(sessionId: string, force = false): void {
    // A second click before the answer: the row only re-renders once the shell has exited.
    if (this.stopRequests.inFlight(sessionId)) return;
    const id = this.send('session.stop', { sessionId, ...(force ? { force: true } : {}) });
    this.stopRequests.sent(id, sessionId);
  }

  deleteSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.attachable) {
      if (!confirm('This session is still active. Deleting will terminate it. Continue?')) {
        return;
      }
    }
    this.send('session.delete', { sessionId });
  }

  renameSession(sessionId: string, name: string): void {
    this.send('session.rename', { sessionId, name });
  }

  /**
   * This connection is attached to the session on screen: it has a shell, and no stop detached
   * us. Under the stopped prompt the row can be live again (revived elsewhere) without that.
   */
  private isAttached(): boolean {
    return !!this.currentSessionId && isLive(this.sessions.get(this.currentSessionId)) && !this.stoppedPrompt();
  }

  /** What the user typed or pressed; Say It Right keeps it while its panel or an insert needs it. */
  sendTerminalData(data: string): void {
    if (!this.sayPanel.takeInput(data)) this.sendToSession(data);
  }

  private sendToSession(data: string): void {
    if (this.isAttached()) {
      this.send('terminal.data', { sessionId: this.currentSessionId, data });
      // Replies and mouse motion still reach the program, but an idle browser sends them too.
      if (!isTerminalReply(data)) this.resyncIfOutsized();
    }
  }

  sendTerminalResize(cols: number, rows: number): void {
    if (this.isAttached()) {
      this.send('terminal.resize', { sessionId: this.currentSessionId, cols, rows });
    }
  }

  /** Into a category, or out of every one (null). */
  moveSession(sessionId: string, categoryId: string | null): void {
    this.send('session.move', { sessionId, categoryId });
  }

  // PiP sync

  private syncPip(): void {
    if (this.pipManager.isOpen()) {
      this.pipManager.updateSessions(this.sessions, this.notifications.badges);
    }
  }

  // Modal handlers

  private showNewSessionModal(prefillCwd?: string): void {
    this.newSessionModal.show(prefillCwd);
  }

  private hideNewSessionModal(): void {
    this.newSessionModal.hide();
  }

  private showRenameModal(): void {
    const session = this.currentSessionId ? this.sessions.get(this.currentSessionId) : undefined;
    if (session) this.renameModal.show(session.id, session.name);
  }

  private terminateCurrentSession(): void {
    if (this.currentSessionId) {
      // Delete (not just terminate) so the session is also removed from the
      // sidebar. deleteSession terminates the active process first on the
      // server, then removes the record — surviving a page reload.
      this.deleteSession(this.currentSessionId);
    }
  }

  // Keyboard shortcuts modal — delegates to ShortcutsModal (shortcuts-modal.ts).

  private showShortcutsModal(): void {
    this.shortcutsModal.showShortcutsModal();
  }

  private hideShortcutsModal(): void {
    this.shortcutsModal.hideShortcutsModal();
  }

  private toggleShortcutsModal(): void {
    this.shortcutsModal.toggleShortcutsModal();
  }
}

/** Same folder however the server spelled it (case, slashes, a trailing slash). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
  (window as any).sessionManager = new SessionManager();
});
