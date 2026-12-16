(() => {
  const COLORS = [
    'teal',
    'purple',
    'coral',
    'blue',
    'amber',
    'gray',
    'rose',
    'emerald',
    'indigo',
    'magenta',
    'lime',
    'orange',
    'cyan',
    'slate',
  ];
  const IS_LITE_UI = window.ORCHESTRA_RUNTIME?.lite === true;
  const WORKSPACE_ITEM_TYPES = [
    { value: 'cursor_project', label: 'Cursor project' },
    { value: 'chrome_page', label: 'Chrome page' },
    { value: 'app_file', label: 'App / file' },
    { value: 'obsidian_note', label: 'Obsidian note' },
    { value: 'desktop', label: 'Desktop' },
    ...(IS_LITE_UI ? [{ value: 'desktop_window', label: 'Desktop window' }] : []),
    { value: 'shell', label: 'Shell command' },
  ];
  const DEFAULT_WORKSPACE_ITEM_TYPES = WORKSPACE_ITEM_TYPES.filter((item) => item.value !== 'obsidian_note');
  const LITE_FOCUS_TARGET_TYPES = ['app_file', 'desktop_window', 'shell'];

  /** Synthetic stop rows from Claude Code / Cursor — not real task titles. */
  function isUserRequestInterruptedPickerLabel(text) {
    const norm = String(text || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (!norm) return false;
    return norm === '[request interrupted by user]' || norm.startsWith('[request interrupted by user ');
  }

  // Preference keys must be declared before `state` — several fields call the readers
  // during object init, and those readers close over these consts.
  const BACKLOG_OPEN_KEY = 'orchestra.backlog-open';
  const LEGACY_BACKLOG_OPEN_KEY = 'task-app.backlog-open';
  const TASK_PROGRESS_HIDDEN_IDS_KEY = 'orchestra.task-progress-hidden-task-ids';
  const PROJECT_WAITING_BADGES_HIDDEN_KEY = 'orchestra.project-waiting-badges-hidden';
  const SHOW_TASK_BACKLOG_KEY = 'orchestra.show-task-backlog';
  const AUTO_SORT_KEY = 'orchestra.auto-sort';

  const state = {
    data: { version: 1, projects: [] },
    selectedProjectId: null,
    editingTaskId: null,
    /** In-memory text while a task is open in the editor (survives full list re-renders). */
    editingTaskDraft: null,
    /** Note-token bodies stripped out of the editor draft, restored (by position) on save. */
    editingTaskNoteBodies: null,
    /** The stored text the open editor started from, and the display it showed then. While the
     * user has not changed the draft, a newer stored text (e.g. an automatic first TODO) replaces
     * it and a blur never writes the stale copy back. */
    editingTaskBaseText: null,
    editingTaskBaseDisplay: null,
    /** The task's chat title when the open editor started: a #TITLE directive sends it as the value its form opened
     * on, so a save that repeats it never overwrites a native title that landed meanwhile (R18-4). */
    editingTaskOpenedChatTitle: null,
    /** Set while an inline "Provider: Title" input is open so refreshes don't destroy it. */
    editingTitleTaskId: null,
    /** Set while the task list DOM is torn down so blur does not commit inline edit. */
    suppressTaskEditBlur: false,
    projectSortables: [],
    spellcheckContextMenuOpen: false,
    pendingSpellcheckBlurFinish: null,
    backlogOpen: readBacklogOpenPreference(),
    /** Hide yellow waiting-count badges next to project names in the sidebar. */
    projectWaitingBadgesHidden: readProjectWaitingBadgesHiddenPreference(),
    /** @type {Set<string>} task ids whose waiting / watching / watcher UI is collapsed */
    taskProgressHiddenIds: readTaskProgressHiddenIds(),
    /** When false, tasks with is_task_backlog are omitted from the list. */
    showTaskBacklog: readShowTaskBacklogPreference(),
    autoSort: readAutoSortPreference(),
    /** Top-level row ids in the order last drawn, so rows hold still under the pointer. */
    autoSortShownIds: null,
    autoSortPending: false,
    projectsSidebarVisible: true,
    taskSortable: null,
    taskDropProjectId: null,
    /**
     * T13: one Sortable per rendered `ul.batch-children`. They share a drag group with the top-level
     * list so a task can be dragged in or out of a batch, and they are torn down on every full
     * re-render beside `taskSortable` — one instance per batch per render would otherwise leak.
     * @type {object[]}
     */
    batchSortables: [],
    /**
     * The batch being built, shared by the two surfaces that build it — the tracking popup's
     * picker and the board — so picks made in either add up into one commit. See `newBatchDraft`
     * for the shape. Null whenever no batch flow is open.
     */
    batchDraft: null,
    /** Cleared when sidebar selection changes so the edit form does not linger with wrong project. */
    paneProjectId: null,
    /** Stack of recently deleted tasks to support undoing task deletion. */
    deletedTasksStack: [],
    /** The single row selected in the task list (drives the gray left bar + ⌘ shortcuts). */
    selectedTaskId: null,
    /**
     * Every task id currently selected. Plain shift-click fills the ORDERED RANGE between the
     * anchor and the clicked row (board order), so intervening rows DO join; shift+command-click
     * toggles exactly the clicked row and leaves skipped rows out.
     */
    selectedTaskIds: new Set(),
    /** The most recent PLAIN-selected row — the fixed end of a shift-click range fill. */
    selectionAnchorId: null,
    /** Batch parents collapsed by the user for this session. */
    collapsedBatchIds: new Set(),
    /** The one accessible task/pill context menu currently open, plus its focus-return trigger. */
    taskContextMenuEl: null,
    taskContextMenuTriggerEl: null,
    /** Signature of the projects data as of the last full task-list render — see refresh(). */
    taskListRenderSig: null,
  };

  const els = {
    app: document.querySelector('.app'),
    recoveryNotice: document.getElementById('recovery-notice'),
    recoveryNoticeText: document.getElementById('recovery-notice-text'),
    recoveryNoticeDismiss: document.getElementById('recovery-notice-dismiss'),
    projectList: document.getElementById('project-list'),
    emptyState: document.getElementById('empty-state'),
    projectView: document.getElementById('project-view'),
    projectName: document.getElementById('project-name'),
    projectTaskSummaryDisplay: document.getElementById('project-task-summary-display'),
    toggleTaskBacklogBtn: document.getElementById('toggle-task-backlog-btn'),
    toggleAutoSortBtn: document.getElementById('toggle-auto-sort-btn'),
    toggleAllProgressBtn: document.getElementById('toggle-all-progress-btn'),
    focusBtn: document.getElementById('focus-btn'),
    workspaceBtn: document.getElementById('workspace-btn'),
    editProjectBtn: document.getElementById('edit-project-btn'),
    deleteProjectBtn: document.getElementById('delete-project-btn'),
    editProjectForm: document.getElementById('edit-project-form'),
    taskList: document.getElementById('task-list'),
    newTaskForm: document.getElementById('new-task-form'),
    newTaskMonitor: document.getElementById('new-task-monitor'),
    taskSummary: document.getElementById('task-summary'),
    projectsToggleBtn: document.getElementById('projects-toggle-btn'),
    sidebarResizer: document.querySelector('.sidebar-resizer'),
    toggleProjectWaitingBadgesBtn: document.getElementById('toggle-project-waiting-badges-btn'),
    newProjectBtn: document.getElementById('new-project-btn'),
    newProjectForm: document.getElementById('new-project-form'),
    toast: document.getElementById('toast'),
    cursorRunModal: document.getElementById('cursor-run-modal'),
    cursorRunList: document.getElementById('cursor-run-list'),
    cursorBatchSwitch: document.getElementById('cursor-batch-switch'),
    cursorBatchCount: document.getElementById('cursor-batch-count'),
    cursorBatchCreate: document.getElementById('cursor-batch-create'),
    cursorBatchMembers: document.getElementById('cursor-batch-members'),
    batchEditBanner: document.getElementById('batch-edit-banner'),
    batchEditLabel: document.getElementById('batch-edit-label'),
    batchEditName: document.getElementById('batch-edit-name'),
    batchEditHint: document.getElementById('batch-edit-hint'),
    batchEditCount: document.getElementById('batch-edit-count'),
    batchEditPicker: document.getElementById('batch-edit-picker'),
    batchEditCreate: document.getElementById('batch-edit-create'),
    batchEditDone: document.getElementById('batch-edit-done'),
    cursorWaitManual: document.getElementById('cursor-wait-manual'),
    cursorWaitSetDone: document.getElementById('cursor-wait-set-done'),
    cursorRemoveArchivedWatch: document.getElementById('cursor-remove-archived-watch'),
    cursorWaitStuck: document.getElementById('cursor-wait-stuck'),
    cursorWaitBacklog: document.getElementById('cursor-wait-backlog'),
    cursorWaitFocus: document.getElementById('cursor-wait-focus'),
    cursorWaitContext: document.getElementById('cursor-wait-context'),
    cursorWaitDeep: document.getElementById('cursor-wait-deep'),
    cursorWaitAddTitle: document.getElementById('cursor-wait-add-title'),
    addTitleModal: document.getElementById('add-title-modal'),
    addTitleForm: document.querySelector('#add-title-modal form'),
    addTitleProvider: document.getElementById('add-title-provider'),
    addTitleText: document.getElementById('add-title-text'),
    addTitlePlatform: document.getElementById('add-title-platform'),
    addTitleLocation: document.getElementById('add-title-location'),
    addTitleSave: document.getElementById('add-title-save'),
    addTitleCancel: document.getElementById('add-title-cancel'),
    contextNoteModal: document.getElementById('context-note-modal'),
    contextNoteSubtitle: document.getElementById('context-note-subtitle'),
    autoContextSection: document.getElementById('auto-context-section'),
    autoContextText: document.getElementById('auto-context-text'),
    autoContextMeta: document.getElementById('auto-context-meta'),
    autoContextError: document.getElementById('auto-context-error'),
    autoContextToggle: document.getElementById('auto-context-toggle'),
    autoContextToggleLabel: document.getElementById('auto-context-toggle-label'),
    autoContextRegenerate: document.getElementById('auto-context-regenerate'),
    settingAutoContextTool: document.getElementById('setting-auto-context-tool'),
    settingAutoContextModel: document.getElementById('setting-auto-context-model'),
    settingAutoContextTest: document.getElementById('setting-auto-context-test'),
    settingAutoContextStatus: document.getElementById('setting-auto-context-status'),
    settingAutoContextTestResult: document.getElementById('setting-auto-context-test-result'),
    settingAutoContextPrivacy: document.getElementById('setting-auto-context-privacy'),
    settingAutoContextCostHistory: document.getElementById('setting-auto-context-cost-history'),
    settingAutoContextHooks: document.getElementById('setting-auto-context-hooks'),
    contextNoteHint: document.getElementById('context-note-hint'),
    contextNoteView: document.getElementById('context-note-view'),
    contextNoteTextarea: document.getElementById('context-note-textarea'),
    contextNoteEdit: document.getElementById('context-note-edit'),
    contextNoteSave: document.getElementById('context-note-save'),
    contextNoteCancel: document.getElementById('context-note-cancel'),
    contextNoteClose: document.getElementById('context-note-close'),
    cursorModalCancel: document.getElementById('cursor-modal-cancel'),
    settingsBtn: document.getElementById('settings-btn'),
    settingsModal: document.getElementById('settings-modal'),
    settingsDone: document.getElementById('settings-done'),
    watchSourceChoices: document.getElementById('watch-source-choices'),
    watchSubsourceToggle: document.getElementById('watch-subsource-toggle'),
    watchSearch: document.getElementById('watch-search'),
    processHiddenForm: document.getElementById('process-hidden-form'),
    processHiddenPattern: document.getElementById('process-hidden-pattern'),
    processHiddenMatchType: document.getElementById('process-hidden-match-type'),
    processHiddenError: document.getElementById('process-hidden-error'),
    launchPresetModal: document.getElementById('launch-preset-modal'),
    launchPresetFields: document.getElementById('launch-preset-fields'),
    launchPresetUse: document.getElementById('launch-preset-use'),
    launchPresetCancel: document.getElementById('launch-preset-cancel'),
    shellCommandModal: document.getElementById('shell-command-modal'),
    shellCommandTextarea: document.getElementById('shell-command-textarea'),
    shellCommandHighlight: document.getElementById('shell-command-highlight'),
    shellCommandUse: document.getElementById('shell-command-use'),
    shellCommandCancel: document.getElementById('shell-command-cancel'),
    taskFocusModal: document.getElementById('task-focus-modal'),
    taskFocusForm: document.querySelector('#task-focus-modal form'),
    taskFocusTaskText: document.getElementById('task-focus-task-text'),
    taskFocusAddCommand: document.getElementById('task-focus-add-command'),
    taskFocusClear: document.getElementById('task-focus-clear'),
    taskFocusCancel: document.getElementById('task-focus-cancel'),
    settingDesktopCloudText: document.getElementById('setting-desktop-cloud-text'),
    settingCicPanelText: document.getElementById('setting-cic-panel-text'),
    settingCicPanelTextStatus: document.getElementById('setting-cic-panel-text-status'),
    settingChatgptSubagentStatus: document.getElementById('setting-chatgpt-subagent-status'),
    settingChatgptSubagentStatusStatus: document.getElementById('setting-chatgpt-subagent-status-status'),
    settingClaudeCoworkBackgroundReads: document.getElementById('setting-claude-cowork-background-reads'),
    settingClaudeCoworkBackgroundReadsStatus: document.getElementById('setting-claude-cowork-background-reads-status'),
    settingClaudeAccountLimits: document.getElementById('setting-claude-account-limits'),
    settingClaudeAccountLimitsStatus: document.getElementById('setting-claude-account-limits-status'),
    settingGrokAccountPeriod: document.getElementById('setting-grok-account-period'),
    settingGrokAccountPeriodStatus: document.getElementById('setting-grok-account-period-status'),
    settingGrokCursorAccountPeriod: document.getElementById('setting-grok-cursor-account-period'),
    settingGrokCursorAccountPeriodStatus: document.getElementById('setting-grok-cursor-account-period-status'),
    settingAgyCliAccountLimits: document.getElementById('setting-agy-cli-account-limits'),
    settingAgyCliAccountLimitsStatus: document.getElementById('setting-agy-cli-account-limits-status'),
    settingAutoTodoOnWatch: document.getElementById('setting-auto-todo-on-watch'),
    settingAutoTodoOnPrompt: document.getElementById('setting-auto-todo-on-prompt'),
    settingAutoTodoManual: document.getElementById('setting-auto-todo-manual'),
    settingAutoTodoClearCompleted: document.getElementById('setting-auto-todo-clear-completed'),
    settingClaudeOrdinaryContent: document.getElementById('setting-claude-ordinary-content'),
    installAllHooksBtn: document.getElementById('install-all-hooks-btn'),
    installAllHooksStatus: document.getElementById('install-all-hooks-status'),
    installLocalClaudeHooksBtn: document.getElementById('install-local-claude-hooks-btn'),
    testClaudeHooksBtn: document.getElementById('test-claude-hooks-btn'),
    claudeHookStatusText: document.getElementById('claude-hook-status-text'),
    installLocalGeminiHooksBtn: document.getElementById('install-local-gemini-hooks-btn'),
    testGeminiHooksBtn: document.getElementById('test-gemini-hooks-btn'),
    geminiHookStatusText: document.getElementById('gemini-hook-status-text'),
    installLocalCodexHooksBtn: document.getElementById('install-local-codex-hooks-btn'),
    testCodexHooksBtn: document.getElementById('test-codex-hooks-btn'),
    codexHookStatusText: document.getElementById('codex-hook-status-text'),
  };

  /** @type {{ projectId: string, taskId: string, source?: string } | null} */
  let cursorModalContext = null;
  let cursorModalLoadToken = 0;
  let cursorModalAutoRefreshTimer = null;
  let cursorModalAutoRefreshInFlight = false;
  let cursorModalAutoRefreshGeneration = 0;
  /** @type {{ input: HTMLInputElement, preset: string|null } | null } */
  let launchPresetContext = null;
  /** @type {{ input: HTMLInputElement|HTMLTextAreaElement, returnToTaskFocus: boolean } | null } */
  let shellCommandEditorContext = null;
  /** @type {{ projectId: string, taskId: string } | null } */
  let taskFocusContext = null;
  /** @type {{ projectId: string, taskId: string } | null } */
  let addTitleContext = null;
  // The surface currently selected in the "Add Header" modal's Platform picker
  // ('' | 'cli' | 'desktop' | 'plugin' | 'terminal'). Initialized from task.surface_kind on open,
  // or from the tracked watch's own defaults when the task has none (a process → 'terminal').
  let addTitleSurface = '';
  // Backdrop clicks close Add Header, but a drag that began inside the dialog must not be
  // reclassified as an outside click merely because its synthesized click lands on the backdrop.
  let addTitlePressStartedInside = false;
  /** @type {{ projectId: string, taskId: string } | null } */
  let contextNoteContext = null;
  const WATCH_PREFERENCE_STORAGE_PREFIX = 'orchestra.watch-preference';
  const LEGACY_WATCH_PREFERENCE_PREFIX = 'task-app.watch-preference';
  const TASK_WATCH_PREFERENCE_PREFIX = 'orchestra.task-watch-preference';
  const PROCESS_HIDE_RULES_STORAGE_PREFIX = 'orchestra.process-hide-rules.v1';
  const WATCH_GROUPS = {
    openai: {
      label: 'ChatGPT',
      defaultValue: 'openai',
      options: [
        { value: 'openai', label: 'ChatGPT', source: 'provider-openai' },
      ],
    },
    claude: {
      label: 'Claude',
      defaultValue: 'claude',
      options: [
        { value: 'claude', label: 'Claude', source: 'provider-claude' },
      ],
    },
    gemini: {
      label: 'Gemini',
      defaultValue: 'gemini',
      options: [
        { value: 'gemini', label: 'Gemini', source: 'provider-gemini' },
      ],
    },
    grok: {
      label: 'Grok',
      defaultValue: 'grok',
      options: [
        { value: 'grok', label: 'Grok', source: 'provider-grok' },
      ],
    },
    process: {
      label: 'Process',
      toggleLabel: 'Process source',
      defaultValue: 'local',
      options: [
        { value: 'local', label: 'Local', source: 'process-local' },
        { value: 'hidden', label: 'Hidden', source: 'process-hidden' },
      ],
    },
  };

  const SIDEBAR_WIDTH_KEY = 'orchestra.sidebar-width';
  const SIDEBAR_WIDTH_DEFAULT = 280;
  const SIDEBAR_WIDTH_MIN = 200;
  const SIDEBAR_WIDTH_MAX = 480;

  function clampSidebarWidth(px) {
    return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, px));
  }

  function readSidebarWidthPreference() {
    try {
      const n = parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY), 10);
      return Number.isFinite(n) ? clampSidebarWidth(n) : SIDEBAR_WIDTH_DEFAULT;
    } catch {
      return SIDEBAR_WIDTH_DEFAULT;
    }
  }

  function writeSidebarWidthPreference(px) {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(px)));
    } catch {
      // Ignore storage failures; the width still applies for this session.
    }
  }

  function readBacklogOpenPreference() {
    try {
      const v = localStorage.getItem(BACKLOG_OPEN_KEY);
      if (v != null) return v !== 'false';
      return localStorage.getItem(LEGACY_BACKLOG_OPEN_KEY) !== 'false';
    } catch {
      return true;
    }
  }

  function writeBacklogOpenPreference(isOpen) {
    try {
      localStorage.setItem(BACKLOG_OPEN_KEY, isOpen ? 'true' : 'false');
    } catch {
      // Ignore storage failures; the folder still works for the current session.
    }
  }

  function readTaskProgressHiddenIds() {
    try {
      const raw = localStorage.getItem(TASK_PROGRESS_HIDDEN_IDS_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr.filter((id) => typeof id === 'string') : []);
    } catch {
      return new Set();
    }
  }

  function writeTaskProgressHiddenIds(ids) {
    try {
      localStorage.setItem(TASK_PROGRESS_HIDDEN_IDS_KEY, JSON.stringify([...ids]));
    } catch {
      // Ignore storage failures.
    }
  }

  function readProjectWaitingBadgesHiddenPreference() {
    try {
      return localStorage.getItem(PROJECT_WAITING_BADGES_HIDDEN_KEY) === 'true';
    } catch {
      return false;
    }
  }

  function writeProjectWaitingBadgesHiddenPreference(hidden) {
    try {
      localStorage.setItem(PROJECT_WAITING_BADGES_HIDDEN_KEY, hidden ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }

  function readShowTaskBacklogPreference() {
    try {
      return localStorage.getItem(SHOW_TASK_BACKLOG_KEY) === 'true';
    } catch {
      return false;
    }
  }

  function readAutoSortPreference() {
    try {
      return localStorage.getItem(AUTO_SORT_KEY) === 'true';
    } catch {
      return false;
    }
  }

  function writeShowTaskBacklogPreference(show) {
    try {
      localStorage.setItem(SHOW_TASK_BACKLOG_KEY, show ? 'true' : 'false');
    } catch {
      // Ignore storage failures.
    }
  }

  function applyTaskBacklogHeaderButton() {
    if (!els.toggleTaskBacklogBtn) return;
    const show = state.showTaskBacklog;
    els.toggleTaskBacklogBtn.textContent = show ? 'Hide Backlog' : 'Show Backlog';
    els.toggleTaskBacklogBtn.setAttribute('aria-pressed', String(show));
    els.toggleTaskBacklogBtn.title = show
      ? 'Hide task-backlog items (tasks with the purple backlog pill stay in the project but off this list)'
      : 'Show tasks marked with the backlog pill (purple)';
  }

  // The visible task set (what the list shows, respecting the backlog filter).
  function visibleProjectTasks(project) {
    return window.TaskInteractions.visibleTasks(project, state.showTaskBacklog);
  }

  // Header button: "Show all progress" when any visible task is collapsed, else "Hide all progress".
  function applyToggleAllProgressButton(project) {
    const btn = els.toggleAllProgressBtn;
    if (!btn) return;
    const tasks = project
      ? window.TaskInteractions.hideableProgressTasks(project, state.showTaskBacklog)
      : [];
    if (tasks.length === 0) {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    const anyHidden = tasks.some((t) => state.taskProgressHiddenIds.has(t.id));
    btn.textContent = anyHidden ? 'Show all progress' : 'Hide all progress';
    btn.dataset.mode = anyHidden ? 'show' : 'hide';
    btn.title = anyHidden
      ? 'Show waiting / working / watcher progress on every task in this project'
      : 'Hide waiting / working / watcher progress on every task in this project';
  }

  function syncProjectWaitingBadgesToggle() {
    const btn = els.toggleProjectWaitingBadgesBtn;
    if (!btn) return;
    const hidden = state.projectWaitingBadgesHidden;
    btn.textContent = hidden ? 'show progress' : 'hide progress';
    btn.setAttribute('aria-pressed', String(hidden));
    btn.className = `pill pill-toggle project-waiting-badges-toggle ${hidden ? '' : 'off'}`;
    btn.title = hidden
      ? 'Show waiting-task counts next to each project in this list'
      : 'Hide waiting-task counts next to each project in this list';
  }

  function applyProjectsSidebarVisibility() {
    const isVisible = state.projectsSidebarVisible;
    els.app.classList.toggle('projects-sidebar-hidden', !isVisible);
    els.app.classList.toggle('project-waiting-badges-hidden', state.projectWaitingBadgesHidden);
    els.projectsToggleBtn.textContent = isVisible ? '<' : '>';
    els.projectsToggleBtn.setAttribute('aria-expanded', String(isVisible));
    els.projectsToggleBtn.setAttribute('aria-label', isVisible ? 'Hide projects' : 'Show projects');
    els.projectsToggleBtn.title = isVisible ? 'Hide projects' : 'Show projects';
    syncProjectWaitingBadgesToggle();
  }

  // --- API helpers ---

  async function api(method, path, body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(path, init);
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        const head = text.trimStart().slice(0, 20).toLowerCase();
        if (head.startsWith('<!') || head.startsWith('<html')) {
          throw new Error(
            'Server returned HTML instead of JSON. Open the app from the Orchestra URL printed in the terminal (http://127.0.0.1:…), restart the server after updates, and do not open public/index.html from disk.'
          );
        }
        throw new Error(`${method} ${path} returned non-JSON (${res.status}). Is the Orchestra backend running?`);
      }
    }
    if (!res.ok) {
      const msg = (data && data.error) || `${method} ${path} failed (${res.status})`;
      throw new Error(msg);
    }
    return data;
  }

  /**
   * Mirrors server stripShellOrnamentArgs for display (browser bundle has no lib require).
   * @param {string} rest
   */
  function stripShellNoiseForDisplay(rest) {
    let r = String(rest || '').trim();
    if (/^-c(\s|$)/i.test(r)) return r;
    for (let i = 0; i < 32; i += 1) {
      const before = r;
      r = r.replace(/^--init-file=\S+(?:\s+|$)/, '');
      r = r.replace(/^--rcfile=\S+(?:\s+|$)/, '');
      r = r.replace(/^--init-file\s+\S+(?:\s+|$)/, '');
      r = r.replace(/^--rcfile\s+\S+(?:\s+|$)/, '');
      r = r.replace(/^--norc(?:\s+|$)/, '');
      r = r.replace(/^--noprofile(?:\s+|$)/, '');
      r = r.replace(/^--nologin(?:\s+|$)/, '');
      r = r.replace(/^--login(?:\s+|$)/, '');
      r = r.replace(/^--no-rcs(?:\s+|$)/, '');
      r = r.replace(/^-li\b(?:\s+|$)/i, '');
      r = r.replace(/^-il\b(?:\s+|$)/i, '');
      r = r.replace(/^-l\b(?:\s+|$)/i, '');
      r = r.replace(/^-i\b(?:\s+|$)/i, '');
      r = r.replace(/^\+l\b(?:\s+|$)/i, '');
      r = r.replace(/^\+i\b(?:\s+|$)/i, '');
      r = r.replace(/^--(?:\s+|$)/, '');
      if (r === before) break;
    }
    return r.trim();
  }

  /**
   * Picker display: drop absolute argv0 and strip shell init/interactive noise.
   * By default labels are capped; callers can request the full cleaned command.
   * Presets like Isaac keep watch_label.
   * @param {string} command
   * @param {{ truncate?: boolean }} [options]
   */
  function processCommandDisplayLabel(command, options = {}) {
    const truncate = options.truncate !== false;
    const raw = String(command || '').trim();
    const shells = new Set(['zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'csh', 'tcsh']);
    const firstSp = raw.indexOf(' ');
    const argv0 = firstSp === -1 ? raw : raw.slice(0, firstSp);
    const argv0Base = argv0.includes('/') ? argv0.slice(argv0.lastIndexOf('/') + 1) : argv0;
    const argv0Norm = argv0Base.replace(/^-+/, '').toLowerCase();

    let body;
    if (!raw.startsWith('/')) {
      if (shells.has(argv0Norm)) {
        const rest = firstSp === -1 ? '' : raw.slice(firstSp + 1).trim();
        const cleaned = stripShellNoiseForDisplay(rest);
        body = cleaned || argv0Base;
      } else {
        body = raw;
      }
    } else if (firstSp === -1) {
      const slash = raw.lastIndexOf('/');
      body = slash >= 0 ? raw.slice(slash + 1) : raw;
    } else {
      const rest = raw.slice(firstSp + 1).trim();
      body = rest ? stripShellNoiseForDisplay(rest) : raw.slice(raw.lastIndexOf('/') + 1);
    }
    const out = body.replace(/\s+/g, ' ').trim();
    if (!truncate) return out || String(command || '').trim();
    if (out.length <= 96) return out || String(command || '').trim();
    return `${out.slice(0, 44)}…${out.slice(-48)}`;
  }

  // Watcher bookkeeping the server stamps on every ~2s poll while an agent is tracked. None of
  // these are rendered anywhere in the task list, so a refresh whose only delta is these fields
  // must NOT count as "the data changed" — otherwise the 2s linked-waiting refresh rebuilds the
  // whole list on every tick while an agent runs, and a rebuild destroys transient DOM state the
  // live cells depend on (an open history's scroll position dies on detach, in-flight scroll and
  // drag gestures are interrupted).
  const VOLATILE_TRACKING_KEYS = new Set([
    'last_seen_at',
    'last_checked_at',
    'last_seen_rec_id',
    'last_error',
    'completion_hint_at',
    'clear_signal_at',
    'continuation_hold_at',
  ]);

  function taskListRenderSignature() {
    return JSON.stringify(state.data.projects, (key, value) =>
      VOLATILE_TRACKING_KEYS.has(key) ? undefined : value
    );
  }

  async function refresh(options = {}) {
    const desktopConsentReadRevision = desktopCloudTextSettingRevision;
    state.data = await api('GET', '/api/state');
    if (desktopConsentReadRevision === desktopCloudTextSettingRevision) syncDesktopCloudTextConsent(state.data.global_settings);
    if (!state.selectedProjectId || !state.data.projects.find((p) => p.id === state.selectedProjectId)) {
      state.selectedProjectId = getDefaultProjectId();
    }
    const editingInline = !!state.editingTaskId || !!state.editingTitleTaskId;
    // A preserve-list refresh (the 2s poll) skips the task-list rebuild when nothing it renders
    // has changed — the skip path still refreshes the summary line and waiting pill labels, and
    // the live cells are driven separately (live-feed poll + 1s ticker). Any real change (status
    // flip, gate, text edit, new task, reorder…) changes the signature and rebuilds as before.
    const skipTaskList =
      !!options.preserveTaskList &&
      (editingInline || taskListRenderSignature() === state.taskListRenderSig);
    render({ skipTaskList });
  }

  function toast(message, isError = false) {
    els.toast.textContent = message;
    els.toast.classList.toggle('error', isError);
    els.toast.hidden = false;
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      els.toast.hidden = true;
    }, isError ? 5000 : 2500);
  }

  // --- Rendering ---

  // Minimalist robot — marks an "auto" watch (an agent the app watches for you).
  const ROBOT_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>';
  // Alert — the coral "needs input" pill when a tracked agent stopped blocked on you and we can't
  // tell the gate kind apart (the generic fallback).
  const ALERT_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><line x1="12" x2="12" y1="7.5" y2="13"/><line x1="12" x2="12.01" y1="16.5" y2="16.5"/></svg>';
  // Question — a speech bubble with a "?": the agent stopped to ASK you something (AskUserQuestion /
  // request_user_input). Distinct from the permission gate.
  const QUESTION_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 15.5a2 2 0 0 1-2 2H8l-4 3.5v-14a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/><path d="M9.2 9.2a2.8 2.8 0 0 1 5.3 1c0 1.9-2.8 2.5-2.8 2.5" stroke-width="1.9"/><line x1="11.7" x2="11.71" y1="16" y2="16"/></svg>';
  // Permission — a shield with a check: the agent stopped waiting for you to APPROVE an action
  // (a command / write / patch). Distinct from a question.
  const PERMISSION_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5l7.5 2.7v5.6c0 4.6-3.2 7.9-7.5 9.2-4.3-1.3-7.5-4.6-7.5-9.2V5.2z"/><path d="M9 11.8l2.1 2.1L15 10" stroke-width="1.9"/></svg>';
  // Check — the green "done" pill shown when a tracked agent has finished.
  const CHECK_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
  // Slashed circle — the neutral "cancelled" pill: the agent's turn was interrupted/aborted before
  // finishing. Distinct from the green done check and the coral needs-input alert; reads as "parked".
  const CANCEL_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><line x1="5.6" y1="5.6" x2="18.4" y2="18.4"/></svg>';
  // Eye — the idle "monitor" pill before you've chosen auto or manual.
  const EYE_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>';
  // Hourglass — marks a "manual" wait (you must remember to check it yourself).
  const HOURGLASS_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg>';
  // Gutter eye — the left-column hide/show toggle for a task's progress. `eye` while progress
  // is showing (click to hide), `eye-off` while hidden (click to show). Sized via `.task-hide svg`.
  const HIDE_EYE_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>';
  const HIDE_EYEOFF_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/></svg>';
  // Note lines — the "context" pill: a page you write for yourself to re-orient when switching back.
  const CONTEXT_ICON_SVG =
    '<svg class="pill-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16"/><path d="M4 10h16"/><path d="M4 15h10"/><path d="M4 20h7"/></svg>';
  // Stacked layers — the batch mark. It sits in the header's logo cell, the same slot a platform
  // mark takes on a tracked task, so a batch header and an agent header read as the same shape.
  const BATCH_ICON_SVG =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 2 7l10 5 10-5-10-5z"/><path d="m2 12 10 5 10-5"/><path d="m2 17 10 5 10-5"/></svg>';

  // --- Auto-generated agent header (one clean line above a tracked task) ---

  // Platform mark SVGs — geometric brand placeholders that sit in the checkbox column, tinted to the
  // platform's brand color via the parent span's `color` (each path uses currentColor). Keyed by the
  // task's provider_kind. Swap in real brand logos here at the same size + tint.
  const PLATFORM_MARK_SVGS = {
    claude:
      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
    openai:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5l8.5 4.9v9.2L12 21.5 3.5 16.6V7.4z"/></svg>',
    cursor:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 3l14.5 8.2-6.4 1.4-2.8 6.6z"/></svg>',
    gemini:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.5 5 4.5 9 10 10-5.5 1-9.5 5-10 10-.5-5-4.5-9-10-10 5.5-1 9.5-5 10-10z"/></svg>',
    process:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 9.5l3 2.5-3 2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 15h4" stroke-linecap="round"/></svg>',
    grok:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M16.8 5.6 7.2 18.4"/></svg>',
  };
  // The CSS custom property carrying each platform's brand tint (see :root in style.css).
  const PLATFORM_TINT_VARS = {
    claude: 'var(--plat-claude)',
    openai: 'var(--plat-codex)',
    cursor: 'var(--plat-cursor)',
    gemini: 'var(--plat-gemini)',
    grok: 'var(--plat-grok)',
    process: 'var(--plat-terminal)',
  };
  function platformMarkSvg(kind) {
    return PLATFORM_MARK_SVGS[kind] || '';
  }
  function platformTintVar(kind) {
    return PLATFORM_TINT_VARS[kind] || 'var(--plat-terminal)';
  }

  // Location icons (CLI / Desktop / Plugin / Browser) — an icon, not a word, for WHERE the agent
  // runs. Stroked in --text-muted via currentColor. Terminal processes omit the location icon.
  const DESKTOP_COMPUTER_ICON_SHAPES =
    '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>';
  // The terminal platform's glyph — a bare shell prompt (chevron + caret rule). Shared by the
  // "Add Header" Platform picker and the header's location cell so one symbol means one thing.
  const TERMINAL_PROMPT_ICON_SVG = (size) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l6 6-6 6"/><path d="M13 18h7"/></svg>`;
  const HDR_LOCATION_ICON_SVGS = {
    cli:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 9.5l3 2.5-3 2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 15h4" stroke-linecap="round"/></svg>',
    desktop:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      DESKTOP_COMPUTER_ICON_SHAPES +
      '</svg>',
    plugin:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4.5a1.8 1.8 0 0 1 3.6 0V6h2.9a1 1 0 0 1 1 1v2.9h1.5a1.8 1.8 0 0 1 0 3.6h-1.5V17a1 1 0 0 1-1 1h-2.9v-1.5a1.8 1.8 0 0 0-3.6 0V18H7.1a1 1 0 0 1-1-1v-2.9H4.6a1.8 1.8 0 0 1 0-3.6h1.5V7a1 1 0 0 1 1-1H10z"/></svg>',
    browser:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 2.5 15 0 18M12 3c-2.5 2.5-2.5 15 0 18"/></svg>',
    terminal: TERMINAL_PROMPT_ICON_SVG(15),
  };
  const HDR_LOCATION_LABELS = {
    cli: 'CLI',
    desktop: 'Desktop',
    plugin: 'Plugin',
    browser: 'Browser',
    terminal: 'Terminal',
  };
  function hdrLocationIconSvg(kind) {
    return HDR_LOCATION_ICON_SVGS[kind] || '';
  }

  // Render a pill as an icon followed by a text label (kept in its own span so the
  // label can be updated later without dropping the icon).
  function setPillContent(btn, iconSvg, label) {
    btn.innerHTML = iconSvg;
    const span = document.createElement('span');
    span.className = 'pill-label';
    span.textContent = label;
    btn.appendChild(span);
  }

  // A task is "auto-watched" when it has a real linked watcher source, vs a plain
  // manual wait (status waiting with no watcher attached).
  function taskHasWatcher(task) {
    const wt = getTaskWatchTracking(task);
    return !!(wt && (wt.transcript_path || wt.pid || wt.provider || wt.conversation_id));
  }

  function waitingCount(project) {
    return project.tasks.filter((t) => t.status === 'waiting').length;
  }

  function isBacklogProject(project) {
    return !!project?.is_backlog;
  }

  function getActiveProjects() {
    return state.data.projects.filter((project) => !isBacklogProject(project));
  }

  function getBacklogProjects() {
    return state.data.projects.filter(isBacklogProject);
  }

  function getDefaultProjectId() {
    return getActiveProjects()[0]?.id || state.data.projects[0]?.id || null;
  }

  function formatWaiting(sinceIso) {
    if (!sinceIso) return '';
    const ms = Date.now() - new Date(sinceIso).getTime();
    const mins = Math.max(0, Math.floor(ms / 60000));
    if (mins < 1) return 'waiting · <1m';
    if (mins < 60) return `waiting · ${mins}m`;
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem === 0 ? `waiting · ${hours}h` : `waiting · ${hours}h${rem}m`;
  }

  /**
   * U06: true from the moment a grip-drag is prepared until SortableJS has finished with it.
   *
   * Every Sortable instance shares ONE set of module-level drag globals (`dragEl`, `rootEl`,
   * `Sortable.dragged`, `Sortable.active`), and `destroy()` runs the library's `_onDrop()` with no
   * event — which nulls all of them. Tearing down ANY instance therefore decapitates whatever drag
   * is in flight, including a drag belonging to a different list. `renderSidebar()` destroys and
   * rebuilds the project list's two instances on EVERY render, and the 2s linked-waiting poll
   * renders, so a grip-drag that outlived one poll tick lost `dragEl` mid-gesture: Sortable's
   * dragover handler then stopped calling preventDefault(), the browser refused the drop (no
   * `drop` event ever fired), `onEnd` never ran, and the row was left wearing `.sortable-ghost`
   * — a translucent copy of the row, sitting where it started, with nothing sent to the server.
   * Measured on a seeded board, eight grip-drags each: 5/8 broken with the poll live, 0/8 with it
   * dormant.
   *
   * A render is worth at most one poll tick of staleness; an in-flight drag is not. Both
   * Sortable-owning renders therefore stand down while one is running — the drop's own `refresh()`
   * (and failing that, the next poll tick) rebuilds immediately afterwards. `onEnd` runs inside
   * `_onDrop`, before the nulling, but every caller there awaits its HTTP round trip first, so the
   * post-drop render is never the one skipped.
   */
  function sortableDragInFlight() {
    const S = window.Sortable;
    return !!(S && (S.active || S.dragged));
  }

  function render(options = {}) {
    applyProjectsSidebarVisibility();
    renderRecoveryNotice();
    renderSidebar();
    renderPane(options);
    if (contextNoteContext && !els.contextNoteModal.hidden) renderAutoContextSection();
    syncAutoTodoEditing();
  }

  // O45: what the board says after Orchestra's background service lost access to files
  // (lib/file_access_watchdog.js serves it as recovery_notice). `restart` says whether Orchestra
  // restarted the service itself, `restarted` whether the service answering now started since then.
  // The time is on the board's local clock: in the Live Feed's format ("14:02", "Wed 14:02") up to six
  // days back, then with the date ("14:02 on Dec 6"), where a weekday alone would be ambiguous.
  function recoveryNoticeText(notice, nowMs) {
    if (!notice) return '';
    const at = Date.parse(notice.stopped_at);
    const clock = (ms) => {
      if (nowMs - ms > 6 * 24 * 60 * 60 * 1000) {
        const day = new Date(ms);
        const time = `${String(day.getHours()).padStart(2, '0')}:${String(day.getMinutes()).padStart(2, '0')}`;
        const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][day.getMonth()];
        const year = day.getFullYear() === new Date(nowMs).getFullYear() ? '' : `, ${day.getFullYear()}`;
        return `${time} on ${month} ${day.getDate()}${year}`;
      }
      return window.LiveFeedUI && typeof LiveFeedUI.formatLocalTime === 'function'
        ? LiveFeedUI.formatLocalTime(ms, nowMs, false)
        : new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    };
    const opening = `Orchestra stopped being able to read and save files${Number.isFinite(at) ? ` at ${clock(at)}` : ''}`;
    if (notice.restart === 'automatic' && notice.restarted) {
      return `${opening} and restarted its background service. Your board was saved first.`;
    }
    if (!notice.board_saved) {
      return notice.restarted
        ? `${opening}. Your board could not be saved first, so your latest changes may be missing.`
        : `${opening}. Your board could not be saved yet; Orchestra keeps trying. If you quit now, your latest changes may be lost.`;
    }
    return notice.restarted
      ? `${opening}. Your board was saved, and file access came back when Orchestra was reopened.`
      : `${opening}. Your board was saved. Quit and reopen Orchestra to get file access back; until then, the Monitor picker may not load.`;
  }

  function renderRecoveryNotice() {
    if (!els.recoveryNotice) return;
    const text = recoveryNoticeText(state.data.recovery_notice, Date.now());
    els.recoveryNoticeText.textContent = text;
    els.recoveryNotice.hidden = !text;
  }

  function setupRecoveryNotice() {
    if (!els.recoveryNoticeDismiss) return;
    let dismissals = 0; // a check that went out before a Dismiss must not bring the notice back
    els.recoveryNoticeDismiss.addEventListener('click', async () => {
      dismissals += 1;
      const notice = state.data.recovery_notice;
      state.data.recovery_notice = null;
      renderRecoveryNotice();
      try {
        await api('POST', '/api/recovery-notice/dismiss', {});
      } catch (err) {
        state.data.recovery_notice = notice;
        renderRecoveryNotice();
        toast(err.message, true);
      }
    });
    // The board refreshes on its own only while a watch is active, so a notice that appears while this
    // page is open (a board that keeps serving after file access stopped) is asked for every 30 s.
    setInterval(async () => {
      const asked = dismissals;
      let served;
      try {
        served = (await api('GET', '/api/recovery-notice'))?.recovery_notice || null;
      } catch {
        return; // the server is restarting or unreachable: keep what is shown
      }
      if (asked !== dismissals) return;
      if (JSON.stringify(served) === JSON.stringify(state.data.recovery_notice || null)) return;
      state.data.recovery_notice = served;
      renderRecoveryNotice();
    }, 30_000);
  }

  function renderSidebar() {
    if (sortableDragInFlight()) return; // see sortableDragInFlight()
    els.projectList.innerHTML = '';
    const activeProjects = getActiveProjects();
    const backlogProjects = getBacklogProjects();

    const renderProjectItem = (container, project, idx = null) => {
      const li = document.createElement('li');
      li.className = 'project-item';
      li.dataset.id = project.id;
      if (project.id === state.selectedProjectId) li.classList.add('selected');
      if (isBacklogProject(project)) li.classList.add('backlog');

      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = `var(--color-${project.color || 'teal'})`;

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = project.name;

      li.append(dot, label);

      // Roll up task states, shown most-urgent first: needs-input (coral — an agent
      // is blocked on you), done (green — an agent finished), manual waits (yellow),
      // and auto tracks (blue, hands-off).
      let needsInputCount = 0;
      let doneCount = 0;
      let manualWaiting = 0;
      let autoWatching = 0;
      for (const t of project.tasks) {
        if (cloudCoworkUnobserved(t)) continue;
        if ((t.status === 'todo' || t.watch_finished?.async_question === true) && t.watch_finished) {
          if (t.watch_finished.needs_input) needsInputCount += 1;
          else doneCount += 1;
          continue;
        }
        if (t.status !== 'waiting') continue;
        if (taskHasWatcher(t)) autoWatching += 1;
        else manualWaiting += 1;
      }
      if (needsInputCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge needsinput';
        badge.textContent = needsInputCount;
        badge.title = `${needsInputCount} task${needsInputCount === 1 ? '' : 's'} need your input (question or permission)`;
        li.appendChild(badge);
      }
      if (doneCount > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge finished';
        badge.textContent = doneCount;
        badge.title = `${doneCount} task${doneCount === 1 ? '' : 's'} finished — needs your attention`;
        li.appendChild(badge);
      }
      if (manualWaiting > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge manual';
        badge.textContent = manualWaiting;
        badge.title = `${manualWaiting} task${manualWaiting === 1 ? '' : 's'} waiting for you to check`;
        li.appendChild(badge);
      }
      if (autoWatching > 0) {
        const badge = document.createElement('span');
        badge.className = 'badge auto';
        badge.textContent = autoWatching;
        badge.title = `${autoWatching} task${autoWatching === 1 ? '' : 's'} tracking an agent`;
        li.appendChild(badge);
      }

      if (idx !== null && idx < 9) {
        const shortcut = document.createElement('span');
        shortcut.className = 'shortcut';
        shortcut.textContent = `⌘${idx + 1}`;
        li.appendChild(shortcut);
      }

      li.addEventListener('click', () => {
        state.selectedProjectId = project.id;
        render();
      });
      li.addEventListener('dragover', (event) => {
        if (project.id === state.selectedProjectId || !els.taskList.classList.contains(TASK_DRAG_ACTIVE_CLASS)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        li.classList.add('task-drop-target');
      });
      li.addEventListener('dragleave', (event) => {
        if (!event.relatedTarget || !li.contains(event.relatedTarget)) li.classList.remove('task-drop-target');
      });
      li.addEventListener('drop', (event) => {
        if (!li.classList.contains('task-drop-target')) return;
        event.preventDefault();
        state.taskDropProjectId = project.id;
      });

      container.appendChild(li);
    };

    const activeSection = document.createElement('li');
    activeSection.className = 'project-section';
    const activeList = document.createElement('ul');
    activeList.className = 'project-list-section active-project-list';
    activeList.dataset.projectBucket = 'active';
    activeSection.appendChild(activeList);
    els.projectList.appendChild(activeSection);
    activeProjects.forEach((project, idx) => renderProjectItem(activeList, project, idx));

    const folder = document.createElement('li');
    folder.className = 'project-folder';
    if (!state.backlogOpen) folder.classList.add('collapsed');

    const folderButton = document.createElement('button');
    folderButton.type = 'button';
    folderButton.className = 'project-folder-toggle';
    folderButton.setAttribute('aria-expanded', String(state.backlogOpen));
    folderButton.innerHTML = `<span class="project-folder-caret">${state.backlogOpen ? '▾' : '▸'}</span><span>Back Log Project folder</span><span class="project-folder-count">${backlogProjects.length}</span>`;
    folderButton.addEventListener('click', () => {
      state.backlogOpen = !state.backlogOpen;
      writeBacklogOpenPreference(state.backlogOpen);
      renderSidebar();
    });

    const backlogList = document.createElement('ul');
    backlogList.className = 'project-list-section backlog-project-list';
    if (!state.backlogOpen) backlogList.classList.add('collapsed');
    backlogList.dataset.projectBucket = 'backlog';
    backlogList.setAttribute(
      'aria-label',
      state.backlogOpen ? 'Back Log projects' : 'Back Log projects drop target'
    );
    if (state.backlogOpen) {
      backlogProjects.forEach((project) => renderProjectItem(backlogList, project));
    }

    folder.append(folderButton, backlogList);
    els.projectList.appendChild(folder);

    if (state.data.projects.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'project-folder-label';
      empty.textContent = 'No projects yet';
      els.projectList.appendChild(empty);
    }

    destroyProjectSortables();
    if (window.Sortable) {
      const sortableOptions = {
        animation: 150,
        draggable: '.project-item',
        group: 'projects',
        emptyInsertThreshold: 18,
        onEnd: persistProjectTreeFromDom,
      };
      state.projectSortables = [activeList, backlogList].map((list) => new Sortable(list, sortableOptions));
    }
  }

  function destroyProjectSortables() {
    state.projectSortables.forEach((sortable) => sortable.destroy());
    state.projectSortables = [];
  }

  function projectIdsFromList(list) {
    return [...list.children].filter((el) => el.classList.contains('project-item')).map((el) => el.dataset.id);
  }

  async function persistProjectTreeFromDom() {
    const activeList = els.projectList.querySelector('[data-project-bucket="active"]');
    const backlogList = els.projectList.querySelector('[data-project-bucket="backlog"]');
    if (!activeList || !backlogList) return;

    const activeIds = projectIdsFromList(activeList);
    const visibleBacklogIds = projectIdsFromList(backlogList);
    const usedIds = new Set([...activeIds, ...visibleBacklogIds]);
    const hiddenBacklogIds = getBacklogProjects().map((project) => project.id).filter((id) => !usedIds.has(id));
    const items = [
      ...activeIds.map((id) => ({ id, is_backlog: false })),
      ...visibleBacklogIds.map((id) => ({ id, is_backlog: true })),
      ...hiddenBacklogIds.map((id) => ({ id, is_backlog: true })),
    ];

    try {
      if (visibleBacklogIds.length > 0 && !state.backlogOpen) {
        state.backlogOpen = true;
        writeBacklogOpenPreference(true);
      }
      await api('POST', '/api/projects/reorder', { items });
      await refresh();
    } catch (err) {
      toast(err.message, true);
      await refresh();
    }
  }

  function renderPane(options = {}) {
    const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
    if (!project) {
      els.projectView.hidden = true;
      els.emptyState.hidden = false;
      state.paneProjectId = null;
      if (window.LiveFeedUI) LiveFeedUI.applyPaneState(null);
      return;
    }
    els.emptyState.hidden = true;
    els.projectView.hidden = false;
    if (state.paneProjectId !== project.id) {
      els.editProjectForm.hidden = true;
      state.paneProjectId = project.id;
      state.editingTaskId = null;
      state.editingTaskDraft = null;
      state.editingTaskBaseText = null;
      state.editingTaskBaseDisplay = null;
      state.editingTaskOpenedChatTitle = null;
      state.selectedTaskId = null;
      state.selectedTaskIds.clear();
      syncDesktopSelectedTaskShortcut();
    }

    els.projectName.textContent = project.name;
    const storedSummary = (project.task_summary || '').trim();
    if (storedSummary) {
      els.projectTaskSummaryDisplay.textContent = storedSummary;
      els.projectTaskSummaryDisplay.classList.remove('empty');
    } else {
      els.projectTaskSummaryDisplay.textContent = 'No task summary set.';
      els.projectTaskSummaryDisplay.classList.add('empty');
    }

    applyTaskBacklogHeaderButton();
    applyToggleAllProgressButton(project);
    // Live-feed plain/live segmented toggle + the task list's live-mode container class.
    if (window.LiveFeedUI) LiveFeedUI.applyPaneState(project);
    if (options.skipTaskList) {
      renderSummary(project);
      updateWaitingPillLabels(project);
    } else {
      renderTasks(project);
      renderSummary(project);
    }
  }

  function renderSummary(project) {
    // Count only non-backlog tasks — backlog items live in the project but off this list, so they
    // must not inflate "open" (was showing e.g. "5 open" when only 4 tasks are visible).
    const counted = project.tasks.filter((t) => !t.is_task_backlog && !t.batch_parent_id);
    // A finished agent task keeps status 'todo' but shows the green "done" pill (watch_finished set,
    // and not waiting on a question/permission). Count those as done so "done" actually increments.
    const isDone = (t) =>
      (t.is_batch ? t.batch_state?.status === 'done' : t.status === 'done') ||
      (!cloudCoworkUnobserved(t) && t.status === 'todo' && t.watch_finished && !t.watch_finished.needs_input);
    const done = counted.filter(isDone).length;
    const waiting = counted.filter((t) => !cloudCoworkUnobserved(t)
      && (t.is_batch ? t.batch_state?.status === 'working' : t.status === 'waiting' || window.TaskInteractions.taskOnHold(t))).length;
    const open = counted.length - done - waiting;
    els.taskSummary.textContent = `${open} open · ${waiting} tracking · ${done} done`;
  }

  function updateWaitingPillLabels(project) {
    for (const task of project.tasks) {
      const onHold = window.TaskInteractions.taskOnHold(task);
      if (task.status !== 'waiting' && !onHold) continue;
      const li = els.taskList.querySelector(`.task-item[data-id="${task.id}"]`);
      if (!li) continue;
      const btn = li.querySelector('.pill-toggle.waiting');
      if (!btn) continue;
      const since = onHold ? task.on_hold_since : task.waiting_since;
      const label = btn.querySelector('.pill-label');
      if (label) label.textContent = formatWaiting(since);
      else btn.textContent = formatWaiting(since);
    }
  }

  /** T13: one drag group shared by the board list and every nested batch list, so a grip-drag can
   *  cross between them. Sortable matches groups by this name and nothing else. */
  const BATCH_DRAG_GROUP = 'orchestra-tasks';

  /** R-K2: on the task list for as long as a grip-drag is in flight. See the onStart/onEnd pair in
   *  renderTasks and the "SortableJS helpers" block in style.css. */
  const TASK_DRAG_ACTIVE_CLASS = 'task-drag-active';

  function clearTaskListElement() {
    state.suppressTaskEditBlur = true;
    try {
      els.taskList.innerHTML = '';
    } finally {
      state.suppressTaskEditBlur = false;
    }
  }

  /**
   * Auto sort (header toggle): the top-level rows by state — see TaskInteractions.AUTO_SORT_RANK.
   * Batch children keep their own order; a batch moves as one row. While the pointer is over the
   * list, rows that were already drawn keep their places, so a row never jumps out from under a
   * click; the list re-sorts when the pointer leaves.
   */
  function autoSortTopLevel(project, rows) {
    if (!state.autoSort) {
      state.autoSortShownIds = null;
      return rows;
    }
    const byId = new Map(project.tasks.map((task) => [task.id, task]));
    const ti = window.TaskInteractions;
    const sorted = ti.autoSortRows(rows, (task) => (task.is_batch
      ? ti.batchAutoSortGroup(task, (task.batch_child_ids || []).map((id) => byId.get(id)).filter(Boolean), cloudCoworkUnobserved)
      : ti.taskAutoSortGroup(task, cloudCoworkUnobserved)));
    let shown = sorted;
    const previous = state.autoSortShownIds;
    if (previous && els.taskList.matches(':hover')) {
      const slot = new Map(previous.map((id, index) => [id, index]));
      const at = (task, index) => (slot.has(task.id) ? slot.get(task.id) : previous.length + index);
      shown = sorted.map((task, index) => ({ task, key: at(task, index) }))
        .sort((x, y) => x.key - y.key)
        .map(({ task }) => task);
    }
    state.autoSortPending = shown.some((task, index) => task !== sorted[index]);
    state.autoSortShownIds = shown.map((task) => task.id);
    return shown;
  }

  function renderTasks(project) {
    if (sortableDragInFlight()) return; // see sortableDragInFlight()
    const tasksToRender = visibleProjectTasks(project);
    const visibleIds = new Set(tasksToRender.map((t) => t.id));
    state.selectedTaskIds = new Set([...state.selectedTaskIds].filter((id) => visibleIds.has(id)));
    if (state.selectedTaskId && !visibleIds.has(state.selectedTaskId)) {
      state.selectedTaskId = null;
      syncDesktopSelectedTaskShortcut();
    }
    if (state.editingTaskId && !visibleIds.has(state.editingTaskId)) {
      state.editingTaskId = null;
      state.editingTaskDraft = null;
      state.editingTaskBaseText = null;
      state.editingTaskBaseDisplay = null;
      state.editingTaskOpenedChatTitle = null;
    }
    // Rebuild patch: a rebuild (clearTaskListElement + buildTaskItem per task) would destroy each
    // task's OPEN live-feed card — including its L2 history — so in live mode carry the card NODES
    // across the rebuild. Moving the node is safe: LiveFeedUI re-queries the card from the DOM on
    // every poll (it holds no stale reference). Detaching a scrollable element destroys its scroll
    // state, however (scrollTop reads 0 once the node leaves the document, and moving the node
    // does not bring it back), so each card's scrollable parts are recorded here and restored
    // after the card is re-attached below. The collapsed chip has no scroll state, so it is just
    // rebuilt fresh. Steady-state polls no longer come through here at all (refresh() skips the
    // rebuild when nothing rendered has changed), so this path runs only on real changes.
    const preservedLiveCards = new Map();
    if (els.taskList.classList.contains('live-mode')) {
      els.taskList.querySelectorAll('.task-item').forEach((li) => {
        const card = li.querySelector('.task-live-card');
        if (!card || !li.dataset.id) return;
        const scrolls = [];
        card.querySelectorAll('.lf-history, .lf-full-msg, .lf-qstack').forEach((part) => {
          scrolls.push({
            part,
            top: part.scrollTop,
            // Pinned to the live tail → keep following it after the rebuild.
            atBottom: part.scrollHeight - part.scrollTop - part.clientHeight <= 4,
          });
        });
        preservedLiveCards.set(li.dataset.id, { card, scrolls });
      });
    }
    clearTaskListElement();
    autoSortTopLevel(project, tasksToRender.filter((task) => !task.batch_parent_id)).forEach((task) => {
      els.taskList.appendChild(task.is_batch ? buildBatchItem(project, task) : buildTaskItem(project, task));
    });
    for (const [taskId, preserved] of preservedLiveCards) {
      const row = els.taskList.querySelector(`.task-item[data-id="${window.CSS && CSS.escape ? CSS.escape(taskId) : taskId}"]`);
      const fresh = row?.querySelector('.task-live-card');
      if (fresh) fresh.replaceWith(preserved.card);
      if (preserved.card.isConnected) {
        preserved.scrolls.forEach(({ part, top, atBottom }) => {
          part.scrollTop = atBottom ? part.scrollHeight : top;
        });
      }
    }

    if (state.taskSortable) state.taskSortable.destroy();
    state.taskSortable = null;
    // T13/R13: the nested lists get their own instances, and they are destroyed on every full
    // re-render exactly like the top-level one — otherwise renderPane() leaks one Sortable per
    // batch per render, and the stale ones keep firing onEnd against a torn-down DOM.
    state.batchSortables.forEach((sortable) => sortable.destroy());
    state.batchSortables = [];
    // Tearing the instances down means no onEnd will ever arrive for a drag that was in flight, so
    // the marker is cleared here too rather than left stuck on the list.
    els.taskList.classList.remove(TASK_DRAG_ACTIVE_CLASS);
    if (window.Sortable) {
      /**
       * One handler for the top-level list and every nested one, because a drag is only classifiable
       * once you can see BOTH ends of it:
       *
       *  - top level → top level: a pure reorder, the pre-existing permutation call, untouched.
       *  - anything → a batch's children: a membership ADD (or, from the same batch, a reposition).
       *  - a batch's children → top level: a membership REMOVE, which dissolves the batch if it
       *    would leave one child.
       *  - batch A → batch B: sent to B, and B's endpoint REFUSES it (a task in another batch is
       *    never silently moved). The toast reports it and refresh() puts the row back.
       *
       * A membership drag deliberately does NOT also reorder: `getFullTaskOrderAfterVisibleReorder`
       * expands each batch from the pre-refresh data, so a row that just changed parents would be
       * counted twice (or not at all) and the permutation would be rejected. The row therefore
       * returns to its stored board position after a drag OUT — see the report's leftovers.
       */
      const batchIdOf = (list) => (list.classList.contains('batch-children')
        ? list.closest('.batch-item')?.dataset.id || null
        : null);
      /* R-K2: a drag-in-progress marker on the list.
       *
       * Rows are `position: relative` with no z-index, so they paint in DOM ORDER — a batch card
       * (opaque background, and later in the list) paints over any earlier row it overlaps. During
       * a drag the 150ms reflow animation slides rows through each other, so a row dragged past a
       * batch disappeared UNDER the batch card. The nested `ul.batch-children` also clips with
       * `overflow: hidden`, which cut a row off as it travelled into a batch. Both are fixed in CSS
       * (see "SortableJS helpers" in style.css); this class is what scopes the overflow half of it
       * to the drag, so the batch card keeps its clean clipped corners the rest of the time.
       */
      const onStart = () => els.taskList.classList.add(TASK_DRAG_ACTIVE_CLASS);
      const onEnd = async (event) => {
        // Synchronously, before any await: onEnd fires for a cancelled drag too, and the marker
        // must not survive into the refresh.
        els.taskList.classList.remove(TASK_DRAG_ACTIVE_CLASS);
        els.projectList.querySelectorAll('.task-drop-target').forEach(row => row.classList.remove('task-drop-target'));
        const fromBatchId = batchIdOf(event.from);
        const toBatchId = batchIdOf(event.to);
        const movedId = event.item?.dataset?.id;
        const pointer = event.originalEvent?.changedTouches?.[0] || event.originalEvent;
        const fallbackDrop = ['mouseup', 'pointerup', 'touchend'].includes(event.originalEvent?.type);
        const pointTarget = fallbackDrop && Number.isFinite(pointer?.clientX) && Number.isFinite(pointer?.clientY)
          ? document.elementFromPoint(pointer.clientX, pointer.clientY)
          : null;
        const destinationProjectId = state.taskDropProjectId || pointTarget?.closest('.project-item')?.dataset.id;
        state.taskDropProjectId = null;
        if (movedId && destinationProjectId && destinationProjectId !== project.id) {
          await moveTaskToProject(project.id, movedId, destinationProjectId);
          return;
        }
        try {
          if (!fromBatchId && !toBatchId) {
            const visibleIds = [...els.taskList.children].filter((el) => el.classList.contains('task-item')).map((el) => el.dataset.id);
            const ids = getFullTaskOrderAfterVisibleReorder(project, visibleIds);
            await api('POST', `/api/projects/${project.id}/tasks/reorder`, { ids });
          } else if (toBatchId) {
            // DOM positions omit hidden backlog members; the API indexes the full member list.
            const batch = project.tasks.find((task) => task.id === toBatchId);
            const memberIds = (batch.batch_child_ids || []).filter((id) => id !== movedId);
            const nextId = event.item.nextElementSibling?.dataset.id;
            await api('POST', `/api/projects/${project.id}/batches/${toBatchId}/members`, {
              task_ids: [movedId],
              index: nextId ? memberIds.indexOf(nextId) : memberIds.length,
            });
          } else {
            const result = await api('DELETE', `/api/projects/${project.id}/batches/${fromBatchId}/members/${movedId}`);
            if (result && result.dissolved) {
              toast('Only one task left — the batch dissolved.');
              if (state.batchDraft && state.batchDraft.subjectTaskId === fromBatchId) state.batchDraft = null;
            }
          }
          await refresh();
        } catch (err) {
          toast(err.message, true);
          await refresh();
        }
      };
      state.taskSortable = new Sortable(els.taskList, {
        animation: 150,
        handle: '.task-drag',
        // R-K2: when Sortable renders the drag itself (touch, or any browser without native HTML5
        // drag) it appends the moving clone INSIDE the list it was dragged from — which for a batch
        // child is `ul.batch-children`, and for every drag is the scrolling `.task-list`. Both clip.
        // On <body> the clone is clipped by nothing, which is what its z-index rule assumes.
        fallbackOnBody: true,
        // D-R12: the ⋮⋮ grip only. The whole row is the selection hit area (T8), so a row-drag
        // would fight it; the grip is the one part of the row that owns no click of its own.
        group: { name: BATCH_DRAG_GROUP, pull: true, put: true },
        onStart,
        onEnd,
      });
      els.taskList.querySelectorAll('ul.batch-children').forEach((list) => {
        state.batchSortables.push(new Sortable(list, {
          animation: 150,
          handle: '.task-drag',
          fallbackOnBody: true, // see the board list above
          group: {
            name: BATCH_DRAG_GROUP,
            pull: true,
            // A batch inside a batch is not a shape the model has; refuse the drop rather than
            // letting the server answer for a gesture the UI should never have offered.
            put: (_to, _from, dragged) => !dragged.classList.contains('batch-item'),
          },
          // A drag that STARTS inside a batch fires onStart on this instance, not the board's, so
          // both need the marker or the clip would still cut a child leaving its batch.
          onStart,
          onEnd,
        }));
      });
    }
    renderBatchEditBanner(project);
    afterLayout(() => {
      layoutTaskPills();
      renderBlockerLines();
    });
    // The list now reflects the current data — record its signature so the 2s poll can skip
    // rebuilds until something render-relevant actually changes (see refresh()).
    state.taskListRenderSig = taskListRenderSignature();
  }

  // Run `fn` once the DOM just written can be measured — every geometry pass (pill alignment, the
  // stuck arrow) goes through here.
  //
  // requestAnimationFrame is the right place for that work while the page is being painted, but it
  // NEVER FIRES while the document is hidden — a background tab, and on macOS a window another
  // window is sitting on top of. A board rendered there would keep the layout it was built with:
  // every pill parked at its text block's right edge, unmeasured, until the tab was looked at
  // again. That is not a state the product may render, so when the frame will not come the work is
  // done on a timeout instead. It measures with getBoundingClientRect either way, which forces the
  // layout it needs; the frame is a scheduling choice, never a correctness one.
  function afterLayout(fn) {
    if (typeof requestAnimationFrame === 'function' && !document.hidden) return requestAnimationFrame(fn);
    return setTimeout(fn, 0);
  }

  // Every pill pass, in order: each row picks beside, stacked or under (stackPillsBesideBunchedText),
  // pills under their line are placed, then every cluster is aligned to its line and the title.
  function layoutTaskPills() {
    stackPillsBesideBunchedText();
    placeWrappedPillsUnderLine();
    alignTaskPillsToCurrentLine();
    alignPillsUnderTitle();
  }

  // Pills under their line (chosen by stackPillsBesideBunchedText, or a live row whose pills still
  // wrapped) go under the line they belong to (the highlighted current line, else the first line),
  // lined up with the text, and the lines after that one move down below them (`.pills-below` in
  // style.css; alignTaskPillsToCurrentLine sets their offset). Batched: reset, read, then write.
  function placeWrappedPillsUnderLine() {
    if (!els.taskList) return;
    const rows = [];
    els.taskList.querySelectorAll('.task-item-main').forEach((main) => {
      main.style.removeProperty('--pills-below-room');
      main.style.removeProperty('--pills-beside-room');
      main.style.removeProperty('--pills-beside-height');
      main.querySelectorAll('.pills-below-anchor').forEach((line) => line.classList.remove('pills-below-anchor'));
      const wrap = main.querySelector(':scope > .task-text-rich:not(.task-text-empty)');
      const pills = main.querySelector(':scope > .task-item-pills');
      if (!wrap || !pills || !pills.children.length) { main.classList.remove('pills-below'); return; }
      pills.style.marginTop = '';
      pills.style.transform = '';
      rows.push({ main, wrap, pills });
    });
    const under = rows.filter((r) => r.main.classList.contains('pills-below')
      || r.pills.getBoundingClientRect().left < r.wrap.getBoundingClientRect().left);
    under.forEach((r) => {
      r.main.classList.add('pills-below');
      const line = r.wrap.querySelector('.task-line-current') || r.wrap.querySelector('.task-line');
      if (line) line.classList.add('pills-below-anchor');
    });
    const heights = under.map((r) => r.pills.getBoundingClientRect().height);
    // Pills beside the text sit beside its current line only, so the other lines may run on under
    // them: the run from the text's right edge to the pills' right edge (`--pills-beside-room`). The
    // current line is kept at least as tall as the pills (`--pills-beside-height`), so a stacked
    // cluster's last row never reaches the line below it.
    const besideRows = rows.filter((r) => !under.includes(r));
    const reach = besideRows.map((r) => {
      const pillsRect = r.pills.getBoundingClientRect();
      return { room: pillsRect.right - r.wrap.getBoundingClientRect().right, height: pillsRect.height };
    });
    under.forEach((r, i) => r.main.style.setProperty('--pills-below-room', `${Math.round(heights[i] + 6)}px`));
    besideRows.forEach((r, i) => {
      if (reach[i].room <= 0) return;
      r.main.style.setProperty('--pills-beside-room', `${Math.floor(reach[i].room)}px`);
      r.main.style.setProperty('--pills-beside-height', `${Math.ceil(reach[i].height)}px`);
    });
  }

  // Park each task's pill cluster beside the "current" line (firstActiveLineIndex) — BOTH axes.
  //
  // Vertical: level with the current line's FIRST visual line, so checking off the top item carries
  // the pills down with the highlight, and a wrapped line's pills sit beside its top, never after
  // its last word.
  //
  // Horizontal: the cluster follows the WHOLE text block, whose width is its widest line, so a long
  // line above or below would shove it away from a short current line. It is pulled back with a
  // transform to the right edge of the current line's own text. A transform and not a negative
  // margin: a margin hands the freed space back to the text cell, which re-wraps the text under the
  // measurement that just ran. The text never runs into the pills' reserved column (style.css), so
  // a wrapped line's widest visual line ends at the block edge and needs no pull.
  //
  // Measured because lines wrap, so it runs after layout; two passes (read all rects, then write
  // all styles) keep one item's write from reflowing the next mid-read.
  function alignTaskPillsToCurrentLine() {
    if (!els.taskList) return;
    const writes = [];
    els.taskList.querySelectorAll('.task-item').forEach((li) => {
      // A batch parent's own pills and note text are DIRECT row children; an unscoped descendant
      // lookup would instead find its FIRST CHILD's text wrap and push the parent's pills down by
      // that child's offset. `:scope >` keeps the parent and its children aligning independently.
      const isBatch = li.classList.contains('batch-item');
      const pills = isBatch
        ? li.querySelector(':scope > .task-item-main > .task-item-pills')
        : li.querySelector('.task-item-pills');
      if (!pills) return;
      const wrap = isBatch
        ? li.querySelector(':scope > .task-item-main > .task-text-rich')
        : li.querySelector('.task-text-rich');
      const current = wrap ? wrap.querySelector('.task-line-current') : null;
      // Pills under their line (placeWrappedPillsUnderLine) sit in the gap that line opens below itself.
      const under = wrap && pills.parentElement?.classList.contains('pills-below')
        ? wrap.querySelector('.pills-below-anchor') || wrap : null;
      if (under) {
        const below = under.getBoundingClientRect().bottom - wrap.getBoundingClientRect().top;
        writes.push([pills, `${Math.round(below + 4)}px`, '']);
        return;
      }
      if (!current) {
        writes.push([pills, '', '']);
        return;
      }
      const wrapRect = wrap.getBoundingClientRect();
      const offset = current.getBoundingClientRect().top - wrapRect.top;
      // An empty text cell keeps its documented reach-to-the-pill click target, so it is never pulled.
      // Nor is a stacked cluster (stackPillsBesideBunchedText): its lower rows sit beside the lines
      // under the current one, so it stays at the block edge.
      const unpulled = wrap.classList.contains('task-text-empty') || pills.classList?.contains('pills-stacked');
      const textRects = unpulled ? [] : currentLineTextRects(current);
      // Clamped at 0: `.task-line-current` has a -6px side margin, so the text can sit a hair past
      // the block edge.
      // A wrapped current line's tint fills the block (fit-content of a wrapping line is the whole
      // width), even when its widest visual line stops short, so the pills stay at the block edge.
      const pull = textRects.length === 1 ? Math.max(0, wrapRect.right - textRects[0].right) : 0;
      writes.push([
        pills,
        offset > 1 ? `${Math.round(offset)}px` : '',
        pull > 1 ? `translateX(${-Math.round(pull)}px)` : '',
      ]);
    });
    writes.forEach(([pills, marginTop, transform]) => {
      pills.style.marginTop = marginTop;
      pills.style.transform = transform;
    });
  }

  // A narrow window squeezes a row's text into a thin column beside its pills. Three layouts are
  // weighed for each row, and the shortest wins (ties go to the earlier one):
  //   1. the pills in one row beside the current line, the line wrapping as it must;
  //   2. the cluster narrowed into 2, 3, ... rows (`.pills-stacked`), but only while the current
  //      line still has at least as many lines as the pills take, so no pill row sits beside a
  //      different line of the task;
  //   3. the pills under the current line (`.pills-below`, placed by placeWrappedPillsUnderLine),
  //      the line getting the whole width. A row whose pills wrapped (live mode) has no layout 1.
  // So "Send to charles" squeezed into 3 lines beside one pill row moves the pills under it, and
  // a 2-line line keeps its single pill row rather than a second row hanging beside the next line.
  // Rows are independent, so each trial writes every row, then reads them all, then keeps or
  // reverts: one reflow per trial, not per row.
  function stackPillsBesideBunchedText() {
    if (!els.taskList) return;
    const rows = [];
    els.taskList.querySelectorAll('.task-item-main').forEach((main) => {
      main.classList.remove('pills-below');
      main.style.removeProperty('--pills-beside-room');
      main.style.removeProperty('--pills-beside-height');
      const wrap = main.querySelector(':scope > .task-text-rich:not(.task-text-empty)');
      const pills = main.querySelector(':scope > .task-item-pills');
      if (!wrap || !pills || !pills.children.length) return;
      pills.classList.remove('pills-stacked');
      pills.style.width = '';
      rows.push({ main, wrap, pills });
    });
    // The line the pills belong to: the highlighted current line, else the first line.
    const firstLine = (r) => r.wrap.querySelector('.task-line-current') || r.wrap.querySelector('.task-line') || r.wrap;
    const firstLineLines = (r) => Math.round(firstLine(r).getBoundingClientRect().height / r.lineHeight);
    // Pills beside the text start right of it; wrapped ones start back at the row's left edge.
    const beside = (r) => r.pills.getBoundingClientRect().left >= r.wrap.getBoundingClientRect().left;
    const pillsHeight = (r) => r.pills.getBoundingClientRect().height;
    rows.forEach((r) => {
      const widths = Array.from(r.pills.children).map((el) => el.getBoundingClientRect().width).filter((w) => w > 0);
      r.steps = pillStackWidths(widths, parseFloat(getComputedStyle(r.pills).columnGap) || 0);
      r.lineHeight = parseFloat(getComputedStyle(r.wrap.querySelector('.task-line') || r.wrap).lineHeight) || 20;
      r.best = beside(r) ? { step: null, height: Math.max(firstLineLines(r) * r.lineHeight, pillsHeight(r)) } : null;
      r.next = 0;
    });
    // Ever narrower columns. Once the pills take as many rows as the line has lines, every narrower
    // step only adds rows: stop there.
    for (;;) {
      const trying = rows.filter((r) => r.next < r.steps.length);
      if (!trying.length) break;
      trying.forEach((r) => {
        r.pills.classList.add('pills-stacked');
        r.pills.style.width = `${r.steps[r.next].width}px`;
      });
      const reads = trying.map((r) => ({ lines: firstLineLines(r), beside: beside(r), height: pillsHeight(r) }));
      trying.forEach((r, i) => {
        const step = r.steps[r.next], read = reads[i];
        const height = Math.max(read.lines * r.lineHeight, read.height);
        if (read.beside && read.lines >= step.rows && (!r.best || height < r.best.height)) r.best = { step, height };
        r.next = read.beside && read.lines <= step.rows ? r.steps.length : r.next + 1;
      });
    }
    rows.forEach((r) => {
      r.pills.classList.remove('pills-stacked');
      r.pills.style.width = '';
      r.main.classList.add('pills-below');
    });
    const under = rows.map((r) => firstLineLines(r) * r.lineHeight + pillsHeight(r) + 6);
    rows.forEach((r, i) => {
      if (!r.best || under[i] < r.best.height) return;
      r.main.classList.remove('pills-below');
      r.pills.classList.toggle('pills-stacked', !!r.best.step);
      r.pills.style.width = r.best.step ? `${r.best.step.width}px` : '';
    });
  }

  // The narrowing steps for a pill cluster: for 2, 3, ... rows, the narrowest width at which the
  // pills, wrapping in order, take that many rows. Pills keep their order, so every candidate width
  // is one run of consecutive pills (with the gaps between them).
  function pillStackWidths(widths, gap) {
    const rowsAt = (w) => {
      let rows = 1;
      let used = -gap;
      widths.forEach((pw) => {
        if (used + gap + pw > w + 0.5 && used > 0) { rows += 1; used = pw; } else used += gap + pw;
      });
      return rows;
    };
    const candidates = [];
    for (let i = 0; i < widths.length; i += 1) {
      let run = -gap;
      for (let j = i; j < widths.length; j += 1) {
        run += gap + widths[j];
        candidates.push(Math.ceil(run) + 1);
      }
    }
    const best = new Map();
    // No narrower than the widest pill: a pill never overflows its column.
    const widest = Math.ceil(Math.max(0, ...widths)) + 1;
    candidates.filter((w) => w >= widest).forEach((w) => {
      const rows = rowsAt(w);
      if (rows > 1 && (!best.has(rows) || w < best.get(rows))) best.set(rows, w);
    });
    return [...best.entries()].sort((a, b) => a[0] - b[0]).map(([rows, width]) => ({ rows, width }));
  }

  // Client rects of a current line's rendered text — one per visual line. Zero-width rects (a blank
  // line's zero-width space, an empty inline) are dropped: they carry no text to sit beside.
  function currentLineTextRects(lineEl) {
    if (!document.createRange) return [];
    const range = document.createRange();
    range.selectNodeContents(lineEl);
    return Array.from(range.getClientRects()).filter((r) => r.width > 0);
  }

  // Rows with an empty text box park their pills under the header's title (markPillsUnderTitle).
  // The empty box sits between the checkbox gutter and the pills, so its width IS the pill's
  // offset: measure how far the title starts past the gutter and hand the box exactly that. Both
  // edges are independent of the box and the pills, so the write cannot move what was just read.
  // Until this runs, style.css falls back to the row's column gap — where the header's own grid
  // already puts the title. Runs with the other geometry passes: after a render and on resize.
  function alignPillsUnderTitle() {
    if (!els.taskList) return;
    const writes = [];
    els.taskList.querySelectorAll('.task-item-main.pills-under-title').forEach((main) => {
      const title = main.parentElement?.querySelector(':scope > .task-agent-hdr .hdr-title');
      const gutter = main.querySelector(':scope > .task-gutter');
      if (!title || !gutter) return;
      const inset = title.getBoundingClientRect().left - gutter.getBoundingClientRect().right;
      writes.push([main, `${Math.max(0, Math.round(inset * 100) / 100)}px`]);
    });
    writes.forEach(([main, inset]) => main.style.setProperty('--pill-title-inset', inset));
  }

  // The full permutation POST /tasks/reorder wants, built from the TOP-LEVEL row order the board
  // is showing. Both reorder gestures — the grip drag and ⌘↑/⌘↓ — go through the one helper, so
  // they cannot disagree about where a batch's children travel. It is length-safe by construction
  // (see `fullTaskOrderFromTopLevel`): the old ad-hoc expander here could emit an id twice, which
  // is what made ⌘↑/⌘↓ near a batch fail with "ids length does not match task count".
  function getFullTaskOrderAfterVisibleReorder(project, topLevelIds) {
    return window.TaskInteractions.fullTaskOrderFromTopLevel(project, topLevelIds);
  }

  function fitTaskTextInputHeight(textarea) {
    if (!textarea?.isConnected) return;
    const minPx = parseFloat(getComputedStyle(textarea).minHeight) || 44;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.max(minPx, textarea.scrollHeight)}px`;
  }

  // Tab inside a task text box indents instead of moving focus: 4 spaces at the caret (a selection
  // is replaced, like typing), so `[ ]` checkboxes can be written at any depth and the rendered box
  // sits at that indent. Shift+Tab keeps its normal focus behavior.
  function insertTabSpaces(textarea) {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;
    textarea.value = `${textarea.value.slice(0, start)}    ${textarea.value.slice(end)}`;
    const caret = start + 4;
    textarea.setSelectionRange(caret, caret);
  }

  // ---------------------------------------------------------------------------
  // Custom-UI helpers: rich task text, editable title section, stuck/blocker links
  // ---------------------------------------------------------------------------

  function getSelectedProject() {
    return state.data && state.data.projects
      ? state.data.projects.find((p) => p.id === state.selectedProjectId)
      : null;
  }

  function beginTaskEdit(task) {
    const { display, bodies } = stripNoteBodies(task.text);
    state.editingTaskId = task.id;
    state.editingTaskDraft = display;
    state.editingTaskNoteBodies = bodies;
    state.editingTaskBaseText = task.text;
    state.editingTaskBaseDisplay = display;
    state.editingTaskOpenedChatTitle = String(task.chat_title || '');
    render();
  }

  function copyText(text) {
    const val = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(val);
        return;
      }
    } catch {
      /* fall through */
    }
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      /* ignore */
    }
    ta.remove();
  }

  // Inline LaTeX via KaTeX (loaded from CDN in index.html). Falls back to raw $..$.
  function renderLatexInto(parent, latex) {
    const span = document.createElement('span');
    span.className = 'tl-latex';
    if (window.katex && typeof window.katex.renderToString === 'function') {
      try {
        span.innerHTML = window.katex.renderToString(latex, { throwOnError: false, displayMode: false });
      } catch {
        span.textContent = `$${latex}$`;
      }
    } else {
      span.textContent = `$${latex}$`;
    }
    parent.appendChild(span);
  }

  // Inline markup within one line. Order: #NOTE token, $latex$, **bold**, *italic*, _italic_.
  // (#PROMPT is the legacy spelling of #NOTE and still renders, so old tasks keep working.)
  const INLINE_RE =
    /#(?:NOTE|PROMPT)(?:\{\{([\s\S]*?)\}\})?|\$([^$\n]+)\$|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|_([^_\n]+)_/g;

  function renderInlineInto(parent, text, ctx) {
    INLINE_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = INLINE_RE.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      const raw = m[0];
      if (raw.startsWith('#NOTE') || raw.startsWith('#PROMPT')) {
        const idx = ctx.nextPromptIndex();
        const kind = raw.startsWith('#PROMPT') ? 'PROMPT' : 'NOTE';
        const content = (m[1] || '').replace(/\\n/g, '\n');
        parent.appendChild(buildPromptButton(ctx.project, ctx.task, idx, content, kind));
      } else if (m[2] !== undefined) {
        renderLatexInto(parent, m[2]);
      } else if (m[3] !== undefined) {
        const b = document.createElement('strong');
        b.textContent = m[3];
        parent.appendChild(b);
      } else if (m[4] !== undefined || m[5] !== undefined) {
        const i = document.createElement('em');
        i.textContent = m[4] !== undefined ? m[4] : m[5];
        parent.appendChild(i);
      }
      last = m.index + raw.length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderLineInto(lineEl, line, ctx, lineIdx) {
    const cb = /^(\s*)\[( |x|X)\]\s?([\s\S]*)$/.exec(line);
    if (cb) {
      lineEl.classList.add('tl-line-check');
      // Leading whitespace before the [ ] is real indentation (Tab writes 4 spaces): render it, so
      // the box sits at the depth it was typed at instead of snapping back to the left edge.
      if (cb[1]) {
        const indent = document.createElement('span');
        indent.className = 'tl-check-indent';
        indent.textContent = cb[1];
        lineEl.appendChild(indent);
      }
      const checked = cb[2].toLowerCase() === 'x';
      const box = document.createElement('button');
      box.type = 'button';
      box.className = 'tl-interactive tl-check' + (checked ? ' checked' : '');
      box.title = 'Click: cross out · Double-click: remove line · Ctrl+Shift+double-click: remove all crossed-out lines';
      // Ctrl+Shift (Cmd+Shift on a Mac, where Ctrl+click is a right-click) clears every checked
      // line at once; its two clicks must not toggle the box first.
      const sweep = (e) => (e.ctrlKey || e.metaKey) && e.shiftKey;
      box.addEventListener('click', (e) => {
        e.stopPropagation();
        if (sweep(e)) return;
        toggleCheckboxLine(ctx.project, ctx.task, lineIdx);
      });
      box.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        if (sweep(e)) removeCheckedTaskLines(ctx.project, ctx.task);
        else removeTaskLine(ctx.project, ctx.task, lineIdx);
      });
      lineEl.appendChild(box);
      const textSpan = document.createElement('span');
      textSpan.className = 'tl-checktext' + (checked ? ' checked' : '');
      renderInlineInto(textSpan, cb[3], ctx);
      lineEl.appendChild(textSpan);
    } else if (line.length === 0) {
      lineEl.appendChild(document.createTextNode('​'));
    } else {
      renderInlineInto(lineEl, line, ctx);
    }
  }

  // --- Context-note markdown ---
  // A small, dependency-free markdown renderer JUST for a task's context note (the "where I left
  // off" page). It deliberately does NOT reuse the task-text renderer above, because that one turns
  // #NOTE into an editing button bound to task.text — wrong for a standalone note. All user text is
  // placed via textContent (never innerHTML), and link hrefs are sanitized, so this is XSS-safe.

  // Inline: `code`, $latex$, **bold**, *italic* / _italic_, and [text](url).
  const CONTEXT_INLINE_RE =
    /`([^`\n]+)`|\$([^$\n]+)\$|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]\n]+)\]\(([^)\s]+)\)/g;

  // Only allow safe link schemes (or a relative / in-page target). Anything else renders as plain
  // text so a note can't smuggle in a javascript: link.
  function contextSafeUrl(url) {
    const u = String(url || '').trim();
    if (/^(https?:|mailto:)/i.test(u)) return u;
    if (/^[/#]/.test(u)) return u;
    return null;
  }

  function renderContextInline(parent, text) {
    CONTEXT_INLINE_RE.lastIndex = 0;
    let last = 0;
    let m;
    while ((m = CONTEXT_INLINE_RE.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined) {
        const code = document.createElement('code');
        code.className = 'context-note-code';
        code.textContent = m[1];
        parent.appendChild(code);
      } else if (m[2] !== undefined) {
        renderLatexInto(parent, m[2]);
      } else if (m[3] !== undefined) {
        const b = document.createElement('strong');
        b.textContent = m[3];
        parent.appendChild(b);
      } else if (m[4] !== undefined || m[5] !== undefined) {
        const it = document.createElement('em');
        it.textContent = m[4] !== undefined ? m[4] : m[5];
        parent.appendChild(it);
      } else if (m[6] !== undefined && m[7] !== undefined) {
        const href = contextSafeUrl(m[7]);
        if (href) {
          const a = document.createElement('a');
          a.href = href;
          a.textContent = m[6];
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.className = 'context-note-link';
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(m[0]));
        }
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  // Block level: # / ## / ### headings, - / * / + bullets, 1. numbered lists, > quotes, ``` fenced
  // code, --- rules, and blank-line-separated paragraphs. Renders `text` into (a cleared) `container`.
  function renderContextNote(container, text) {
    container.innerHTML = '';
    const src = String(text == null ? '' : text);
    if (!src.trim()) {
      const empty = document.createElement('div');
      empty.className = 'context-note-empty';
      empty.textContent = 'No context yet. Click Edit to write a note for switching back to this task.';
      container.appendChild(empty);
      return;
    }
    const lines = src.split('\n');
    let list = null; // the <ul>/<ol> currently being filled (consecutive list lines share one)
    const flushList = () => {
      if (list) {
        container.appendChild(list);
        list = null;
      }
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Fenced code block: gather every line until the closing fence (or end of text).
      const fence = /^\s*```(.*)$/.exec(line);
      if (fence) {
        flushList();
        const pre = document.createElement('pre');
        pre.className = 'context-note-pre';
        const code = document.createElement('code');
        const body = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        code.textContent = body.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        i += 1; // skip the closing fence
        continue;
      }
      const heading = /^(#{1,3})\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      const quote = /^\s*>\s?(.*)$/.exec(line);
      const isRule = /^\s*(---+|\*\*\*+|___+)\s*$/.test(line);
      if (heading) {
        flushList();
        const level = heading[1].length; // 1..3
        const el = document.createElement(level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5');
        el.className = 'context-note-h context-note-h' + level;
        renderContextInline(el, heading[2]);
        container.appendChild(el);
      } else if (isRule) {
        flushList();
        const hr = document.createElement('hr');
        hr.className = 'context-note-hr';
        container.appendChild(hr);
      } else if (bullet) {
        if (!list || list.tagName !== 'UL') {
          flushList();
          list = document.createElement('ul');
          list.className = 'context-note-ul';
        }
        const li = document.createElement('li');
        renderContextInline(li, bullet[1]);
        list.appendChild(li);
      } else if (numbered) {
        if (!list || list.tagName !== 'OL') {
          flushList();
          list = document.createElement('ol');
          list.className = 'context-note-ol';
        }
        const li = document.createElement('li');
        renderContextInline(li, numbered[1]);
        list.appendChild(li);
      } else if (quote) {
        flushList();
        const bq = document.createElement('blockquote');
        bq.className = 'context-note-quote';
        renderContextInline(bq, quote[1]);
        container.appendChild(bq);
      } else if (line.trim() === '') {
        flushList(); // blank line ends any run of list items; spacing comes from CSS
      } else {
        flushList();
        const p = document.createElement('div');
        p.className = 'context-note-p';
        renderContextInline(p, line);
        container.appendChild(p);
      }
      i += 1;
    }
    flushList();
  }

  // The "current" checklist line: the first line that isn't a completed ([x]) checkbox. Ticking the
  // top item off advances this to the next line, so the highlight tint + the pills follow the work
  // down the list. Never advances past the last line (there'd be no next line to move to).
  function firstActiveLineIndex(lines) {
    let i = 0;
    while (i < lines.length - 1 && /^\s*\[[xX]\]/.test(lines[i])) i += 1;
    return i;
  }

  // The first line's tint tracks the lifecycle: working → done → needs-input → manual-wait (none
  // when idle). Mirrors the pill's predicates exactly — a checked task keeps its watch state, so
  // the tint (like the pill) never changes from ticking the checkbox.
  function cloudCoworkUnobserved(task) {
    const wt = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
    if (wt?.source_kind === 'claude-hub-native-disk-tree')
      return true;
    return ((wt?.kind === 'ide_agent' && wt.provider === 'claude_cowork' && wt.execution_mode === 'cloud')
      || (wt?.kind === 'ide_agent' && wt.provider === 'codex'
        && wt.surface === 'codex-desktop-cloud' && wt.execution_mode === 'cloud')
      || (wt?.kind === 'ide_agent' && wt.provider === 'grok' && wt.source === 'ssh')
      || (wt?.kind === 'ide_agent' && wt.provider === 'chatgpt_desktop' && wt.execution_mode === 'cloud'
        && ['chatgpt-chat', 'chatgpt-work-cloud'].includes(wt.surface))
      || (wt?.kind === 'browser_chat' && wt.provider === 'claude' && ['design'].includes(wt.surface))
      || (wt?.kind === 'browser_chat' && wt.provider === 'chatgpt' && wt === task.watch_tracking))
      && ['unknown', 'unavailable', 'error'].includes(wt.native_source_state);
  }

  function taskAgentStateClass(task) {
    // Deep overrides every agent tint (the done pill itself stays).
    if (task.deep === true) return 'fl-deep';
    if (cloudCoworkUnobserved(task)) return '';
    if (task.is_batch === true) {
      // A batch's note tints to ITS pill — the override/passive/aggregate precedence
      // buildBatchStatusPill paints — since a batch parent has no watch fields of its own.
      const aggregate = task.batch_state || {};
      const override = aggregate.override_status || null;
      if (override === 'done') return 'fl-done';
      if (override === 'waiting') return 'fl-waiting';
      const passive = aggregate.all_passive === undefined
        ? !(aggregate.counted_total > 0)
        : aggregate.all_passive === true;
      if (passive) return '';
      if (aggregate.status === 'needs_input') return 'fl-needsinput';
      if (aggregate.status === 'done') return 'fl-done';
      if (aggregate.status === 'working') return 'fl-working';
      return '';
    }
    const isChecked = task.status === 'done';
    const isFinished = (task.status === 'todo' || isChecked) && !!task.watch_finished;
    if (isFinished && task.watch_finished.needs_input) return 'fl-needsinput';
    if (isFinished) return 'fl-done';
    const hasWatcher = taskHasWatcher(task);
    if (task.status === 'waiting' || (isChecked && (hasWatcher || task.waiting_since))) {
      return hasWatcher ? 'fl-working' : 'fl-waiting';
    }
    return window.TaskInteractions.taskOnHold(task) ? 'fl-waiting' : '';
  }

  // Display-mode render of the whole task text. First line = "working on now".
  function makeTaskDisplay(project, task) {
    const wrap = document.createElement('div');
    wrap.className = 'task-text task-text-rich';
    let promptCounter = 0;
    const ctx = { project, task, nextPromptIndex: () => promptCounter++ };
    // "hide progress" collapses the waiting/working pills; also drop the first-line tint that mirrors them.
    const progressHidden = state.taskProgressHiddenIds.has(task.id);
    // T7: a task with nothing in its text editor gets no status tint — there is no work text to
    // tint, and a bare coloured strip reads as a bug. The pills are built separately in
    // buildTaskItem, so such a task still shows its full pill row.
    const hasText = String(task.text || '').trim().length > 0;
    // An empty box has no text to size it, so it reaches across to the status pill instead (CSS)
    // — the whole run from the checkbox to the pill is the click target and shows the text cursor.
    if (!hasText) wrap.classList.add('task-text-empty');
    const stateClass = progressHidden || !hasText ? '' : taskAgentStateClass(task);
    const lines = String(task.text || '').split('\n');
    // Highlight (and anchor the pills to) the first not-yet-done line rather than always line 0.
    const currentIdx = firstActiveLineIndex(lines);
    lines.forEach((line, idx) => {
      const lineEl = document.createElement('div');
      lineEl.className = 'task-line';
      if (idx === currentIdx) {
        lineEl.classList.add('task-line-current');
        if (stateClass) lineEl.classList.add(stateClass);
      }
      renderLineInto(lineEl, line, ctx, idx);
      wrap.appendChild(lineEl);
    });
    wrap.addEventListener('click', (e) => {
      if (e.target.closest('.tl-interactive')) return;
      // The row is user-select:none (T7), so a lingering document selection is never a drag over
      // this text and must not swallow the click. Only a selection that actually lands inside this
      // element — possible from an open editor elsewhere — still suppresses the editor open.
      const selection = window.getSelection && window.getSelection();
      if (
        selection && !selection.isCollapsed && selection.rangeCount &&
        wrap.contains(selection.getRangeAt(0).commonAncestorContainer)
      ) return;
      beginTaskEdit(task);
    });
    return wrap;
  }

  function toggleCheckboxLine(project, task, lineIdx) {
    const lines = String(task.text || '').split('\n');
    if (lineIdx < 0 || lineIdx >= lines.length) return;
    lines[lineIdx] = lines[lineIdx].replace(
      /^(\s*)\[( |x|X)\]/,
      (full, sp, mark) => `${sp}[${mark.toLowerCase() === 'x' ? ' ' : 'x'}]`
    );
    patchTask(project, task, { text: lines.join('\n') });
  }

  function removeTaskLine(project, task, lineIdx) {
    const lines = String(task.text || '').split('\n');
    if (lineIdx < 0 || lineIdx >= lines.length) return;
    // Leading whitespace before the [ ] is real indentation (Tab writes 4 spaces) — kept, so the
    // surviving box sits at the depth it was typed at.
    const indent = /^(\s*)/.exec(lines[lineIdx])[1];
    lines.splice(lineIdx, 1);
    const next = lines.join('\n');
    // Double-clicking the only line's checkbox used to be REFUSED ("A task needs at least one
    // line"), which read as the board rejecting an ordinary gesture. Now the line's text goes and
    // its checkbox marker stays: the task survives as one empty checkbox line, ready to type into.
    // Multi-line removal is untouched — the splice result is patched exactly as before whenever
    // any text is left.
    patchTask(project, task, { text: next.trim() ? next : `${indent}[ ]` });
  }

  function removeCheckedTaskLines(project, task) {
    const lines = String(task.text || '').split('\n');
    const kept = lines.filter((line) => !/^\s*\[(x|X)\]/.test(line));
    if (kept.length === lines.length) return;
    const next = kept.join('\n');
    // Same floor as removeTaskLine: a task left with no text keeps one empty checkbox line.
    patchTask(project, task, { text: next.trim() ? next : '[ ]' });
  }

  // While editing a task's text box we show note/prompt tokens bare (just "#NOTE"/"#PROMPT"), so
  // their body isn't dumped inline. The bodies are pulled out here (in order) and re-attached on save.
  const NOTE_TOKEN_RE = /#(NOTE|PROMPT)(?:\{\{([\s\S]*?)\}\})?/g;

  function stripNoteBodies(text) {
    const bodies = [];
    NOTE_TOKEN_RE.lastIndex = 0;
    const display = String(text).replace(NOTE_TOKEN_RE, (_full, kw, inner) => {
      bodies.push(inner !== undefined ? inner : '');
      return `#${kw}`;
    });
    return { display, bodies };
  }

  function restoreNoteBodies(text, bodies) {
    const list = bodies || [];
    let i = -1;
    NOTE_TOKEN_RE.lastIndex = 0;
    return String(text).replace(NOTE_TOKEN_RE, (_full, kw, inner) => {
      i += 1;
      // A body the user typed inline while editing wins; otherwise re-attach the stripped one.
      if (inner) return `#${kw}{{${inner}}}`;
      const body = list[i];
      return body ? `#${kw}{{${body}}}` : `#${kw}`;
    });
  }

  // Plain-text task text for read-only previews (e.g. the Focus modal): show notes/prompts as a
  // marker instead of dumping their body inline.
  function taskTextForPreview(text) {
    NOTE_TOKEN_RE.lastIndex = 0;
    return String(text || '').replace(NOTE_TOKEN_RE, (_full, kw) =>
      kw === 'PROMPT' ? '[Prompt]' : '[Note]'
    );
  }

  // A "#TITLE Provider : Chat title" directive on the FIRST line sets the task's provider + title
  // (a manual version of what watching an agent does) and is then stripped from the task body.
  // "#TITLE Provider" (no colon) sets just the provider and leaves any existing title alone.
  function parseTitleDirective(text) {
    const raw = String(text || '');
    const nl = raw.indexOf('\n');
    const firstLine = (nl === -1 ? raw : raw.slice(0, nl)).trim();
    const m = /^#TITLE\s+(.+)$/i.exec(firstLine);
    if (!m) return null;
    const rest = m[1].trim();
    const colon = rest.indexOf(':');
    const provider = (colon === -1 ? rest : rest.slice(0, colon)).trim();
    const title = colon === -1 ? '' : rest.slice(colon + 1).trim();
    const remaining = nl === -1 ? '' : raw.slice(nl + 1);
    return { provider, title, remaining };
  }

  // Build the request body for a task whose text may start with a #TITLE directive. The directive
  // line only sets the title/provider — the task text is whatever is UNDER that line (may be empty).
  function taskBodyFromText(text) {
    const directive = parseTitleDirective(text);
    if (!directive) return { text };
    const body = { text: directive.remaining.trim(), title_provider: directive.provider };
    if (directive.title) body.chat_title = directive.title;
    return body;
  }

  function buildPromptButton(project, task, idx, content, kind = 'NOTE') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tl-interactive tl-prompt';
    btn.textContent = kind === 'PROMPT' ? 'prompt' : 'note';
    btn.title = 'Click: open · Double-click: copy';
    let clickTimer = null;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (clickTimer) return;
      clickTimer = setTimeout(() => {
        clickTimer = null;
        openPromptPopover(btn, project, task, idx, content, kind);
      }, 220);
    });
    btn.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = null;
      }
      copyText(content);
      toast('Prompt copied');
    });
    return btn;
  }

  function closePromptPopover() {
    if (state.promptPopover) {
      state.promptPopover.remove();
      state.promptPopover = null;
    }
    if (state.promptPopoverOutside) {
      document.removeEventListener('mousedown', state.promptPopoverOutside, true);
      state.promptPopoverOutside = null;
    }
  }

  // NOTE/PROMPT remain plain text editors: this layer only colours Markdown syntax while the real
  // textarea keeps focus, selection, spellcheck, and its raw value. Context is still the only task
  // note surface that turns Markdown into headings, lists, links, and other rendered elements.
  const PROMPT_MARKDOWN_RE =
    /(^[ \t]{0,3}#{1,6}(?=[ \t]))|(^[ \t]*(?:[-+*>]|\d+[.)])(?=[ \t]))|(`+[^`\n]+?`+)|(\*\*[^*\n]+?\*\*|__[^_\n]+?__)|(\[[^\]\n]+\]\([^) \n]+\))|(\*[^*\n]+?\*|_[^_\n]+?_)/gm;

  function appendPromptSyntax(parent, text, className) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    parent.appendChild(span);
  }

  function renderPromptMarkdownHighlight(layer, value) {
    const text = String(value || '');
    layer.replaceChildren();
    PROMPT_MARKDOWN_RE.lastIndex = 0;
    let last = 0;
    let match;
    while ((match = PROMPT_MARKDOWN_RE.exec(text)) !== null) {
      if (match.index > last) layer.appendChild(document.createTextNode(text.slice(last, match.index)));
      const raw = match[0];
      if (match[1] !== undefined || match[2] !== undefined) {
        appendPromptSyntax(layer, raw, 'md-syntax-marker');
      } else if (match[3] !== undefined) {
        const markerLength = (/^`+/.exec(raw) || ['`'])[0].length;
        appendPromptSyntax(layer, raw.slice(0, markerLength), 'md-syntax-marker');
        appendPromptSyntax(layer, raw.slice(markerLength, -markerLength), 'md-syntax-code');
        appendPromptSyntax(layer, raw.slice(-markerLength), 'md-syntax-marker');
      } else if (match[4] !== undefined) {
        appendPromptSyntax(layer, raw.slice(0, 2), 'md-syntax-marker');
        appendPromptSyntax(layer, raw.slice(2, -2), 'md-syntax-strong');
        appendPromptSyntax(layer, raw.slice(-2), 'md-syntax-marker');
      } else if (match[5] !== undefined) {
        const link = /^\[([^\]\n]+)\]\(([^) \n]+)\)$/.exec(raw);
        appendPromptSyntax(layer, '[', 'md-syntax-marker');
        appendPromptSyntax(layer, link[1], 'md-syntax-link');
        appendPromptSyntax(layer, '](', 'md-syntax-marker');
        appendPromptSyntax(layer, link[2], 'md-syntax-link');
        appendPromptSyntax(layer, ')', 'md-syntax-marker');
      } else {
        appendPromptSyntax(layer, raw.slice(0, 1), 'md-syntax-marker');
        appendPromptSyntax(layer, raw.slice(1, -1), 'md-syntax-em');
        appendPromptSyntax(layer, raw.slice(-1), 'md-syntax-marker');
      }
      last = match.index + raw.length;
    }
    if (last < text.length) layer.appendChild(document.createTextNode(text.slice(last)));
  }

  function openPromptPopover(anchor, project, task, idx, content, kind = 'NOTE') {
    closePromptPopover();
    const pop = document.createElement('div');
    pop.className = 'prompt-popover';

    // Header doubles as a drag handle to move the popover around.
    const header = document.createElement('div');
    header.className = 'prompt-popover-header';
    header.textContent = kind === 'PROMPT' ? 'Prompt' : 'Note';
    header.title = 'Drag to move';
    header.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const rect = pop.getBoundingClientRect();
      const dx = e.clientX - rect.left;
      const dy = e.clientY - rect.top;
      const onMove = (ev) => {
        pop.style.left = `${Math.max(4, Math.min(ev.clientX - dx, window.innerWidth - 60))}px`;
        pop.style.top = `${Math.max(4, Math.min(ev.clientY - dy, window.innerHeight - 40))}px`;
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    const editor = document.createElement('div');
    editor.className = 'prompt-markdown-editor';
    const highlight = document.createElement('pre');
    highlight.className = 'prompt-markdown-highlight';
    highlight.setAttribute('aria-hidden', 'true');
    const ta = document.createElement('textarea');
    ta.className = 'prompt-popover-text';
    ta.value = content || '';
    ta.placeholder = 'Type a prompt…';
    ta.spellcheck = true;
    editor.append(highlight, ta);
    const syncPromptScroll = () => {
      highlight.scrollTop = ta.scrollTop;
      highlight.scrollLeft = ta.scrollLeft;
    };
    const updatePromptHighlight = () => {
      renderPromptMarkdownHighlight(highlight, ta.value);
      syncPromptScroll();
    };
    updatePromptHighlight();
    // On open, size the box to the note (capped). While typing, only GROW to fit new content so a
    // manual resize (resize: both) is never shrunk back under the user.
    const cap = 360;
    const fitPromptHeight = () => {
      editor.style.height = 'auto';
      ta.style.height = 'auto';
      editor.style.height = `${Math.min(cap, Math.max(84, ta.scrollHeight))}px`;
      ta.style.height = '100%';
    };
    ta.addEventListener('input', () => {
      updatePromptHighlight();
      if (ta.scrollHeight > ta.clientHeight && editor.clientHeight < cap) {
        editor.style.height = `${Math.min(cap, ta.scrollHeight)}px`;
      }
    });
    ta.addEventListener('scroll', syncPromptScroll);
    const row = document.createElement('div');
    row.className = 'prompt-popover-row';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'prompt-popover-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', () => {
      copyText(ta.value);
      toast('Prompt copied');
    });
    const doSave = () => {
      const content = ta.value;
      closePromptPopover();
      // The button may belong to a render that predates a sibling NOTE/PROMPT save. Send only the
      // token mutation so the server composes it against current task text instead of restoring the
      // stale whole-task snapshot captured by this popover's closure.
      patchTask(project, task, { prompt_token: { index: idx, content } });
    };
    // Cmd/Ctrl+S saves and closes, same as the Save button.
    ta.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        doSave();
      }
    });
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'prompt-popover-btn primary';
    saveBtn.textContent = 'Save';
    saveBtn.addEventListener('click', doSave);
    row.append(copyBtn, saveBtn);
    pop.append(header, editor, row);
    document.body.appendChild(pop);
    fitPromptHeight();
    // Position so the whole box (including Save) stays on screen — it's position:fixed, so if it
    // ran off the bottom you couldn't scroll to reach the buttons.
    const r = anchor.getBoundingClientRect();
    const margin = 8;
    const rect = pop.getBoundingClientRect();
    const left = Math.max(margin, Math.min(r.left, window.innerWidth - rect.width - margin));
    let top = r.bottom + 6;
    if (top + rect.height > window.innerHeight - margin) {
      // Doesn't fit below the pill: flip above it, or clamp into view if it fits neither way.
      const above = r.top - 6 - rect.height;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - margin - rect.height);
    }
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
    state.promptPopover = pop;
    state.promptPopoverOutside = (e) => {
      if (!pop.contains(e.target) && e.target !== anchor) closePromptPopover();
    };
    document.addEventListener('mousedown', state.promptPopoverOutside, true);
    setTimeout(() => ta.focus(), 0);
  }

  // Wrap the current selection in the edit textarea (Cmd/Ctrl+B / +I).
  function wrapSelection(ta, marker) {
    const s = ta.selectionStart;
    const e = ta.selectionEnd;
    const sel = ta.value.slice(s, e);
    ta.value = ta.value.slice(0, s) + marker + sel + marker + ta.value.slice(e);
    state.editingTaskDraft = ta.value;
    ta.setSelectionRange(s + marker.length, s + marker.length + sel.length);
    fitTaskTextInputHeight(ta);
  }

  // Whether a task carries any title/location meta or a live watcher — the condition under
  // which the meta line is shown.
  function taskHasTitleMeta(task) {
    return !!(
      (task.title_provider || '').trim() ||
      (task.chat_title || '').trim() ||
      (task.live_chat_title || '').trim() ||
      (task.manual_location || '').trim() ||
      taskHasWatcher(task) ||
      task.paused_watch_tracking ||
      task.completed_watch_tracking
    );
  }

  // The auto-generated agent header — one clean line above the task row, shown once a task carries
  // any title meta or a live watcher. Order, left → right (all vertically centered): two drag-column
  // spacers, the platform logo (over the checkbox, tinted to the brand), the chat title, the
  // platform name, a location icon, then the folder. Display-only; provider / chat title / location
  // are edited from the "Add title" modal (reached from the monitor modal).
  function buildAgentHeader(project, task) {
    if (!taskHasTitleMeta(task)) return null;

    const tracking =
      getTaskWatchTracking(task) ||
      task.paused_watch_tracking ||
      task.completed_watch_tracking ||
      null;
    const providerKind = (task.provider_kind || '').trim();
    const isProcess = providerKind === 'process' || !!(tracking && tracking.kind === 'process');

    const mk = (cls, text) => {
      const span = document.createElement('span');
      span.className = cls;
      if (text != null) span.textContent = text;
      return span;
    };
    const dot = () => mk('hdr-dot', '·');

    const hdr = document.createElement('div');
    hdr.className = 'task-agent-hdr';

    // A 14px drag spacer + the 16px logo cell reproduce the task row's leading columns (drag 14 ·
    // checkbox 16), so the logo lands directly over the checkbox and the title over the task text.
    // (No delete-× column anymore — the row hover reveals only the drag handle.)
    hdr.appendChild(mk('hdr-drag'));

    const logo = mk('hdr-logo');
    const markKind = isProcess ? 'process' : providerKind;
    const mark = platformMarkSvg(markKind);
    if (mark) {
      logo.innerHTML = mark;
      logo.style.color = platformTintVar(markKind);
    }
    // Hover: the chat's ctx and the sign-in's 5-hour and weekly limits, read at hover time from the
    // live feed so the numbers are the latest poll's, not the render's.
    if (typeof HoverCard !== 'undefined' && typeof LiveFeedUI !== 'undefined' && LiveFeedUI.usageRows) {
      HoverCard.attach(logo, () => usageHoverEl(LiveFeedUI.usageRows(task.id)));
    }
    hdr.appendChild(logo);

    // Middle segments, joined by muted separator dots — only present segments get a dot.
    const segments = [];

    const processDefaults = processHeaderDefaults(tracking, isProcess);
    const platformLabel = (task.title_provider || '').trim() || processDefaults.provider;
    // Header headline precedence: the user's own manual title wins; else the browser chat's LIVE
    // auto-name (ChatGPT/Claude/Gemini document.title, refreshed from each snapshot — Lane 5); else
    // the one-shot chat_title seeded at watch-link. live_chat_title is server-cleaned, so it is
    // either a real conversation name or ''.
    // A tracked process falls back to its command — LAST, not first: a header the user saved from
    // "Add Header" (or typed as a manual title) is what they chose to see, and the command must not
    // overwrite it. The CSS ellipsizes whatever ends up here; the tooltip keeps it whole.
    let chatTitle =
      (task.manual_title || '').trim() ||
      (task.live_chat_title || '').trim() ||
      (task.chat_title || '').trim() ||
      processDefaults.title;

    // The chat title is the headline; if a watcher couldn't resolve one, fall back to the platform
    // label so the line still reads (and then drop the separate platform segment).
    let titleText = chatTitle;
    let showPlatform = true;
    if (!titleText) {
      titleText = platformLabel;
      showPlatform = false;
    }
    if (titleText) {
      const titleEl = mk(isProcess ? 'hdr-title mono' : 'hdr-title', titleText);
      titleEl.title = titleText;
      segments.push(titleEl);
    }

    if (showPlatform && platformLabel) segments.push(mk('hdr-plat', platformLabel));

    const locKind = headerLocationKind(task, tracking, isProcess);
    if (locKind) {
      const loc = mk('hdr-loc');
      loc.innerHTML = hdrLocationIconSvg(locKind);
      loc.title = HDR_LOCATION_LABELS[locKind] || '';
      segments.push(loc);
    }

    const folder = buildHeaderFolderCell(task, tracking, isProcess, mk);
    if (folder) segments.push(folder);

    segments.forEach((segEl, i) => {
      if (i > 0) hdr.appendChild(dot());
      hdr.appendChild(segEl);
    });

    // Double-clicking the header opens the "Add Header" modal to edit its provider / title /
    // platform / location. (openAddTitleModal is defined later in this IIFE — fine for a handler.)
    hdr.title = 'Double-click to edit header';
    hdr.style.cursor = 'pointer';
    hdr.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      openAddTitleModal(project, task);
    });

    return hdr;
  }

  // What a tracked TERMINAL PROCESS contributes to its own header when the task carries no value of
  // its own: the provider name, the whole command as the headline, and the terminal platform. The
  // header renders these and the "Add Header" modal opens on exactly the same three, so a process
  // no longer opens that modal nearly empty and an edit starts from what was on screen.
  function processHeaderDefaults(tracking, isProcess) {
    if (!isProcess) return { provider: '', title: '', surface: '' };
    return {
      provider: 'Terminal process',
      title: tracking && tracking.command ? String(tracking.command).trim() : '',
      surface: 'terminal',
    };
  }

  // Which location glyph to show: browser globe for a browser chat, else the chosen platform
  // (cli / desktop / plugin / terminal / browser — the last for ChatGPT for Chrome's side panel, a
  // Codex run whose watch stamps surface_kind 'browser'). A tracked process defaults to the
  // terminal glyph.
  function headerLocationKind(task, tracking, isProcess) {
    if ((task.location_kind || '') === 'browser' || (tracking && tracking.kind === 'browser_chat')) {
      return 'browser';
    }
    const surface = (task.surface_kind || '').trim() || (isProcess ? 'terminal' : '');
    return ['cli', 'desktop', 'plugin', 'terminal', 'browser'].includes(surface) ? surface : '';
  }

  // The trailing folder cell: the workspace folder name (monospace), "browser chat" (italic) for a
  // browser chat, or — for a tracked terminal process with no folder to name — "PID <n>".
  function buildHeaderFolderCell(task, tracking, isProcess, mk) {
    if (isProcess) {
      const pid = tracking && (tracking.pid || tracking.pid === 0) ? tracking.pid : null;
      // A process is placed by its WORKSPACE, exactly like an agent row: the server resolves the
      // tracked cwd against the project's registered workspaces at watch-link and stores the folder
      // name in manual_location (editable from Add Header, so a user's own wording survives here).
      // The PID is identity, not location, so it moves into the cell's tooltip — but with no folder
      // at all (a watch that carries no cwd) it stays the visible label rather than blanking the cell.
      const label = (task.manual_location || '').trim() || (pid != null ? `PID ${pid}` : '');
      if (!label) return null;
      const cell = mk('hdr-folder', label);
      if (pid != null) cell.title = `PID ${pid}`;
      return cell;
    }
    if ((task.location_kind || '') === 'browser' || (tracking && tracking.kind === 'browser_chat')) {
      return mk('hdr-folder browser', 'browser chat');
    }
    const loc = (task.manual_location || '').trim();
    // Existing locations, including the user's explicit wording, win. The dated
    // VM statement only fills an empty cell; it is never an attached local folder.
    if (loc) return mk('hdr-folder', loc);
    const q = task.retained_cloud_cowork_location;
    const LOCATION_OWNER_GROUPS={"cse":["session_id","sessionId","sessionID","sessionUUID","native_session_id","nativeSessionId","nativeSessionID","cse_id","cseId","cseID","frontend_session_id","frontendSessionId","frontendSessionID","conversation_id","conversationId","conversationID","conversation_uuid","conversationUuid","conversationUUID","cascade_id","cascadeId","parent_session_id","parentSessionId","parentSessionID","parent_conversation_id","parentConversationId","parentConversationID"],"sdk":["sdk_session_id","sdkSessionId","sdkSessionID","native_sdk_session_id","nativeSdkSessionId","nativeSdkSessionID","nativeSDKSessionId"],"query":["query_id","queryId","queryID","query_uuid","queryUuid","queryUUID","native_query_id","nativeQueryId","nativeQueryID","native_query_uuid","nativeQueryUuid","nativeQueryUUID","native_turn_id","current_query_id","currentQueryId","parent_query_id","parentQueryId","user_message_uuid","userMessageUuid","userMessageUUID"],"actor":["agent_id","agentId","agentID","agent_uuid","agentUuid","agentUUID","native_agent_id","nativeAgentId","nativeAgentID","subagent_id","subagentId","subagentID","subagent_uuid","subagentUuid","subagentUUID","child_id","childId","childID","child_uuid","childUuid","childUUID","native_child_id","nativeChildId","nativeChildID","task_id","taskId","native_task_id","nativeTaskId","nativeTaskID","parent_agent_id","parentAgentId","parentAgentID","parent_id","parentId","parentID","parent_task_id","parentTaskId","parent_tool_id","parentToolId","parent_tool_use_id","parentToolUseId","parentToolUseID"],"host":["host","remote_host","remoteHost","remoteHostID","hostname","origin_host","originHost","execution_host","executionHost","source_host","sourceHost"],"source":["source","execution_source","executionSource","origin_source","originSource"],"mode":["execution_mode","executionMode"],"cse_plural":["session_ids","sessionIds","native_session_ids","nativeSessionIds","cse_ids","cseIds","frontend_session_ids","frontendSessionIds","conversation_ids","conversationIds"],"sdk_plural":["sdk_session_ids","sdkSessionIds","native_sdk_session_ids"],"query_plural":["query_ids","queryIds","native_query_ids","nativeQueryIds","user_message_uuids","userMessageUUIDs"],"actor_plural":["agent_ids","agentIds","subagent_ids","subagentIds","child_ids","childIds","task_ids","taskIds"],"false_flags":["isSidechain","isSideChain","is_sidechain","sidechain","isReplay","is_replay","replay","is_background_agent","isBackgroundAgent","isControl","invalidAttribution","invalid_attribution","source_refused","sourceRefused"],"true_flags":["source_available","sourceAvailable","source_enabled","sourceEnabled","metadata_available","metadataAvailable","metadata_enabled","metadataEnabled","metadata_consent","metadataConsent"],"source_kind":["source_kind","sourceKind"],"provider":["provider","provider_kind","providerKind"]};
function locationOwnerNamespace(value,{sid,sdk='',query='',metadata=false,taskId=''}={}){
 const plain=v=>v&&typeof v==='object'&&!Array.isArray(v)&&(Object.getPrototypeOf(v)===Object.prototype||Object.getPrototypeOf(v)===null);
 if(!plain(value))return false;
 let count=0,chars=0;const seen=new Set();
 function visit(v,depth){if(depth>12||++count>1024)return false;if(typeof v==='string'){chars+=v.length;return v.length<=8192&&chars<=65536;}if(v===null||['boolean','number'].includes(typeof v))return typeof v!=='number'||Number.isFinite(v);if(typeof v!=='object'||seen.has(v)||(!Array.isArray(v)&&!plain(v)))return false;seen.add(v);const keys=Reflect.ownKeys(v);if(keys.length>128)return false;
 for(const k of keys){if(typeof k!=='string')return false;const d=Object.getOwnPropertyDescriptor(v,k);if(!d||!Object.hasOwn(d,'value'))return false;const x=d.value,group=Object.keys(LOCATION_OWNER_GROUPS).find(g=>LOCATION_OWNER_GROUPS[g].includes(k));
 if(group==='actor'&&x!==null&&x!==''&&!(metadata&&depth===0&&k==='task_id'&&taskId&&x===taskId))return false;
 if(group==='actor_plural'&&(!Array.isArray(x)||x.length))return false;
 if(group==='host'&&x!==null&&x!==''&&!(metadata&&x==='local'))return false;
 if(group==='source'&&x!=='local'&&!(metadata&&x==='claude-cloud-cowork-native-query-metadata'))return false;
 if(group==='mode'&&x!=='cloud')return false;
 if(group==='source_kind'&&x!=='claude-cowork-native-disk-tree')return false;
 if(group==='provider'&&x!=='claude_cowork')return false;
 if(group==='cse'&&x!==sid)return false;
 if(group==='sdk'&&sdk&&x!==sdk)return false;
 if(group==='query'&&query&&x!==query)return false;
 if(group?.endsWith('_plural')&&!['actor_plural'].includes(group)){const expected=group==='cse_plural'?sid:group==='sdk_plural'?sdk:query;if(!Array.isArray(x)||!x.length||x.length>16||expected&&x.some(q=>q!==expected))return false;}
 if(group==='false_flags'&&x!==false)return false;
 if(group==='true_flags'&&x!==true)return false;
 if(!visit(x,depth+1))return false;
 }return true;}
 return visit(value,0);
}

    let bound = false;
    // The watch poller's per-tick last_seen_at is not the watch's identity (LiveFeedUI.watchBindingMatches, W94).
    try { bound = q && q.task_id === String(task.id) && (typeof window !== 'undefined' && window.LiveFeedUI && window.LiveFeedUI.watchBindingMatches
      ? window.LiveFeedUI.watchBindingMatches(q.watch_binding, tracking) : q.watch_binding === JSON.stringify(tracking)); } catch (_) {}
    if (bound && q.native_binding===JSON.stringify([q.source,q.source_kind,q.session_id,q.query_id,q.sdk_session_id,q.source_key,q.source_epoch,q.source_observed_at,q.lease_expires_at_ms,q.cwd,q.stated_at,q.native_event_id,q.native_sequence])
      && locationOwnerNamespace(tracking,{sid:q.session_id,sdk:q.sdk_session_id,query:q.query_id})
      && locationOwnerNamespace(q,{sid:q.session_id,sdk:q.sdk_session_id,query:q.query_id,metadata:true,taskId:String(task.id)}) && tracking?.kind==='ide_agent' && tracking.provider==='claude_cowork'
      && tracking.surface==='desktop' && tracking.execution_mode==='cloud' && tracking.source==='local'
      && !tracking.host && !tracking.remote_host && q.source==='claude-cloud-cowork-native-query-metadata'
      && q.historical===true && q.lifecycle_available===false && q.location_kind==='historical-cloud-vm'
      && q.session_id===tracking.session_id && typeof q.cwd==='string' && q.cwd.startsWith('/')
      && !/[\x00-\x1f\x7f]/.test(q.cwd) && q.cwd.length<=4096
      && Number.isFinite(q.lease_expires_at_ms) && q.lease_expires_at_ms>Date.now()
      && Number.isFinite(Date.parse(q.source_observed_at)) && Date.parse(q.source_observed_at)<=Date.now()
      && Number.isFinite(Date.parse(q.stated_at)) && Date.parse(q.stated_at)<=Date.parse(q.source_observed_at)) {
      const cell=mk('hdr-folder', 'Historical cloud VM · '+q.cwd);
      cell.title='Native worker cwd reported '+q.stated_at+'; attached local folders are separate.';
      return cell;
    }
    if (loc) return mk('hdr-folder', loc);
    return null;
  }

  // Resolve the {project, task} the monitor modal is currently open for.
  function modalProjectTask() {
    if (!cursorModalContext) return null;
    const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
    const task = project ? project.tasks.find((t) => t.id === cursorModalContext.taskId) : null;
    return project && task ? { project, task } : null;
  }

  // Reflect the current task's stuck/backlog/focus state on the modal's toggle buttons.
  function updateModalTaskButtons(task) {
    if (els.cursorWaitStuck) els.cursorWaitStuck.classList.toggle('active', !!task.stuck);
    if (els.cursorWaitBacklog) els.cursorWaitBacklog.classList.toggle('active', !!task.is_task_backlog);
    if (els.cursorWaitDeep) els.cursorWaitDeep.classList.toggle('active', task.deep === true);
    // Focus is always labeled "Focus"; the orange active state means it's editable (has focus targets set).
    if (els.cursorWaitFocus) {
      els.cursorWaitFocus.classList.toggle('active', getTaskFocusCommands(task).length > 0);
    }
    // Context glows indigo once this task has a note written (mirrors how Focus reflects its state).
    if (els.cursorWaitContext) {
      els.cursorWaitContext.classList.toggle('active', !!String(task.context_note || '').trim() || !!task.auto_context?.text);
    }
    // "Waiting" glows yellow when the task is a manual wait (waiting status, no agent watcher).
    if (els.cursorWaitManual) {
      els.cursorWaitManual.classList.toggle('active',
        (task.status === 'waiting' && !taskHasWatcher(task)) || window.TaskInteractions.taskOnHold(task));
    }
    // On a BATCH parent, Waiting and Set-to-done are the two halves of one display override (the
    // parent's own status), so both have to read as on/off — otherwise the second click looks like
    // it is repeating the first rather than clearing it. On a normal task "Set to done" completes a
    // watcher and is not a toggle at all, so it never lights up there.
    if (els.cursorWaitSetDone) {
      els.cursorWaitSetDone.classList.toggle('active', task.is_batch === true && task.done_override === true);
    }
    if (els.cursorRemoveArchivedWatch) {
      els.cursorRemoveArchivedWatch.hidden = !task.archived_watch_tracking;
    }
  }

  function runTaskPillMenuAction(actionId, project, task, options = {}) {
    switch (actionId) {
      case 'clear-monitor':
        if (task.watch_finished?.async_question === true) {
          // A projected async question is attention, not a stored finished marker. Stop
          // monitoring explicitly; do not pretend the provider answered it or patch the
          // projected todo status back over the real checkbox.
          return api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-unlink`, { clear_all: true })
            .then(() => refresh()).catch((err) => toast(err.message, true));
        }
        return patchTask(project, task, { status: 'todo' });
      case 'clear-batch-done':
        // Turns "Set to done" off — the same toggle the popup button performs.
        return patchTask(project, task, { done_override: false });
      case 'dismiss-monitor':
        return ackFinished(project, task);
      case 'edit-focus':
        openTaskFocusModal(project, task);
        return undefined;
      case 'remove-focus':
        return patchTask(project, task, { focus_commands: [], focus_items: [] });
      case 'clear-stuck':
        return patchTask(project, task, { stuck: false });
      case 'stuck-clear-after':
      case 'stuck-clear-at':
        return openStuckTimer(project, task, actionId === 'stuck-clear-after');
      case 'cancel-stuck-timer':
        return patchTask(project, task, { stuck_until: null });
      case 'remove-backlog':
        return patchTask(project, task, { is_task_backlog: false });
      case 'clear-deep':
        return patchTask(project, task, { deep: false });
      case 'clear-context':
        return patchTask(project, task, { context_note: '' });
      default:
        return undefined;
    }
  }

  function attachTaskPillContextMenu(pill, project, task, kind, options = {}) {
    const actionDefinitions = window.TaskInteractions.pillContextActions(kind, options);
    if (actionDefinitions.length === 0) return;
    pill.setAttribute('aria-haspopup', 'menu');
    pill.setAttribute('aria-expanded', 'false');

    const open = (event) => {
      event.preventDefault();
      event.stopPropagation();
      selectTask(task.id, { force: true });
      const rect = pill.getBoundingClientRect();
      const keyboardOpen = event.type === 'keydown';
      const x = keyboardOpen ? rect.left : event.clientX;
      const y = keyboardOpen ? rect.bottom : event.clientY;
      openTaskActionMenu(
        x,
        y,
        actionDefinitions.map((definition) => ({
          ...definition,
          onClick: () => runTaskPillMenuAction(definition.id, project, task, options),
        })),
        {
          label: `${kind} actions`,
          trigger: pill,
        }
      );
    };

    pill.addEventListener('contextmenu', open);
    pill.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) open(event);
    });
  }

  function openStuckTimer(project, task, relative) {
    const dialog = document.getElementById('stuck-timer-dialog');
    const form = dialog.querySelector('form');
    const input = document.getElementById('stuck-timer-value');
    const save = form.querySelector('[type="submit"]');
    const cancel = form.querySelector('[type="button"]');
    document.getElementById('stuck-timer-label').textContent = relative ? 'Minutes from now' : 'Local date and time';
    input.type = relative ? 'number' : 'datetime-local';
    if (relative) input.min = '1';
    else input.removeAttribute('min');
    if (relative) {
      input.value = task.stuck_until ? String(Math.max(1, Math.ceil((task.stuck_until - Date.now()) / 60_000))) : '15';
    } else if (task.stuck_until) {
      const deadline = new Date(task.stuck_until);
      input.value = new Date(task.stuck_until - deadline.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    } else {
      input.value = '';
    }
    input.setCustomValidity('');
    input.oninput = () => input.setCustomValidity('');
    cancel.onclick = () => dialog.close();
    dialog.oncancel = event => { if (save.disabled) event.preventDefault(); };
    form.onsubmit = async event => {
      event.preventDefault();
      const now = Date.now();
      const deadline = relative ? now + input.valueAsNumber * 60_000 : new Date(input.value).getTime();
      if (!Number.isSafeInteger(deadline) || deadline <= now) {
        input.setCustomValidity('Choose a future date and time');
        input.reportValidity();
        return;
      }
      save.disabled = cancel.disabled = true;
      try {
        await api('PATCH', `/api/projects/${project.id}/tasks/${task.id}`, { stuck_until: deadline });
        dialog.close();
        await refresh();
      } catch (error) {
        toast(error.message, true);
      } finally {
        save.disabled = cancel.disabled = false;
      }
    };
    dialog.showModal();
  }

  function buildStuckPill(project, task) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'pill pill-toggle stuck';
    pill.textContent = 'stuck';
    pill.title = 'Stuck — drag onto the blocking task; right-click for actions.';
    if (task.stuck_until) {
      const deadline = new Date(task.stuck_until).toLocaleString();
      pill.title += ` Auto-clears at ${deadline}.`;
      pill.setAttribute('aria-label', `Stuck, clears at ${deadline}`);
      const countdown = document.createElement('span');
      countdown.className = 'stuck-countdown';
      countdown.dataset.stuckDeadline = task.stuck_until;
      countdown.setAttribute('aria-hidden', 'true');
      countdown.textContent = window.TaskInteractions.stuckCountdown(task.stuck_until);
      pill.appendChild(countdown);
    }
    attachStuckDrag(pill, project, task);
    attachTaskPillContextMenu(pill, project, task, 'stuck', { hasStuckTimer: !!task.stuck_until });
    return pill;
  }

  function buildBacklogPill(project, task) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'pill pill-toggle backlog';
    pill.textContent = 'backlog';
    pill.title = 'In backlog — click to remove from backlog; right-click for actions';
    pill.addEventListener('click', async (event) => {
      event.stopPropagation();
      await patchTask(project, task, { is_task_backlog: false });
    });
    attachTaskPillContextMenu(pill, project, task, 'backlog');
    return pill;
  }

  // Neutral "off" backlog pill shown on tasks that are NOT in the backlog, so you can add one with a
  // single click without opening the monitor modal. Uncolored like the monitor eye's off state; the
  // row only shows it while backlog tasks are visible ("Hide Backlog" state) — see the caller.
  function buildBacklogTogglePill(project, task) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'pill pill-toggle backlog off';
    pill.textContent = 'backlog';
    pill.title = 'Add to backlog';
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      patchTask(project, task, { is_task_backlog: true });
    });
    return pill;
  }

  /**
   * The row's non-status pills — focus, stuck, backlog, context — appended in their fixed
   * left→right order after the monitor/status pill.
   *
   * Extracted so a BATCH parent gets literally the same cluster a task row gets. The monitor popup
   * opened from a batch's status pill acts on the batch task itself (Stuck / Backlog / Focus /
   * Context all patch the parent), and before this the batch header rendered only its status pill —
   * so those buttons wrote real state that had nowhere to show, which is what "clicking does
   * nothing" actually was. One builder means the two rows can never drift apart again.
   */
  function appendRowExtraPills(pills, project, task) {
    const focusCommands = getTaskFocusCommands(task);
    if (focusCommands.length > 0) {
      const focusPill = document.createElement('button');
      focusPill.type = 'button';
      focusPill.className = 'pill pill-toggle task-focus';
      focusPill.textContent = 'focus';
      focusPill.title = 'Focus this task; right-click to edit or remove focus commands';
      focusPill.addEventListener('click', async (e) => {
        e.stopPropagation();
        await runTaskFocus(project, task);
      });
      attachTaskPillContextMenu(focusPill, project, task, 'focus');
      pills.appendChild(focusPill);
    }

    // Stuck / backlog are switched on from the monitor modal; once on, their pill appears here.
    // Shown for done (crossed-out) tasks too, so ticking the checkbox doesn't hide them.
    // The backlog pill also shows in a neutral "off" state on non-backlog tasks (one-click add),
    // but only while backlog tasks are being shown (the header button reads "Hide Backlog"); in the
    // plain working view (button reads "Show Backlog") non-backlog tasks show no backlog pill.
    if (task.stuck) pills.appendChild(buildStuckPill(project, task));
    if (task.is_task_backlog) {
      pills.appendChild(buildBacklogPill(project, task));
    } else if (state.showTaskBacklog) {
      pills.appendChild(buildBacklogTogglePill(project, task));
    }
    // Deep = "the agent is done; this needs a long focused sit-down". Switched on from the monitor
    // modal; the server drops it when a done agent starts working again.
    if (task.deep === true) {
      const deepPill = document.createElement('button');
      deepPill.type = 'button';
      deepPill.className = 'pill pill-toggle deep';
      deepPill.textContent = 'deep';
      deepPill.title = 'Deep work — needs a focused sit-down. Click or right-click to clear';
      deepPill.addEventListener('click', (e) => {
        e.stopPropagation();
        patchTask(project, task, { deep: false });
      });
      attachTaskPillContextMenu(deepPill, project, task, 'deep');
      pills.appendChild(deepPill);
    }

    // Context note — a "where I left off" page you write for yourself. You add/open it from the
    // monitor menu (the "Context" button there); the pill only appears on the row once a note
    // exists, as a glanceable indigo "this task has context" badge you can click to reopen.
    if (String(task.context_note || '').trim() || String(task.auto_context?.text || '').trim()) {
      const contextPill = document.createElement('button');
      contextPill.type = 'button';
      contextPill.className = 'pill pill-toggle task-context';
      setPillContent(contextPill, CONTEXT_ICON_SVG, 'context');
      contextPill.setAttribute('aria-label', 'Context');
      if (typeof HoverCard !== 'undefined') HoverCard.attach(contextPill, () => contextHoverEl(task));
      contextPill.addEventListener('click', (e) => {
        e.stopPropagation();
        openContextModal(project, task);
      });
      if (String(task.context_note || '').trim()) {
        attachTaskPillContextMenu(contextPill, project, task, 'context');
      }
      pills.appendChild(contextPill);
    }
  }

  // Drag from the row stuck pill onto another task to mark it as the blocker.
  function attachStuckDrag(pill, project, task) {
    let startX = 0;
    let startY = 0;
    let moved = false;
    let dragging = false;
    const onMove = (e) => {
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) > 6) {
        moved = true;
        dragging = true;
        startBlockerDrag(task);
      }
      if (dragging) updateBlockerDrag(e.clientX, e.clientY);
    };
    const onUp = (e) => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (dragging) finishBlockerDrag(project, task, e.clientX, e.clientY);
      dragging = false;
      moved = false;
    };
    pill.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
      dragging = false;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // The monitor modal's "stuck" button behaves like the row stuck pill: a plain click turns stuck on
  // and closes the modal; click-and-hold-drag closes the modal (revealing the task list) and drags
  // the blocker arrow onto the task that's blocking this one.
  function attachModalStuckDrag(pill) {
    let startX = 0;
    let startY = 0;
    let moved = false;
    let dragging = false;
    let ctx = null;
    const onMove = (e) => {
      if (!ctx) return;
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) > 6) {
        moved = true;
        dragging = true;
        closeCursorModal(); // reveal the task list so you can drop onto a task
        startBlockerDrag(ctx.task);
      }
      if (dragging) updateBlockerDrag(e.clientX, e.clientY);
    };
    const onUp = (e) => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (dragging && ctx) {
        finishBlockerDrag(ctx.project, ctx.task, e.clientX, e.clientY);
      } else if (ctx) {
        // Plain click (no drag): turn stuck on and close the modal.
        closeCursorModal();
        patchTask(ctx.project, ctx.task, { stuck: true });
      }
      ctx = null;
      dragging = false;
      moved = false;
    };
    pill.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      ctx = modalProjectTask();
      if (!ctx) return;
      e.preventDefault();
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
      dragging = false;
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  function startBlockerDrag(task) {
    state.blockerDrag = { fromId: task.id, x: 0, y: 0 };
    document.body.classList.add('blocker-dragging');
  }

  function updateBlockerDrag(x, y) {
    if (!state.blockerDrag) return;
    state.blockerDrag.x = x;
    state.blockerDrag.y = y;
    const el = document.elementFromPoint(x, y);
    const li = el && el.closest ? el.closest('.task-item') : null;
    els.taskList.querySelectorAll('.task-item.blocker-target').forEach((n) => n.classList.remove('blocker-target'));
    if (li && li.dataset.id !== state.blockerDrag.fromId) li.classList.add('blocker-target');
    renderBlockerLines();
  }

  function finishBlockerDrag(project, task, x, y) {
    const el = document.elementFromPoint(x, y);
    const li = el && el.closest ? el.closest('.task-item') : null;
    document.body.classList.remove('blocker-dragging');
    els.taskList.querySelectorAll('.task-item.blocker-target').forEach((n) => n.classList.remove('blocker-target'));
    const targetId = li ? li.dataset.id : null;
    state.blockerDrag = null;
    if (targetId && targetId !== task.id) {
      patchTask(project, task, { blocking_task_id: targetId, stuck: true });
    } else {
      renderBlockerLines();
    }
  }

  function ensureBlockerSvg() {
    let svg = document.getElementById('blocker-lines');
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = 'blocker-lines';
      svg.innerHTML =
        '<defs><marker id="bl-arrow" markerWidth="9" markerHeight="9" refX="7" refY="3" orient="auto">' +
        '<path d="M0,0 L7,3 L0,6 Z" fill="currentColor"/></marker></defs>';
      document.body.appendChild(svg);
      if (!state.blockerLinesHooked) {
        state.blockerLinesHooked = true;
        // Both redraws are rAF-coalesced. A scroll fires a burst of events and every redraw reads
        // each endpoint row's rect, so one redraw per painted frame is the most that can be useful.
        let frame = 0;
        let realign = false;
        const schedule = () => {
          if (frame) return;
          // afterLayout, not a bare rAF: a hidden document gets no frames, and a resize that lands
          // there must still be measured rather than silently dropped.
          frame = afterLayout(() => {
            frame = 0;
            if (realign) {
              realign = false;
              layoutTaskPills();
            }
            renderBlockerLines();
          });
        };
        const resized = () => {
          realign = true;
          schedule();
        };
        window.addEventListener('resize', resized);
        // Opening or closing the projects sidebar (or dragging its edge) moves the task list with
        // no window resize or scroll: the pane it is centred in changes width, animated over every
        // frame of the --sidebar-w transition, so watch the pane itself.
        const pane = document.querySelector('.pane');
        if (pane && typeof ResizeObserver === 'function') new ResizeObserver(resized).observe(pane);
        // Capture phase: the task list is its own scroller and a scroll event does not bubble, so a
        // bubble-phase window listener would never see the rows move under the arrow.
        window.addEventListener('scroll', schedule, true);
      }
    }
    return svg;
  }

  // The stuck arrow is drawn in a FIXED, full-viewport SVG from the two rows' viewport rects, so
  // nothing stopped it being painted outside the scrolling list it belongs to: an endpoint below
  // the fold put the line straight across "+ Add task" and the footer under it. Clip the whole
  // overlay to the task list's own viewport — the arrow then lives with its rows, sliding out of
  // sight at the list edge as they scroll past it, instead of floating over the page chrome.
  function clipBlockerSvgToTaskList(svg) {
    const list = els.taskList;
    if (!list || !list.getBoundingClientRect) {
      svg.style.clipPath = '';
      return;
    }
    const listRect = list.getBoundingClientRect();
    const svgRect = svg.getBoundingClientRect();
    const edge = (px) => `${Math.max(0, Math.round(px))}px`;
    // Inset is measured from the overlay's OWN box, which is 100vw/100vh — not the same as
    // innerWidth/innerHeight once a classic scrollbar is on the page.
    svg.style.clipPath = `inset(${edge(listRect.top - svgRect.top)} ${edge(svgRect.right - listRect.right)} `
      + `${edge(svgRect.bottom - listRect.bottom)} ${edge(listRect.left - svgRect.left)})`;
  }

  function renderBlockerLines() {
    const svg = ensureBlockerSvg();
    svg.querySelectorAll('.bl-line').forEach((n) => n.remove());
    clipBlockerSvgToTaskList(svg);
    const project = getSelectedProject();
    const rectFor = (id) => {
      const li = els.taskList.querySelector(`.task-item[data-id="${(window.CSS && CSS.escape ? CSS.escape(id) : id)}"]`);
      return li ? li.getBoundingClientRect() : null;
    };
    const addLine = (x1, y1, x2, y2, cls) => {
      const l = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      l.setAttribute('x1', x1);
      l.setAttribute('y1', y1);
      l.setAttribute('x2', x2);
      l.setAttribute('y2', y2);
      l.setAttribute('class', `bl-line ${cls || ''}`);
      l.setAttribute('marker-end', 'url(#bl-arrow)');
      svg.appendChild(l);
    };
    if (project && Array.isArray(project.tasks)) {
      project.tasks.forEach((t) => {
        if (!t.blocking_task_id) return;
        const a = rectFor(t.id);
        const b = rectFor(t.blocking_task_id);
        if (!a || !b) return;
        addLine(a.left + 10, a.top + a.height / 2, b.left + 10, b.top + b.height / 2, 'persist');
      });
    }
    if (state.blockerDrag && state.blockerDrag.x) {
      const a = rectFor(state.blockerDrag.fromId);
      if (a) addLine(a.left + 10, a.top + a.height / 2, state.blockerDrag.x, state.blockerDrag.y, 'temp');
    }
  }

  /* ------------------------------------------------------------------ The batch DRAFT.
   *
   * One batch is built from two surfaces — the tracking popup's agent/process picker, and the
   * board itself — and Kaj's rule is that they add up: pick some agents, go pick some tasks, come
   * back for more agents, then commit once. So the selection cannot live on either surface. It
   * lives here, keyed to the task the flow started on, and both surfaces read and write it:
   *
   *  - `rows` — picked picker rows that have NO task yet. One new task is created per row at
   *    commit and the watch is linked onto it.
   *  - `taskIds` — tasks that already exist on the board and are to be MOVED into the batch. Two
   *    ways in: clicking a task on the board, or picking a picker row that some task is already
   *    tracking (which is why an "already tracked" row is selectable in batch mode and refused
   *    everywhere else).
   *  - `lockedTaskId` — the flow's own task when it cannot be the batch PARENT. The server refuses
   *    a tracked task as a parent, so a tracked task joins as a MEMBER instead and the server
   *    makes the parent row. It is in `taskIds` from the start and cannot be clicked out.
   *  - `membership` — the flow started on a batch that already exists, so the commit adds members
   *    rather than creating anything.
   *  - `onBoard` — the popup has been closed to reveal the board, and the banner is showing.
   *
   * The draft outlives the popup (that is the whole point) but not the task it belongs to: opening
   * the popup on a different task drops it.
   */
  function batchSubjectCanBeParent(task) {
    return !task.is_batch && !task.batch_parent_id
      && !task.watch_tracking && !task.paused_watch_tracking && !task.watch_finished;
  }

  function newBatchDraft(project, task) {
    const membership = task.is_batch === true;
    // A tracked task is a member of its own batch, not the parent of it.
    const lockedTaskId = !membership && !batchSubjectCanBeParent(task) ? task.id : null;
    return {
      projectId: project.id,
      subjectTaskId: task.id,
      membership,
      lockedTaskId,
      rows: new Map(),
      taskIds: new Set(lockedTaskId ? [lockedTaskId] : []),
      onBoard: false,
    };
  }

  /** The draft, with its subject resolved against the live board — null once either is gone. */
  function batchDraftContext() {
    const draft = state.batchDraft;
    if (!draft) return null;
    const project = state.data.projects.find((candidate) => candidate.id === draft.projectId);
    const subject = project?.tasks.find((candidate) => candidate.id === draft.subjectTaskId);
    if (!project || !subject) return null;
    if (draft.membership && !subject.is_batch) return null;
    if (!draft.membership && (subject.is_batch || subject.batch_parent_id)) return null;
    return { draft, project, subject };
  }

  /**
   * The picks, re-checked against the live board on every read: a task someone else batched or
   * deleted in the meantime drops out here rather than failing the commit later. Board order, so
   * the batch always reads the way the board reads.
   */
  function batchDraftTaskIds() {
    const ctx = batchDraftContext();
    if (!ctx) return [];
    const { draft, project } = ctx;
    return project.tasks
      .filter((task) => {
        if (!draft.taskIds.has(task.id)) return false;
        if (task.is_batch) return false;
        // Already in THIS batch is nothing to add; in another batch the server would refuse.
        // Already batched is nothing to add: in THIS batch it is redundant, in another the server
        // refuses it. Either way it drops out of the draft on its own.
        if (task.batch_parent_id) return false;
        return true;
      })
      .map((task) => task.id);
  }

  /** Everything the commit would put in the batch — new tasks from rows, plus existing tasks. */
  function batchDraftCount() {
    if (!state.batchDraft) return 0;
    return state.batchDraft.rows.size + batchDraftTaskIds().length;
  }

  /** How many members the commit needs before it is allowed to run. */
  function batchDraftFloor() {
    return state.batchDraft?.membership ? 1 : 2;
  }

  /* ============================================================ T13: batch membership editing.
   *
   * Kaj's shape: "Clicking the status pill … should open the same UI as clicking a task, but batch
   * is already on. Clicking on more tasks adds them. Clicking already selected tasks removes them
   * from the batch. Clicking already tracked tasks outside the batch adds them to the batch."
   *
   * The popup opens pre-armed and closes to REVEAL the board — the same reveal idiom the modal's
   * Stuck drag uses (`closeCursorModal(); // reveal the task list`). What replaces the modal is a
   * banner: for as long as it is shown, a click on a task row means add-or-remove instead of
   * select, "Edit batch" goes back to the picker with every pick intact, and Done/Cancel or Escape
   * puts the board back. Nothing else about the board changes while it is on.
   *
   * Two shapes share the mode, and `batchEditTarget` is the one reading that tells them apart:
   *
   *  - **live** (`membership`) — the batch exists, so a board click is a server call and the board
   *    shows the result immediately. `memberIds` is the batch's own children.
   *  - **pending** — there is no batch yet, so a board click only marks the draft and the banner's
   *    Create batch is what writes it. `memberIds` is the draft's picks.
   */
  function batchEditTarget() {
    const ctx = batchDraftContext();
    if (!ctx || !ctx.draft.onBoard) return null;
    const { draft, project, subject } = ctx;
    if (draft.membership) {
      return {
        project,
        draft,
        batch: subject,
        subject,
        pending: false,
        memberIds: new Set(subject.batch_child_ids || []),
        // The picks made in the picker are not members yet; they show as picked, not as members.
        pickedIds: new Set(batchDraftTaskIds()),
      };
    }
    const picked = new Set(batchDraftTaskIds());
    return {
      project,
      draft,
      batch: null,
      subject,
      pending: true,
      memberIds: picked,
      pickedIds: picked,
    };
  }

  /**
   * Entered from "Choose tasks on the board", which is offered for BOTH a batch parent and a plain
   * task in batch mode. The draft already knows which shape this is, so this only reveals it.
   */
  function enterBatchMembershipEdit() {
    if (!state.batchDraft) return;
    state.batchDraft.onBoard = true;
    renderPane();
    (state.batchDraft.membership ? els.batchEditDone : els.batchEditCreate)?.focus();
  }

  /** Done / Cancel / Escape. Leaving the board leaves the flow, so the draft goes with it. */
  function exitBatchMembershipEdit() {
    if (!state.batchDraft) return;
    state.batchDraft = null;
    renderPane();
  }

  /** "Edit batch" — back to the picker the flow came from, draft and all. */
  function reopenBatchPicker() {
    const ctx = batchDraftContext();
    if (!ctx) {
      exitBatchMembershipEdit();
      return;
    }
    ctx.draft.onBoard = false;
    renderPane();
    openCursorWaitModal(ctx.project, ctx.subject);
  }

  function renderBatchEditBanner(project) {
    if (!els.batchEditBanner) return;
    const target = batchEditTarget();
    // A batch that dissolved under the mode (or a project switch) leaves nothing to edit. Drop the
    // mode rather than banner a batch that is no longer on the board.
    if (state.batchDraft?.onBoard && (!target || target.project.id !== project.id)) state.batchDraft = null;
    const active = !!target && target.project.id === project.id;
    els.batchEditBanner.hidden = !active;
    document.body.classList.toggle('batch-edit-active', active);
    if (!active) return;
    const { pending, draft } = target;
    const pendingCount = batchDraftCount();
    const memberCount = target.memberIds.size;
    if (els.batchEditLabel) els.batchEditLabel.textContent = pending ? 'New batch' : 'Editing batch';
    els.batchEditName.textContent = pending
      ? batchRawName(target.subject) || 'New batch'
      : batchDisplayName(target.batch);
    if (els.batchEditHint) {
      els.batchEditHint.textContent = pending
        ? 'Click the tasks that go in this batch · click a picked one to take it out'
        : 'Click a task to add it · click a member to remove it · drag by ⋮⋮';
    }
    // In the live shape the two numbers mean different things — what IS in the batch, and what the
    // picker has queued up for it — so they are never added together.
    els.batchEditCount.textContent = pending
      ? `${pendingCount} task${pendingCount === 1 ? '' : 's'} picked`
      : `${memberCount} task${memberCount === 1 ? '' : 's'}${pendingCount ? ` · ${pendingCount} to add` : ''}`;
    if (els.batchEditCreate) {
      els.batchEditCreate.hidden = false;
      els.batchEditCreate.disabled = pendingCount < batchDraftFloor();
      const verb = draft.membership ? 'Add to batch' : 'Create batch';
      els.batchEditCreate.textContent = pendingCount > 0 ? `${verb} (${pendingCount})` : verb;
    }
    if (els.batchEditPicker) els.batchEditPicker.hidden = false;
    // Anything still only in the draft is discarded by leaving, so say so.
    els.batchEditDone.textContent = pendingCount > 0 ? 'Cancel' : 'Done';
  }

  /** One click on one board row, while the mode is on. Add, remove, or a refusal that says why. */
  async function handleBatchEditClick(task) {
    const target = batchEditTarget();
    if (!target) {
      exitBatchMembershipEdit();
      return;
    }
    const { project, batch, subject, pending, draft } = target;
    // The subject is what the batch is being built around — it is never a row you click into it.
    // (When it is LOCKED it is already a member, and locked means locked on both surfaces.)
    if (task.id === subject.id) return;
    if (task.is_batch) {
      toast('A batch cannot go inside another batch.', true);
      return;
    }
    if (pending) {
      // No batch exists yet, so a click is a pick and nothing more — the whole set is written once,
      // by Create batch.
      if (draft.taskIds.has(task.id)) draft.taskIds.delete(task.id);
      else if (task.batch_parent_id) {
        toast('That task is already in another batch.', true);
        return;
      } else {
        draft.taskIds.add(task.id);
      }
      renderPane();
      return;
    }
    // The batch exists, so a board click is applied at once — but a task the PICKER queued up is
    // not a member yet, and clicking it takes it back out of the queue rather than calling anything.
    if (draft.taskIds.has(task.id) && task.batch_parent_id !== batch.id) {
      draft.taskIds.delete(task.id);
      renderPane();
      return;
    }
    if (task.batch_parent_id && task.batch_parent_id !== batch.id) {
      // The server refuses this too; saying so here keeps the refusal in the same gesture.
      toast('That task is already in another batch.', true);
      return;
    }
    try {
      if (task.batch_parent_id === batch.id) {
        const result = await api('DELETE', `/api/projects/${project.id}/batches/${batch.id}/members/${task.id}`);
        if (result && result.dissolved) {
          toast('Only one task left — the batch dissolved.');
          state.batchDraft = null;
        }
      } else {
        await api('POST', `/api/projects/${project.id}/batches/${batch.id}/members`, { task_ids: [task.id] });
      }
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  /**
   * T13: a batch parent's status pill is the NORMAL task pill — a `button.pill.pill-toggle` with an
   * icon and a `.pill-label` — driven by the derived aggregate instead of one task's own watch
   * state. Three deliberate properties:
   *
   *  - **`working` → the label `tracking` at RENDER time only.** `deriveBatchState`'s vocabulary
   *    (lib/batch_tasks.js) and `dataset.batchState` keep saying `working`, so the model and every
   *    check reading the dataset are untouched; only what a person reads changes.
   *  - **n/n lives INSIDE the pill.** The free-standing `.batch-count` span that used to sit beside
   *    the title is gone, so done/total is never rendered twice on one header.
   *  - **`LiveFeedUI.decoratePill` is never called on it.** A batch parent gets no livestream caret
   *    and no timer, in any state, however live the project is. Its children keep both — that
   *    parent/child split is the point of the ticket, not an accident of the parent having no
   *    binding of its own.
   */
  function buildBatchStatusPill(project, batch, aggregate) {
    const pill = document.createElement('button');
    pill.type = 'button';
    // The fraction counts ACTIVE children only — done + tracking + needs-input. A child that is a
    // manual wait, or has nothing set at all, is in neither half of it. Both numbers come straight
    // out of lib/batch_tasks.js so the board, the tray and the menu bar can never disagree about
    // what the fraction means; the pre-existing fields are the fallback for a state payload served
    // by a server that has not been restarted onto the new aggregate yet.
    const done = Number.isFinite(aggregate.counted_done) ? aggregate.counted_done : (aggregate.done_count || 0);
    const total = Number.isFinite(aggregate.counted_total) ? aggregate.counted_total : (aggregate.child_count || 0);
    // Display precedence: a manual override on the PARENT wins over everything the children say;
    // with no override and nothing active underneath, the batch shows the plain neutral eye an
    // untracked task shows; otherwise the derived aggregate drives it and the count rides along.
    const override = aggregate.override_status || null;
    const passive = aggregate.all_passive === undefined ? total === 0 : aggregate.all_passive === true;
    let showCount = false;
    let summary = `${done} of ${total} tracked ${total === 1 ? 'task' : 'tasks'} done`;
    if (override === 'done') {
      // The popup's "Set to done" — a plain green done pill with NO count, regardless of the
      // children; re-clicking the popup button turns it off. It rides the dedicated done_override
      // flag, SEPARATE from the checkbox tick (status 'done'), which crosses the note off but
      // never touches this pill.
      pill.className = 'pill pill-toggle finished batch-status';
      setPillContent(pill, CHECK_ICON_SVG, 'done');
      summary = 'Done — you set this batch to done yourself; Set to done in the popup turns it off';
    } else if (override === 'waiting') {
      // Set from the popup's "Waiting" — the parent alone, its children untouched. Exactly the pill
      // a manually-waiting task shows, right down to the elapsed-time label.
      pill.className = 'pill pill-toggle waiting batch-status';
      setPillContent(pill, HOURGLASS_ICON_SVG, formatWaiting(batch.waiting_since));
      summary = 'Waiting — you set this batch to waiting yourself';
    } else if (passive) {
      // Nothing under this batch is being tracked (every child is a manual wait or untouched), so
      // there is no progress to report and a "0/0" would be noise. Same pill an untracked task has.
      pill.className = 'pill pill-toggle monitor off batch-status';
      setPillContent(pill, EYE_ICON_SVG, 'monitor');
      summary = 'Nothing in this batch is being tracked yet';
    } else if (aggregate.status === 'needs_input') {
      showCount = true;
      if (aggregate.gate_kind === 'question') {
        pill.className = 'pill pill-toggle needsinput needsinput-question batch-status';
        setPillContent(pill, QUESTION_ICON_SVG, 'question');
      } else if (aggregate.gate_kind === 'permission') {
        pill.className = 'pill pill-toggle needsinput needsinput-permission batch-status';
        setPillContent(pill, PERMISSION_ICON_SVG, 'permission');
      } else {
        pill.className = 'pill pill-toggle needsinput batch-status';
        setPillContent(pill, ALERT_ICON_SVG, 'needs input');
      }
    } else if (aggregate.status === 'done') {
      showCount = true;
      pill.className = 'pill pill-toggle finished batch-status';
      setPillContent(pill, CHECK_ICON_SVG, 'done');
    } else if (aggregate.status === 'working') {
      showCount = true;
      pill.className = 'pill pill-toggle watching batch-status';
      setPillContent(pill, ROBOT_ICON_SVG, 'tracking');
    } else {
      // An open batch keeps the neutral base look — no status tint on the pill and none on the
      // header (D-R11). There is nothing being tracked yet, so there is no state to colour.
      showCount = true;
      pill.className = 'pill pill-toggle monitor off batch-status';
      setPillContent(pill, EYE_ICON_SVG, 'open');
    }
    if (showCount) {
      const count = document.createElement('span');
      count.className = 'batch-count';
      count.textContent = `${done}/${total}`;
      pill.appendChild(count);
    }
    pill.title = `Batch — ${summary}. Click to open tracking and edit which tasks are in it; ⌘-click to hide the batch's progress.`;
    // The same right-click menu a task's status pill carries, restricted to the one action a batch
    // parent can honour: clearing a manual override back to "whatever the children say". Each
    // override clears through its own field — `done_override` for Set-to-done, `status` for
    // Waiting. The derived states are deliberately menu-less: a batch parent has no watcher of its
    // own, so "clear"/"dismiss" would be aimed at nothing.
    if (override) {
      pill.title += ' Right-click to clear it.';
      attachTaskPillContextMenu(pill, project, batch, 'monitor', {
        dismiss: false,
        batchDoneOverride: override === 'done',
      });
    }
    // T13: opening from a BATCH pill pre-arms batch mode with this batch's current membership, so
    // the popup comes up with Batch already on and its action is "edit who is in it", not "create".
    pill.addEventListener('click', async (event) => {
      event.stopPropagation();
      await openCursorWaitModal(project, batch, { batchMembership: true });
    });
    return pill;
  }

  /**
   * The batch's display name. It lives in `manual_title` — the same header-headline field a
   * tracked task's manual title uses — while `text` is the batch's own note box. The `text`
   * fallback covers a payload from a server that hasn't run the one-time name migration yet.
   */
  function batchRawName(batch) {
    return (batch.manual_title || '').trim() || (batch.text || '').trim();
  }

  function batchDisplayName(batch) {
    return batchRawName(batch) || 'Untitled batch';
  }

  /**
   * T7: `Batch (n tasks)` is a DEFAULT, not a lock. Clicking the header name swaps it for an inline
   * input and the name typed there is patched onto the parent task's `manual_title` through the
   * ordinary `PATCH /api/projects/:id/tasks/:taskId`, so a renamed batch keeps the user's name from
   * then on. Enter or blur commits, Escape cancels.
   */
  function beginBatchTitleEdit(project, batch, titleEl) {
    if (!titleEl.isConnected) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'batch-title-input';
    input.value = batchRawName(batch);
    input.setAttribute('aria-label', 'Batch name');
    titleEl.replaceWith(input);
    let settled = false;
    const finish = async (commit) => {
      if (settled) return;
      settled = true;
      const next = input.value.trim();
      if (commit && next && next !== batchRawName(batch)) {
        await patchTask(project, batch, { manual_title: next });
        return; // patchTask refreshes, which rebuilds the header with the new name.
      }
      renderPane();
    };
    // Keystrokes inside the editor are the editor's own; the board's global shortcuts must not see
    // them (Escape closes menus, Enter can submit the new-task form).
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (event) => event.stopPropagation());
    input.focus();
    input.select();
  }

  /**
   * Start the same rename from OFF the row — the monitor popup's "Add Header" button. A batch has
   * no agent header to fill in, so "add a header to this" means "name it", and the name is the one
   * thing the title editor already owns. The row is live in the DOM by then (the popup closed onto
   * the board), so the editor is opened on the real title element rather than a rebuilt copy.
   */
  function beginBatchTitleEditOnBoard(project, batch) {
    const id = window.CSS && CSS.escape ? CSS.escape(batch.id) : batch.id;
    const titleEl = els.taskList?.querySelector(`.batch-item[data-id="${id}"] .batch-title`);
    if (titleEl) beginBatchTitleEdit(project, batch, titleEl);
  }

  function buildBatchItem(project, batch) {
    const li = document.createElement('li');
    li.className = 'task-item batch-item';
    li.dataset.id = batch.id;
    const aggregate = batch.batch_state || { status: 'open', child_count: 0, done_count: 0 };
    // The aggregate vocabulary is unchanged (open / working / done / needs_input) — T13 renames the
    // pill LABEL, never this.
    li.dataset.batchState = aggregate.status || 'open';
    // What the row is SHOWING is a second thing from what its children add up to. `batchState` above
    // stays the model's word (every reader of the dataset is untouched); these two hooks carry the
    // display, so the header band can never contradict the pill beside it:
    //  - `batchOverride` — the user set this batch's own status from the popup (Waiting / done).
    //  - `batch-passive` — nothing under it is tracked, so it shows the neutral eye and no tint.
    const override = aggregate.override_status || null;
    if (override) li.dataset.batchOverride = override;
    else if (aggregate.all_passive) li.classList.add('batch-passive');
    li.tabIndex = -1;
    // 'done'/'batch-done' (filled checkbox + crossed-off note) belong to the CHECKBOX tick alone
    // (status 'done'). Neither the aggregate nor the popup's Set-to-done override crosses anything
    // off — the aggregate already shows in the pill's n/n, and the override paints only the pill.
    if (batch.status === 'done') li.classList.add('done', 'batch-done');
    if (state.selectedTaskIds.has(batch.id)) li.classList.add('task-selected');
    // T7: the batch's own id is what this row reads for "progress hidden". Every child id is written
    // in the same pass (toggleBatchProgressHidden), so the two can never disagree.
    if (state.taskProgressHiddenIds.has(batch.id)) li.classList.add('task-progress-hidden');
    // T13: the batch currently being edited is the subject of the mode — marked so the board says
    // which batch the banner is talking about.
    if (batchEditTarget()?.subject.id === batch.id) li.classList.add('batch-edit-subject');

    /* A batch looks like a NORMAL task: a header line above (the same shape a tracked task's
     * agent header has — same columns, same type), then the task row itself:
     *
     *   ⌄ chevron │ ⧉ batch mark │ Name · Batch
     *   ⋮⋮ grip   │ ☐ checkbox   │ note box │ status pill + focus/stuck/backlog/context
     *
     * The chevron rides in the header's leading drag-spacer column (far left), the batch mark
     * sits where a platform logo sits (over the checkbox), and the name takes the headline slot. */
    const header = document.createElement('div');
    header.className = 'task-agent-hdr batch-item-header';
    // Disclosure control, far left: expands/collapses the child list below the row.
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'batch-toggle';
    const collapsed = state.collapsedBatchIds.has(batch.id);
    toggle.textContent = collapsed ? '›' : '⌄';
    toggle.title = collapsed ? 'Show the tasks in this batch' : 'Hide the tasks in this batch';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} batch ${batchDisplayName(batch)}`);
    const logo = document.createElement('span');
    logo.className = 'hdr-logo batch-hdr-logo';
    logo.innerHTML = BATCH_ICON_SVG;
    const title = document.createElement('span');
    title.className = 'hdr-title batch-title';
    title.textContent = batchDisplayName(batch);
    title.title = 'Click to rename this batch';
    title.addEventListener('click', (event) => {
      // Swallowed so the row's selection listener doesn't also fire — the same split the task text
      // already has (clicking text edits, clicking the row selects). A ⌘-click never reaches here:
      // the row's capture listener claims it for hide-progress first.
      event.stopPropagation();
      beginBatchTitleEdit(project, batch, title);
    });
    const dot = document.createElement('span');
    dot.className = 'hdr-dot';
    dot.textContent = '·';
    const plat = document.createElement('span');
    plat.className = 'hdr-plat';
    // The kind label carries the batch's full member count, completed members included.
    plat.textContent = `Batch · ${(batch.batch_child_ids || []).length}`;
    header.append(toggle, logo, title, dot, plat);

    // The batch's own task row, built from the same parts a task row is: grip + checkbox in the
    // shared gutter, then the note box, then the pill cluster.
    const main = document.createElement('div');
    main.className = 'task-item-main';
    const gutter = document.createElement('div');
    gutter.className = 'task-gutter';
    const drag = document.createElement('span');
    drag.className = 'task-drag batch-drag';
    drag.textContent = '⋮⋮';
    drag.title = 'Drag batch to reorder';
    const check = document.createElement('button');
    check.className = 'task-check';
    // The checkbox drives the batch's own MANUAL status — the same override the popup's "Set to
    // done" sets. Checking never touches a child; unchecking hands the row back to the children.
    check.title = batch.status === 'done' ? 'Mark as not done' : 'Mark as done';
    check.addEventListener('click', async () => {
      await patchTask(project, batch, { status: batch.status === 'done' ? 'todo' : 'done' });
    });
    gutter.append(drag, check);
    main.appendChild(gutter);

    // The note box is ordinary task text on the batch parent, editable through the ordinary
    // editor. An empty one stays BLANK (no placeholder) — the text cell keeps a minimum clickable
    // footprint (`.task-text` min-width) between the checkbox and the pill, with the text cursor.
    main.appendChild(buildTaskTextCell(project, batch));

    const pills = document.createElement('div');
    pills.className = 'task-item-pills';
    const monitorGroup = document.createElement('div');
    monitorGroup.className = 'monitor-group';
    monitorGroup.appendChild(buildBatchStatusPill(project, batch, aggregate));
    pills.appendChild(monitorGroup);
    // The popup's Stuck / Backlog / Focus / Context buttons patch the batch parent like any other
    // task, so the batch row builds the identical pill cluster from the identical code.
    appendRowExtraPills(pills, project, batch);
    main.appendChild(pills);
    markPillsUnderTitle(header, main, state.taskProgressHiddenIds.has(batch.id));

    const children = document.createElement('ul');
    children.className = 'batch-children';
    children.hidden = collapsed;
    const byId = new Map(visibleProjectTasks(project).map((task) => [task.id, task]));
    (batch.batch_child_ids || []).map((id) => byId.get(id)).filter(Boolean).forEach((task) => {
      const child = buildTaskItem(project, task);
      child.classList.add('batch-child');
      children.appendChild(child);
    });
    toggle.addEventListener('click', (event) => {
      event.stopPropagation();
      if (state.collapsedBatchIds.has(batch.id)) state.collapsedBatchIds.delete(batch.id);
      else state.collapsedBatchIds.add(batch.id);
      renderPane();
    });
    // Bound on the whole row like a task's, minus the nested child list — child rows carry their
    // own contextmenu listener and the event would bubble up here and open a second menu.
    li.addEventListener('contextmenu', (event) => {
      if (event.target.closest('.batch-children')) return;
      // Editable fields (the note editor, the rename input) keep the native editing menu.
      if (event.target.closest('input, textarea, [contenteditable]')) return;
      event.preventDefault();
      if (!state.selectedTaskIds.has(batch.id)) selectTask(batch.id, { force: true });
      openTaskContextMenu(event.clientX, event.clientY, project, batch);
    });
    li.append(header, main, children);
    // T8: a batch parent's hit area is its own full inset card — header, count, padding and the
    // gap around the nested list. Clicks inside .batch-children belong to the child rows, which
    // carry their own selection listener, so they are excluded here.
    attachRowSelection(li, batch.id, '.batch-children, .task-drag');

    // T7: ⌘-click on a batch hides the batch AND every child. Capture-phase for the same reason a
    // task row uses it — the click must be claimed before the title editor or a control sees it.
    // Capture runs OUTSIDE-IN, so this listener would otherwise steal a ⌘-click aimed at one child
    // row; clicks inside the nested list belong to that child's own listener.
    li.addEventListener('click', (event) => {
      if (event.target.closest('.batch-children')) return;
      // T13: while membership editing is on, a click on a batch's own header is not a membership
      // change — batches never nest — so it is swallowed rather than selecting the row underneath.
      if (batchEditTarget()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (batch.id !== batchEditTarget()?.subject.id) toast('A batch cannot go inside another batch.', true);
        return;
      }
      const platform = (window.orchestraDesktop || window.agentTaskTrackerDesktop)?.platform
        || window.navigator?.platform
        || '';
      if (!window.TaskInteractions.shouldToggleTaskProgressOnClick(event, platform)) return;
      event.preventDefault();
      event.stopPropagation();
      toggleBatchProgressHidden(batch);
    }, true);
    return li;
  }

  // Put `text` over a textarea's selection the way typing would. Through the browser's own editing
  // command, so the edit joins the native undo stack (⌘Z takes it back in one step) and fires the
  // ordinary `input` event; setRangeText + a dispatched `input` is the fallback where that command
  // is unavailable (the edit still lands, but is not undoable).
  function insertTextAtSelection(textarea, text) {
    textarea.focus();
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    if (inserted) return;
    textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // Shift+Control+Return on a `[ ]` line (TaskInteractions.todoLineContinuation) starts the next
  // checklist item. Returns false without touching the event on any other key or line, so the
  // caller's own handling of the key runs unchanged.
  function continueTodoLine(e, textarea) {
    if (!window.TaskInteractions.isTodoContinueKey(e)) return false;
    const edit = window.TaskInteractions.todoLineContinuation(
      textarea.value, textarea.selectionStart, textarea.selectionEnd
    );
    if (!edit) return false;
    e.preventDefault();
    insertTextAtSelection(textarea, edit.insert);
    return true;
  }

  /**
   * The row's text cell — the inline textarea editor while this task is being edited, its rich
   * display otherwise. Shared by ordinary task rows and a batch parent's own row, so the batch's
   * note box edits exactly the way task text does. The focus timeout runs after the caller has
   * appended the cell (renders are synchronous), so the editor lands connected and focusable.
   */
  function buildTaskTextCell(project, task) {
    if (state.editingTaskId !== task.id) return makeTaskDisplay(project, task);
    // The stored text changed under an editor the user has not touched: show the new text instead.
    if (state.editingTaskBaseText != null && task.text !== state.editingTaskBaseText
      && state.editingTaskDraft === state.editingTaskBaseDisplay) {
      const { display, bodies } = stripNoteBodies(task.text);
      state.editingTaskDraft = display;
      state.editingTaskNoteBodies = bodies;
      state.editingTaskBaseText = task.text;
      state.editingTaskBaseDisplay = display;
    }
    const input = document.createElement('textarea');
    input.rows = 1;
    input.spellcheck = true;
    input.value = state.editingTaskDraft != null ? state.editingTaskDraft : task.text;
    input.className = 'task-text-input';
    const finish = async (commit) => {
      const bodies = state.editingTaskNoteBodies;
      const openedChatTitle = state.editingTaskOpenedChatTitle;
      const untouched = state.editingTaskBaseDisplay != null && input.value === state.editingTaskBaseDisplay;
      state.editingTaskId = null;
      state.editingTaskDraft = null;
      state.editingTaskNoteBodies = null;
      state.editingTaskBaseText = null;
      state.editingTaskBaseDisplay = null;
      state.editingTaskOpenedChatTitle = null;
      const val = restoreNoteBodies(input.value.trim(), bodies);
      const directive = parseTitleDirective(val);
      // Nothing typed: never write the opening copy back over a newer stored text.
      if (untouched) {
        render();
      } else if (commit && directive) {
        const body = taskBodyFromText(val);
        if (body.chat_title !== undefined) {
          body.title_binding = titleBindingOf(task);
          // R18-4: the chat title when this editor opened; the server keeps a newer one if the directive repeats it.
          body.title_form_opened_with = typeof openedChatTitle === 'string' ? openedChatTitle : null;
        }
        await patchTask(project, task, body);
      } else if (commit && val !== task.text) {
        // An emptied editor commits too: clearing all the text and leaving keeps the box blank.
        await patchTask(project, task, { text: val });
      } else {
        render();
      }
    };
    input.addEventListener('input', () => {
      state.editingTaskDraft = input.value;
      fitTaskTextInputHeight(input);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        insertTabSpaces(input);
        state.editingTaskDraft = input.value;
        fitTaskTextInputHeight(input);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        wrapSelection(input, '**');
        return;
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'i' || e.key === 'I')) {
        e.preventDefault();
        wrapSelection(input, '*');
        return;
      }
      // On a `[ ]` line Shift+Control+Return continues the checklist (the `input` event it fires
      // keeps the draft and the height in step); on any other line it falls through to Shift+Return.
      if (continueTodoLine(e, input)) return;
      if (e.key === 'Enter' && e.shiftKey) return;
      if (e.key === 'Enter' && e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => {
      if (state.suppressTaskEditBlur) return;
      if (!input.isConnected) return;
      if (state.spellcheckContextMenuOpen) {
        state.pendingSpellcheckBlurFinish = () => {
          if (input.isConnected && !state.suppressTaskEditBlur) finish(true);
        };
        return;
      }
      finish(true);
    });
    setTimeout(() => {
      fitTaskTextInputHeight(input);
      input.focus();
      const len = input.value.length;
      input.setSelectionRange(len, len);
    }, 0);
    return input;
  }

  /**
   * An EMPTY text box leaves the pills nothing to follow, so on a row whose header has a title the
   * pill cluster starts directly under that title instead (`.pills-under-title` in style.css; the
   * exact offset is measured by alignPillsUnderTitle). The empty box shrinks to the gap between
   * the checkbox and the pill and stays the click target that opens the editor. Not for an open
   * editor, not without a header title, and not while every pill is hidden — that row keeps the
   * ordinary empty box, so hiding progress never shrinks its click target. Shared by task rows and
   * a batch parent's own row.
   */
  function markPillsUnderTitle(header, main, progressHidden) {
    if (!header || !header.querySelector('.hdr-title')) return;
    if (!main.querySelector(':scope > .task-text-empty')) return;
    const pills = main.querySelector(':scope > .task-item-pills');
    // Hidden progress collapses the monitor group (CSS); the other pills stay visible.
    const showing = pills && Array.from(pills.children).some(
      (el) => !progressHidden || !el.classList.contains('monitor-group')
    );
    if (showing) main.classList.add('pills-under-title');
  }

  function buildTaskItem(project, task) {
    const li = document.createElement('li');
    li.className = 'task-item';
    li.dataset.id = task.id;
    li.tabIndex = -1;
    if (task.status === 'done') li.classList.add('done');
    if (task.stuck) li.classList.add('is-stuck');

    const main = document.createElement('div');
    main.className = 'task-item-main';

    // Left icon column: on hover it reveals only a drag handle (⋮⋮) — delete and hide-progress
    // are no longer inline buttons; they live on the right-click menu and the ⌘ shortcuts.
    const gutter = document.createElement('div');
    gutter.className = 'task-gutter';

    const drag = document.createElement('span');
    drag.className = 'task-drag';
    drag.textContent = '⋮⋮';
    drag.title = 'Drag to reorder';

    const progressHidden = state.taskProgressHiddenIds.has(task.id);

    const check = document.createElement('button');
    check.className = 'task-check';
    check.title = task.status === 'done' ? 'Mark as not done' : 'Mark as done';
    check.addEventListener('click', async () => {
      // Un-checking hands the row back to whatever it still carries: a live watch or a preserved
      // manual wait return to 'waiting'; anything else is a plain todo. Checking is just 'done' —
      // the server keeps the watch running, so the pill never changes from a tick.
      const next = task.status === 'done'
        ? (taskHasWatcher(task) || task.waiting_since ? 'waiting' : 'todo')
        : 'done';
      await patchTask(project, task, { status: next });
    });

    gutter.append(drag, check);
    main.appendChild(gutter);

    if (progressHidden) li.classList.add('task-progress-hidden');
    // T13 membership edit mode: every task row says what a click on it will do. `member` is already
    // in the batch being edited (click removes it), `blocked` belongs to a DIFFERENT batch (click is
    // refused — a task is never silently moved), and a plain candidate joins on click.
    const rowBatchEdit = batchEditTarget();
    if (rowBatchEdit) {
      // In the pending shape the subject is an ordinary task row, not a batch card — it is the
      // batch-to-be, so it is marked and not clickable, the way a live batch's own card is. A
      // LOCKED subject (a tracked task, which joins its own batch as a member) is marked as both.
      const isSubject = task.id === rowBatchEdit.subject.id;
      const isMember = rowBatchEdit.memberIds.has(task.id) || rowBatchEdit.pickedIds.has(task.id);
      if (isSubject) li.classList.add('batch-edit-subject');
      else li.classList.add('batch-edit-candidate');
      if (isMember) li.classList.add('batch-edit-member');
      else if (!isSubject && task.batch_parent_id) li.classList.add('batch-edit-blocked');
    }
    if (state.selectedTaskIds.has(task.id)) {
      li.classList.add('task-selected');
      li.setAttribute('aria-current', 'true');
    }

    const pills = document.createElement('div');
    pills.className = 'task-item-pills';
    // The working/monitor pill keeps its own stable layout unit, independent of the other pills.
    const monitorGroup = document.createElement('div');
    monitorGroup.className = 'monitor-group';
    let monitorBtnRef = null;

    // Single "monitor" control. One pill with several looks:
    //  - nothing set   → neutral eye "monitor" (opens the picker)
    //  - agent watcher → blue robot "working" (auto-clears when done)
    //  - manual wait   → yellow hourglass "waiting" (you check it yourself)
    // Right-clicking an active pill clears it straight back to "monitor".
    // ⌘/Ctrl-click hides this task's progress (status pill + tint) as a shortcut; the gutter eye
    // (left column) is the primary hide/show control and brings it back.
    // The checkbox is DECOUPLED from the watch: ticking a task never changes its pill, so every
    // predicate below reads the watch fields and treats a checked ('done') task exactly like the
    // unchecked one — a checked task can carry a live watcher, a preserved manual wait, or a
    // finished/cancelled marker (the server keeps them all across the tick).
    const isChecked = task.status === 'done';
    const hasWatcher = taskHasWatcher(task);
    const onHold = window.TaskInteractions.taskOnHold(task);
    const isWaiting = task.status === 'waiting' || onHold || (isChecked && (hasWatcher || !!task.waiting_since));
    const isFinished = (task.status === 'todo' || isChecked) && !!task.watch_finished;
    // Cancelled: turn aborted before finishing. The discriminator (StateContract) is watch_finished
    // nulled + a retained completed_watch_tracking marked clear_cancelled. Mutually exclusive with
    // isFinished (needs watch_finished) and the live/waiting states (no watcher, no wait clock),
    // so it can't double-fire.
    const isCancelled =
      (task.status === 'todo' || isChecked) && !task.watch_finished && !hasWatcher && !onHold
      && !!(task.completed_watch_tracking && task.completed_watch_tracking.clear_cancelled === true);
    // In live mode a tracked task keeps the STANDARD status pill; it's just decorated with a caret
    // (expands the live-feed card) and, while working, a live timer — same pill, same sizing. The
    // expanded card is a separate element appended after the pills.
    const liveMode = !!(window.LiveFeedUI && LiveFeedUI.isLive(project));
    const liveTracked =
      !progressHidden && liveMode && !!(window.LiveFeedUI && LiveFeedUI.taskLiveBinding(task));
    // Always build the monitor pill — even for a done (crossed-out) task so it doesn't vanish when
    // you tick the checkbox. A checked task keeps whatever watch state it carries (tracking,
    // waiting, finished, cancelled — the predicates above read the watch fields, not the tick),
    // and only a task with none of those falls through to the neutral "monitor" eye.
    {
      const monitorBtn = document.createElement('button');
      monitorBtn.type = 'button';
      if (cloudCoworkUnobserved(task)) {
        monitorBtn.className = 'pill pill-toggle monitor';
        const unobservedBinding = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking;
        const nativeHubUntraceable = unobservedBinding?.source_kind === 'claude-hub-native-disk-tree';
        setPillContent(monitorBtn, EYE_ICON_SVG, nativeHubUntraceable ? 'not traceable' : 'unobserved');
        monitorBtn.title = unobservedBinding?.source_kind === 'claude-desktop-cowork-chrome'
          ? unobservedBinding.last_error || 'Keep Chat Watch running in Chrome signed in to the same Claude account.'
          : unobservedBinding?.provider === 'claude_cowork'
          ? 'Desktop Cowork activity is unavailable.'
          : unobservedBinding?.provider === 'grok' && unobservedBinding.source === 'ssh'
          ? 'Current Grok state is unavailable over SSH. Observation resumes when the remote source is readable again.'
          : unobservedBinding?.surface === 'design'
          ? 'Current Design state is unavailable. Keep the linked browser tab open; relink if you reopened it in another tab.'
          : unobservedBinding?.provider === 'chatgpt_desktop'
          ? 'Current ChatGPT conversation state is unavailable. Keep ChatGPT open and connected; observation resumes when its conversation source is available.'
          : 'Current cloud task state is unavailable. Open the task in Claude to reconnect observation.';
      } else if (isFinished && task.watch_finished.needs_input) {
        // The needs-input pill splits by gate kind when Orchestra can tell them apart. 'question' and
        // 'permission' get their own glyph + label; 'unknown'/absent keep today's generic pill exactly
        // (byte-identical). All three keep the `needsinput` base class so the hidden-state selectors
        // and the project roll-up still match.
        const gateKind = task.watch_finished.gate_kind;
        if (gateKind === 'question') {
          monitorBtn.className = 'pill pill-toggle needsinput needsinput-question';
          setPillContent(monitorBtn, QUESTION_ICON_SVG, 'question');
          monitorBtn.title = task.watch_finished.async_question === true
            ? 'Question awaiting your reply; agent may still be working. Click to open working; ⌘-click to hide progress; right-click to stop tracking.'
            : 'Agent stopped to ask you a question. Click to open working; ⌘-click to hide progress; right-click to dismiss.';
        } else if (gateKind === 'permission') {
          monitorBtn.className = 'pill pill-toggle needsinput needsinput-permission';
          // The SITE, when the gate names one (Claude in Chrome's "Allow Claude to use <host>"
          // card). Absent on every other permission gate, which keeps their pill byte-identical.
          const gateSite = String(task.watch_finished.gate_site || '').slice(0, 60);
          setPillContent(monitorBtn, PERMISSION_ICON_SVG,
            gateSite ? `permission · ${gateSite}` : 'permission');
          monitorBtn.title = gateSite
            ? `Agent stopped waiting for permission to use ${gateSite}. Click to open working; ⌘-click to hide progress; right-click to dismiss.`
            : 'Agent stopped waiting for permission to act. Click to open working; ⌘-click to hide progress; right-click to dismiss.';
        } else {
          monitorBtn.className = 'pill pill-toggle needsinput';
          setPillContent(monitorBtn, ALERT_ICON_SVG, 'needs input');
          monitorBtn.title =
            'Agent stopped and needs your input. Click to open working; ⌘-click to hide progress; right-click to dismiss.';
        }
      } else if (isFinished) {
        monitorBtn.className = 'pill pill-toggle finished';
        setPillContent(monitorBtn, CHECK_ICON_SVG, 'done');
        monitorBtn.title =
          'Agent finished. Click to open working; ⌘-click to hide progress; right-click to dismiss.';
      } else if (isCancelled) {
        monitorBtn.className = 'pill pill-toggle cancelled';
        setPillContent(monitorBtn, CANCEL_ICON_SVG, 'cancelled');
        monitorBtn.title =
          "Agent's turn was cancelled. Click to open working; ⌘-click to hide progress; right-click to dismiss.";
      } else if (isWaiting && hasWatcher) {
        monitorBtn.className = 'pill pill-toggle watching';
        setPillContent(monitorBtn, ROBOT_ICON_SVG, 'tracking');
        monitorBtn.title =
          'Tracking an agent — clears itself when it finishes. Click to change; ⌘-click to hide progress; right-click to clear.';
      } else if (isWaiting) {
        monitorBtn.className = 'pill pill-toggle waiting';
        setPillContent(monitorBtn, HOURGLASS_ICON_SVG, formatWaiting(onHold ? task.on_hold_since : task.waiting_since));
        monitorBtn.title = onHold
          ? 'Waiting — still linked to its chat: a new message there flips it back to working. Right-click to clear.'
          : 'Waiting — you check this one yourself. Click to switch to tracking; ⌘-click to hide progress; right-click to clear.';
      } else if (task.archived_watch_tracking) {
        monitorBtn.className = 'pill pill-toggle monitor';
        setPillContent(monitorBtn, EYE_ICON_SVG, 'archived link');
        monitorBtn.title = `${archivedWatchProduct(task.archived_watch_tracking)} tracking has been retired. Click to manage the archived link.`;
      } else {
        monitorBtn.className = 'pill pill-toggle monitor off';
        setPillContent(monitorBtn, EYE_ICON_SVG, 'monitor');
        monitorBtn.title =
          'Monitor this task — watch an agent (auto, clears itself) or just mark it waiting (manual). ⌘-click to hide progress.';
      }
      monitorBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await openCursorWaitModal(project, task);
      });
      if (isWaiting || isFinished || isCancelled) {
        attachTaskPillContextMenu(monitorBtn, project, task, 'monitor', {
          dismiss: (isFinished || isCancelled) && task.watch_finished?.async_question !== true,
        });
      }
      monitorBtnRef = monitorBtn;
    }

    // When progress is hidden, the whole monitor-group is CSS-hidden. The remaining pills
    // (focus/stuck/backlog) slide into the state pill's slot.
    if (monitorBtnRef) {
      // Live mode + tracked: decorate the standard pill with a caret (expands the live-feed card)
      // and, while working, a live timer. Same pill, same sizing — just two small additions.
      if (liveTracked && window.LiveFeedUI && LiveFeedUI.decoratePill) {
        LiveFeedUI.decoratePill(monitorBtnRef, project, task);
      }
      monitorGroup.appendChild(monitorBtnRef);
    }

    // Pill order, left → right: the monitor / "done" pill, then focus, stuck, backlog.
    if (monitorGroup.childElementCount > 0) pills.appendChild(monitorGroup);

    // focus / stuck / backlog / context — the same builder a batch header uses.
    appendRowExtraPills(pills, project, task);

    // Text
    main.appendChild(buildTaskTextCell(project, task));

    // Focus setup ("Focus +") now lives inside the monitor modal.

    // Pills ride on the right of the text row. Kept even while editing so the textarea stops at
    // the left edge of the left-most pill instead of expanding over them; the flex layout
    // (textarea flex:1/min-width:0, pills flex:0 0 auto) shrinks the box to leave room.
    if (pills.childElementCount > 0) main.appendChild(pills);

    // Expanded live-feed card — a full-width item that wraps UNDER the row; the pill stays inline.
    // Present only while this task is expanded (pill caret toggled); the poll adds/removes it.
    if (liveTracked) {
      const card = LiveFeedUI.buildCard(project, task);
      if (card) main.appendChild(card);
    }

    // Bound on the whole row for the same reason selection is (T8): the right-click menu is how a
    // multi-selection becomes a batch, so it has to be reachable from every point that can select.
    li.addEventListener('contextmenu', (e) => {
      // Editable fields keep the browser/Electron native spell-check and editing menu. In the
      // desktop app electron/main.cjs builds that menu from dictionarySuggestions/misspelledWord.
      if (e.target.closest('input, textarea, [contenteditable]')) return;
      e.preventDefault();
      if (!state.selectedTaskIds.has(task.id)) selectTask(task.id, { force: true });
      openTaskContextMenu(e.clientX, e.clientY, project, task);
    });

    // The auto-generated agent header (platform logo · chat title · platform · location · folder)
    // sits above the task's text box.
    const agentHeader = buildAgentHeader(project, task);
    markPillsUnderTitle(agentHeader, main, progressHidden);
    [agentHeader, main].forEach((el) => {
      if (el) li.appendChild(el);
    });

    // T8: the whole row selects — the agent header, the row's own padding, and (via the negative
    // inline margin on .task-list) the white project column out to its left/right edges. Clicks on
    // the text still open the editor, and the live-feed card keeps its own controls.
    attachRowSelection(li, task.id);

    // T13: registered BEFORE the progress-hide capture listener and using stopImmediatePropagation,
    // so while membership editing is on a click on this row means add-or-remove and nothing else —
    // not select, not open the editor, not toggle progress. The live-feed card keeps its own
    // surface, as it does for selection.
    li.addEventListener('click', (event) => {
      if (!batchEditTarget()) return;
      if (event.target.closest('.task-live-card')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      handleBatchEditClick(task);
    }, true);

    // Capture before descendants: command-clicking task text must toggle progress without first
    // opening the editor, and the same route must cover the auto header and every row control.
    li.addEventListener('click', (event) => {
      const platform = (window.orchestraDesktop || window.agentTaskTrackerDesktop)?.platform
        || window.navigator?.platform
        || '';
      if (!window.TaskInteractions.shouldToggleTaskProgressOnClick(event, platform)) return;
      event.preventDefault();
      event.stopPropagation();
      toggleTaskProgressHidden(task.id);
    }, true);

    return li;
  }

  // Everything inside a row that owns its own click: controls, links, editors, the task text
  // (opens the editor instead of selecting) and the live-feed card (its own surface).
  const ROW_SELECT_EXCLUDE =
    'button, a, input, textarea, pixel-bot, .task-text, .task-live-card, .task-gutter';

  /**
   * T8 hit area: bind row selection to the WHOLE row element rather than the inner text row, so
   * the agent header, the row padding and the full width of the white project column all select.
   * `extraExclude` lets a batch parent ignore clicks that belong to its nested child rows.
   */
  function attachRowSelection(rowEl, taskId, extraExclude = '') {
    const exclude = extraExclude ? `${ROW_SELECT_EXCLUDE}, ${extraExclude}` : ROW_SELECT_EXCLUDE;
    // T7: a shift-mousedown on a row is a selection gesture, not a text drag. Suppressing the
    // default stops the browser extending a document text selection across the rows in between —
    // the "highlights text instead of selecting" report. Editors keep native shift-selection.
    rowEl.addEventListener('mousedown', (event) => {
      if (!event.shiftKey || event.button !== 0) return;
      if (event.target.closest('input, textarea, [contenteditable]')) return;
      event.preventDefault();
    });
    rowEl.addEventListener('click', (event) => {
      if (event.target.closest(exclude)) return;
      // The agent header opens its editor on dblclick; without this the second click of that
      // double-click would deselect the row it just selected and the editor would open unselected.
      if (event.detail > 1) return;
      const platform = (window.orchestraDesktop || window.agentTaskTrackerDesktop)?.platform
        || window.navigator?.platform
        || '';
      const mode = window.TaskInteractions.taskSelectionMode(event, platform);
      // The header opens its own editor on dblclick. Its first click must SELECT, never toggle a
      // selected row off, or the row lands in the editor unselected — the flicker T8 names. The
      // detail guard above covers the second click; force covers an already-selected row.
      const onHeader = !!event.target.closest('.task-agent-hdr, .batch-item-header');
      selectTask(taskId, {
        range: mode === 'range',
        additive: mode === 'exact',
        force: onHeader,
      });
    });
  }

  // Board order for a range fill: every rendered, visible row top to bottom — batch parents and
  // their expanded children included, collapsed children excluded (they are not on screen).
  function orderedSelectableTaskIds() {
    if (!els.taskList) return [];
    return [...els.taskList.querySelectorAll('.task-item[data-id]')]
      .filter((li) => !li.closest('.batch-children[hidden]'))
      .map((li) => li.dataset.id)
      .filter(Boolean);
  }

  // Plain click remains single-select and moves the anchor. Plain SHIFT-click fills the ordered
  // range between the anchor and the clicked row, so clicking C then shift-clicking A selects
  // C, B, A. SHIFT+COMMAND-click toggles exactly the clicked row instead, so A and C can be
  // selected without B. Neither shift gesture moves the anchor — it stays where the last plain
  // click put it, which is what makes a range re-drag from the same origin predictable.
  function selectTask(taskId, opts = {}) {
    if (opts.range) {
      const ids = window.TaskInteractions.taskSelectionRangeIds(
        orderedSelectableTaskIds(),
        state.selectionAnchorId,
        taskId
      );
      if (ids.length) {
        state.selectedTaskIds = new Set(ids);
        state.selectedTaskId = taskId;
        if (!state.selectionAnchorId) state.selectionAnchorId = taskId;
      }
    } else if (opts.additive) {
      if (state.selectedTaskIds.has(taskId)) state.selectedTaskIds.delete(taskId);
      else state.selectedTaskIds.add(taskId);
      state.selectedTaskId = state.selectedTaskIds.has(taskId)
        ? taskId
        : [...state.selectedTaskIds].at(-1) || null;
    } else {
      const next = !opts.force && state.selectedTaskIds.size === 1 && state.selectedTaskIds.has(taskId) ? null : taskId;
      state.selectedTaskIds.clear();
      if (next) state.selectedTaskIds.add(next);
      state.selectedTaskId = next;
      // Only a plain selection moves the anchor; deselecting drops it.
      state.selectionAnchorId = next;
    }
    syncDesktopSelectedTaskShortcut();
    els.taskList.querySelectorAll('.task-item.task-selected').forEach((li) => {
      li.classList.remove('task-selected');
      li.removeAttribute('aria-current');
    });
    for (const selectedId of state.selectedTaskIds) {
      const li = els.taskList.querySelector(`.task-item[data-id="${window.CSS && CSS.escape ? CSS.escape(selectedId) : selectedId}"]`);
      if (li) {
        li.classList.add('task-selected');
        li.setAttribute('aria-current', 'true');
        if (selectedId === state.selectedTaskId && opts.focus) li.focus({ preventScroll: true });
        if (selectedId === state.selectedTaskId && opts.scroll) li.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  // Plain ↑/↓ — move the single selection one row, in the order the rows are DRAWN. That is the
  // same list a shift-click range fills, so a keyboard walk and a mouse range can never disagree
  // about what "the row below" is. The flat-array helper stays as the fallback for a board that
  // has not rendered yet (it is the pre-batch behaviour, and with batches on screen it would step
  // to a row that is somewhere else entirely — or to a collapsed child that is not on screen).
  function selectAdjacentVisibleTask(delta) {
    const project = getSelectedProject();
    if (!project) return;
    const ordered = orderedSelectableTaskIds();
    const nextId = ordered.length
      ? window.TaskInteractions.adjacentSelectableTaskId(ordered, state.selectedTaskId, delta)
      : window.TaskInteractions.adjacentVisibleTaskId(
        project,
        state.selectedTaskId,
        delta,
        state.showTaskBacklog
      );
    if (!nextId) return;
    selectTask(nextId, { force: true, focus: true, scroll: true });
  }

  /**
   * Shift+↑/↓ — Finder-style contiguous extension.
   *
   * The anchor is the row the last plain click/arrow landed on and it does NOT move; the "lead"
   * row (`state.selectedTaskId`) is what shift steps, and the selection is refilled as the ordered
   * range anchor→lead every time. That single rule gives both halves of the behaviour for free:
   * stepping away from the anchor grows the selection, stepping back toward it shrinks it, and
   * crossing the anchor flips the selection to the other side.
   *
   * Batch semantics fall out of `orderedSelectableTaskIds()`, which is the on-screen order: a
   * COLLAPSED batch contributes only its parent row, so extending across it selects the batch as
   * one thing; an EXPANDED batch contributes its parent and then its children, so extension walks
   * into the batch and picks up children one at a time in visual order. Either way the highlight
   * is exactly the set of rows between the two ends, which is what the range-fill click does.
   */
  function extendSelectionToAdjacentTask(delta) {
    const ordered = orderedSelectableTaskIds();
    if (!ordered.length) return;
    // Nothing to extend FROM yet (or the lead row has left the board): behave like a plain arrow,
    // which also plants the anchor for the next shift press.
    if (!state.selectedTaskId || !ordered.includes(state.selectedTaskId)) {
      selectAdjacentVisibleTask(delta);
      return;
    }
    // A stale anchor (its row was deleted, or its batch was collapsed out from under it) would
    // make the range fill degrade to a single select; re-plant it on the lead row instead.
    if (!state.selectionAnchorId || !ordered.includes(state.selectionAnchorId)) {
      state.selectionAnchorId = state.selectedTaskId;
    }
    const nextId = window.TaskInteractions.adjacentSelectableTaskId(ordered, state.selectedTaskId, delta);
    // Clamped at the ends of the board, so the first/last row is a stop, not a no-op that still
    // rewrites the selection.
    if (!nextId || nextId === state.selectedTaskId) return;
    selectTask(nextId, { range: true, focus: true, scroll: true });
  }

  // Toggle a task's "progress hidden" state (the gray overlay + no chip). Used by ⌘-click, the
  // chip's ⌘-click, and the right-click menu.
  function toggleTaskProgressHidden(taskId) {
    if (state.taskProgressHiddenIds.has(taskId)) state.taskProgressHiddenIds.delete(taskId);
    else state.taskProgressHiddenIds.add(taskId);
    writeTaskProgressHiddenIds(state.taskProgressHiddenIds);
    renderPane();
  }

  /**
   * T7: hiding a BATCH's progress hides the batch header's own pill and every child row with it,
   * in ONE write to the persisted set — a per-child loop through toggleTaskProgressHidden would
   * re-render and re-persist N+1 times (recon R9).
   *
   * The parent's own id is the source of truth: the batch is hidden when its id is in the set, and
   * the toggle SETS or CLEARS the whole group together. So a child that had been hidden on its own
   * before the batch was hidden comes back visible when the batch is unhidden. That is the honest
   * simple rule — the alternative (remembering a per-child prior state) would make the same gesture
   * mean different things on different rows with nothing on screen to explain why.
   */
  function toggleBatchProgressHidden(batch) {
    const ids = [batch.id, ...(batch.batch_child_ids || [])];
    const hide = !state.taskProgressHiddenIds.has(batch.id);
    for (const id of ids) {
      if (hide) state.taskProgressHiddenIds.add(id);
      else state.taskProgressHiddenIds.delete(id);
    }
    writeTaskProgressHiddenIds(state.taskProgressHiddenIds);
    renderPane();
  }

  // Delete a task (with undo support via the deleted-tasks stack). Shared by the right-click menu
  // and the ⌘+Delete shortcut — there is no inline trash button anymore.
  function taskForDeleteUndo(task) {
    const saved = { ...task };
    if (task.async_question) {
      // GET /api/state may show async question attention over a still-running watch. Never
      // POST that display-only status/marker back on undo.
      if (['todo', 'waiting', 'done'].includes(task.async_question.execution_status)) {
        saved.status = task.async_question.execution_status;
      }
      if (saved.watch_finished?.async_question === true) {
        const originalMarker = task.async_question.execution_watch_finished;
        saved.watch_finished = originalMarker ? { ...originalMarker } : null;
      }
      delete saved.async_question;
    }
    return saved;
  }

  async function deleteTask(project, task) {
    try {
      const taskIndex = project.tasks.findIndex((t) => t.id === task.id);
      const wasSelected = state.selectedTaskId === task.id;
      // Deterministic deletion focus: normally select the visible task immediately above.
      // Edge cases are intentional: deleting the first visible task selects the new first task
      // below it; deleting the only visible task clears selection.
      const nextSelectedId = wasSelected
        ? window.TaskInteractions.selectionAfterTaskDelete(
            project,
            task.id,
            state.showTaskBacklog
          )
        : state.selectedTaskId;
      await api('DELETE', `/api/projects/${project.id}/tasks/${task.id}`);
      state.deletedTasksStack.push({ task: taskForDeleteUndo(task), projectId: project.id, index: taskIndex });
      state.selectedTaskIds.delete(task.id);
      state.selectedTaskId = nextSelectedId;
      if (nextSelectedId) state.selectedTaskIds.add(nextSelectedId);
      syncDesktopSelectedTaskShortcut();
      await refresh();
      if (wasSelected && nextSelectedId) {
        selectTask(nextSelectedId, { force: true, focus: true, scroll: true });
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  /**
   * Delete several tasks in one gesture (⌘+Delete on a multi-selection, or the context menu's
   * "Delete n tasks"). Board order; one undo entry per task, exactly like single deletes, so ⌘Z
   * restores them one at a time. The next selection is the surviving task just above the topmost
   * deleted row (or the first survivor below when the selection started at the top).
   */
  async function deleteTasks(project, tasks) {
    if (!tasks.length) return;
    if (tasks.length === 1) return deleteTask(project, tasks[0]);
    const ids = new Set(tasks.map((t) => t.id));
    const ordered = project.tasks;
    const visibleIds = new Set(visibleProjectTasks(project).map((t) => t.id));
    const visible = (t) => visibleIds.has(t.id);
    const firstIdx = ordered.findIndex((t) => ids.has(t.id));
    let nextSelectedId = null;
    for (let i = firstIdx - 1; i >= 0; i--) {
      if (!ids.has(ordered[i].id) && visible(ordered[i])) { nextSelectedId = ordered[i].id; break; }
    }
    if (!nextSelectedId) {
      nextSelectedId = ordered.find((t) => !ids.has(t.id) && visible(t))?.id || null;
    }
    // Indices captured before anything is removed, so each undo entry restores to its original spot.
    const indexOf = new Map(ordered.map((t, i) => [t.id, i]));
    const failures = [];
    for (const task of tasks) {
      try {
        await api('DELETE', `/api/projects/${project.id}/tasks/${task.id}`);
        state.deletedTasksStack.push({ task: taskForDeleteUndo(task), projectId: project.id, index: indexOf.get(task.id) ?? 0 });
        state.selectedTaskIds.delete(task.id);
      } catch (err) {
        failures.push(err.message);
      }
    }
    state.selectedTaskIds = new Set(nextSelectedId ? [nextSelectedId] : []);
    state.selectedTaskId = nextSelectedId;
    syncDesktopSelectedTaskShortcut();
    await refresh();
    if (nextSelectedId) selectTask(nextSelectedId, { force: true, focus: true, scroll: true });
    if (failures.length) toast(failures[0], true);
  }

  async function createBatchFromSelection(project) {
    // BOARD order, not click order (D-R2): `project.tasks` is the board's own order, so selecting C
    // and then A still batches A before C. The selection Set is insertion-ordered and would give
    // click order — filtering the board is what keeps the batch reading the way the board reads.
    const selected = project.tasks.filter((task) => state.selectedTaskIds.has(task.id));
    if (selected.length < 2 || selected.some((task) => task.is_batch || task.batch_parent_id)) {
      toast('Select at least two unbatched tasks.', true);
      return;
    }
    // T7: the new-task text box is no longer the batch's name. No `text` is sent, so the server's
    // `Batch (${n} tasks)` fallback always names a board-created batch; the header is renamed
    // afterwards by clicking it, not by typing here first. The box is cleared whether or not
    // anything was in it — batching consumes the draft either way, so leaving a stale one behind
    // (today's behaviour when the box was empty of a *used* name) would be the surprise.
    const input = els.newTaskForm.querySelector('[name="text"]');
    try {
      const batch = await api('POST', `/api/projects/${project.id}/batches`, {
        task_ids: selected.map((task) => task.id),
      });
      if (input) input.value = '';
      state.selectedTaskIds = new Set([batch.id]);
      state.selectedTaskId = batch.id;
      syncDesktopSelectedTaskShortcut();
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  /**
   * Right-click → Remove from batch. The task survives; only the membership goes. The server's own
   * dissolve rule still applies — take the second-to-last child out and the batch itself is gone,
   * exactly as the delete path does it — so that outcome is reported rather than hidden.
   */
  async function removeTaskFromBatch(project, task) {
    if (!task.batch_parent_id) return;
    const batchId = task.batch_parent_id;
    try {
      const result = await api('DELETE', `/api/projects/${project.id}/batches/${batchId}/members/${task.id}`);
      if (result && result.dissolved) {
        toast('Only one task left — the batch dissolved.');
        if (state.batchDraft && state.batchDraft.subjectTaskId === batchId) state.batchDraft = null;
      }
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  // --- Auto TODO ---
  // A right-click on a bare `[ ]` line asks the server for one condensed TODO phrase about the
  // task's linked agent or process. The phrase lands only on that same line, proved by the text
  // being unchanged since the right-click: in the open editor (on its undo stack) or in the saved
  // text through a compare-and-swap. Any other outcome leaves the text unchanged and says why.
  let autoTodoMenuTarget = null;
  let autoTodoMenuToken = 0;
  let autoTodoLastContextTarget = null;

  function autoTodoTaskFor(taskId) {
    for (const project of state.data?.projects || []) {
      const task = (project.tasks || []).find((candidate) => candidate.id === taskId);
      if (task) return { project, task };
    }
    return null;
  }

  // Why Auto TODO cannot run for this task right now, or '' when it can.
  function autoTodoDisabledReason(task) {
    if (!task) return 'task not found';
    if (!(task.watch_tracking || task.cursor_tracking || task.paused_watch_tracking || task.completed_watch_tracking)) {
      return 'link an agent or process first';
    }
    return state.data?.auto_todo_available === true ? '' : 'choose an Auto Context tool in Settings';
  }

  function autoTodoMenuItem(task, target) {
    const reason = autoTodoDisabledReason(task);
    return { id: 'auto-todo', label: reason ? `Auto TODO (${reason})` : 'Auto TODO', disabled: !!reason,
      onClick: () => runAutoTodo(target) };
  }

  // The on-request switch, as last drawn in Settings or served with the board.
  const autoTodoManualOn = () => (appSettingsDrawn.settings.auto_todo_manual ?? state.data?.auto_todo_manual) !== false;

  // Tell the server which text box is open, so a TODO from a sent prompt waits for it to close
  // instead of being overwritten when the draft is saved.
  let autoTodoReportedEditing = null;
  function syncAutoTodoEditing() {
    const current = state.editingTaskId ? autoTodoTaskFor(state.editingTaskId) : null;
    const key = current ? `${current.project.id}/${current.task.id}` : null;
    if (key === autoTodoReportedEditing) return;
    const previous = autoTodoReportedEditing;
    autoTodoReportedEditing = key;
    const report = (path, editing) => api('POST', `/api/projects/${path}/auto-todo/editing`, { editing })
      .then(() => { if (!editing) refresh({ preserveTaskList: true }).catch(() => {}); }).catch(() => {});
    if (previous) report(previous.replace('/', '/tasks/'), false);
    if (key) report(key.replace('/', '/tasks/'), true);
  }

  // Ctrl+. : in the open editor, fill the empty `[ ]` line under the cursor; on a selected task,
  // tick the first unchecked TODO and add the new one under it.
  async function runAutoTodoShortcut() {
    if (!autoTodoManualOn()) { toast('Auto TODO on request is turned off in Settings.', true); return; }
    const input = document.activeElement;
    if (input instanceof HTMLTextAreaElement && input.classList.contains('task-text-input')) {
      const target = autoTodoEditorTarget(input);
      if (!target) { toast('Put the cursor on an empty [ ] line, or close the editor to add a new line.', true); return; }
      const reason = autoTodoDisabledReason(autoTodoTaskFor(target.taskId)?.task);
      if (reason) { toast(`Auto TODO: ${reason}.`, true); return; }
      await runAutoTodo(target);
      return;
    }
    const found = state.selectedTaskId ? autoTodoTaskFor(state.selectedTaskId) : null;
    if (!found) { toast('Select a task first.', true); return; }
    const reason = autoTodoDisabledReason(found.task);
    if (reason) { toast(`Auto TODO: ${reason}.`, true); return; }
    toast('Auto TODO: writing…');
    try {
      const result = await api('POST', `/api/projects/${found.project.id}/tasks/${found.task.id}/auto-todo/append`);
      toast(result.held ? 'Auto TODO will be added when you close the text box.' : 'Auto TODO added.');
      await refresh({ preserveTaskList: true });
    } catch (err) {
      toast(err.message, true);
    }
  }

  // The `[ ]` line under a right-click in the open task editor (there is only ever one), or null.
  function autoTodoEditorTarget(element) {
    if (!autoTodoManualOn()) return null;
    if (!(element instanceof HTMLTextAreaElement) || !element.classList.contains('task-text-input')) return null;
    const found = state.editingTaskId ? autoTodoTaskFor(state.editingTaskId) : null;
    const target = found && window.AutoTodoText.autoTodoTarget(element.value, element.selectionStart);
    return target ? { ...target, source: 'draft', projectId: found.project.id, taskId: found.task.id } : null;
  }

  // The rendered `[ ]` line under a right-click on a task row, or null. Display lines are the
  // saved text's lines, one element each.
  function autoTodoDisplayTarget(project, task, element) {
    if (!autoTodoManualOn()) return null;
    const lineEl = element?.closest?.('.task-line');
    const wrap = lineEl?.parentElement;
    if (!wrap?.classList.contains('task-text-rich') || wrap.closest('[data-id]')?.dataset.id !== task.id) return null;
    const lineIndex = [...wrap.children].indexOf(lineEl);
    const lineText = String(task.text || '').split('\n')[lineIndex];
    if (lineText == null || !window.AutoTodoText.TODO_LINE_RE.test(lineText)) return null;
    return { lineIndex, lineText, leadingBlankLines: 0, snapshot: String(task.text || ''), source: 'saved',
      projectId: project.id, taskId: task.id };
  }

  const AUTO_TODO_CHANGED = 'The text changed before Auto TODO finished, so it was left unchanged.';

  function applyAutoTodoToEditor(target, phrase) {
    // A saved-line request has no draft snapshot to prove the line against.
    if (target.source !== 'draft') return 'The text box was opened before Auto TODO finished, so the text was left unchanged.';
    const input = document.querySelector('textarea.task-text-input');
    const value = input ? input.value : state.editingTaskDraft;
    const plan = window.AutoTodoText.planAutoTodo(value, target, phrase);
    if (!plan.ok) return AUTO_TODO_CHANGED;
    if (!input) {
      state.editingTaskDraft = plan.value;
      render();
      return true;
    }
    const { selectionStart, selectionEnd } = input;
    let inserted = false;
    if (document.activeElement === input) {
      // insertText keeps the change on the editor's own undo stack (Cmd-Z removes it).
      input.setSelectionRange(plan.start, plan.end);
      try { inserted = document.execCommand('insertText', false, plan.replacement); } catch { inserted = false; }
    }
    if (!inserted) input.setRangeText(plan.replacement, plan.start, plan.end);
    const shift = (offset) => window.AutoTodoText.shiftOffset(offset, plan.start, plan.end, plan.replacement.length);
    input.setSelectionRange(shift(selectionStart), shift(selectionEnd));
    state.editingTaskDraft = input.value;
    fitTaskTextInputHeight(input);
    return true;
  }

  async function applyAutoTodoToSaved(target, result) {
    try { await refresh(); } catch { /* the apply below still compares against the server's text */ }
    const found = autoTodoTaskFor(target.taskId);
    if (!found || found.project.id !== target.projectId) {
      return 'The task changed before Auto TODO finished, so the text was left unchanged.';
    }
    const saved = String(found.task.text || '');
    let next = null;
    if (target.source === 'draft') {
      // The editor showed note bodies folded, and saving trimmed the draft at both ends.
      const { display, bodies } = stripNoteBodies(saved);
      const plan = window.AutoTodoText.planAutoTodo(display, target, result.phrase, { committed: true });
      next = plan.ok ? restoreNoteBodies(plan.value, bodies) : null;
    } else {
      const plan = window.AutoTodoText.planAutoTodo(saved, target, result.phrase);
      next = plan.ok ? plan.value : null;
    }
    if (!next) return AUTO_TODO_CHANGED;
    try {
      await api('POST', `/api/projects/${target.projectId}/tasks/${target.taskId}/auto-todo/apply`,
        { expected_text: saved, text: next, binding_hash: result.binding_hash });
    } catch (err) {
      return err.message;
    }
    await refresh();
    return true;
  }

  async function runAutoTodo(target) {
    toast('Auto TODO: writing…');
    let result;
    try {
      result = await api('POST', `/api/projects/${target.projectId}/tasks/${target.taskId}/auto-todo`,
        { line_text: target.lineText });
    } catch (err) {
      toast(err.message, true);
      return;
    }
    const outcome = state.editingTaskId === target.taskId
      ? applyAutoTodoToEditor(target, result.phrase)
      : await applyAutoTodoToSaved(target, result);
    if (outcome === true) toast('Auto TODO added.');
    else toast(outcome, true);
  }

  // The browser's own menu cannot take an extra item, so a `[ ]` line gets this page's text menu,
  // with the standard edit actions beside Auto TODO. Focus stays in the editor throughout.
  function autoTodoTextMenuItems(input, target) {
    const found = autoTodoTaskFor(target.taskId);
    const edit = (command) => () => {
      input.focus();
      document.execCommand(command);
    };
    return [
      autoTodoMenuItem(found?.task, target),
      { id: 'text-cut', label: 'Cut', onClick: edit('cut') },
      { id: 'text-copy', label: 'Copy', onClick: edit('copy') },
      {
        id: 'text-paste',
        label: 'Paste',
        onClick: async () => {
          input.focus();
          try {
            document.execCommand('insertText', false, await navigator.clipboard.readText());
          } catch {
            toast('The browser blocked clipboard access. Paste with the keyboard shortcut.', true);
          }
        },
      },
      { id: 'text-select-all', label: 'Select all', onClick: () => { input.focus(); input.select(); } },
    ];
  }

  // Runs first for every right-click. In the desktop app it hands the native menu its Auto TODO
  // state synchronously (null when the line does not qualify), so that menu never reads a stale
  // answer. In a browser it opens the text menu above for a `[ ]` line and leaves others alone.
  function setupAutoTodoContextMenu() {
    document.addEventListener('keydown', (event) => {
      if (event.key !== '.' || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      runAutoTodoShortcut();
    }, true);
    document.addEventListener('contextmenu', (event) => {
      autoTodoLastContextTarget = event.target;
      const target = autoTodoEditorTarget(event.target);
      autoTodoMenuTarget = target;
      const bridge = window.orchestraDesktop || window.agentTaskTrackerDesktop;
      if (bridge && typeof bridge.setAutoTodoMenuState === 'function') {
        autoTodoMenuToken += 1;
        const reason = target ? autoTodoDisabledReason(autoTodoTaskFor(target.taskId)?.task) : '';
        bridge.setAutoTodoMenuState(target ? { token: autoTodoMenuToken, enabled: !reason, reason } : null);
        return;
      }
      if (!target) return;
      event.preventDefault();
      openTaskActionMenu(event.clientX, event.clientY, autoTodoTextMenuItems(event.target, target),
        { label: 'Text actions', keepFocus: true });
    }, true);
  }

  function openTaskActionMenu(x, y, items, options = {}) {
    closeTaskContextMenu();
    const menu = document.createElement('div');
    menu.className = 'task-context-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', options.label || 'Task actions');
    items.forEach(({ id, label, onClick, danger, disabled }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.tabIndex = -1;
      if (id) btn.dataset.action = id;
      btn.className = 'task-context-menu-item' + (danger ? ' danger' : '');
      btn.textContent = label;
      btn.disabled = !!disabled;
      // A text menu acts on an open editor: pressing an item must not take its focus or selection.
      if (options.keepFocus) btn.addEventListener('mousedown', (event) => event.preventDefault());
      btn.addEventListener('click', () => {
        closeTaskContextMenu();
        onClick();
      });
      menu.appendChild(btn);
    });
    document.body.appendChild(menu);
    // Keep the menu on-screen (nudge it in from the right/bottom edges).
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 8);
    const top = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    state.taskContextMenuEl = menu;
    state.taskContextMenuTriggerEl = options.trigger || null;
    state.taskContextMenuTriggerEl?.setAttribute('aria-expanded', 'true');
    if (options.keepFocus) menu.dataset.keepFocus = 'true';
    else requestAnimationFrame(() => menu.querySelector('[role="menuitem"]:not(:disabled)')?.focus());
    // Defer the dismiss listeners so this same click/contextmenu doesn't immediately close it.
    setTimeout(() => {
      document.addEventListener('mousedown', onTaskContextMenuAway, true);
      document.addEventListener('keydown', onTaskContextMenuKey, true);
    }, 0);
  }

  // The row menu keeps its existing Hide/Show progress and Delete actions. Pill-specific menus use
  // the same accessible menu primitive so every former bottom-X action stays available in context.
  function openTaskContextMenu(x, y, project, task) {
    const hidden = state.taskProgressHiddenIds.has(task.id);
    const selected = project.tasks.filter((candidate) => state.selectedTaskIds.has(candidate.id));
    const canBatch = selected.length >= 2 && selected.every((candidate) => !candidate.is_batch && !candidate.batch_parent_id);
    const items = [
      {
        id: hidden ? 'show-progress' : 'hide-progress',
        label: hidden ? 'Show progress' : 'Hide progress',
        // Same fan-out as ⌘-click, so the menu and the gesture cannot disagree on a batch.
        onClick: () => (task.is_batch ? toggleBatchProgressHidden(task) : toggleTaskProgressHidden(task.id)),
      },
    ];
    const destinations = state.data.projects.filter(candidate => candidate.id !== project.id);
    if (destinations.length) {
      items.push({
        id: 'move-task',
        label: 'Move to project…',
        onClick: () => openTaskActionMenu(x, y, destinations.map(destination => ({
          label: destination.name,
          onClick: () => moveTaskToProject(project.id, task.id, destination.id),
        })), { label: 'Move to project' }),
      });
    }
    if (canBatch) {
      items.push({
        id: 'batch-tasks',
        label: 'Batch',
        onClick: () => createBatchFromSelection(project),
      });
    }
    // The way OUT of a batch that isn't deletion: the task keeps its board position and everything
    // it is tracking, it just stops being a member. Not offered on the batch parent itself — a
    // parent leaves by dissolving, which is what removing its second-to-last child already does.
    // A right-click on a saved bare `[ ]` line offers Auto TODO for that line.
    const autoTodoTarget = autoTodoDisplayTarget(project, task, autoTodoLastContextTarget);
    if (autoTodoTarget) items.unshift(autoTodoMenuItem(task, autoTodoTarget));
    if (task.batch_parent_id) {
      items.push({
        id: 'remove-from-batch',
        label: 'Remove from batch',
        onClick: () => removeTaskFromBatch(project, task),
      });
    }
    // Right-clicking inside a multi-selection deletes the whole selection; a right-click on an
    // unselected row collapsed the selection to that row before this menu opened, so `selected`
    // containing the clicked task is exactly "the menu is acting on the selection".
    const deleteWholeSelection = selected.length > 1 && selected.some((candidate) => candidate.id === task.id);
    items.push({
      id: 'delete-task',
      label: deleteWholeSelection ? `Delete ${selected.length} tasks` : 'Delete task',
      danger: true,
      onClick: () => (deleteWholeSelection ? deleteTasks(project, selected) : deleteTask(project, task)),
    });
    openTaskActionMenu(
      x,
      y,
      items,
      { label: 'Task actions' }
    );
  }

  async function moveTaskToProject(projectId, taskId, destinationProjectId) {
    const destination = state.data.projects.find(project => project.id === destinationProjectId);
    try {
      await api('POST', `/api/projects/${projectId}/tasks/${taskId}/move`, {
        destination_project_id: destinationProjectId,
      });
      toast(`Moved to ${destination?.name || 'project'}`);
    } catch (err) {
      toast(err.message, true);
    }
    await refresh();
  }

  function closeTaskContextMenu(options = {}) {
    const trigger = state.taskContextMenuTriggerEl;
    if (state.taskContextMenuEl) {
      state.taskContextMenuEl.remove();
      state.taskContextMenuEl = null;
      state.taskContextMenuTriggerEl = null;
      trigger?.setAttribute('aria-expanded', 'false');
      document.removeEventListener('mousedown', onTaskContextMenuAway, true);
      document.removeEventListener('keydown', onTaskContextMenuKey, true);
    }
    if (options.restoreFocus && trigger?.isConnected) trigger.focus();
  }

  function onTaskContextMenuAway(e) {
    if (state.taskContextMenuEl && !state.taskContextMenuEl.contains(e.target)) closeTaskContextMenu();
  }

  function onTaskContextMenuKey(e) {
    if (!state.taskContextMenuEl) return;
    // The editor keeps focus under a text menu, so typing simply goes on; Escape closes only the menu.
    if (state.taskContextMenuEl.dataset.keepFocus === 'true') {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
      }
      closeTaskContextMenu();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeTaskContextMenu({ restoreFocus: true });
      return;
    }
    if (e.key === 'Tab') {
      closeTaskContextMenu();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = [...state.taskContextMenuEl.querySelectorAll('[role="menuitem"]')];
    if (items.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const currentIndex = items.indexOf(document.activeElement);
    let nextIndex;
    if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = items.length - 1;
    else if (e.key === 'ArrowDown') nextIndex = (currentIndex + 1 + items.length) % items.length;
    else nextIndex = (currentIndex - 1 + items.length) % items.length;
    items[nextIndex].focus();
  }

  // ⌘+Delete — delete the whole selection (via the shared delete helpers, so undo still works).
  function deleteSelectedTask() {
    const project = getSelectedProject();
    if (!project) return;
    const selected = project.tasks.filter((t) => state.selectedTaskIds.has(t.id));
    if (selected.length > 1) {
      deleteTasks(project, selected);
      return;
    }
    const task = project.tasks.find((t) => t.id === state.selectedTaskId);
    if (task) deleteTask(project, task);
  }

  /**
   * ⌘+↑ / ⌘+↓ — move the selected row one place and persist it.
   *
   * `taskMoveOrderPlan` decides WHAT that means (see its contract): a top-level row and a batch
   * parent both move in top-level order and are sent as a full permutation; a batch child moves
   * inside its own batch and is sent to the membership route instead, because its position lives
   * in `batch_child_ids`, not in the flat task array. A plan of `null` is a no-op — the top of the
   * board, the bottom of the board, or either end of a batch — and deliberately fires no request,
   * so an arrow key at a boundary can no longer produce an error toast.
   */
  async function moveSelectedTask(delta) {
    const project = getSelectedProject();
    if (!project) return;
    const plan = window.TaskInteractions.taskMoveOrderPlan(
      project,
      state.selectedTaskId,
      delta,
      state.showTaskBacklog
    );
    if (!plan) return;
    try {
      if (plan.kind === 'batch-member') {
        await api('POST', `/api/projects/${project.id}/batches/${plan.batchId}/members`, {
          task_ids: [plan.taskId],
          index: plan.index,
        });
      } else {
        await api('POST', `/api/projects/${project.id}/tasks/reorder`, { ids: plan.ids });
      }
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function patchTask(project, task, patch) {
    try {
      await api('PATCH', `/api/projects/${project.id}/tasks/${task.id}`, patch);
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Dismiss the green "agent finished" state → back to plain monitor.
  async function ackFinished(project, task) {
    try {
      await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-ack`);
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  // Show the green "done" pill without crossing out the task.
  async function markWatchDone(project, task) {
    try {
      await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-complete`);
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  async function runTaskFocus(project, task) {
    try {
      const result = await api('POST', `/api/projects/${project.id}/tasks/${task.id}/focus`);
      if (!result.ok) {
        toast(result.error || 'Task focus failed', true);
      } else if (result.error) {
        toast(`Warning: ${result.error}`, true);
      }
    } catch (err) {
      toast(err.message, true);
    }
  }

  function openTaskFocusModal(project, task) {
    taskFocusContext = { projectId: project.id, taskId: task.id };
    els.taskFocusTaskText.textContent = taskTextForPreview(task.text);
    renderWorkspaceItems(els.taskFocusForm, getTaskFocusItems(task));
    els.taskFocusClear.hidden = getTaskFocusCommands(task).length === 0;
    const focusTargetOptions = els.taskFocusForm.querySelector('[data-focus-target-options]');
    if (focusTargetOptions) focusTargetOptions.hidden = true;
    els.taskFocusModal.hidden = false;
    setTimeout(() => {
      const firstInput = els.taskFocusForm.querySelector('[data-workspace-field]');
      firstInput?.focus();
    }, 0);
  }

  function closeTaskFocusModal() {
    els.taskFocusModal.hidden = true;
    taskFocusContext = null;
    els.taskFocusTaskText.textContent = '';
    const container = els.taskFocusForm.querySelector('[data-workspace-items]');
    if (container) container.innerHTML = '';
    const focusTargetOptions = els.taskFocusForm.querySelector('[data-focus-target-options]');
    if (focusTargetOptions) focusTargetOptions.hidden = true;
  }

  /**
   * `options.keepBatchDraft` is the one closing that is not an exit: "Choose tasks on the board"
   * closes this popup to REVEAL the board, and the batch being built has to survive the handover
   * (and the trip back through "Edit batch"). Every other closing ends the flow.
   */
  function closeCursorModal(options = {}) {
    stopCursorModalAutoRefresh();
    els.cursorRunModal.hidden = true;
    cursorModalContext = null;
    if (!options.keepBatchDraft && state.batchDraft && !state.batchDraft.onBoard) state.batchDraft = null;
    // Drop the reconciler's node cache: the next opening is a different task (different "Tracked
    // by" labels, different batch selection) and must not reuse this one's rows.
    resetWatchRowsRender();
  }

  // Manual provider + title entry. Persists the same task.title_provider / manual_title fields a
  // watcher would set, so watching an agent later overwrites whatever the user typed here.
  /**
   * The chat-title box grows to its content instead of clipping it. An auto-generated title (a
   * watcher writes whatever the agent called the conversation) is regularly longer than the board
   * header can show — the header ellipsizes it — and this modal is where you come to read the whole
   * thing, so a one-line box that hides the tail is the wrong shape. Capped by `max-height` in CSS,
   * past which it scrolls.
   *
   * Sizing needs the element to be laid out, so it runs after the modal is un-hidden; measuring a
   * `hidden` element gives scrollHeight 0 and would collapse the box.
   */
  function fitAddTitleTextHeight() {
    const box = els.addTitleText;
    if (!box || els.addTitleModal.hidden) return;
    const minPx = parseFloat(getComputedStyle(box).minHeight) || 0;
    box.style.height = '0px';
    // The box is `border-box`, so `height` has to cover the borders too — `scrollHeight` counts the
    // content and padding only. Collapsed to 0 above, the difference between offset and client
    // height IS the border, so this measures rather than hard-codes it. One pixel short here and a
    // scrollbar appears on a title that actually fits.
    const borders = box.offsetHeight - box.clientHeight;
    box.style.height = `${Math.max(minPx, box.scrollHeight + borders)}px`;
  }

  // The watch binding a header edit is issued against: the server marks only that binding's native IDE
  // title as user-edited, so an edit that lands after a relink never blocks the new binding's title (R17-6).
  function titleBindingOf(task) {
    const w = task.watch_tracking || task.paused_watch_tracking || task.completed_watch_tracking || null;
    return w ? { session_id: String(w.session_id || w.conversation_id || ''), linked_at: String(w.linked_at || '') } : null;
  }

  function openAddTitleModal(project, task) {
    addTitleContext = { projectId: project.id, taskId: task.id, titleBinding: titleBindingOf(task) };
    // Open on what the header is already showing. For a tracked process that means the three values
    // the header derives from the watch (provider "Terminal process", the WHOLE command as the
    // title — the header ellipsizes it, this field keeps it entire so an edit starts from the real
    // command — and the terminal platform) plus the workspace name L01 resolved into
    // manual_location. All four stay editable, and saving writes them onto the task, where the
    // header's own precedence then reads them back instead of the watch defaults.
    const tracking =
      getTaskWatchTracking(task) ||
      task.paused_watch_tracking ||
      task.completed_watch_tracking ||
      null;
    const isProcess =
      (task.provider_kind || '').trim() === 'process' || !!(tracking && tracking.kind === 'process');
    const defaults = processHeaderDefaults(tracking, isProcess);
    els.addTitleProvider.value = (task.title_provider || '').trim() || defaults.provider;
    els.addTitleText.value = (task.chat_title || task.title || '').trim() || defaults.title;
    // R18-4: the value the chat-title field opened on. Saving it unchanged is not an edit, and the server keeps a
    // chat title that changed while the form was open (a native IDE title that landed, an IDE rename).
    addTitleContext.titleOpenedWith = els.addTitleText.value;
    els.addTitleLocation.value = (task.manual_location || '').trim();
    addTitleSurface = (task.surface_kind || '').trim() || defaults.surface;
    addTitlePressStartedInside = false;
    renderAddTitlePlatformPicker();
    els.addTitleModal.hidden = false;
    fitAddTitleTextHeight();
    setTimeout(() => els.addTitleProvider.focus(), 0);
  }

  function closeAddTitleModal() {
    els.addTitleModal.hidden = true;
    addTitleContext = null;
    els.addTitleProvider.value = '';
    els.addTitleText.value = '';
    // Drop the grown height with the value, so the next opening measures from scratch rather than
    // inheriting the last title's box.
    els.addTitleText.style.height = '';
    els.addTitleLocation.value = '';
    addTitleSurface = '';
    addTitlePressStartedInside = false;
    renderAddTitlePlatformPicker();
  }

  // The task's HEADER headline — the line the board shows above the task row — in exactly the
  // precedence buildAgentHeader uses: the user's own manual title wins, then the browser chat's
  // LIVE auto-name, then the one-shot chat_title seeded at watch-link. '' when there is no header.
  function taskHeaderTitle(task) {
    return (
      String(task?.manual_title || '').trim() ||
      String(task?.live_chat_title || '').trim() ||
      String(task?.chat_title || '').trim()
    );
  }

  // --- Context note modal ---
  // A short label for a task — its header if it has one, else its own text — so you know which
  // task you are looking at. Shared by the context-note subtitle and the watch picker's
  // "Tracked by …" badge.
  function taskContextLabel(task) {
    const title = taskHeaderTitle(task) || String(task.title || '').trim();
    if (title) return title;
    return taskTextForPreview(task.text || '');
  }

  function contextNoteModalTarget() {
    if (!contextNoteContext) return {};
    const project = state.data.projects.find((p) => p.id === contextNoteContext.projectId);
    const task = project ? project.tasks.find((t) => t.id === contextNoteContext.taskId) : null;
    return { project, task };
  }

  // Flip between reading (rendered markdown) and editing (raw textarea). The Close button stays
  // visible in both; Edit shows while reading, Save/Cancel while editing.
  function setContextNoteMode(editing) {
    els.contextNoteView.hidden = editing;
    els.contextNoteTextarea.hidden = !editing;
    els.contextNoteEdit.hidden = editing;
    els.contextNoteSave.hidden = !editing;
    els.contextNoteCancel.hidden = !editing;
    if (editing) setTimeout(() => els.contextNoteTextarea.focus(), 0);
  }

  // Auto context is three labelled lines (Goal / You asked or You ran / Status or Now; older
  // summaries say Result). Render the labels bold and everything else as literal text; anything
  // without a label stays plain.
  const AUTO_CONTEXT_LABEL_RE = /^(Goal|You asked|You ran|Status|Result|Now):/;
  function renderAutoContextText(container, text) {
    const lines = String(text).split('\n');
    if (!lines.some((line) => AUTO_CONTEXT_LABEL_RE.test(line))) {
      container.textContent = text;
      return;
    }
    container.textContent = '';
    lines.forEach((line, i) => {
      if (i) container.appendChild(document.createTextNode('\n'));
      const label = AUTO_CONTEXT_LABEL_RE.exec(line);
      if (label) {
        const strong = document.createElement('strong');
        strong.textContent = label[0];
        container.appendChild(strong);
      }
      container.appendChild(document.createTextNode(label ? line.slice(label[0].length) : line));
    });
  }

  /** The chat logo's usage card: one row per stated figure, or null (no card) when none is. */
  function usageHoverEl(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const wrap = document.createElement('div');
    wrap.className = 'usage-hover';
    for (const row of rows) {
      for (const [cls, text] of [['usage-hover-label', row.label], ['usage-hover-value', row.value], ['usage-hover-note', row.note]]) {
        const cell = document.createElement('span');
        cell.className = cls;
        cell.textContent = text;
        wrap.appendChild(cell);
      }
    }
    return wrap;
  }

  // The context pill's hover card: the auto context with bold labels, the start of your own note,
  // and what a click does.
  function contextHoverEl(task) {
    const summary = task.auto_context || {};
    const note = String(task.context_note || '').trim();
    const wrap = document.createElement('div');
    wrap.className = 'context-hover';
    const section = (title, meta) => {
      const head = document.createElement('div');
      head.className = 'context-hover-head';
      head.textContent = title;
      if (meta) {
        const small = document.createElement('span');
        small.className = 'context-hover-meta';
        small.textContent = meta;
        head.appendChild(small);
      }
      wrap.appendChild(head);
    };
    if (summary.unavailable_reason) {
      section('Auto context');
      const body = document.createElement('div');
      body.className = 'context-hover-body';
      body.textContent = summary.unavailable_reason;
      wrap.appendChild(body);
    } else if (String(summary.text || '').trim()) {
      const when = summary.generated_at
        ? new Date(summary.generated_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : '';
      section('Auto context', summary.out_of_date ? 'from before your last message' : when);
      const body = document.createElement('div');
      body.className = 'context-hover-body' + (summary.out_of_date ? ' out-of-date' : '');
      renderAutoContextText(body, summary.text);
      wrap.appendChild(body);
    }
    if (note) {
      section('Your note');
      const body = document.createElement('div');
      body.className = 'context-hover-body context-hover-note';
      body.textContent = note.length > 240 ? `${note.slice(0, 240)}…` : note;
      wrap.appendChild(body);
    }
    const foot = document.createElement('div');
    foot.className = 'context-hover-foot';
    foot.textContent = note ? 'Click to open · right-click to clear your note' : 'Click to open';
    wrap.appendChild(foot);
    return wrap;
  }

  function renderAutoContextSection() {
    const { task } = contextNoteModalTarget();
    if (!task || !els.autoContextSection) return;
    const summary = task.auto_context || {};
    const enabled = state.data.auto_context_enabled === true;
    const available = !summary.unavailable_reason;
    els.autoContextToggle.checked = enabled && task.auto_context_off !== true;
    els.autoContextToggle.disabled = !enabled || !available;
    els.autoContextToggleLabel.hidden = !available;
    els.autoContextRegenerate.hidden = !available;
    els.autoContextRegenerate.disabled = !enabled || !available || task.auto_context_off === true || !!summary.pending;
    if (available && summary.text) renderAutoContextText(els.autoContextText, summary.text);
    else els.autoContextText.textContent = summary.unavailable_reason || (enabled ? 'No summary yet.' : 'Auto context is off.');
    els.autoContextText.classList.toggle('out-of-date', available && summary.out_of_date === true);
    const parts = [];
    if (available) {
      if (summary.mode === 'retained' && summary.source_scope === 'retained_history_only')
        parts.push('Retained history · current activity unavailable');
      if (summary.out_of_date) parts.push(summary.mode === 'retained' ? 'Retained source changed' : 'From before your last message');
      if (summary.generated_at) parts.push(new Date(summary.generated_at).toLocaleString());
      if (summary.kind === 'fallback') parts.push('No-AI fallback');
      else if (summary.tool || summary.model) parts.push([summary.tool, summary.model].filter(Boolean).join(' · '));
    }
    if (summary.pending) parts.push(summary.pending === 'running' ? 'Generating…' : 'Queued…');
    els.autoContextMeta.textContent = parts.join(' · ');
    els.autoContextError.textContent = summary.last_error || '';
    els.autoContextError.hidden = !summary.last_error;
  }

  function openContextModal(project, task) {
    contextNoteContext = { projectId: project.id, taskId: task.id };
    els.contextNoteSubtitle.textContent = taskContextLabel(task);
    const note = String(task.context_note || '');
    els.contextNoteTextarea.value = note;
    renderContextNote(els.contextNoteView, note);
    els.contextNoteModal.hidden = false;
    if (typeof api === 'function') api('POST', `/api/projects/${project.id}/tasks/${task.id}/auto-context/viewing`, { viewing: true }).catch(() => {});
    renderAutoContextSection();
    // A summary alone opens in read mode; Add note is available without disturbing it.
    const summaryOnly = !note.trim() && !!task.auto_context?.text;
    els.contextNoteEdit.textContent = note.trim() ? 'Edit note' : 'Add note';
    els.contextNoteEdit.classList.toggle('primary-button', !summaryOnly);
    els.contextNoteEdit.classList.toggle('ghost-button', summaryOnly);
    setContextNoteMode(!note.trim() && !summaryOnly);
    els.contextNoteHint.hidden = summaryOnly;
    if (summaryOnly) els.contextNoteView.hidden = true;
  }

  function closeContextModal() {
    const { project, task } = contextNoteModalTarget();
    if (project && task && typeof api === 'function')
      api('POST', `/api/projects/${project.id}/tasks/${task.id}/auto-context/viewing`, { viewing: false }).catch(() => {});
    els.contextNoteModal.hidden = true;
    contextNoteContext = null;
    els.contextNoteTextarea.value = '';
    els.contextNoteView.innerHTML = '';
    els.contextNoteSubtitle.textContent = '';
  }

  async function saveContextNote() {
    const { project, task } = contextNoteModalTarget();
    if (!project || !task) {
      closeContextModal();
      return;
    }
    const value = els.contextNoteTextarea.value;
    // Optimistically show the saved note; patchTask re-fetches the board (which makes the row's
    // indigo context badge appear now that a note exists). The modal stays open on the rendered note.
    renderContextNote(els.contextNoteView, value);
    setContextNoteMode(false);
    const summaryOnly = !value.trim() && !!task.auto_context?.text;
    els.contextNoteHint.hidden = summaryOnly;
    if (summaryOnly) els.contextNoteView.hidden = true;
    await patchTask(project, task, { context_note: value });
  }

  // The Platform picker's surface toggles (CLI / Desktop / Terminal), reusing the run-picker's
  // SURFACE_ICON_SVGS glyphs. Reflects the selected surface; clicking the active one deselects it,
  // and only one may be active at a time. Re-rendered on open/close and on every toggle. Editor
  // plug-ins are no longer watched (scope cut 2026-11-17), so the picker no longer offers Plugin; a
  // header saved with it keeps its surface and icon.
  const ADD_TITLE_PLATFORM_SURFACES = [
    { surface: 'cli', label: 'CLI' },
    { surface: 'desktop', label: 'Desktop' },
    // The platform a tracked terminal process runs on — pre-selected for one, pickable for any task.
    { surface: 'terminal', label: 'Terminal' },
  ];
  function renderAddTitlePlatformPicker() {
    const host = els.addTitlePlatform;
    if (!host) return;
    host.innerHTML = '';
    ADD_TITLE_PLATFORM_SURFACES.forEach(({ surface, label }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'platform-pick';
      btn.dataset.surface = surface;
      btn.title = label;
      btn.setAttribute('aria-label', label);
      const active = addTitleSurface === surface;
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('active', active);
      btn.innerHTML = surfaceIconSvg(surface);
      btn.addEventListener('click', () => {
        addTitleSurface = addTitleSurface === surface ? '' : surface;
        renderAddTitlePlatformPicker();
      });
      host.appendChild(btn);
    });
  }

  function addTitleModalTarget() {
    if (!addTitleContext) return {};
    const project = state.data.projects.find((p) => p.id === addTitleContext.projectId);
    const task = project ? project.tasks.find((t) => t.id === addTitleContext.taskId) : null;
    return { project, task };
  }

  function processHideRulesApi() {
    return window.ProcessHideRules || null;
  }

  function processHideRulesStorageKey(project) {
    return `${PROCESS_HIDE_RULES_STORAGE_PREFIX}.${project.id}`;
  }

  function readProcessHideRules(project) {
    const helper = processHideRulesApi();
    if (!project || !helper) return [];
    try {
      const parsed = JSON.parse(localStorage.getItem(processHideRulesStorageKey(project)) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((rule, index) => {
          const normalized = helper.normalizeRule(rule);
          if (!normalized) return null;
          if (!normalized.id) normalized.id = `legacy-${index}-${normalized.createdAt || 0}`;
          return normalized;
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  function writeProcessHideRules(project, rules) {
    if (!project) return;
    try {
      localStorage.setItem(processHideRulesStorageKey(project), JSON.stringify(rules));
    } catch {
      toast('Could not save hidden process rules.', true);
    }
  }

  function newProcessHideRuleId() {
    return window.crypto?.randomUUID?.() || `process-rule-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  }

  function addProcessHideRule(project, rule) {
    const helper = processHideRulesApi();
    if (!helper) return { added: false, error: 'Process hide rules are unavailable.' };
    const checked = helper.validateRule(rule);
    if (!checked.ok) return { added: false, error: checked.error };
    const normalized = { ...checked.rule, id: checked.rule.id || newProcessHideRuleId() };
    const rules = readProcessHideRules(project);
    if (rules.some((existing) => helper.sameRule(existing, normalized))) {
      return { added: false, duplicate: true, rule: normalized };
    }
    rules.push(normalized);
    writeProcessHideRules(project, rules);
    return { added: true, rule: normalized };
  }

  function removeProcessHideRule(project, ruleId) {
    const rules = readProcessHideRules(project);
    const next = rules.filter((rule) => rule.id !== ruleId);
    if (next.length === rules.length) return false;
    writeProcessHideRules(project, next);
    return true;
  }

  function processRowKey(row) {
    return [row.source || '', row.host || '', row.pid || '', row.command || ''].join('\u0000');
  }

  function stopCursorModalAutoRefresh() {
    cursorModalAutoRefreshGeneration += 1;
    cursorModalAutoRefreshInFlight = false;
    if (cursorModalAutoRefreshTimer) {
      clearInterval(cursorModalAutoRefreshTimer);
      cursorModalAutoRefreshTimer = null;
    }
  }

  // The picker's DEFAULT view: not a platform of its own but the UNION of every platform's rows
  // (every provider group; terminal processes stay behind the Process button). It is a pseudo-source
  // so it flows through the very
  // same loadModalSource / auto-refresh machinery every real source uses.
  const ALL_WATCH_SOURCE = 'provider-all';

  const AUTO_REFRESH_SOURCES = new Set([
    ALL_WATCH_SOURCE,
    'provider-openai',
    'provider-claude',
    'provider-gemini',
    'provider-grok',
    'grok-local',
    'codex-local',
    'claude-ide-local',
    'gemini-ide-local',
    'browser-chatgpt',
    'browser-claude',
    'browser-gemini',
    'process-local',
  ]);

  const BROWSER_WATCH_SOURCES = new Set(['browser-chatgpt', 'browser-claude', 'browser-gemini']);
  const PROCESS_WATCH_SOURCES = new Set(['process-local']);

  function autoRefreshIntervalMs(source) {
    if (BROWSER_WATCH_SOURCES.has(source) || PROCESS_WATCH_SOURCES.has(source)) return 700;
    return 700;
  }

  function startCursorModalAutoRefresh() {
    stopCursorModalAutoRefresh();
    if (!cursorModalContext || !cursorModalContext.source) return;
    if (!AUTO_REFRESH_SOURCES.has(cursorModalContext.source)) return;
    const generation = cursorModalAutoRefreshGeneration;
    const intervalMs = autoRefreshIntervalMs(cursorModalContext.source);
    cursorModalAutoRefreshTimer = setInterval(async () => {
      if (!cursorModalContext || els.cursorRunModal.hidden) return;
      if (cursorModalAutoRefreshInFlight) return;
      const source = cursorModalContext.source;
      if (!AUTO_REFRESH_SOURCES.has(source)) return;
      const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
      const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
      if (!project || !task) return;
      cursorModalAutoRefreshInFlight = true;
      try {
        const refreshQuery = PROCESS_WATCH_SOURCES.has(source) ? els.watchSearch.value.trim() : '';
        await loadModalSource(project, task, source, refreshQuery, { quiet: true });
      } catch {
        // Ignore transient refresh failures while modal stays open.
      } finally {
        if (cursorModalAutoRefreshGeneration === generation) {
          cursorModalAutoRefreshInFlight = false;
        }
      }
    }, intervalMs);
  }

  // Settings that apply to every project, in their own dialog from the sidebar's Settings button.
  // It needs no selected project or task.
  function openSettings() {
    els.settingsModal.hidden = false;
    // Read the instance's own settings each time the dialog opens: another window (or a curl) may
    // have changed them since this page loaded.
    loadAppSettings();
    updateHookStatus().catch(() => {});
    els.settingsDone.focus();
  }

  function closeSettings() {
    els.settingsModal.hidden = true;
  }

  /**
   * P14 — the per-instance settings the Settings tab renders (GET/PUT /api/settings): the on/off
   * boxes below (privacy opt-ins and the requests to a vendor's server, each off by default) and auto
   * context. Failure is shown beside the control and the box is left disabled rather than silently
   * reading as "off".
   */
  let desktopCloudTextSettingRevision = 0;
  // Each on/off setting: its checkbox, its status line and, for one the environment can force on, the
  // variable that does. A privacy switch must never read OFF while it is ON: a forced box shows the
  // TRUTH — ticked — and is disabled with that one-line reason, because unticking it would change
  // nothing. A box the environment forces off (`forced_off`: the account-reading variable set to
  // 0/false/off/no) shows unticked and disabled with its reason the same way. While a box is being
  // saved, it keeps "Saving…" until its own answer.
  const APP_SETTING_BOXES = {
    cic_panel_text_optin: { box: 'settingCicPanelText', status: 'settingCicPanelTextStatus', env: 'ORCHESTRA_CIC_PANEL_TEXT' },
    desktop_cloud_text_optin: { box: 'settingDesktopCloudText' },
    // lib/vendor_request_optins.js names these variables.
    chatgpt_subagent_status_optin: { box: 'settingChatgptSubagentStatus', status: 'settingChatgptSubagentStatusStatus',
      env: 'ORCHESTRA_LIVEFEED_CHATGPT_SUBAGENT_END' },
    claude_cowork_background_reads_optin: { box: 'settingClaudeCoworkBackgroundReads',
      status: 'settingClaudeCoworkBackgroundReadsStatus', env: 'ORCHESTRA_CLAUDE_COWORK_BACKGROUND_READS' },
    claude_account_limits_optin: { box: 'settingClaudeAccountLimits', status: 'settingClaudeAccountLimitsStatus',
      env: 'ORCHESTRA_LIVEFEED_CLAUDE_ACCOUNT' },
    grok_account_period_optin: { box: 'settingGrokAccountPeriod', status: 'settingGrokAccountPeriodStatus',
      env: 'ORCHESTRA_LIVEFEED_GROK_ACCOUNT' },
    grok_cursor_account_period_optin: { box: 'settingGrokCursorAccountPeriod', status: 'settingGrokCursorAccountPeriodStatus',
      env: 'ORCHESTRA_LIVEFEED_GROK_CURSOR_ACCOUNT' },
    agy_cli_account_limits_optin: { box: 'settingAgyCliAccountLimits', status: 'settingAgyCliAccountLimitsStatus',
      env: 'ORCHESTRA_LIVEFEED_AGY_CLI_ACCOUNT' },
    // Auto TODO (server.js AUTO_TODO_SETTING_KEYS): the first three are on unless turned off.
    auto_todo_on_watch: { box: 'settingAutoTodoOnWatch' },
    auto_todo_on_prompt: { box: 'settingAutoTodoOnPrompt' },
    auto_todo_manual: { box: 'settingAutoTodoManual' },
    auto_todo_clear_completed: { box: 'settingAutoTodoClearCompleted' },
    claude_ordinary_content_optin: { box: 'settingClaudeOrdinaryContent' },
  };
  const appSettingsSaving = new Set();
  let appSettingsRequests = 0;
  const appSettingsWriteAcks = new Map();
  const appSettingsDrawn = { seq: 0, settings: {}, forced: {}, forcedOff: {} };
  function appSettingForcedOff(key) {
    return !!APP_SETTING_BOXES[key].env && appSettingsDrawn.forcedOff[key] === true;
  }
  function appSettingForced(key) {
    return !!APP_SETTING_BOXES[key].env && !appSettingForcedOff(key) && appSettingsDrawn.forced[key] === true;
  }
  function drawAppSettingBox(key) {
    const spec = APP_SETTING_BOXES[key];
    const box = els[spec.box];
    const status = spec.status ? els[spec.status] : null;
    const isForced = appSettingForced(key);
    const isForcedOff = appSettingForcedOff(key);
    if (box) {
      box.checked = !isForcedOff && (isForced || appSettingsDrawn.settings[key] === true);
      box.disabled = isForced || isForcedOff;
    }
    if (status) {
      status.textContent = isForced
        ? `Turned on by ${spec.env} in this Orchestra’s environment, so it cannot be turned off here.`
        : isForcedOff ? `Turned off by ${spec.env} in this Orchestra’s environment, so it cannot be turned on here.` : '';
    }
  }
  function drawAppSettings(seq, data, savedKey) {
    const newest = seq >= appSettingsDrawn.seq;
    if (newest) appSettingsDrawn.seq = seq;
    // A successful PUT always supplies its own key. A request started before that acknowledgement
    // could carry a snapshot from before the write, even if the client sent it later.
    if (savedKey) appSettingsWriteAcks.set(savedKey, appSettingsRequests);
    for (const key of Object.keys(APP_SETTING_BOXES)) {
      if (key !== savedKey && (!newest || seq <= (appSettingsWriteAcks.get(key) || 0))) continue;
      appSettingsDrawn.settings[key] = data.settings[key];
      appSettingsDrawn.forced[key] = data.forced[key];
      appSettingsDrawn.forcedOff[key] = data.forced_off[key];
    }
    for (const key of Object.keys(APP_SETTING_BOXES)) if (!appSettingsSaving.has(key)) drawAppSettingBox(key);
  }
  function syncDesktopCloudTextConsent(settings) {
    if (window.LiveFeedUI && LiveFeedUI.setDesktopCloudTextConsent) LiveFeedUI.setDesktopCloudTextConsent(settings?.desktop_cloud_text_optin === true);
  }
  async function loadAppSettings() {
    if (!Object.values(APP_SETTING_BOXES).some(spec => els[spec.box])) return;
    const desktopConsentReadRevision = desktopCloudTextSettingRevision;
    const seq = ++appSettingsRequests;
    try {
      const data = await api('GET', '/api/settings');
      const settings = (data && data.settings) || {};
      if (desktopConsentReadRevision === desktopCloudTextSettingRevision) syncDesktopCloudTextConsent(settings);
      drawAppSettings(seq, { settings, forced: (data && data.forced) || {}, forced_off: (data && data.forced_off) || {} });
      renderAutoContextSettings(data);
    } catch (err) {
      // Unknown, not off: every box not being saved is disabled with the reason, unless a newer answer is drawn.
      if (seq < appSettingsDrawn.seq) return;
      for (const [key, spec] of Object.entries(APP_SETTING_BOXES)) {
        if (appSettingsSaving.has(key)) continue;
        if (els[spec.box]) els[spec.box].disabled = true;
        if (spec.status && els[spec.status]) els[spec.status].textContent = err.message;
      }
    }
  }

  let autoContextToolChoices = {};
  function formatAutoContextUsage(usage) {
    return [['input_tokens', 'input tokens'], ['output_tokens', 'output tokens']]
      .filter(([key]) => Number.isFinite(usage?.[key]) && usage[key] >= 0)
      .map(([key, label]) => `${usage[key]} ${label}`).join(' · ');
  }

  function renderAutoContextHookNotice(hooks) {
    if (els.settingAutoContextHooks) {
      const labels = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };
      // Only an outdated hook script lets summary runs into the picker; approval lines for another board do not.
      const outdated = Object.entries(hooks || {})
        .filter(([, info]) => info.needs_reinstall && info.summarizer_guard !== true).map(([key]) => labels[key] || key);
      const notices = outdated.length
        ? [`Update the local hooks for ${outdated.join(', ')} using the install buttons below. This keeps summary runs out of the session picker.`] : [];
      els.settingAutoContextHooks.hidden = notices.length === 0;
      els.settingAutoContextHooks.textContent = notices.join(' ');
    }
  }

  function renderAutoContextSettings(data) {
    if (!els.settingAutoContextTool) return;
    const settings = data?.settings || {};
    autoContextToolChoices = data?.auto_context_tools || {};
    const select = els.settingAutoContextTool;
    select.replaceChildren();
    const off = document.createElement('option'); off.value = ''; off.textContent = 'Off'; select.appendChild(off);
    for (const [key, info] of Object.entries(autoContextToolChoices)) {
      if (globalThis.ORCHESTRA_RUNTIME?.lite === true && (key === 'cursor' || key === 'grok')
        && settings.auto_context_tool !== key) continue; // Lite does not track Cursor or Grok
      const option = document.createElement('option'); option.value = key;
      const label = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor CLI',
        gemini: 'Antigravity CLI', grok: 'Grok CLI' }[key] || key;
      option.textContent = `${label}${!info.supported ? ' · available in a later update'
        : !info.installed ? ' · not installed' : ''}`;
      option.disabled = !info.selectable;
      select.appendChild(option);
    }
    select.value = settings.auto_context_tool || '';
    els.settingAutoContextModel.value = settings.auto_context_model || '';
    els.settingAutoContextModel.disabled = !settings.auto_context_tool;
    els.settingAutoContextTest.disabled = !settings.auto_context_tool;
    if (els.settingAutoContextCostHistory) {
      els.settingAutoContextCostHistory.hidden = data?.auto_context_usage_available !== true;
    }
    const company = autoContextToolChoices[settings.auto_context_tool]?.company;
    const toolCapable = autoContextToolChoices[settings.auto_context_tool]?.tool_capable === true;
    els.settingAutoContextPrivacy.textContent = company
      ? `Summaries send a short digest of the agent's feed to ${company}.${toolCapable
        ? ' This tool can still use tools; summary-only behavior follows prompt instructions.' : ''}`
      : 'Summaries are off until you choose a tool.';
    renderAutoContextHookNotice(data?.auto_context_hooks);
    const last = data?.auto_context_last_call;
    // A known reason code names its fix (W100); otherwise the status says what happened.
    const statusLabel = (last?.status === 'parse_error' && last?.reason === 'agy_tool_permission'
      && "needs agy's global toolPermission set to always-proceed")
      || { success: 'OK', timeout: 'timed out', setup_error: 'could not start',
        parse_error: 'unreadable response', superseded: 'replaced', error: 'failed' }[last?.status] || 'failed';
    els.settingAutoContextStatus.textContent = last
      ? `Last summary: ${Math.round((last.duration_ms || 0) / 1000)} s, ${statusLabel}` : '';
  }

  async function saveAutoContextSettings(body) {
    const select = els.settingAutoContextTool;
    select.disabled = true;
    els.settingAutoContextStatus.textContent = 'Saving…';
    try {
      const data = await api('PUT', '/api/settings', body);
      renderAutoContextSettings(data);
      await refresh({ preserveTaskList: true });
    } catch (err) {
      els.settingAutoContextStatus.textContent = err.message;
      toast(err.message, true);
      await loadAppSettings();
    } finally { select.disabled = false; }
  }

  // One on/off setting (APP_SETTING_BOXES). Only that setting's own box and status line show the save.
  async function saveAppSetting(key, value) {
    const desktopConsentRequestRevision = key === 'desktop_cloud_text_optin' ? ++desktopCloudTextSettingRevision : desktopCloudTextSettingRevision;
    const spec = APP_SETTING_BOXES[key] || {};
    const box = els[spec.box];
    const status = spec.status ? els[spec.status] : null;
    const seq = ++appSettingsRequests;
    appSettingsSaving.add(key);
    if (box) box.disabled = true;
    if (status) status.textContent = 'Saving…';
    try {
      const data = await api('PUT', '/api/settings', { [key]: value });
      const settings = (data && data.settings) || {};
      if (key === 'desktop_cloud_text_optin' && desktopConsentRequestRevision === desktopCloudTextSettingRevision) {
        desktopCloudTextSettingRevision++;
        syncDesktopCloudTextConsent(settings);
      }
      appSettingsSaving.delete(key);
      drawAppSettings(seq, { settings, forced: (data && data.forced) || {}, forced_off: (data && data.forced_off) || {} }, key);
    } catch (err) {
      appSettingsSaving.delete(key);
      // Put the control back where the server still has it. A control the environment forces stays
      // disabled — re-enabling it would invite a click that silently does nothing.
      if (box) { box.checked = !value; box.disabled = appSettingForced(key) || appSettingForcedOff(key); }
      if (status) status.textContent = err.message;
      toast(err.message, true);
    }
  }

  function getWatchGroupConfig(kind) {
    return WATCH_GROUPS[kind] || null;
  }

  function normalizeWatchPreference(kind, value) {
    const config = getWatchGroupConfig(kind);
    if (!config) return null;
    if (kind === 'openai' || kind === 'claude' || kind === 'gemini') {
      return config.defaultValue;
    }
    return config.options.some((option) => option.value === value) ? value : config.defaultValue;
  }

  function getProjectWatchPreferenceKey(project, kind) {
    return `${WATCH_PREFERENCE_STORAGE_PREFIX}.${project.id}.${kind}`;
  }

  function legacyProjectWatchPreferenceKey(project, kind) {
    return `${LEGACY_WATCH_PREFERENCE_PREFIX}.${project.id}.${kind}`;
  }

  function readProjectWatchPreference(project, kind) {
    const config = getWatchGroupConfig(kind);
    if (!project || !config) return null;
    try {
      const key = getProjectWatchPreferenceKey(project, kind);
      let raw = localStorage.getItem(key);
      if (raw == null) {
        raw = localStorage.getItem(legacyProjectWatchPreferenceKey(project, kind));
        if (raw != null) {
          try {
            localStorage.setItem(key, raw);
          } catch {
            // Ignore migration failures; preference still applies this session.
          }
        }
      }
      return normalizeWatchPreference(kind, raw);
    } catch {
      return config.defaultValue;
    }
  }

  function writeProjectWatchPreference(project, kind, value) {
    const normalized = normalizeWatchPreference(kind, value);
    if (!project || !normalized) return;
    try {
      localStorage.setItem(getProjectWatchPreferenceKey(project, kind), normalized);
    } catch {
      // Ignore storage failures; the selection still works for the current modal session.
    }
  }

  function getTaskWatchPreferenceKey(task, kind) {
    return `${TASK_WATCH_PREFERENCE_PREFIX}.${task.id}.${kind}`;
  }

  function readTaskWatchPreference(task, kind) {
    const config = getWatchGroupConfig(kind);
    if (!task || !config) return null;
    try {
      const key = getTaskWatchPreferenceKey(task, kind);
      const raw = localStorage.getItem(key);
      return normalizeWatchPreference(kind, raw);
    } catch {
      return null;
    }
  }

  function writeTaskWatchPreference(task, kind, value) {
    const normalized = normalizeWatchPreference(kind, value);
    if (!task || !normalized) return;
    try {
      localStorage.setItem(getTaskWatchPreferenceKey(task, kind), normalized);
    } catch {
      // Ignore
    }
  }

  function sourceForWatchPreference(kind, value) {
    const config = getWatchGroupConfig(kind);
    const normalized = normalizeWatchPreference(kind, value);
    return config?.options.find((option) => option.value === normalized)?.source || null;
  }

  function setActiveWatchKind(kind) {
    [...els.watchSourceChoices.querySelectorAll('[data-watch-kind]')].forEach((btn) => {
      const isActive = btn.dataset.watchKind === kind;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-pressed', String(isActive));
    });
  }

  // No platform button lit, no sub-source toggle: the shape of the picker while it is showing the
  // default ALL-platforms view (and the shape it returns to when a lit platform is clicked off).
  function resetWatchPickerUi() {
    if (cursorModalContext) cursorModalContext.activeKind = null;
    setActiveWatchKind(null);
    els.watchSubsourceToggle.hidden = true;
    els.watchSubsourceToggle.classList.remove('coding-agent-toggle');
    els.watchSubsourceToggle.innerHTML = '';
  }

  /**
   * Show the default view: every platform's live agents in one list, with no platform button
   * selected. Terminal processes are deliberately NOT in it — they live behind the Process
   * button. This is what opening the popup does, and what clicking the currently lit platform
   * button again returns to.
   */
  async function showAllWatchPlatforms(project, task) {
    stopCursorModalAutoRefresh();
    resetWatchPickerUi();
    try {
      await loadModalSource(project, task, ALL_WATCH_SOURCE, '');
      startCursorModalAutoRefresh();
    } catch (err) {
      stopCursorModalAutoRefresh();
      toast(err.message, true);
    }
  }

  function renderWatchSubsourceToggle(project, task, kind, selectedValue) {
    const config = getWatchGroupConfig(kind);
    if (!config) {
      els.watchSubsourceToggle.hidden = true;
      els.watchSubsourceToggle.innerHTML = '';
      return;
    }

    const normalized = normalizeWatchPreference(kind, selectedValue);
    els.watchSubsourceToggle.innerHTML = '';
    els.watchSubsourceToggle.classList.remove('coding-agent-toggle');
    if (kind !== 'process') {
      els.watchSubsourceToggle.hidden = true;
      return;
    }
    els.watchSubsourceToggle.hidden = false;

    const label = document.createElement('span');
    label.className = 'watch-subsource-toggle-label';
    label.textContent = config.toggleLabel;

    const options = document.createElement('div');
    options.className = 'watch-subsource-toggle-options';
    options.setAttribute('role', 'group');
    options.setAttribute('aria-label', `${config.label} options`);

    config.options.forEach((option) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isActive = option.value === normalized;
      btn.className = `watch-subsource-toggle-button ${isActive ? 'active' : ''}`;
      const hiddenCount = option.value === 'hidden' ? readProcessHideRules(project).length : null;
      btn.textContent = hiddenCount === null ? option.label : `${option.label} (${hiddenCount})`;
      btn.setAttribute('aria-pressed', String(isActive));
      btn.addEventListener('click', async () => {
        if (option.value === normalized) return;
        await activateWatchGroup(project, task, kind, option.value);
      });
      options.appendChild(btn);
    });

    els.watchSubsourceToggle.append(label, options);
  }

  async function activateWatchGroup(project, task, kind, value = null) {
    const config = getWatchGroupConfig(kind);
    if (!config) return;
    if (value === null || value === undefined) {
      value = readTaskWatchPreference(task, kind) || readProjectWatchPreference(project, kind);
    }
    const selectedValue = normalizeWatchPreference(kind, value);
    const source = sourceForWatchPreference(kind, selectedValue);
    if (!selectedValue || !source) return;

    stopCursorModalAutoRefresh();
    writeTaskWatchPreference(task, kind, selectedValue);
    writeProjectWatchPreference(project, kind, selectedValue);
    // Which platform is FILTERED to right now. Session-only (on cursorModalContext, not
    // localStorage): the popup always opens on the all-platforms view, so there is nothing to
    // remember across openings — this only powers "click the lit button again to go back to all".
    if (cursorModalContext) cursorModalContext.activeKind = kind;
    setActiveWatchKind(kind);
    renderWatchSubsourceToggle(project, task, kind, selectedValue);
    try {
      await loadModalSource(project, task, source, '');
      if (AUTO_REFRESH_SOURCES.has(source)) {
        startCursorModalAutoRefresh();
      } else {
        stopCursorModalAutoRefresh();
      }
    } catch (err) {
      stopCursorModalAutoRefresh();
      toast(err.message, true);
    }
  }

  /** Primary row title for browser watch list: user preview, or tab title if empty. */
  function browserWatchRowLabel(previewRaw, titleRaw, conversationId, url) {
    const preview = String(previewRaw || '').trim();
    if (preview) {
      return preview.length > 72 ? `${preview.slice(0, 72)}…` : preview;
    }
    const title = String(titleRaw || '').trim();
    const isGeneric = !title ||
      /^(chatgpt|claude|gemini|new\s+chat)/i.test(title) ||
      title === conversationId ||
      title === url;
    if (isGeneric) {
      return 'Awaiting title / user message';
    }
    return title.length > 72 ? `${title.slice(0, 72)}…` : title;
  }

  // The real, non-generic browser chat title (or '' if it's still just "ChatGPT"/url/id).
  function browserRealTitle(titleRaw, conversationId, url) {
    const title = String(titleRaw || '')
      .replace(/\s*[-–]\s*(Claude|Google Gemini|Gemini|ChatGPT)\s*$/i, '')
      .trim();
    if (!title) return '';
    if (/^(chatgpt|claude|gemini|new\s+chat)$/i.test(title)) return '';
    if (title === conversationId || title === url) return '';
    return title;
  }

  // Picker-row meta, in order: Platform glyph · Chat title · Surface glyph (cli/plugin/desktop) ·
  // Folder or browser URL · Local/Remote · Remote host (only when remote).
  function clampPickerTitle(t, n = 40) {
    const s = String(t || '').trim();
    return s.length > n ? `${s.slice(0, n - 1)}…` : s;
  }
  function localRemoteLabel(source) {
    return source === 'ssh' ? 'Remote' : 'Local';
  }
  // Concise surface name for the picker meta line: where the agent runs (plugin / desktop / CLI /
  // the ChatGPT for Chrome side panel, a Codex surface since Megalist P12).
  // ChatGPT Work's rollout originator, compared EXACTLY as the server compares it
  // (lib/chatgpt_work_send_verify.js normalizeOriginator + isAgentOwnedRollout): case and
  // space/underscore/dash runs are folded, and nothing else. Keep the two in step.
  function isChatGptWorkOriginator(value) {
    const key = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
    return key === 'codex work desktop';
  }
  // The product a retired, archived link came from: the server archives only Desktop Cowork links (2026-11-27) and
  // ChatGPT Work local links (2026-11-29, a Codex binding).
  function archivedWatchProduct(binding) {
    return binding?.provider === 'codex' ? 'ChatGPT Work local' : 'Desktop Cowork';
  }
  // The Antigravity family names its frontends by product: the Google Antigravity extension runs
  // in Cursor, and the separate Antigravity IDE app (lib/agy_frontend.js surfaces plugin / ide).
  function pickerSurfaceLabel(surface, provider) {
    const agy = provider === 'gemini' || provider === 'gemini_cli';
    if (agy && surface === 'plugin') return 'Cursor plugin';
    if (agy && surface === 'ide') return 'Antigravity IDE';
    if (surface === 'cli') return 'CLI';
    if (surface === 'desktop') return 'Desktop';
    if (surface === 'plugin') return 'Plugin';
    if (surface === 'chrome') return 'Chrome';
    if (surface === 'codex-desktop-cloud') return 'Codex Desktop Cloud';
    if (surface === 'chatgpt-chat') return 'ChatGPT Chat';
    if (surface === 'chatgpt-work-cloud') return 'ChatGPT Work cloud';
    return '';
  }

  // Minimalist provider glyphs for the watch-picker meta line, keyed by providerIconKind(). Each
  // carries its own width/height so it renders at the right size inside a .row-meta-icon wrapper.
  const PROVIDER_ICON_SVGS = {
    openai:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><ellipse cx="12" cy="12" rx="3.6" ry="8.4"/><ellipse cx="12" cy="12" rx="3.6" ry="8.4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="3.6" ry="8.4" transform="rotate(120 12 12)"/></svg>',
    claude:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>',
    gemini:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.4 5.2 4.4 9.2 9.6 9.6-5.2.4-9.2 4.4-9.6 9.6-.4-5.2-4.4-9.2-9.6-9.6C7.6 11.2 11.6 7.2 12 2Z"/></svg>',
    process:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/></svg>',
  };
  function providerIconSvg(kind) {
    return PROVIDER_ICON_SVGS[kind] || '';
  }
  // Minimalist surface glyphs for the picker meta line: a terminal (CLI), a monitor (desktop app),
  // or a puzzle piece (editor plugin). Keyed by a run's surface.
  const SURFACE_ICON_SVGS = {
    cli:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 16h4"/></svg>',
    desktop:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      DESKTOP_COMPUTER_ICON_SHAPES +
      '</svg>',
    plugin:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 4.5a1.8 1.8 0 0 1 3.6 0V6h2.9a1 1 0 0 1 1 1v2.9h1.5a1.8 1.8 0 0 1 0 3.6h-1.5V17a1 1 0 0 1-1 1h-2.9v-1.5a1.8 1.8 0 0 0-3.6 0V18H7.1a1 1 0 0 1-1-1v-2.9H4.6a1.8 1.8 0 0 1 0-3.6h1.5V7a1 1 0 0 1 1-1H10z"/></svg>',
    // A bare shell prompt — deliberately NOT the boxed window the `cli` glyph uses, so "a terminal
    // process" and "an agent running in a CLI" stay tellable apart side by side in one picker.
    terminal: TERMINAL_PROMPT_ICON_SVG(13),
    // ChatGPT for Chrome's side panel: the header's browser globe, so the picker and the linked
    // task's header show one symbol for it.
    chrome:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 2.5 15 0 18M12 3c-2.5 2.5-2.5 15 0 18"/></svg>',
  };
  function surfaceIconSvg(kind) {
    return SURFACE_ICON_SVGS[['codex-desktop-cloud', 'chatgpt-chat', 'chatgpt-work-cloud'].includes(kind) ? 'desktop' : kind] || '';
  }
  function locationLeaf(v) {
    const s = String(v || '')
      .trim()
      .replace(/[\\/]+$/, '');
    if (!s) return '';
    if (s.includes('/')) return s.split('/').filter(Boolean).pop() || '';
    if (s.includes('\\')) return s.split('\\').filter(Boolean).pop() || '';
    if (s.includes('-')) return s.split('-').pop() || s; // cursor project_slug (path → dashes)
    return s;
  }
  // A picker meta line is a dot-delimited row of segments: some are plain text (chat title,
  // folder / URL, Local/Remote, remote host), some are small glyphs (the platform logo and the
  // surface marker). Icon segments carry `alt` text so the whole line still reads correctly in
  // the row's aria-label. buildPickerMeta returns { parts, text }: `parts` drives the visual
  // render (see renderMetaParts), `text` is the accessible/fallback string.
  function metaTextPart(text) {
    const s = String(text == null ? '' : text).trim();
    return s ? { text: s } : null;
  }
  function metaIconPart(svg, alt) {
    return svg ? { icon: svg, alt: String(alt || '').trim() } : null;
  }
  function buildPickerMeta(parts) {
    const clean = parts.filter(Boolean);
    return {
      parts: clean,
      text: clean.map((p) => (p.text != null ? p.text : p.alt)).filter(Boolean).join(' · '),
    };
  }
  // Which PROVIDER_ICON_SVGS glyph represents a picker provider.
  function providerIconKind(provider) {
    if (provider === 'codex' || provider === 'chatgpt' || provider === 'chatgpt_desktop') return 'openai';
    if (provider === 'claude' || provider === 'claude_cowork') return 'claude';
    if (provider === 'gemini') return 'gemini';
    if (provider === 'grok') return 'grok';
    if (provider === 'process') return 'process';
    return '';
  }
  // Map a hand-typed provider name (free text from the "Add Header" modal) to a brand-glyph key
  // (provider_kind), so a recognized provider gets its logo. Case-insensitive substring match;
  // '' means unrecognized → no logo. Unlike providerIconKind above, this takes free text.
  function providerKindFromText(str) {
    const s = String(str || '').toLowerCase();
    if (!s) return '';
    if (s.includes('claude') || s.includes('anthropic')) return 'claude';
    if (s.includes('cursor')) return 'cursor';
    if (s.includes('gemini') || s.includes('google')) return 'gemini';
    if (s.includes('codex') || s.includes('chatgpt') || s.includes('openai')) return 'openai';
    if (s.includes('grok') || s.includes('xai')) return 'grok';
    if (s.includes('terminal') || s.includes('process')) return 'process';
    return '';
  }
  // Compact "browser URL" location: host + path, clamped so long conversation URLs don't blow
  // out the meta line.
  function browserUrlLabel(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    try {
      const u = new URL(raw);
      const path = u.pathname && u.pathname !== '/' ? u.pathname : '';
      return clampPickerTitle(`${u.hostname}${path}`);
    } catch {
      return clampPickerTitle(raw);
    }
  }

  function watchSourceLabel(source) {
    switch (source) {
      case ALL_WATCH_SOURCE:
        return 'all platforms';
      case 'provider-openai':
        return 'ChatGPT';
      case 'provider-claude':
        return 'Claude';
      case 'provider-gemini':
        return 'Gemini';
      case 'provider-grok':
        return 'Grok';
      case 'process-local':
        return 'Watch Terminal Process (Local)';
      case 'process-hidden':
        return 'Hidden Terminal Processes';
      case 'browser-chatgpt':
        return 'ChatGPT Browser';
      case 'browser-claude':
        return 'Claude Browser';
      case 'browser-gemini':
        return 'Gemini Browser';
      case 'codex-local':
        return 'Watch Codex (Local)';
      case 'claude-ide-local':
        return 'Watch Claude Code (Local)';
      case 'gemini-ide-local':
        return 'Watch Gemini (Local)';
      case 'grok-local':
        return 'Watch Grok (Local)';
      default:
        return 'Working';
    }
  }

  function browserConversationIdKey(provider, value) {
    const text = String(value || '').trim();
    return provider === 'claude' && /^cse_/i.test(text) ? text : text.toLowerCase();
  }

  // A ChatGPT conversation's two routes name one server conversation: the desktop route's session_id (ChatGPT.app's Chat or Work
  // cloud) and the browser route's conversation_id (chatgpt.com). One conversation, one row, for Chat and Work cloud alike
  // (lib/watch_attribution.js sameChatGptServerConversation and chatGptHeldBindings; keep the two in step).
  function chatGptServerDesktopId(item) {
    return item && item.kind === 'ide_agent' && item.provider === 'chatgpt_desktop'
      && (item.surface === 'chatgpt-chat' || item.surface === 'chatgpt-work-cloud')
      ? String(item.session_id || '').trim().toLowerCase() : '';
  }
  function chatGptBrowserConversationId(item) {
    return item && item.kind === 'browser_chat' && item.provider === 'chatgpt' && (!item.surface || item.surface === 'chat')
      ? String(item.conversation_id || '').trim().toLowerCase() : '';
  }
  function sameChatGptServerConversation(a, b) {
    const desktopA = chatGptServerDesktopId(a), desktopB = chatGptServerDesktopId(b);
    const browserA = chatGptBrowserConversationId(a), browserB = chatGptBrowserConversationId(b);
    return !!(desktopA && browserB && desktopA === browserB) || !!(desktopB && browserA && desktopB === browserA);
  }
  // Every binding a task holds its conversation by across the two routes: active, paused (needs input) and the finished one kept for a
  // re-arm, checked task or not (the re-arm code takes it up again on the conversation's next turn whatever the checkbox).
  function chatGptHeldBindings(task) {
    return [task.watch_tracking, task.cursor_tracking, task.paused_watch_tracking, task.completed_watch_tracking].filter(Boolean);
  }
  // The discovery merge's rule (lib/discovery_picker_merge.js: the row already there wins over a second sighting of the same identity)
  // across the OpenAI legs: a ChatGPT conversation the desktop app lists (Chat or Work cloud; the turn was sent from the app) is that
  // conversation's row, and its browser row is not listed again. Desktop Chat opened in the browser counts once, under chatgpt-chat.
  function oneRowPerChatGptServerConversation(rows) {
    const desktop = new Set(rows.map(chatGptServerDesktopId).filter(Boolean));
    return desktop.size ? rows.filter((row) => !desktop.has(chatGptBrowserConversationId(row))) : rows;
  }

  function findWatchingTask(row) {
    if (!state.data || !Array.isArray(state.data.projects)) return null;
    // The task this picker links (it may move its own conversation to the other route; the server allows it too).
    const pickingTaskId = typeof cursorModalContext === 'object' && cursorModalContext ? cursorModalContext.taskId : null;
    for (const project of state.data.projects) {
      if (!Array.isArray(project.tasks)) continue;
      for (const t of project.tasks) {
        // One ChatGPT conversation, one row: another task holding it on its other route (the ChatGPT app or chatgpt.com) by any
        // binding it can take up again, finished or checked included, holds this run (server.js chatGptServerOtherRouteTask refuses it).
        if (t.id !== pickingTaskId && chatGptHeldBindings(t).some((held) => sameChatGptServerConversation(held, row))) return t;
        if (t.status === 'done') continue;
        // Include paused_watch_tracking: when a watched agent pauses on a question or a
        // permission prompt, the server moves its watcher out of watch_tracking into
        // paused_watch_tracking (the "needs input" state). The chat is still claimed by
        // this task, so it must stay grayed for other tasks' pickers until the watch
        // truly clears — agent finished or run cancelled — at which point
        // paused_watch_tracking is reset to null.
        const tracking = getTaskWatchTracking(t) || t.paused_watch_tracking || null;
        if (!tracking) continue;

        if (tracking.kind !== row.kind) continue;

        if (row.kind === 'process') {
          if (
            parseInt(tracking.pid, 10) === parseInt(row.pid, 10) &&
            tracking.source === row.source &&
            (tracking.source !== 'ssh' || tracking.host === row.host)
          ) {
            return t;
          }
        } else if (row.kind === 'ide_agent') {
          if (tracking.provider === row.provider) {
            const matchSession = tracking.session_id && row.session_id && tracking.session_id === row.session_id;
            const matchTranscript = tracking.transcript_path && row.transcript_path && tracking.transcript_path === row.transcript_path;
            const matchAudit = tracking.audit_path && row.audit_path && tracking.audit_path === row.audit_path;
            if (matchSession || matchTranscript || matchAudit) {
              return t;
            }
          }
        } else if (row.kind === 'browser_chat') {
          if (
            tracking.provider === row.provider &&
            tracking.conversation_id &&
            row.conversation_id &&
            browserConversationIdKey(tracking.provider, tracking.conversation_id)
              === browserConversationIdKey(row.provider, row.conversation_id)
          ) {
            return t;
          }
        }
      }
    }
    return null;
  }

  // Paint a structured picker meta line (see buildPickerMeta) into `container`: text segments
  // become text nodes, icon segments become inline glyphs, joined by " · ". Icon SVGs are
  // trusted module constants; text segments (titles, paths, hosts) are user data and go in as
  // text nodes, so nothing user-controlled is ever parsed as HTML.
  function renderMetaParts(container, parts) {
    parts.forEach((part, i) => {
      if (i > 0) container.appendChild(document.createTextNode(' · '));
      if (part.icon) {
        const glyph = document.createElement('span');
        glyph.className = 'row-meta-icon';
        glyph.innerHTML = part.icon;
        if (part.alt) glyph.title = part.alt;
        container.appendChild(glyph);
      } else {
        container.appendChild(document.createTextNode(part.text || ''));
      }
    });
  }

  // --- Keyed list reconciliation ------------------------------------------------------------
  // The picker repaints whenever a source lands and on every auto-refresh tick — several times a
  // second now that each platform refreshes on its own. Rebuilding the whole list on each repaint
  // (the old `innerHTML = ''`) destroyed the node under the pointer that often: rows flickered
  // while hovered, and a click whose mousedown and mouseup straddled a repaint never fired at all.
  // So the list is reconciled instead — every row (and every hint) is keyed, a row whose painted
  // content is unchanged keeps its exact DOM node, and only genuinely changed rows are rebuilt.
  //
  // nodesByKey: key -> the <li> currently showing it. order: the key order on screen. ranks: the
  // position each row was given the first time this view showed it, which is what keeps the order
  // stable for as long as the picker stays open (see renderWatchRows). view: the source those
  // ranks belong to, so switching platform buttons starts a fresh sort.
  let watchRowsRender = { nodesByKey: new Map(), order: [], ranks: new Map(), view: null };

  function resetWatchRowsRender() {
    watchRowsRender = { nodesByKey: new Map(), order: [], ranks: new Map(), view: null };
  }

  // Everything a row PAINTS that only a rebuild can change. Same key + same signature means the
  // repaint can leave that node completely alone. Fields the row carries but never paints
  // (transcript paths, recency, log ids) are deliberately absent — handlers reach those through
  // __watchRowState, refreshed on every paint whether or not the node was rebuilt. Batch
  // selection is absent too: the click handler toggles it on the node directly, so signing it
  // would make a click rebuild the very row that was just clicked. It is re-applied in place.
  function watchRowSignature(entry) {
    const row = entry.row;
    const metaParts = Array.isArray(row.metaParts)
      ? row.metaParts.map((part) => (part.icon ? `i:${part.alt || ''}` : `t:${part.text || ''}`))
      : null;
    return JSON.stringify([
      row.kind || '',
      row.label || '',
      row.title || '',
      row.meta || '',
      metaParts,
      entry.trackingLabel,
      entry.isFrozenProcess,
      entry.hasProcessContext,
    ]);
  }

  function buildWatchHintNode(entry) {
    const li = document.createElement('li');
    li.className = 'hint';
    li.style.padding = '8px 12px';
    li.textContent = entry.text;
    return li;
  }

  // Handlers read `li.__watchRowState` instead of closing over this paint's values, so a REUSED
  // node still acts on the freshest row object and the freshest callbacks even though its DOM
  // was never touched.
  function buildWatchRowNode(entry) {
    const li = document.createElement('li');
    li.__watchRowState = entry;
    const row = entry.row;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cursor-run-row';
    btn.setAttribute('aria-pressed', 'false');
    li.__watchRowButton = btn;
    if (entry.watchedBy) btn.classList.add('already-watched');
    if (entry.isFrozenProcess) {
      li.classList.add('process-row-locked');
      btn.classList.add('process-row-locked-button');
    }
    const fullTitle = row.title || row.label || '';
    const accessibleLabel = [fullTitle || row.label, row.meta, entry.trackingLabel].filter(Boolean).join(' ');
    if (accessibleLabel) btn.setAttribute('aria-label', accessibleLabel);
    const title = document.createElement('span');
    title.className = 'row-title';
    const shortTitle = document.createElement('span');
    shortTitle.className = 'row-title-short';
    shortTitle.textContent = row.label;
    title.appendChild(shortTitle);
    const expandsTerminalProcessTitle = row.kind === 'process' && fullTitle && fullTitle !== row.label;
    if (expandsTerminalProcessTitle) {
      btn.classList.add('has-expanded-title');
      const setExpandedTitle = (expanded) => {
        btn.classList.toggle('is-title-expanded', expanded);
      };
      btn.addEventListener('mouseenter', () => setExpandedTitle(true));
      btn.addEventListener('mouseleave', () => setExpandedTitle(false));
      btn.addEventListener('focus', () => setExpandedTitle(true));
      btn.addEventListener('blur', () => setExpandedTitle(false));
      const expandedTitle = document.createElement('span');
      expandedTitle.className = 'row-title-full';
      expandedTitle.textContent = fullTitle;
      title.appendChild(expandedTitle);
    }
    const meta = document.createElement('span');
    meta.className = 'row-meta';
    if (Array.isArray(row.metaParts) && row.metaParts.length) {
      renderMetaParts(meta, row.metaParts);
    } else {
      meta.textContent = row.meta || '';
    }
    const titleLine = document.createElement('span');
    titleLine.className = 'row-title-line';
    titleLine.appendChild(title);
    if (entry.trackingLabel) {
      const badge = document.createElement('span');
      badge.className = 'cursor-tracking-badge';
      badge.textContent = entry.trackingLabel;
      titleLine.appendChild(badge);
    }
    btn.append(titleLine, meta);
    btn.addEventListener('click', () => {
      const current = li.__watchRowState;
      if (!current) return;
      // Batch mode comes FIRST: a row some other task is already tracking is refused for an
      // ordinary pick (one run, one watcher) but is exactly what a batch wants — that task moves
      // into the batch. Outside batch mode the refusal stands unchanged.
      if (cursorModalContext?.batchMode && state.batchDraft) {
        toggleBatchDraftRow(current);
        return;
      }
      if (current.watchedBy) {
        toast(`Already tracked by ${current.watchedTaskPreview}.`, true);
        return;
      }
      current.onPick(current.row);
    });
    if (row.kind === 'process' && entry.hasProcessContext) {
      btn.title = 'Right-click to pause this list and hide the process';
      btn.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const current = li.__watchRowState;
        current?.rowOptions.onProcessContext?.(current.row);
      });
    }
    li.appendChild(btn);
    if (entry.isFrozenProcess) {
      const actions = document.createElement('div');
      actions.className = 'process-freeze-actions';
      const status = document.createElement('span');
      status.textContent = 'List paused — this process is locked even if it exits.';
      const hide = document.createElement('button');
      hide.type = 'button';
      hide.className = 'primary-button';
      hide.textContent = 'Hide process';
      hide.addEventListener('click', () => {
        const current = li.__watchRowState;
        current?.rowOptions.onHideFrozen?.(current.row);
      });
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.className = 'ghost-button';
      resume.textContent = 'Resume';
      resume.addEventListener('click', () => li.__watchRowState?.rowOptions.onResumeFrozen?.());
      actions.append(status, hide, resume);
      li.appendChild(actions);
    }
    return li;
  }

  // Batch selection, applied without rebuilding: written only when it actually differs, so a
  // repaint of an unselected row touches no DOM at all.
  function applyWatchRowSelection(node, selected, locked) {
    const btn = node.__watchRowButton;
    if (!btn) return;
    // `locked` is the flow's own task: it is in the batch because the batch exists for it, so the
    // row shows picked and clicking it does nothing.
    btn.classList.toggle('batch-row-locked', !!locked);
    if (btn.classList.contains('batch-selected') === selected) return;
    btn.classList.toggle('batch-selected', selected);
    btn.setAttribute('aria-pressed', String(selected));
  }

  /**
   * Is this picker row already in the draft? Two ways, because a row can stand for either a task
   * that does not exist yet (keyed by the row) or one that already does (keyed by the task).
   */
  function batchDraftRowSelected(entry) {
    const draft = state.batchDraft;
    if (!draft) return false;
    if (draft.rows.has(entry.batchKey)) return true;
    return !!entry.watchedBy && draft.taskIds.has(entry.watchedBy.id);
  }

  /** One click on one picker row, while batch mode is on. Pick, unpick, or a refusal that says why. */
  function toggleBatchDraftRow(entry) {
    const ctx = batchDraftContext();
    if (!ctx) return;
    const { draft, project, subject } = ctx;
    const watched = entry.watchedBy;
    if (watched) {
      // The flow's own task cannot be clicked out of its own batch.
      if (watched.id === draft.lockedTaskId) return;
      const task = project.tasks.find((candidate) => candidate.id === watched.id);
      if (!task) {
        toast('That task is in another project.', true);
        return;
      }
      if (draft.taskIds.has(task.id)) {
        draft.taskIds.delete(task.id);
      } else if (task.is_batch) {
        toast('A batch cannot go inside another batch.', true);
        return;
      } else if (draft.membership && task.batch_parent_id === subject.id) {
        toast('That task is already in this batch.', true);
        return;
      } else if (task.batch_parent_id) {
        toast('That task is already in another batch.', true);
        return;
      } else {
        draft.taskIds.add(task.id);
      }
    } else if (draft.rows.has(entry.batchKey)) {
      draft.rows.delete(entry.batchKey);
    } else {
      draft.rows.set(entry.batchKey, entry.row);
    }
    repaintWatchRowSelection();
    updateBatchPickerUi();
  }

  /**
   * Every row repaints, not just the clicked one: one task can be reachable from several rows, and
   * picking it by one of them selects all of them. The reconciler's own node map is what is walked
   * — it already knows exactly which rows are on screen, so there is no DOM query here.
   */
  function repaintWatchRowSelection() {
    watchRowsRender.nodesByKey.forEach((node) => {
      const entry = node.__watchRowState;
      if (!entry || entry.kind === 'hint') return;
      entry.batchSelected = batchDraftRowSelected(entry);
      entry.batchLocked = !!entry.watchedBy && entry.watchedBy.id === state.batchDraft?.lockedTaskId;
      applyWatchRowSelection(node, entry.batchSelected, entry.batchLocked);
    });
  }

  function renderWatchRows(rows, onPick, rowOptions = {}) {
    const listEl = els.cursorRunList;
    const hintTexts = Array.isArray(rowOptions.hintBefore)
      ? rowOptions.hintBefore
      : rowOptions.hintBefore
        ? [rowOptions.hintBefore]
        : [];

    const unwatched = [];
    const watched = [];
    rows.forEach((row) => {
      const watchedBy = findWatchingTask(row);
      if (watchedBy) watched.push({ row, watchedBy });
      else unwatched.push({ row, watchedBy: null });
    });

    // Hints ride in the same keyed list, so a hint that changes repaints itself without
    // disturbing a single row.
    const byKey = new Map();
    const freshOrder = [];
    const watchedKeys = [];
    hintTexts.forEach((text, index) => {
      const key = `hint#${index}`;
      byKey.set(key, { kind: 'hint', text, sig: JSON.stringify(['hint', text]) });
      freshOrder.push(key);
    });
    [...unwatched, ...watched].forEach(({ row, watchedBy }) => {
      const batchKey = watchRowBatchKey(row);
      // Keys have to be unique within a paint: two rows can legitimately collide (the same
      // session surfacing twice), and a shared key would make them fight over one node.
      let key = batchKey;
      for (let n = 2; byKey.has(key); n += 1) key = `${batchKey}#${n}`;
      // "Tracked by …" names the task by its HEADER when it has one, and only falls back to the
      // task's own text when it doesn't — taskContextLabel is that precedence (taskHeaderTitle,
      // the board header's own order). Truncation is unchanged.
      const watchedTaskText = watchedBy ? taskContextLabel(watchedBy).trim() || 'Untitled Task' : '';
      const watchedTaskPreview =
        watchedTaskText.length > 40 ? `${watchedTaskText.slice(0, 40)}…` : watchedTaskText;
      const entry = {
        kind: 'row',
        row,
        watchedBy,
        watchedTaskPreview,
        batchKey,
        onPick,
        rowOptions,
        batchSelected: false,
        batchLocked: !!watchedBy && watchedBy.id === state.batchDraft?.lockedTaskId,
        isFrozenProcess: row.kind === 'process' && rowOptions.frozenProcessKey === processRowKey(row),
        hasProcessContext: typeof rowOptions.onProcessContext === 'function',
        trackingLabel: watchedBy
          ? watchedBy.id === cursorModalContext?.taskId
            ? 'Tracking this task'
            : `Tracked by ${watchedTaskPreview}`
          : '',
      };
      // Needs the finished entry: a row is picked either by its own key or by the task tracking it.
      entry.batchSelected = batchDraftRowSelected(entry);
      entry.sig = watchRowSignature(entry);
      byKey.set(key, entry);
      freshOrder.push(key);
      if (watchedBy) watchedKeys.push(key);
    });

    // Stable order, decided once per view. Rows are ranked the first time they are seen and then
    // sorted by that rank, so nothing that happens while the picker is open can reshuffle what is
    // already on screen. Without this the list re-sorted by recency on every membership change,
    // and recency churns constantly: a generating agent bumps its transcript's mtime every few
    // hundred ms, so any chat starting or ending resorted all the others under the pointer.
    //
    // A rank outlives its row on purpose. Chats drop out of the list between turns (they stop
    // "generating" for a moment) and a remembered rank puts a returning chat back where it was
    // instead of sending it to the bottom. New chats rank after everything present, in the order
    // the caller sorted them, so they arrive at the end rather than pushing anything down.
    const view = cursorModalContext?.source || '';
    if (view !== watchRowsRender.view) {
      // A different source is a different list; it gets its own first-paint sort.
      watchRowsRender.ranks = new Map();
      watchRowsRender.view = view;
    }
    // Two things are frozen on a row's first appearance, not one:
    //
    //  `band` — 0 for a row nothing is watching, 1 for a grayed "Tracked by …" row. The band sorts
    //  first, so rows you can actually pick sit on top. The unwatched/watched split above cannot
    //  do this on its own: the picker paints once per LEG as it lands, so a tracked row from a
    //  fast leg gets ranked before an untracked row from a slow leg even exists, and then outranks
    //  it for the rest of the view. That is what put an untracked chat below every tracked one.
    //
    //  `seq` — the position within that band, which is the anti-churn guarantee unchanged.
    //
    // Freezing the BAND too (rather than reading it fresh each paint) is what keeps a row claimed
    // by another task from jumping: it grays out exactly where it is, which is the behaviour the
    // hint/claim test pins. The band only decides where a row LANDS, never where it moves to.
    const ranks = watchRowsRender.ranks;
    freshOrder.forEach((key) => {
      const entry = byKey.get(key);
      if (!entry || entry.kind === 'hint') return;
      if (!ranks.has(key)) ranks.set(key, { band: entry.watchedBy ? 1 : 0, seq: ranks.size });
    });
    const order = [
      ...freshOrder.filter((key) => byKey.get(key)?.kind === 'hint'),
      ...freshOrder
        .filter((key) => byKey.get(key)?.kind !== 'hint')
        .sort((a, b) => {
          const ra = ranks.get(a);
          const rb = ranks.get(b);
          return ra.band - rb.band || ra.seq - rb.seq;
        }),
    ];

    const nodesByKey = new Map();
    let previous = null;
    let scrollToFrozen = null;
    order.forEach((key) => {
      const entry = byKey.get(key);
      if (!entry) return;
      let node = watchRowsRender.nodesByKey.get(key);
      if (!node || node.__watchRowSig !== entry.sig) {
        node = entry.kind === 'hint' ? buildWatchHintNode(entry) : buildWatchRowNode(entry);
        node.__watchRowSig = entry.sig;
        if (entry.isFrozenProcess) scrollToFrozen = node;
      }
      if (entry.kind !== 'hint') {
        node.__watchRowState = entry;
        applyWatchRowSelection(node, entry.batchSelected, entry.batchLocked);
      }
      const expected = previous ? previous.nextSibling : listEl.firstChild;
      if (node !== expected) listEl.insertBefore(node, expected);
      previous = node;
      nodesByKey.set(key, node);
    });
    // Everything past the last placed node is gone this paint: rows that ended, plus whatever
    // loading or empty-state message the list happened to be showing.
    let extra = previous ? previous.nextSibling : listEl.firstChild;
    while (extra) {
      const next = extra.nextSibling;
      listEl.removeChild(extra);
      extra = next;
    }

    watchRowsRender = { nodesByKey, order, ranks, view };

    // Only when the locked row was just built — repaints while the list stays frozen must not
    // keep yanking the scroll position back to it.
    if (scrollToFrozen) {
      requestAnimationFrame(() => scrollToFrozen.scrollIntoView({ block: 'nearest' }));
    }
  }
  function watchRowBatchKey(row) {
    if (row.kind === 'process') return `process:${row.source || 'local'}:${row.host || ''}:${row.pid}`;
    if (row.kind === 'browser_chat') return `browser:${row.provider || ''}:${row.conversation_id || row.url || ''}`;
    return `${row.kind || 'agent'}:${row.provider || ''}:${row.session_id || row.conversation_id || row.transcript_path || row.audit_path || ''}`;
  }

  function updateBatchPickerUi() {
    const ctx = batchDraftContext();
    const draft = ctx?.draft || null;
    const enabled = !!cursorModalContext?.batchMode && !!draft;
    // MEMBERSHIP = the flow started on a batch that already exists, so the commit adds members to
    // it. Its member count and the draft's pending count are separate numbers and never summed.
    const membership = !!draft?.membership;
    const memberCount = membership ? (ctx.subject.batch_child_ids || []).length : 0;
    const count = enabled ? batchDraftCount() : 0;
    if (els.cursorBatchSwitch) {
      // T7: Batch is a modal-actions toggle BUTTON now, not a checkbox in the tracking panel — so
      // its "on" state is read and written the way its Stuck/Backlog/Focus/Context/Waiting siblings
      // do it (`.active` + aria-pressed), never `.checked`.
      els.cursorBatchSwitch.classList.toggle('active', enabled);
      els.cursorBatchSwitch.setAttribute('aria-pressed', String(enabled));
      // Two ways the control states a fact rather than offering a choice: this task IS a batch, or
      // it is already inside one. Turning it "off" or "on" would mean nothing the model can honour.
      const lock = cursorModalContext?.batchLockedReason || '';
      els.cursorBatchSwitch.disabled = !!lock;
      els.cursorBatchSwitch.title = lock;
    }
    if (els.cursorBatchCount) {
      els.cursorBatchCount.hidden = !enabled;
      els.cursorBatchCount.textContent = membership
        ? `${memberCount} task${memberCount === 1 ? '' : 's'} in this batch${count ? ` \u00b7 ${count} to add` : ''}`
        : `${count} task${count === 1 ? '' : 's'} selected`;
    }
    // Both ways into a batch are offered whenever batch mode is on — pick live agents in this list,
    // or go pick tasks that are already on the board. Which one a person wants is not something the
    // popup can know from whether the batch exists yet, and picks from the two add up.
    if (els.cursorBatchCreate) {
      els.cursorBatchCreate.hidden = !enabled;
      // A batch that already exists can take ONE more member; a batch that does not exist yet needs
      // two to be a batch at all (the server enforces the same floor).
      els.cursorBatchCreate.disabled = count < batchDraftFloor();
      // Named for what it does to THIS task: an existing batch gains members, a plain task becomes
      // a batch.
      const verb = membership ? 'Add to batch' : 'Create batch';
      els.cursorBatchCreate.textContent = count > 0 ? `${verb} (${count})` : verb;
    }
    if (els.cursorBatchMembers) {
      els.cursorBatchMembers.hidden = !enabled;
    }
  }

  function processHideScopeLabel(rule) {
    if (rule.scope === 'local') return 'Local';
    if (rule.scope === 'remote') return rule.host ? `Remote · ${rule.host}` : 'Remote';
    return 'Local';
  }

  function processHideMatchLabel(rule) {
    if (rule.matchType === 'wildcard') return 'Wildcard';
    if (rule.matchType === 'regex') return 'RegEx';
    return 'Exact';
  }

  function renderProcessHiddenRules(project, task) {
    const rules = readProcessHideRules(project);
    renderWatchSubsourceToggle(project, task, 'process', 'hidden');
    els.cursorRunList.innerHTML = '';
    if (!rules.length) {
      const empty = document.createElement('li');
      empty.className = 'hint process-hidden-empty';
      empty.textContent =
        'No hidden processes. Right-click a process under Local, or add a command rule above.';
      els.cursorRunList.appendChild(empty);
      return;
    }

    rules.forEach((rule) => {
      const li = document.createElement('li');
      li.className = 'process-hidden-rule';
      const description = document.createElement('div');
      description.className = 'process-hidden-rule-description';
      const pattern = document.createElement('code');
      pattern.className = 'process-hidden-rule-pattern';
      pattern.textContent = rule.pattern;
      const meta = document.createElement('span');
      meta.className = 'row-meta';
      meta.textContent = `${processHideMatchLabel(rule)} · ${processHideScopeLabel(rule)}`;
      description.append(pattern, meta);

      const unhide = document.createElement('button');
      unhide.type = 'button';
      unhide.className = 'ghost-button process-unhide-button';
      unhide.textContent = 'Unhide';
      unhide.addEventListener('click', () => {
        if (!removeProcessHideRule(project, rule.id)) return;
        renderProcessHiddenRules(project, task);
        toast('Process rule removed.');
      });
      li.append(description, unhide);
      els.cursorRunList.appendChild(li);
    });
  }

  function processPickerRows(procs) {
    return procs.map((proc) => {
      const hostPrefix = proc.host ? `${proc.host} · ` : '';
      const cwd = typeof proc.cwd === 'string' && proc.cwd.trim() ? proc.cwd.trim() : '';
      const cwdBit =
        cwd.length > 44 ? `${cwd.slice(0, 44)}… · ` : cwd ? `${cwd} · ` : '';
      const cleanedFullCommand = processCommandDisplayLabel(proc.command, { truncate: false });
      return {
        kind: 'process',
        source: proc.host ? 'ssh' : 'local',
        host: proc.host,
        pid: proc.pid,
        pgid: proc.pgid,
        command: proc.command,
        cwd,
        tty: proc.tty,
        completion: proc.completion,
        label: proc.watch_label || processCommandDisplayLabel(proc.command),
        title: cleanedFullCommand || proc.command || '',
        meta: `${hostPrefix}${cwdBit}PID ${proc.pid} · ${proc.etime} · ${Math.round(proc.pcpu)}% CPU · ${proc.tty}`,
      };
    });
  }

  async function reloadLiveProcessPicker(project, task) {
    if (!cursorModalContext) return;
    cursorModalContext.processFreeze = null;
    const source = cursorModalContext.source;
    if (!PROCESS_WATCH_SOURCES.has(source)) return;
    const selectedValue = 'local';
    renderWatchSubsourceToggle(project, task, 'process', selectedValue);
    try {
      await loadModalSource(project, task, source, els.watchSearch.value.trim());
      startCursorModalAutoRefresh();
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderProcessPickerRows(project, task, rows, hintBefore = [], frozenProcessKey = '') {
    const onPick = async (row) => {
      try {
        await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-link`, row);
        closeCursorModal();
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    };
    renderWatchRows(rows, onPick, {
      hintBefore,
      frozenProcessKey,
      onProcessContext: (row) => {
        if (!cursorModalContext) return;
        stopCursorModalAutoRefresh();
        cursorModalLoadToken += 1;
        const lockedKey = processRowKey(row);
        cursorModalContext.processFreeze = { rows: [...rows], hintBefore: [...hintBefore], lockedKey };
        renderProcessPickerRows(project, task, rows, hintBefore, lockedKey);
      },
      onHideFrozen: async (row) => {
        const helper = processHideRulesApi();
        if (!helper) return;
        const rule = helper.exactRuleForProcess(row, {
          id: newProcessHideRuleId(),
          createdAt: Date.now(),
        });
        const result = addProcessHideRule(project, rule);
        if (result.error) {
          toast(result.error, true);
          return;
        }
        toast(result.duplicate ? 'This process is already hidden.' : 'Process hidden.');
        await reloadLiveProcessPicker(project, task);
      },
      onResumeFrozen: () => reloadLiveProcessPicker(project, task),
    });
  }

  function providerRowLabel(provider) {
    if (provider === 'codex') return 'Codex';
    if (provider === 'claude') return 'Claude Code';
    if (provider === 'claude_cowork') return 'Desktop Cowork';
    if (provider === 'chatgpt' || provider === 'chatgpt_desktop') return 'ChatGPT';
    if (provider === 'grok') return 'Grok';
    return 'Gemini';
  }

  function runRecencyMs(run) {
    const direct = Number(run.mtime_ms || run.updated_ms || 0);
    if (Number.isFinite(direct) && direct > 0) return direct;
    return (
      Date.parse(run.updated_at || '') ||
      Date.parse(run.log_started_at || '') ||
      Date.parse(run.log_done_at || '') ||
      Date.parse(run.last_seen_at || '') ||
      0
    );
  }

  async function linkWatchRow(project, task, row, options = {}) {
    if (row.kind === 'ide_agent') {
      // Prompt and Bash details for a local Claude Code watch follow the Settings checkbox
      // (claude_ordinary_content_optin), applied by the server; the live card can still change them.
      await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-link`, {
        kind: 'ide_agent',
        provider: row.provider,
        source: row.source,
        host: row.host,
        projects_root: row.projects_root,
        state_location: row.state_location,
        execution_mode: row.execution_mode,
        source_kind: row.source_kind,
        cache_owner_sha256: row.cache_owner_sha256,
        native_owner_source: row.native_owner_source,
        native_session_id: row.native_session_id,
        repository: row.repository,
        session_id: row.session_id,
        transcript_path: row.transcript_path,
        audit_path: row.audit_path,
        session_dir: row.session_dir,
        title: row.run_title,
        surface: row.surface,
        workspace_path: row.workspace_path,
        model: row.model,
        working_folders: row.working_folders,
        last_user_preview: row.last_user_preview,
        log_path: row.log_path,
        log_request_id: row.log_request_id,
        log_started_at: row.log_started_at,
        log_done_at: row.log_done_at,
      });
    } else if (row.kind === 'browser_chat') {
      await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-link`, {
        kind: 'browser_chat',
        provider: row.provider,
        conversation_id: row.conversation_id,
        url: row.url,
        title: row.displayTitle,
        last_user_preview: row.last_user_preview,
        tab_id: row.tab_id,
        ...(row.surface === 'cowork' ? { surface: 'cowork' } : {}),
      });
    } else {
      await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-link`, row);
    }
    if (options.close !== false) {
      closeCursorModal();
      await refresh();
    }
  }

  /**
   * The picker's commit. Either way it makes one new child task per picked agent row and links the
   * watch; the last call is what differs — a batch parent takes MEMBERS, a plain task becomes the
   * parent of a new batch.
   */
  /**
   * The draft's one write, reached from either surface — the picker's button and the board
   * banner's are the same action on the same draft.
   *
   * Two kinds of member go in: a picked picker row that nothing is tracking yet becomes a NEW task
   * (created here, watch linked onto it), and a task that already exists on the board — board-
   * picked, or picked in the picker because it is already tracking that run — just moves in. The
   * existing ones go first, in board order, so the batch reads the way the board reads.
   *
   * Which final call runs is the whole difference between the three shapes:
   *
   *  - the flow started on a BATCH        → add members to it;
   *  - the flow started on a plain task   → create a batch with that task as the PARENT;
   *  - the flow started on a TRACKED task → create a batch with no parent named, so the server
   *    makes the parent row and the tracked task goes in as a member like any other. (It refuses a
   *    tracked task as a parent, which is why it is locked into `taskIds` instead.)
   */
  async function commitBatchDraft() {
    const ctx = batchDraftContext();
    if (!ctx) return;
    const { draft, project, subject } = ctx;
    const existingIds = batchDraftTaskIds();
    const rows = [...draft.rows.values()];
    if (existingIds.length + rows.length < batchDraftFloor()) return;
    const createdIds = [];
    if (els.cursorBatchCreate) els.cursorBatchCreate.disabled = true;
    if (els.batchEditCreate) els.batchEditCreate.disabled = true;
    try {
      for (const row of rows) {
        const child = await api('POST', `/api/projects/${project.id}/tasks`, {
          text: '',
          allow_blank: true,
          is_agent: true,
        });
        createdIds.push(child.id);
        await linkWatchRow(project, child, row, { close: false });
      }
      const memberIds = [...existingIds, ...createdIds];
      let batchId = subject.id;
      if (draft.membership) {
        await api('POST', `/api/projects/${project.id}/batches/${subject.id}/members`, {
          task_ids: memberIds,
        });
      } else {
        const body = { task_ids: memberIds };
        if (!draft.lockedTaskId) body.parent_task_id = subject.id;
        const batch = await api('POST', `/api/projects/${project.id}/batches`, body);
        batchId = batch.id;
      }
      state.batchDraft = null;
      closeCursorModal();
      state.selectedTaskIds = new Set([batchId]);
      state.selectedTaskId = batchId;
      syncDesktopSelectedTaskShortcut();
      await refresh();
    } catch (err) {
      await Promise.all(createdIds.map((id) => api('DELETE', `/api/projects/${project.id}/tasks/${id}`).catch(() => null)));
      toast(err.message, true);
      updateBatchPickerUi();
      renderPane();
    }
  }

  async function fetchIdeAgentPickerRows(project, source, options = {}) {
    let provider = 'gemini';
    if (source.startsWith('codex')) provider = 'codex';
    else if (source === 'claude-cowork-desktop') provider = 'claude_cowork';
    else if (source.startsWith('claude')) provider = 'claude';
    else if (source === 'chatgpt-desktop') provider = 'chatgpt_desktop';
    else if (source.startsWith('grok')) provider = 'grok';
    const queryParts = [
      `provider=${encodeURIComponent(provider)}`,
      'source=local',
      'active_only=1',
      ...(provider === 'claude_cowork' ? ['desktop_status=1'] : []),
    ];
    let runs = [];
    let desktopStatus = null;
    try {
      const result = await api('GET', `/api/projects/${project.id}/ide-agent-runs?${queryParts.join('&')}`);
      runs = result.runs || [];
      desktopStatus = result.desktop_cowork || null;
    } catch (err) {
      throw err;
    }
    const filtered = (runs || []).filter((run) => {
      if (run.provider !== provider) return false;
      const desktopCowork = run.source_kind === 'claude-desktop-cowork-chrome';
      if (provider === 'claude_cowork') return desktopCowork && run.kind === 'ide_agent' && run.surface === 'desktop'
        && run.source === 'local' && run.execution_mode === 'cloud' && run.source_available === true
        && !run.host && !run.remote_host && typeof run.session_id === 'string' && /^cse_[A-Za-z0-9]{1,160}$/.test(run.session_id);
      if (run.surface === 'claude-cloud-cowork'
        || desktopCowork || ['claude-hub-native-disk-tree', 'claude-cowork-cloud-hook-bridge'].includes(run.source_kind)) return false;
      // ChatGPT Work local is retired (Kaj, 2026-11-29): a Codex run from the ChatGPT app's Work tab (the server marks it by its
      // rollout originator) is not offered. Codex Desktop and the Codex CLI stay.
      if (run.provider === 'codex' && isChatGptWorkOriginator(run.codex_originator)) return false;
      if (provider === 'chatgpt_desktop' && (run.execution_mode !== 'cloud'
        || !['chatgpt-chat', 'chatgpt-work-cloud'].includes(run.surface)
        || run.source !== 'local' || run.remote_host)) return false;
      if (run.host) return false;
      // A HELD run has parked (waiting on a sub-agent, background task, cron/wakeup, or cascade)
      // but its underlying watch is still holding — the agent has NOT finished. Keep it in the
      // picker regardless of the generating/completion_hint levers, exactly like a permission
      // pause below. Without this, a held run's snapshot reads generating:false/completion_hint:true
      // the instant it parks and it would vanish until it resumes (see picker-held-run bug).
      // A local/SSH Codex run stopped on a permission or question gate (server-stamped needs_input
      // + gate_kind) is an active agent that needs you, like a Cloud run that needs input.
      const codexGated = run.provider === 'codex' && run.needs_input === true
        && (run.gate_kind === 'permission' || run.gate_kind === 'question');
      if (run.held !== true && !codexGated && !(run.execution_mode === 'cloud' && run.needs_input === true)) {
        if (run.generating !== true) return false;
        if (run.completion_hint) return false;
      }
      // Note: a pending permission (gemini notification_type === 'ToolPermission') is NOT
      // filtered out here. A chat paused on a permission prompt is still a live run, so it
      // stays in the picker — grayed if a task is watching it (see findWatchingTask /
      // paused_watch_tracking), selectable otherwise — matching how a pending question behaves.
      const pickerLabel = (run.last_user_preview || run.title || run.session_id || '').trim();
      if (isUserRequestInterruptedPickerLabel(pickerLabel)) return false;
      return true;
    });
    const rows = filtered.map((run) => {
      const primaryLabel = provider === 'claude_cowork' && run.mtime_ms
        ? `Desktop Cowork · ${new Date(run.mtime_ms).toLocaleTimeString()}`
        : run.last_user_preview || run.title || run.session_id;
      const rowProvider = run.provider || provider;
      // A Codex run from the ChatGPT for Chrome side panel names the product, not the engine.
      const rowProviderLabel = rowProvider === 'codex' && run.surface === 'chrome'
        ? 'ChatGPT for Chrome'
        : rowProvider === 'chatgpt_desktop'
          ? pickerSurfaceLabel(run.surface, rowProvider) || providerRowLabel(rowProvider) : providerRowLabel(rowProvider);
      const detail = run.workspace_path || run.updated_at || run.session_id;
      const rowSource = run.source || 'local';
      const meta = buildPickerMeta([
        metaIconPart(providerIconSvg(providerIconKind(rowProvider)), rowProviderLabel),
        metaTextPart(clampPickerTitle(run.title)),
        metaTextPart(rowProviderLabel),
        // An Antigravity IDE row shows the desktop-app glyph, as a Cursor IDE watch does.
        metaIconPart(surfaceIconSvg((rowProvider === 'gemini' || rowProvider === 'gemini_cli') && run.surface === 'ide' ? 'desktop' : run.surface),
          pickerSurfaceLabel(run.surface, rowProvider)),
        metaTextPart(run.surface === 'codex-desktop-cloud' || rowProvider === 'chatgpt_desktop'
          ? run.cloud_project || '' : locationLeaf(run.workspace_path)),
        metaTextPart(run.execution_mode === 'cloud' ? 'In the cloud' : localRemoteLabel(rowSource)),
        rowProvider === 'claude_cowork' && run.needs_input === true ? metaTextPart('Needs input') : null,
        rowSource === 'ssh' ? metaTextPart(run.host) : null,
      ]);
      return {
        kind: 'ide_agent',
        provider: rowProvider,
        session_id: run.session_id,
        transcript_path: run.transcript_path,
        audit_path: run.audit_path || '',
        session_dir: run.session_dir || '',
        run_title: run.title || '',
        surface: run.surface || '',
        chat_title: (run.title || '').trim(),
        source: rowSource,
        host: run.host || null,
        projects_root: run.projects_root || null,
        state_location: run.state_location || '',
        execution_mode: run.execution_mode || '',
        source_kind: run.source_kind || '',
        cache_owner_sha256: run.native_owner_source ? undefined : run.cache_owner_sha256 || '',
        native_owner_source: run.native_owner_source,
        native_session_id: run.native_session_id || '',
        repository: run.repository || '',
        workspace_path: run.workspace_path || '',
        working_folders: Array.isArray(run.working_folders) ? run.working_folders : [],
        last_user_preview: run.last_user_preview || '',
        log_path: run.log_path || '',
        log_request_id: run.log_request_id || '',
        log_started_at: run.log_started_at || '',
        log_done_at: run.log_done_at || '',
        label: primaryLabel,
        meta: meta.text,
        metaParts: meta.parts,
        title: primaryLabel,
        recency_ms: runRecencyMs(run),
      };
    });
    if (desktopStatus) rows.desktopCoworkStatus = desktopStatus;
    return rows;
  }

  async function loadIdeAgentPickerRuns(project, task, source, loadToken, options = {}) {
    const rows = await fetchIdeAgentPickerRows(project, source, options);
    if (!cursorModalContext || cursorModalLoadToken !== loadToken) return;
    if (!rows.length) {
      const scanHint = ' Keep this picker open while you start an agent.';
      els.cursorRunList.innerHTML = `<li class="hint" style="padding:12px">No currently generating sessions found yet for this provider.${scanHint}</li>`;
      return;
    }
    renderWatchRows(rows, async (row) => {
      try {
        await linkWatchRow(project, task, row);
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  async function fetchBrowserChatPickerRows(source) {
    const providerMap = {
      'browser-chatgpt': 'chatgpt',
      'browser-claude': 'claude',
      'browser-gemini': 'gemini',
    };
    const provider = providerMap[source];
    const payload = await api('GET', `/api/browser-chats?provider=${encodeURIComponent(provider)}`);
    const { items } = payload;
    // A chatgpt.com Work-tab conversation (its page's record states the Work origin, as lib/watch_attribution.js reads it) is never
    // offered: ChatGPT Work opened in the browser is not tracked (Kaj, 2026-11-18, answer 1). A Chat-tab or unstamped chat stays.
    const withConversation = (items || []).filter((s) => s.conversation_id
      && !(s.provider === 'chatgpt' && !s.surface && s.chatgpt_conversation_origin === 'tpp'));
    const activeSnaps = withConversation.filter((s) => s.generating || (s.surface === 'cowork' && s.needs_input));
    const pickerRows = activeSnaps.map((snap) => {
      const cowork = snap.surface === 'cowork';
      const providerLabel = cowork ? 'Claude Cowork'
        : snap.provider === 'claude' ? 'Claude' : providerRowLabel(snap.provider);
      const preview = (snap.last_user_preview || '').trim();
      const displayTitle = (snap.title || '').trim() || snap.url || snap.conversation_id;
      const metaTitle = displayTitle.length > 64 ? `${displayTitle.slice(0, 64)}…` : displayTitle;
      const meta = buildPickerMeta([
        metaIconPart(providerIconSvg(providerIconKind(snap.provider)), providerLabel),
        metaTextPart(clampPickerTitle(browserRealTitle(snap.title, snap.conversation_id, snap.url))),
        metaTextPart(providerLabel),
        cowork ? metaTextPart('Browser') : null,
        metaTextPart(browserUrlLabel(snap.url)),
      ]);
      return {
        kind: 'browser_chat',
        provider: snap.provider,
        conversation_id: snap.conversation_id,
        ...(cowork ? { surface: 'cowork' } : {}),
        url: snap.url || '',
        displayTitle,
        chat_title: browserRealTitle(snap.title, snap.conversation_id, snap.url),
        last_user_preview: preview,
        tab_id: snap.tab_id,
        label: browserWatchRowLabel(preview, snap.title, snap.conversation_id, snap.url),
        meta: meta.text,
        metaParts: meta.parts,
        title: [displayTitle, snap.url, snap.conversation_id, preview].filter(Boolean).join('\n'),
        recency_ms: runRecencyMs(snap),
      };
    });
    return pickerRows;
  }

  function sortProviderRows(rows) {
    return rows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const delta = (b.row.recency_ms || 0) - (a.row.recency_ms || 0);
        return delta || a.index - b.index;
      })
      .map((item) => item.row);
  }

  function providerEmptyHint(source) {
    if (source === 'provider-openai') {
      return 'No currently generating ChatGPT sessions found yet. Start a Codex run, a ChatGPT desktop Chat or Work conversation, or a ChatGPT browser reply. Browser sessions need the Orchestra Chat Watch extension.';
    }
    if (source === 'provider-claude') {
      return 'No Claude sessions found yet.';
    }
    if (source === 'provider-grok') {
      return 'No currently active Grok sessions found yet. Start Grok locally and keep this picker open.';
    }
    return 'No currently generating Gemini sessions found yet. Start Gemini locally or in the browser. Browser sessions need the Orchestra Chat Watch extension.';
  }

  // Every fetch that feeds one provider button's list, as KEYED legs. Split out of
  // loadProviderPickerRuns so the all-platforms view can ask for the same sets without restating
  // which legs a provider has. Each leg is one independently fetchable source (a hook-store scan,
  // a browser-chat listing); the key names the leg's slot in the progressive cache
  // so a re-fetch replaces exactly its own rows and nothing else.
  function providerPickerLegs(project, source) {
    const liteUi = globalThis.ORCHESTRA_RUNTIME?.lite === true; // read here: tests evaluate this function alone
    if (liteUi && source === 'provider-grok') return [];
    if (source === 'provider-openai') {
      return [
        { key: 'codex-local', fetch: () => fetchIdeAgentPickerRows(project, 'codex-local') },
        ...(!liteUi ? [{ key: 'chatgpt-desktop', fetch: () => fetchIdeAgentPickerRows(project, 'chatgpt-desktop') }] : []),
        { key: 'browser-chatgpt', fetch: () => fetchBrowserChatPickerRows('browser-chatgpt') },
      ];
    }
    if (source === 'provider-claude') {
      return [
        { key: 'claude-ide-local', fetch: () => fetchIdeAgentPickerRows(project, 'claude-ide-local') },
        ...(!liteUi ? [{ key: 'claude-cowork-desktop', fetch: () => fetchIdeAgentPickerRows(project, 'claude-cowork-desktop') }] : []),
        { key: 'browser-claude', fetch: () => fetchBrowserChatPickerRows('browser-claude') },
      ];
    }
    if (source === 'provider-gemini') {
      return [
        { key: 'gemini-ide-local', fetch: () => fetchIdeAgentPickerRows(project, 'gemini-ide-local') },
        { key: 'browser-gemini', fetch: () => fetchBrowserChatPickerRows('browser-gemini') },
      ];
    }
    if (source === 'provider-grok') {
      return [
        { key: 'grok-local', fetch: () => fetchIdeAgentPickerRows(project, 'grok-local') },
      ];
    }
    return [];
  }

  async function loadProviderPickerRuns(project, task, source, loadToken, options = {}) {
    loadAggregatePickerRuns(project, task, source, options);
  }

  // --- The default ALL-platforms view -------------------------------------------------------
  // Sitting above the six platform buttons rather than behind one of them: opening the popup shows
  // every platform's live agents at once, and a platform button only ever
  // NARROWS that list (clicking the lit one again widens it back out).

  const ALL_PLATFORMS_HINT = 'All agent platforms — click a source above to filter, or Process for terminal processes.';

  const ALL_VIEW_PROVIDER_SOURCES = [
    'provider-openai',
    'provider-claude',
    'provider-gemini',
    'provider-grok',
  ];

  // The keyed legs behind one aggregate view: every agent platform's legs for the default
  // all-platforms union, or a single provider's legs for a lit platform button. Terminal processes
  // are NOT a leg here — the default view is agent platforms only, and the Process button (its own
  // source, with its own search box and hide rules) is the way to them.
  function watchPickerLegsForSource(project, source) {
    if (source === 'provider-all') {
      return ALL_VIEW_PROVIDER_SOURCES.flatMap((provider) => providerPickerLegs(project, provider));
    }
    return providerPickerLegs(project, source);
  }

  // --- Progressive aggregate loading --------------------------------------------------------
  // Aggregate views (the all-platforms union and each provider button) used to hold their whole
  // list behind Promise.all of every leg, so one slow leg — usually an ssh remote timing out —
  // delayed rows the server already had in hand; browser chats were the visible victim. Now each
  // leg paints as it lands: a leg's last rows live in a cache slot under its key, a finished
  // fetch replaces only that slot, and the list re-renders from the union of all slots. Legs
  // refresh independently too — the auto-refresh tick only kicks legs that are NOT already in
  // flight, so a fast leg keeps its ~700ms cadence while a slow remote leg is still waiting on
  // its own previous fetch.
  //
  // Failure isolation is per leg, same rule as before: one platform being unreachable (chat
  // extension not loaded, `ps` error) must narrow the list,
  // never blank the other legs.
  let aggregatePicker = null;
  let aggregatePickerGeneration = 0;
  let aggregatePickerRenderQueued = false;

  function aggregatePickerEmptyHint(source) {
    if (source === 'provider-all') {
      return 'No active agents found yet on any platform. Keep this picker open — new ones appear here automatically.';
    }
    return providerEmptyHint(source);
  }

  /**
   * How long a chat stays listed after it stops generating.
   *
   * A picker row means "this chat is generating right now", read straight from the provider's
   * live flag. That flag dips between turns and across the odd snapshot race, so a chat that is
   * still very much running could blink out of the list and back — the row vanishing and
   * reappearing a moment later. Each leg re-polls every ~700ms, so a dip only shows up at all
   * when it straddles a poll; 1.5s rides out two consecutive polls that missed it.
   *
   * The cost is that a chat which has genuinely finished lingers for that long before leaving.
   * That is the right side to err on: a row that overstays by a beat is easy to ignore, whereas
   * one that flickers is unreadable — and the alternative, a row that vanishes mid-click, is the
   * failure this whole area has been fighting.
   */
  const PICKER_ROW_HOLD_MS = 1500;

  /**
   * `live` rows plus any chat last seen within the hold window, so a momentary stop does not blink
   * a row out. `seen` is the caller's Map of key -> { row, at }; it is updated in place and pruned
   * of anything past the window. The held row is the last one we saw, so it keeps whatever title
   * and meta it had while generating.
   */
  function withHeldPickerRows(live, seen, nowMs, holdMs) {
    const liveKeys = new Set();
    live.forEach((row) => {
      const key = watchRowBatchKey(row);
      liveKeys.add(key);
      seen.set(key, { row, at: nowMs });
    });
    const held = [];
    for (const [key, entry] of [...seen]) {
      if (liveKeys.has(key)) continue;
      if (nowMs - entry.at > holdMs) {
        seen.delete(key);
        continue;
      }
      held.push(entry.row);
    }
    return held.length ? [...live, ...held] : live;
  }

  function desktopCoworkPickerHint(status) {
    if (!status) return '';
    if (status.enabled !== true) return 'Desktop Cowork background reads are off in Orchestra Settings.';
    if (status.observer === 'accessibility_unavailable') return 'Allow Orchestra in macOS Accessibility settings for Desktop Cowork.';
    if (status.observer === 'input_monitoring_unavailable') return 'Allow Orchestra in macOS Input Monitoring settings for Desktop Cowork.';
    if (status.lookup === 'desktop_account_unavailable') return 'Orchestra could not verify the current Claude Desktop sign-in.';
    if (status.lookup === 'chrome_account_unavailable') return 'Sign in to Claude in Chrome to discover this Desktop Cowork session.';
    if (status.lookup === 'chrome_account_mismatch') return 'The Claude accounts in Chrome and Claude Desktop do not match.';
    if (status.lookup === 'organization_ambiguous') return 'Orchestra could not verify the workspace for this Desktop Cowork session.';
    if (status.lookup === 'worker_state_unknown') return 'Orchestra found the Desktop Cowork session and is waiting for a readable worker state.';
    return 'Start Cowork in Claude Desktop on this Mac. Keep Claude visible until the new conversation opens, and keep Chat Watch running in Chrome signed in to the same Claude account.';
  }

  function renderAggregatePickerRows() {
    const agg = aggregatePicker;
    if (!agg || !cursorModalContext || cursorModalContext.source !== agg.source) return;
    if (els.cursorRunModal.hidden) return;
    const rows = sortProviderRows(oneRowPerChatGptServerConversation(
      withHeldPickerRows(
        agg.legs.flatMap((leg) => agg.cache.get(leg.key) || []),
        agg.seen,
        Date.now(),
        PICKER_ROW_HOLD_MS
      )
    ));
    const desktopHint = agg.source === 'provider-claude'
      ? desktopCoworkPickerHint(agg.cache.get('claude-cowork-desktop')?.desktopCoworkStatus) : '';
    if (!rows.length) {
      // Until every leg has settled at least once, keep whatever is on screen (the "Loading…"
      // hint on a fresh open) instead of flashing the empty state while slower legs are pending.
      if (agg.settled.size < agg.legs.length) return;
      els.cursorRunList.innerHTML = `<li class="hint" style="padding:12px">${[aggregatePickerEmptyHint(agg.source), desktopHint].filter(Boolean).join(' ')}</li>`;
      return;
    }
    renderWatchRows(
      rows,
      async (row) => {
        try {
          await linkWatchRow(agg.project, agg.task, row);
        } catch (err) {
          toast(err.message, true);
        }
      },
      agg.source === 'provider-all' ? { hintBefore: ALL_PLATFORMS_HINT } : desktopHint ? { hintBefore: desktopHint } : {}
    );
  }

  // Leg completions can land a few microtasks apart; coalesce them into one paint per burst.
  // A timer rather than requestAnimationFrame on purpose: rAF never fires while the window is
  // hidden, which would leave the picker frozen on whatever it last painted until the window came
  // back — a real state for a tray/background window. Timers still fire (throttled) when hidden,
  // and the throttle is well under the 700ms refresh cadence anyway.
  function scheduleAggregatePickerRender() {
    if (aggregatePickerRenderQueued) return;
    aggregatePickerRenderQueued = true;
    setTimeout(() => {
      aggregatePickerRenderQueued = false;
      renderAggregatePickerRows();
    }, 0);
  }

  // Kick every leg that is not already fetching. Deliberately NOT awaited by callers: the picker
  // must never wait for the slowest leg before painting (or before the next auto-refresh tick).
  function refreshAggregatePickerLegs() {
    const agg = aggregatePicker;
    if (!agg) return;
    const generation = agg.generation;
    for (const leg of agg.legs) {
      if (agg.inFlight.has(leg.key)) continue;
      agg.inFlight.add(leg.key);
      Promise.resolve()
        .then(() => leg.fetch())
        .then((rows) => rows || [])
        .catch(() => [])
        .then((rows) => {
          agg.inFlight.delete(leg.key);
          if (!aggregatePicker || aggregatePicker.generation !== generation) return;
          agg.cache.set(leg.key, rows);
          agg.settled.add(leg.key);
          scheduleAggregatePickerRender();
        });
    }
  }

  function loadAggregatePickerRuns(project, task, source, options = {}) {
    const quiet = !!options.quiet;
    const sameView =
      quiet &&
      aggregatePicker &&
      aggregatePicker.source === source &&
      aggregatePicker.project?.id === project.id &&
      aggregatePicker.task?.id === task.id;
    if (sameView) {
      // Same view, fresh tick: rebind to the newest board objects so row clicks link against
      // them, rebuild the legs around the fresh project (remote config may have changed), and
      // keep the cache so rows from still-pending legs stay on screen.
      aggregatePicker.project = project;
      aggregatePicker.task = task;
      aggregatePicker.legs = watchPickerLegsForSource(project, source);
    } else {
      aggregatePickerGeneration += 1;
      aggregatePicker = {
        generation: aggregatePickerGeneration,
        source,
        project,
        task,
        legs: watchPickerLegsForSource(project, source),
        cache: new Map(),
        settled: new Set(),
        inFlight: new Set(),
        // Row key -> { row, at }: the last time each chat was seen generating, which is what
        // withHeldPickerRows uses to ride out a momentary stop (see below).
        seen: new Map(),
      };
    }
    refreshAggregatePickerLegs();
  }

  async function loadAllPlatformsPickerRuns(project, task, loadToken, options = {}) {
    loadAggregatePickerRuns(project, task, 'provider-all', options);
  }

  async function loadModalSource(project, task, source, query = '', options = {}) {
    const quiet = !!options.quiet;
    const loadToken = ++cursorModalLoadToken;
    cursorModalContext.source = source;
    const useSearch = source === 'process-local' || source === 'process-remote';
    const useHiddenRules = source === 'process-hidden';
    els.watchSearch.hidden = !useSearch;
    if (els.processHiddenForm) els.processHiddenForm.hidden = !useHiddenRules;
    if (!quiet || !useSearch) {
      els.watchSearch.value = query;
    }
    const processQuery = useSearch ? (quiet ? els.watchSearch.value.trim() : query) : '';
    if (useHiddenRules) {
      renderProcessHiddenRules(project, task);
      return;
    }
    if (!quiet) {
      els.cursorRunList.innerHTML = '';
      const loading = document.createElement('li');
      loading.className = 'hint';
      loading.style.padding = '12px';
      loading.textContent = `Loading ${watchSourceLabel(source)}…`;
      els.cursorRunList.appendChild(loading);
    }

    // Literal rather than ALL_WATCH_SOURCE: tests/grok_picker_routing.test.js evaluates this one
    // function in a sandbox with only its named deps in scope, so every routing branch here has to
    // compare against a plain string. Keep it in sync with ALL_WATCH_SOURCE.
    if (source === 'provider-all') {
      await loadAllPlatformsPickerRuns(project, task, loadToken, options);
      return;
    }

    if (
      source === 'provider-openai' ||
      source === 'provider-claude' ||
      source === 'provider-gemini' ||
      source === 'provider-grok'
    ) {
      await loadProviderPickerRuns(project, task, source, loadToken, options);
      return;
    }

    if (
      source === 'codex-local' ||
      source === 'claude-ide-local' ||
      source === 'gemini-ide-local' ||
      source === 'grok-local'
    ) {
      await loadIdeAgentPickerRuns(project, task, source, loadToken, options);
      return;
    }

    if (
      source === 'browser-chatgpt' ||
      source === 'browser-claude' ||
      source === 'browser-gemini'
    ) {
      const rows = await fetchBrowserChatPickerRows(source);
      if (!cursorModalContext || cursorModalLoadToken !== loadToken) return;
      els.cursorRunList.innerHTML = '';
      if (!rows.length) {
        const hint = document.createElement('li');
        hint.className = 'hint';
        hint.style.padding = '12px';
        hint.textContent =
          'No currently generating chats found. Open a chat with the Orchestra Chat Watch extension loaded, start or resume a reply, then keep this picker open.';
        els.cursorRunList.appendChild(hint);
      } else {
        renderWatchRows(rows, async (row) => {
          try {
            await linkWatchRow(project, task, row);
          } catch (err) {
            toast(err.message, true);
          }
        });
      }
      return;
    }

    const endpoint = `/api/projects/${project.id}/processes/local?query=${encodeURIComponent(processQuery)}`;
    const result = await api('GET', endpoint);
    if (!cursorModalContext || cursorModalLoadToken !== loadToken) return;
    const allProcs = result.items || [];
    const hideHelper = processHideRulesApi();
    const procs = hideHelper
      ? hideHelper.filterVisibleProcesses(allProcs, readProcessHideRules(project))
      : allProcs;
    const remoteErrHints = Array.isArray(result.remote_errors)
      ? result.remote_errors.map((e) => `${e.host}: ${e.error}`)
      : [];
    if (!procs.length) {
      const parts = [];
      for (const line of remoteErrHints) {
        parts.push(`<li class="hint" style="padding:12px">${line}</li>`);
      }
      const msg =
        allProcs.length
          ? 'All matching processes are hidden. Open the Hidden tab to review or remove hide rules.'
          : result.no_match_reason === 'workspace'
          ? 'No processes with cwd under this project’s workspaces matched. Try clearing the search, add or adjust Workspaces in project settings, or remove all workspaces there to list every process again. Keep this picker open and new matches will appear automatically.'
          : remoteErrHints.length
            ? 'No processes from reachable remotes matched. Keep this picker open and the list will update automatically.'
            : 'No running processes matched. Keep this picker open and new processes will appear automatically.';
      parts.push(`<li class="hint" style="padding:12px">${msg}</li>`);
      els.cursorRunList.innerHTML = parts.join('');
      return;
    }
    const rows = processPickerRows(procs);
    const hintBefore = [
      ...remoteErrHints,
      ...(result.truncated && result.workspace_roots_applied
        ? [
            'Workspace cwd scan hit the safety cap; only the first chunk of matching processes was checked. Type a narrower search (command, pid, tty) to reduce the list.',
          ]
        : []),
    ];
    renderProcessPickerRows(project, task, rows, hintBefore);
  }

  /**
   * `options.batchMembership` marks the one caller that opens this popup for a batch PARENT — the
   * batch status pill. That opening arms batch mode up front (Kaj: "batch is already on").
   *
   * Opening is also how the flow comes BACK from the board ("Edit batch"): a draft belonging to
   * this same task survives and re-arms batch mode with every pick still in it. A draft belonging
   * to any other task does not — opening a different task's popup ends that flow.
   */
  async function openCursorWaitModal(project, task, options = {}) {
    stopCursorModalAutoRefresh();
    if (state.batchDraft && state.batchDraft.subjectTaskId !== task.id) state.batchDraft = null;
    const membership = options.batchMembership === true && task.is_batch === true;
    if (membership && !state.batchDraft) state.batchDraft = newBatchDraft(project, task);
    // Back from the board: the banner goes away, the picker takes over again.
    if (state.batchDraft) state.batchDraft.onBoard = false;
    // Two states the Batch control can only report, not offer: this task IS a batch, or it is
    // already inside one (the server refuses to batch it again either way).
    const batchLockedReason = task.is_batch
      ? 'This task is a batch'
      : task.batch_parent_id
        ? 'This task is already in a batch'
        : '';
    cursorModalContext = {
      projectId: project.id,
      taskId: task.id,
      source: null,
      // Which platform button is lit, i.e. which platform the list is FILTERED to. null = the
      // default all-platforms view. Session-only by design: the popup no longer restores a
      // per-task platform, it always opens on all platforms.
      activeKind: null,
      // The picks themselves live on `state.batchDraft`, which outlives this popup; all the popup
      // holds is whether the control is armed.
      batchMode: !!state.batchDraft,
      batchLockedReason,
    };
    els.cursorRunModal.hidden = false;
    updateModalTaskButtons(task);
    els.watchSearch.hidden = true;
    els.watchSearch.value = '';
    els.processHiddenForm.hidden = true;
    els.processHiddenError.hidden = true;
    resetWatchRowsRender();
    updateBatchPickerUi();

    // Opening ALWAYS lands on the all-platforms view — no platform button lit, every platform's
    // live agents already listed. (This used to restore a per-task saved
    // platform and otherwise show a "choose a platform" hint; both are gone.)
    await showAllWatchPlatforms(project, task);
  }

  const HOOK_INSTALL_AGENTS = [
    { key: 'claude', label: 'Claude', localPath: '/api/claude-hooks/install-local' },
    { key: 'gemini', label: 'Gemini', localPath: '/api/gemini-hooks/install-local' },
    { key: 'codex', label: 'Codex', localPath: '/api/codex-hooks/install-local' },
  ];

  async function installAllAgentHooks() {
    const localResults = await Promise.all(
      HOOK_INSTALL_AGENTS.map(async (agent) => {
        try {
          const data = await api('POST', agent.localPath);
          return { agent, ok: true, untrusted: agent.key === 'codex' && data?.trust && !data.trust.ok };
        } catch (err) {
          return { agent, ok: false, error: err.message };
        }
      })
    );

    return { localResults };
  }

  function summarizeInstallAllHooks({ localResults }) {
    const failures = [];
    for (const r of localResults) {
      if (!r.ok) failures.push(`${r.agent.label} local: ${r.error || 'failed'}`);
    }
    const allOk = failures.length === 0;
    // Codex hooks installed but not trusted would not run (no review prompt on some routes): say so.
    const untrusted = [...localResults.filter((r) => r.untrusted).map(() => 'this Mac')];
    let message;
    if (allOk) {
      message = 'Local hooks installed for all agents.';
    } else {
      message = failures.join('; ');
    }
    if (untrusted.length) message += ` Codex trust was not recorded on ${untrusted.join(', ')}: approve Orchestra's hooks in Codex there.`;
    if (localResults.some(r => r.agent.key === 'claude' && r.ok)) {
      message += ' Restart local Claude sessions to enable approval updates.';
    }
    return { allOk, message };
  }

  async function updateHookStatus() {
    const hooks = {};
    if (!els.claudeHookStatusText) return;
    try {
      const st = await api('GET', '/api/claude-hooks/status');
      hooks.claude = st.local;
      const reason = st.local?.reinstall_reason ? ` (${st.local.reinstall_reason})` : '';
      const local = st.local?.needs_reinstall ? `local: update needed${reason}`
        : st.local?.installed ? 'local: installed' : 'local: missing';
      els.claudeHookStatusText.textContent = local;
    } catch {
      els.claudeHookStatusText.textContent = 'hook status unavailable';
    }
    if (!els.geminiHookStatusText) return;
    try {
      const st = await api('GET', '/api/gemini-hooks/status');
      hooks.gemini = st.local;
      const local = st.local?.needs_reinstall ? 'local: update needed'
        : st.local?.installed ? 'local: installed' : 'local: missing';
      els.geminiHookStatusText.textContent = local;
    } catch {
      els.geminiHookStatusText.textContent = 'hook status unavailable';
    }
    if (els.codexHookStatusText) {
      try {
        const st = await api('GET', '/api/codex-hooks/status');
        hooks.codex = st.local;
        const local = st.local?.needs_reinstall ? 'local: update needed'
          : st.local?.installed ? 'local: installed' : 'local: missing';
        els.codexHookStatusText.textContent = local;
      } catch { els.codexHookStatusText.textContent = 'hook status unavailable'; }
    }
    renderAutoContextHookNotice(hooks);
  }


  function setupCursorRunModal() {
    els.cursorModalCancel.addEventListener('click', () => closeCursorModal());
    els.cursorBatchSwitch?.addEventListener('click', () => {
      if (!cursorModalContext) return;
      // T13: on a batch parent (and on a task already inside a batch) the control is a statement,
      // not a toggle — it is `disabled` too.
      if (cursorModalContext.batchLockedReason) return;
      const ctx = modalProjectTask();
      if (!ctx) return;
      cursorModalContext.batchMode = !cursorModalContext.batchMode;
      // Turning it on starts the draft. A TRACKED task cannot be the batch's parent (the server
      // refuses that), so `newBatchDraft` locks it in as a member instead — which is why its own
      // row in the list below comes up picked, and why the count starts at 1.
      state.batchDraft = cursorModalContext.batchMode ? newBatchDraft(ctx.project, ctx.task) : null;
      repaintWatchRowSelection();
      updateBatchPickerUi();
    });
    els.cursorBatchCreate?.addEventListener('click', () => commitBatchDraft());
    // T13: the popup closes to REVEAL the board — the same idiom attachModalStuckDrag uses — and
    // the banner takes over as the visible affordance for the mode.
    els.cursorBatchMembers?.addEventListener('click', () => {
      if (!state.batchDraft) return;
      // The draft is NOT cleared: closing the popup only hands the same draft to the board, and
      // "Edit batch" hands it straight back. A plain task lands in the pending shape, a batch
      // parent in the live one; both are the same mode over the same draft.
      closeCursorModal({ keepBatchDraft: true });
      enterBatchMembershipEdit();
    });
    els.batchEditCreate?.addEventListener('click', () => commitBatchDraft());
    els.batchEditPicker?.addEventListener('click', () => reopenBatchPicker());
    els.batchEditDone?.addEventListener('click', () => exitBatchMembershipEdit());
    // Escape is the other exit. It defers to any open modal, which has its own Escape meaning.
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.batchDraft?.onBoard) return;
      if (document.querySelector('.modal-overlay:not([hidden])')) return;
      event.preventDefault();
      exitBatchMembershipEdit();
    });
    attachModalStuckDrag(els.cursorWaitStuck);
    els.cursorWaitBacklog.addEventListener('click', async () => {
      const ctx = modalProjectTask();
      if (!ctx) return;
      const next = !ctx.task.is_task_backlog;
      els.cursorWaitBacklog.classList.toggle('active', next);
      await patchTask(ctx.project, ctx.task, { is_task_backlog: next });
    });
    els.cursorWaitDeep.addEventListener('click', async () => {
      const ctx = modalProjectTask();
      if (!ctx) return;
      const next = ctx.task.deep !== true;
      els.cursorWaitDeep.classList.toggle('active', next);
      await patchTask(ctx.project, ctx.task, { deep: next });
    });
    els.cursorWaitFocus.addEventListener('click', () => {
      const ctx = modalProjectTask();
      if (!ctx) return;
      closeCursorModal();
      openTaskFocusModal(ctx.project, ctx.task);
    });
    els.cursorWaitContext.addEventListener('click', () => {
      const ctx = modalProjectTask();
      if (!ctx) return;
      closeCursorModal();
      openContextModal(ctx.project, ctx.task);
    });
    els.cursorWaitAddTitle.addEventListener('click', () => {
      const ctx = modalProjectTask();
      if (!ctx) return;
      closeCursorModal();
      // The one action that means something different on a batch: a batch has no agent header to
      // fill in, so "Add Header" is the rename — the same inline editor clicking the title opens.
      if (ctx.task.is_batch) {
        beginBatchTitleEditOnBoard(ctx.project, ctx.task);
        return;
      }
      openAddTitleModal(ctx.project, ctx.task);
    });
    els.cursorWaitSetDone.addEventListener('click', async () => {
      if (!cursorModalContext) return;
      const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
      const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
      if (!project || !task) {
        closeCursorModal();
        return;
      }
      // A batch parent has no watcher of its own, so there is no watch to complete: "Set to done"
      // is a display OVERRIDE — the dedicated done_override flag, not the status field, so the
      // checkbox tick stays independent. The pill shows a plain green done (no count) while it is
      // on; its children are untouched; clicking the button again clears it back to whatever the
      // children add up to.
      if (task.is_batch) {
        closeCursorModal();
        const turningOn = task.done_override !== true;
        // The two overrides are mutually exclusive — turning Set-to-done ON drops a Waiting.
        await patchTask(project, task, {
          done_override: turningOn,
          ...(turningOn && task.status === 'waiting' ? { status: 'todo' } : {}),
        });
        return;
      }
      closeCursorModal();
      await markWatchDone(project, task);
    });
    els.cursorWaitManual.addEventListener('click', async () => {
      if (!cursorModalContext) return;
      const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
      const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
      if (!project || !task) {
        closeCursorModal();
        return;
      }
      // Same override, other half: Waiting sets ONLY the batch parent to waiting, and a second
      // click clears it. (On a normal task the manual wait is cleared from the pill's right-click
      // menu instead, which is why the branch below has no "turn it off" case.)
      if (task.is_batch) {
        closeCursorModal();
        const turningOn = task.status !== 'waiting';
        // The other half of the same exclusion: turning Waiting ON drops a Set-to-done.
        await patchTask(project, task, {
          status: turningOn ? 'waiting' : 'todo',
          ...(turningOn ? { done_override: false } : {}),
        });
        return;
      }
      try {
        // Async attention presents todo over an active waiting watch; changing it to a manual
        // wait must still unlink that actual running watcher.
        const executionStatus = task.async_question?.execution_status || task.status;
        if (executionStatus === 'waiting' && getTaskWatchTracking(task)) {
          await api('POST', `/api/projects/${project.id}/tasks/${task.id}/watch-unlink`);
        } else if (executionStatus !== 'waiting') {
          await api('PATCH', `/api/projects/${project.id}/tasks/${task.id}`, { status: 'waiting' });
        }
        closeCursorModal();
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.watchSourceChoices.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-watch-kind]');
      if (!btn || !cursorModalContext) return;
      const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
      const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
      if (!project || !task) return;
      const kind = btn.dataset.watchKind;
      // A platform button is a FILTER on the all-platforms default: clicking the lit one clears
      // the filter and widens the list back out to every platform.
      if (kind && kind === cursorModalContext.activeKind) {
        await showAllWatchPlatforms(project, task);
        return;
      }
      await activateWatchGroup(project, task, kind);
    });
    els.cursorRemoveArchivedWatch?.addEventListener('click', async () => {
      const ctx = modalProjectTask();
      if (!ctx?.task.archived_watch_tracking) return;
      try {
        await api('POST', `/api/projects/${ctx.project.id}/tasks/${ctx.task.id}/watch-unlink`, { archived_only: true });
        closeCursorModal();
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    });
    for (const [key, spec] of Object.entries(APP_SETTING_BOXES)) {
      els[spec.box]?.addEventListener('change', event => saveAppSetting(key, event.target.checked === true));
    }
    // Settings -> Hooks is this machine only, with no project or task in context: every install
    // refreshes the status lines itself.
    els.installAllHooksBtn?.addEventListener('click', async () => {
      const buttons = [
        els.installAllHooksBtn,
        els.installLocalClaudeHooksBtn,
        els.installLocalGeminiHooksBtn,
        els.installLocalCodexHooksBtn,
      ].filter(Boolean);
      buttons.forEach((btn) => {
        btn.disabled = true;
      });
      if (els.installAllHooksStatus) els.installAllHooksStatus.textContent = 'Installing…';
      try {
        const outcome = await installAllAgentHooks();
        const { allOk, message } = summarizeInstallAllHooks(outcome);
        toast(message, !allOk);
        if (els.installAllHooksStatus) {
          els.installAllHooksStatus.textContent = allOk ? 'Done.' : message;
        }
        await updateHookStatus();
      } catch (err) {
        toast(err.message, true);
        if (els.installAllHooksStatus) els.installAllHooksStatus.textContent = err.message;
      } finally {
        buttons.forEach((btn) => {
          btn.disabled = false;
        });
      }
    });
    els.installLocalClaudeHooksBtn?.addEventListener('click', async () => {
      try {
        await api('POST', '/api/claude-hooks/install-local');
        toast('Local Claude tracking installed. Restart Claude sessions to enable approval updates.');
        await updateHookStatus();
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.testClaudeHooksBtn?.addEventListener('click', async () => {
      try {
        await api('POST', '/api/claude-hooks/test');
        toast('Inserted Claude hook test event.');
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.installLocalGeminiHooksBtn?.addEventListener('click', async () => {
      try {
        await api('POST', '/api/gemini-hooks/install-local');
        toast('Local Antigravity hooks installed.');
        await updateHookStatus();
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.testGeminiHooksBtn?.addEventListener('click', async () => {
      try {
        await api('POST', '/api/gemini-hooks/test');
        toast('Inserted Antigravity hook test event.');
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.installLocalCodexHooksBtn?.addEventListener('click', async () => {
      try {
        const data = await api('POST', '/api/codex-hooks/install-local');
        if (data?.trust?.ok) toast('Installed local Codex hooks and recorded Codex trust for them.');
        else toast(`Installed local Codex hooks, but Codex trust was not recorded (${data?.trust?.error || 'unknown'}). Approve Orchestra's hooks in Codex.`, true);
        await updateHookStatus();
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.testCodexHooksBtn?.addEventListener('click', async () => {
      try {
        await api('POST', '/api/codex-hooks/test');
        toast('Inserted Codex hook test event.');
      } catch (err) {
        toast(err.message, true);
      }
    });
    els.processHiddenForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!cursorModalContext || cursorModalContext.source !== 'process-hidden') return;
      const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
      const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
      if (!project || !task) return;

      const result = addProcessHideRule(project, {
        id: newProcessHideRuleId(),
        pattern: els.processHiddenPattern.value,
        matchType: els.processHiddenMatchType.value,
        createdAt: Date.now(),
      });
      if (result.error || result.duplicate) {
        els.processHiddenError.textContent = result.error || 'That hide rule already exists.';
        els.processHiddenError.hidden = false;
        return;
      }
      els.processHiddenError.hidden = true;
      els.processHiddenError.textContent = '';
      els.processHiddenPattern.value = '';
      renderProcessHiddenRules(project, task);
      els.processHiddenPattern.focus();
      toast('Process hide rule added.');
    });
    els.processHiddenPattern.addEventListener('input', () => {
      els.processHiddenError.hidden = true;
      els.processHiddenError.textContent = '';
    });
    let searchTimer = null;
    els.watchSearch.addEventListener('input', () => {
      if (!cursorModalContext || !cursorModalContext.source) return;
      const source = cursorModalContext.source;
      if (!source.startsWith('process')) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(async () => {
        const project = state.data.projects.find((p) => p.id === cursorModalContext.projectId);
        const task = project?.tasks.find((t) => t.id === cursorModalContext.taskId);
        if (!project || !task) return;
        try {
          await loadModalSource(project, task, source, els.watchSearch.value.trim());
        } catch (err) {
          toast(err.message, true);
        }
      }, 200);
    });
    els.cursorRunModal.addEventListener('click', (e) => {
      if (e.target === els.cursorRunModal) closeCursorModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.cursorRunModal.hidden) {
        e.preventDefault();
        closeCursorModal();
      }
    });
  }

  function hasLinkedWaitingTasks() {
    return state.data.projects.some((p) =>
      (p.tasks || []).some(
        (t) =>
          !!t.auto_context?.pending ||
          // Actively tracking an agent...
          (t.status === 'waiting' && getTaskWatchTracking(t)) ||
          // A checked Codex note still has a live watch. Keep observing it before its first
          // async question and after the last answer clears attention.
          (t.status === 'done' && t.watch_tracking?.kind === 'ide_agent' &&
            t.watch_tracking.provider === 'codex' &&
            ['', 'cli', 'desktop', 'plugin'].includes(t.watch_tracking.surface || '') &&
            (((!t.watch_tracking.source || t.watch_tracking.source === 'local') &&
              !t.watch_tracking.host && !t.watch_tracking.remote_host))) ||
          // Chrome async observation is local and bound to the authenticated native parent stamp.
          (t.status === 'done' && t.watch_tracking?.kind === 'ide_agent' &&
            t.watch_tracking.provider === 'codex' && t.watch_tracking.surface === 'chrome' &&
            t.watch_tracking.codex_originator === 'codex-chrome-extension-sidepanel' &&
            t.watch_tracking.source === 'local' && !t.watch_tracking.host && !t.watch_tracking.remote_host &&
            [t.watch_tracking.agent_id, t.watch_tracking.agentId, t.watch_tracking.parent_thread_id]
              .every(value => value === undefined || value === null || value === '') &&
            (!Object.hasOwn(t.watch_tracking, 'is_subagent') || t.watch_tracking.is_subagent === false) &&
            (!Object.hasOwn(t.watch_tracking, 'thread_source') || typeof t.watch_tracking.thread_source === 'string' &&
              t.watch_tracking.thread_source.toLowerCase() !== 'subagent') &&
            typeof t.watch_tracking.thread_id === 'string' && !!t.watch_tracking.thread_id &&
            t.watch_tracking.thread_id.trim() === t.watch_tracking.thread_id &&
            t.watch_tracking.session_id === t.watch_tracking.thread_id) ||
          // Async questions change only the attention presentation to todo; the underlying
          // watch keeps executing and answers need to be observed.
          (t.async_question?.pending_count > 0) ||
          // ...or paused on a needs-input gate (question/permission). The server keeps
          // working — it can resume tracking once you answer and then mark the watch
          // done — so we must keep polling to observe that, otherwise the pill stays
          // frozen on "needs input" until a manual reload.
          t.paused_watch_tracking ||
          // ...or finished ("done" pill) but still holding its re-arm binding. When a
          // follow-up prompt fires, the server flips the watch done→working the instant
          // its UserPromptSubmit hook arrives — but with no other task tracking, this
          // poll would otherwise be dormant and the pill stays frozen on "done" until a
          // manual UI action (opening the picker, sending another prompt) forces a
          // refresh. The binding is cleared on re-arm (→ waiting) and on watch-ack, so
          // this does not poll forever.
          (t.status === 'todo' && t.watch_finished && t.completed_watch_tracking) ||
          // ...or a CANCELLED turn still holding its re-arm binding (watch_finished nulled,
          // completed_watch_tracking marked clear_cancelled). A fresh generation re-arms
          // cancelled→working the instant its hook arrives; with no other watch active this poll
          // would otherwise be dormant and the pill would freeze on "cancelled" until a manual UI
          // action (StateContract F9). Cleared on re-arm (→ waiting) and on dismiss (marker dropped).
          (t.status === 'todo' && !t.watch_finished && t.completed_watch_tracking && t.completed_watch_tracking.clear_cancelled)
      )
    );
  }

  function startLinkedWaitingRefresh() {
    // Poll fairly often while a watch is active or paused so pill transitions
    // (tracking ↔ needs input ↔ done) feel responsive. Match the server's ~2s
    // watch poller so the UI is not the slower leg during needs-input gates.
    setInterval(() => {
      // Live-feed delta poll piggybacks this same 2s tick. It is a no-op in plain mode and
      // fails quietly (cells simply show nothing new) — see live_feed_ui.js pollTick.
      if (window.LiveFeedUI) LiveFeedUI.pollTick();
      const time = Date.now();
      const timerDue = state.data.projects.some(project =>
        project.tasks.some(task => task.stuck_until && task.stuck_until <= time));
      if (!timerDue && !hasLinkedWaitingTasks()) return;
      refresh({ preserveTaskList: true }).catch(() => {});
    }, 2_000);
    setInterval(() => {
      const time = Date.now();
      els.taskList.querySelectorAll('[data-stuck-deadline]').forEach(countdown => {
        countdown.textContent = window.TaskInteractions.stuckCountdown(Number(countdown.dataset.stuckDeadline), time);
      });
    }, 1000);
  }

  // --- Project forms ---

  function buildColorRow(container, selected, onSelect) {
    container.innerHTML = '';
    COLORS.forEach((c) => {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = `color-swatch ${c}`;
      sw.dataset.color = c;
      if (c === selected) sw.classList.add('selected');
      sw.addEventListener('click', () => {
        [...container.querySelectorAll('.color-swatch')].forEach((s) => s.classList.remove('selected'));
        sw.classList.add('selected');
        onSelect(c);
      });
      container.appendChild(sw);
    });
  }

  function normalizeLaunchCommands(commands) {
    const list = Array.isArray(commands) ? commands : [commands];
    return list.filter((command) => typeof command === 'string').map((command) => command.trim()).filter(Boolean);
  }

  function getProjectLaunchCommands(project) {
    return normalizeLaunchCommands(project.launch_commands?.length ? project.launch_commands : project.launch_command);
  }

  function getTaskFocusCommands(task) {
    return normalizeLaunchCommands(task?.focus_commands || []);
  }

  function getProjectWorkspaceCommands(project) {
    return normalizeLaunchCommands(project?.workspace_commands || []);
  }

  function workspaceItemId() {
    return `workspace_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function commandToWorkspaceItem(command) {
    return { id: workspaceItemId(), type: 'shell', label: '', command };
  }

  function getProjectWorkspaceItems(project) {
    const workspaceItems = [];
    if (Array.isArray(project?.workspace_items)) {
      workspaceItems.push(...project.workspace_items.filter((item) => item && typeof item === 'object'));
    } else {
      workspaceItems.push(...getProjectWorkspaceCommands(project).map(commandToWorkspaceItem));
    }
    const helper = window.DefaultLaunchCommands;
    const existingCommands = new Set(workspaceItems.map((item) => {
      try {
        return helper?.buildWorkspaceItemCommand ? helper.buildWorkspaceItemCommand(item) : '';
      } catch {
        return item?.type === 'shell' ? String(item.command || '').trim() : '';
      }
    }).filter(Boolean));
    getProjectLaunchCommands(project).forEach((command) => {
      if (!existingCommands.has(command)) workspaceItems.push(commandToWorkspaceItem(command));
    });
    return workspaceItems;
  }

  function getTaskFocusItems(task) {
    if (Array.isArray(task?.focus_items)) {
      return task.focus_items.filter((item) => item && typeof item === 'object');
    }
    return getTaskFocusCommands(task).map(commandToWorkspaceItem);
  }

  function defaultWorkspaceItem(type = 'shell') {
    const id = workspaceItemId();
    const metadata = { is_primary: false };
    if (type === 'cursor_project') return { id, type, source: 'local', workspace_path: '', ...metadata };
    if (type === 'chrome_page') return { id, type, url: '', ...metadata };
    if (type === 'app_file') return { id, type, app: '', target_path: '', ...metadata };
    if (type === 'obsidian_note') return { id, type, vault: '', note_path: '', ...metadata };
    if (type === 'desktop') return { id, type, desktop: 1, ...metadata };
    if (type === 'desktop_window') return { id, type, window_id: '', window_session: '', ...metadata };
    return { id, type: 'shell', label: '', command: '', ...metadata };
  }

  function getCommandListContainer(form, fieldName) {
    return form.querySelector(`[data-command-list="${fieldName}"]`);
  }

  function updateCommandRemoveButtons(container) {
    const buttons = [...container.querySelectorAll('[data-remove-launch-command]')];
    buttons.forEach((button) => {
      button.hidden = buttons.length <= 1;
    });
  }

  function renderLaunchPresetFields(preset) {
    const root = els.launchPresetFields;
    root.innerHTML = '';
    const addField = (name, label, placeholder) => {
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const input = document.createElement('input');
      input.type = 'text';
      input.name = name;
      input.placeholder = placeholder;
      wrap.appendChild(input);
      root.appendChild(wrap);
      return input;
    };
    const addSelect = (name, label, options) => {
      const wrap = document.createElement('label');
      wrap.textContent = label;
      const select = document.createElement('select');
      select.name = name;
      options.forEach(({ value, label: optionLabel }) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = optionLabel;
        select.appendChild(option);
      });
      wrap.appendChild(select);
      root.appendChild(wrap);
      return select;
    };
    if (preset === 'focus_chrome') {
      addField('url', 'Enter URL', 'https://example.com');
      return;
    }
    if (preset === 'focus_cursor') {
      addField('project_folder', 'Enter project folder', '/Users/you/project');
      return;
    }
    if (preset === 'open_app') {
      addField('app', 'Enter app', 'TextEdit');
      addField('target_path', 'Optional file/folder/URL', '~/Desktop/ResearchGoals.txt');
      return;
    }
    if (preset === 'open_window') {
      addSelect(
        'desktop',
        'Desktop to focus',
        Array.from({ length: 10 }, (_, index) => {
          const desktop = String(index + 1);
          return { value: desktop, label: `Desktop ${desktop}` };
        })
      );
    }
  }

  function openLaunchPresetModal(targetInput) {
    const returnToTaskFocus = !!targetInput?.closest('#task-focus-modal') && !els.taskFocusModal.hidden;
    launchPresetContext = { input: targetInput, preset: null, returnToTaskFocus };
    if (returnToTaskFocus) {
      els.taskFocusModal.hidden = true;
    }
    els.launchPresetModal.hidden = false;
    renderLaunchPresetFields('focus_chrome');
    launchPresetContext.preset = 'focus_chrome';
  }

  function closeLaunchPresetModal() {
    const context = launchPresetContext;
    els.launchPresetModal.hidden = true;
    launchPresetContext = null;
    els.launchPresetFields.innerHTML = '';
    if (context?.returnToTaskFocus && taskFocusContext) {
      els.taskFocusModal.hidden = false;
    }
    setTimeout(() => {
      if (context?.input?.isConnected) context.input.focus();
    }, 0);
  }

  function escapeMarkup(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function highlightBash(value) {
    const tokenPattern =
      /(#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b(?:if|then|else|elif|fi|for|while|do|done|case|esac|function|in|select|until|time)\b)|(\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`)|(\b(?:cd|osascript|tell|set|repeat|exit|delay|keystroke|key|code|cursor|open|printf|echo|export|source|test|\[|\])\b)/gm;
    return escapeMarkup(value).replace(tokenPattern, (match, comment, stringValue, keyword, variable, command) => {
      const className = comment
        ? 'comment'
        : stringValue
          ? 'string'
          : keyword
            ? 'keyword'
            : variable
              ? 'variable'
              : command
                ? 'command'
                : '';
      return className ? `<span class="bash-${className}">${match}</span>` : match;
    });
  }

  function syncShellCommandHighlight() {
    if (!els.shellCommandTextarea || !els.shellCommandHighlight) return;
    const value = els.shellCommandTextarea.value || '';
    els.shellCommandHighlight.innerHTML = highlightBash(value) + (value.endsWith('\n') ? ' ' : '');
  }

  function openShellCommandEditor(targetInput) {
    const returnToTaskFocus = !!targetInput?.closest('#task-focus-modal') && !els.taskFocusModal.hidden;
    shellCommandEditorContext = { input: targetInput, returnToTaskFocus };
    if (returnToTaskFocus) {
      els.taskFocusModal.hidden = true;
    }
    els.shellCommandTextarea.value = targetInput?.value || '';
    syncShellCommandHighlight();
    els.shellCommandModal.hidden = false;
    setTimeout(() => {
      els.shellCommandTextarea.focus();
      const len = els.shellCommandTextarea.value.length;
      els.shellCommandTextarea.setSelectionRange(len, len);
    }, 0);
  }

  function closeShellCommandEditor() {
    const context = shellCommandEditorContext;
    els.shellCommandModal.hidden = true;
    shellCommandEditorContext = null;
    if (context?.returnToTaskFocus && taskFocusContext) {
      els.taskFocusModal.hidden = false;
    }
    setTimeout(() => {
      if (context?.input?.isConnected) context.input.focus();
    }, 0);
  }

  function useShellCommandEditorValue() {
    const context = shellCommandEditorContext;
    if (!context?.input) return;
    context.input.value = els.shellCommandTextarea.value;
    context.input.dispatchEvent(new Event('input', { bubbles: true }));
    context.input.dispatchEvent(new Event('change', { bubbles: true }));
    closeShellCommandEditor();
  }

  function addCommandField(form, fieldName, value = '') {
    const container = getCommandListContainer(form, fieldName);
    if (!container) return null;
    const row = document.createElement('div');
    row.className = 'launch-command-row';

    const input = document.createElement('input');
    input.name = fieldName;
    input.type = 'text';
    input.placeholder = 'e.g. code ~/projects/my-app';
    input.value = value;

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'icon-button launch-command-remove';
    removeButton.dataset.removeLaunchCommand = 'true';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
      row.remove();
      updateCommandRemoveButtons(container);
    });

    const presetButton = document.createElement('button');
    presetButton.type = 'button';
    presetButton.className = 'ghost-button launch-command-default';
    presetButton.textContent = 'Default launch command';
    presetButton.addEventListener('click', () => {
      openLaunchPresetModal(input);
    });

    row.append(input, presetButton, removeButton);
    container.appendChild(row);
    updateCommandRemoveButtons(container);
    return input;
  }

  function renderCommandFields(form, fieldName, commands = []) {
    const container = getCommandListContainer(form, fieldName);
    if (!container) return;
    container.innerHTML = '';
    const values = normalizeLaunchCommands(commands);
    (values.length ? values : ['']).forEach((command) => addCommandField(form, fieldName, command));
  }

  function collectCommandFields(form, fieldName) {
    return normalizeLaunchCommands([...form.querySelectorAll(`[name="${fieldName}"]`)].map((input) => input.value));
  }

  function createWorkspaceInput(name, placeholder, value = '') {
    const input = document.createElement('input');
    input.type = 'text';
    input.dataset.workspaceField = name;
    input.placeholder = placeholder;
    input.value = value || '';
    return input;
  }

  function createWorkspaceTextarea(name, placeholder, value = '') {
    const textarea = document.createElement('textarea');
    textarea.dataset.workspaceField = name;
    textarea.placeholder = placeholder;
    textarea.value = value || '';
    textarea.rows = 1;
    return textarea;
  }

  function createWorkspaceSelect(name, options, value) {
    const select = document.createElement('select');
    select.dataset.workspaceField = name;
    options.forEach(({ value: optionValue, label }) => {
      const option = document.createElement('option');
      option.value = optionValue;
      option.textContent = label;
      select.appendChild(option);
    });
    select.value = value;
    return select;
  }

  function createWorkspaceCheckbox(name, label, checked = false) {
    const wrap = document.createElement('label');
    wrap.className = 'workspace-checkbox-label';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.dataset.workspaceField = name;
    input.checked = !!checked;
    const text = document.createElement('span');
    text.textContent = label;
    wrap.append(input, text);
    return wrap;
  }

  function trimValue(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  function pathLeaf(value) {
    const trimmed = trimValue(value).replace(/[\\/]+$/, '');
    if (!trimmed) return '';
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || trimmed;
  }

  function workspaceItemSummary(item) {
    const type = item?.type || 'shell';
    if (type === 'cursor_project') {
      const name = pathLeaf(item.workspace_path) || 'Project';
      return `Cursor · ${name}`;
    }
    if (type === 'chrome_page') return `Chrome · ${trimValue(item.url) || 'URL'}`;
    if (type === 'app_file') {
      const app = trimValue(item.app) || 'App';
      const target = trimValue(item.target_path);
      return target ? `${app} · ${target}` : app;
    }
    if (type === 'obsidian_note') {
      const vault = trimValue(item.vault) || 'Vault';
      const note = trimValue(item.note_path);
      return note ? `Obsidian · ${vault} · ${note}` : `Obsidian · ${vault}`;
    }
    if (type === 'desktop') return `Desktop ${item.desktop || 1}`;
    return `Custom · ${trimValue(item.label) || 'Shell command'}`;
  }

  function renderWorkspaceSummary(form) {
    if (!form) return;
    const summary = form.querySelector('[data-workspace-summary]');
    if (!summary) return;
    const items = collectWorkspaceItems(form).filter((item) => {
      if (item.type === 'shell') return trimValue(item.command) || trimValue(item.label);
      return true;
    });
    summary.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('span');
      empty.className = 'workspace-summary-empty';
      empty.textContent = 'No launch targets configured.';
      summary.appendChild(empty);
      return;
    }
    items.forEach((item) => {
      const pill = document.createElement('span');
      pill.className = 'workspace-summary-pill';
      pill.textContent = workspaceItemSummary(item);
      if (item.is_primary) pill.dataset.primary = 'true';
      summary.appendChild(pill);
    });
  }

  function collectWorkspaceItemFromRow(row) {
    const type = row.querySelector('[data-workspace-kind]')?.value || 'shell';
    const item = { id: row.dataset.workspaceItemId || workspaceItemId(), type };
    row.querySelectorAll('[data-workspace-field]').forEach((field) => {
      item[field.dataset.workspaceField] = field.type === 'checkbox' ? field.checked : field.value;
    });
    if (type === 'desktop') {
      item.desktop = Number(item.desktop);
    }
    return item;
  }

  function buildWorkspacePreview(item) {
    const helper = window.DefaultLaunchCommands;
    if (!helper?.buildWorkspaceItemCommands) return '';
    const commands = helper.buildWorkspaceItemCommands(item);
    if (item.is_primary) commands.push(helper.buildWorkspaceItemCommand(item));
    return commands.join('\n');
  }

  function updateWorkspaceItemPreview(row) {
    const preview = row.querySelector('[data-workspace-preview]');
    if (preview) {
      try {
        preview.textContent = buildWorkspacePreview(collectWorkspaceItemFromRow(row));
        preview.classList.remove('error');
      } catch (err) {
        preview.textContent = err.message || 'Complete this item to preview the command.';
        preview.classList.add('error');
      }
    }
    const form = row.closest('form');
    if (form) renderWorkspaceSummary(form);
  }

  function clearOtherPrimaryWorkspaceRows(form, row) {
    form.querySelectorAll('[data-workspace-items] .workspace-item-row').forEach((otherRow) => {
      if (otherRow === row) return;
      const primary = otherRow.querySelector('[data-workspace-field="is_primary"]');
      if (primary) primary.checked = false;
      updateWorkspaceItemPreview(otherRow);
    });
  }

  function desktopWindowLabel(windowInfo) {
    const app = trimValue(windowInfo.app_name) || trimValue(windowInfo.app_id) || 'Application';
    const title = trimValue(windowInfo.title) || 'Untitled window';
    const workspace = windowInfo.workspace == null ? '' : ` · Workspace ${windowInfo.workspace}`;
    const status = windowInfo.minimized ? ' · minimized' : windowInfo.focused ? ' · active' : '';
    return `${app} — ${title}${workspace}${status}`;
  }

  function renderDesktopWindowFields(row, fields, item) {
    const stored = {};
    ['window_id', 'window_session', 'app_id', 'window_title'].forEach((name) => {
      const input = createWorkspaceInput(name, '', item[name] || '');
      input.type = 'hidden';
      stored[name] = input;
      fields.append(input);
    });
    const label = document.createElement('label');
    label.className = 'field-label desktop-window-picker-label';
    label.textContent = 'Desktop window';
    const picker = document.createElement('select');
    picker.dataset.desktopWindowPicker = 'true';
    picker.setAttribute('aria-label', 'Desktop window');
    picker.required = true;
    label.append(picker);
    const refreshButton = document.createElement('button');
    refreshButton.type = 'button';
    refreshButton.className = 'ghost-button';
    refreshButton.dataset.refreshDesktopWindows = 'true';
    refreshButton.textContent = 'Refresh windows';
    const selected = document.createElement('p');
    selected.className = 'hint desktop-window-hint';
    selected.dataset.desktopWindowSelected = 'true';
    const status = document.createElement('p');
    status.className = 'hint desktop-window-hint';
    status.dataset.desktopWindowStatus = 'true';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    fields.append(label, refreshButton, selected, status);

    let windows = [];
    const hasSavedTarget = () => !!(stored.window_id.value && stored.window_session.value);
    const renderChoices = () => {
      picker.innerHTML = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Choose a window…';
      picker.append(placeholder);
      let selectedValue = '';
      windows.forEach((windowInfo, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.textContent = desktopWindowLabel(windowInfo);
        picker.append(option);
        if (windowInfo.id === stored.window_id.value && windowInfo.session === stored.window_session.value) {
          selectedValue = option.value;
        }
      });
      if (hasSavedTarget() && !selectedValue) {
        const option = document.createElement('option');
        option.value = 'saved';
        option.textContent = `${stored.window_title.value || stored.app_id.value || 'Saved window'} (not currently available)`;
        picker.append(option);
        selectedValue = option.value;
      }
      // Never silently bind a new item to the first open window or replace an
      // unavailable saved target with a different window from the same app.
      picker.value = selectedValue;
      selected.textContent = hasSavedTarget()
        ? `Selected: ${stored.app_id.value || 'Application'} — ${stored.window_title.value || 'Untitled window'}`
        : 'Select an open window. This targets that exact window, even if its title changes.';
    };
    picker.addEventListener('change', () => {
      const chosen = picker.value === '' || picker.value === 'saved' ? null : windows[Number(picker.value)];
      if (chosen) {
        stored.window_id.value = chosen.id;
        stored.window_session.value = chosen.session;
        stored.app_id.value = chosen.app_id || '';
        stored.window_title.value = chosen.title || '';
      } else if (picker.value === '') {
        Object.values(stored).forEach((field) => { field.value = ''; });
      }
      renderChoices();
      updateWorkspaceItemPreview(row);
    });
    const refreshWindows = async () => {
      refreshButton.disabled = true;
      status.textContent = 'Loading desktop windows…';
      try {
        const result = await api('GET', '/api/lite/windows');
        if (!result?.ok || !result.available) {
          throw new Error(result?.error || 'Window access is unavailable. Enable the Orchestra Window Focus GNOME extension, then log out and back in if it was just installed.');
        }
        windows = (Array.isArray(result.windows) ? result.windows : []).filter((entry) =>
          entry && typeof entry.id === 'string' && entry.id && typeof entry.session === 'string' && entry.session);
        renderChoices();
        status.textContent = windows.length
          ? `${windows.length} open window${windows.length === 1 ? '' : 's'}. Refresh after opening or closing windows.`
          : 'No desktop windows are currently available.';
        if (picker.value === 'saved') status.textContent += ' The saved window is unavailable; select a new one only if you want to replace it.';
      } catch (err) {
        windows = [];
        renderChoices();
        status.textContent = `${err.message || 'Could not load desktop windows.'}${hasSavedTarget() ? ' Your saved target is unchanged.' : ''} Refresh to retry.`;
      } finally {
        refreshButton.disabled = false;
      }
    };
    refreshButton.addEventListener('click', refreshWindows);
    renderChoices();
    void refreshWindows();
  }

  function renderWorkspaceItemFields(row, item) {
    const fields = row.querySelector('[data-workspace-fields]');
    fields.innerHTML = '';
    const type = item.type || 'shell';

    if (type === 'desktop_window') {
      renderDesktopWindowFields(row, fields, item);
    } else if (type === 'cursor_project') {
      const source = createWorkspaceSelect(
        'source',
        [
          { value: 'local', label: 'Local' },
        ],
        'local'
      );
      fields.append(source);
      fields.append(
        createWorkspaceInput(
          'workspace_path',
          '/Users/you/Repos/orchestra',
          item.workspace_path || ''
        )
      );
      source.addEventListener('change', () => {
        const next = collectWorkspaceItemFromRow(row);
        next.source = source.value;
        renderWorkspaceItemFields(row, next);
        updateWorkspaceItemPreview(row);
      });
    } else if (type === 'chrome_page') {
      fields.append(createWorkspaceInput('url', 'https://example.com', item.url || ''));
    } else if (type === 'app_file') {
      fields.append(createWorkspaceInput('app', 'TextEdit', item.app || ''));
      fields.append(createWorkspaceInput('target_path', 'Optional file/folder/URL', item.target_path || ''));
    } else if (type === 'obsidian_note') {
      fields.append(createWorkspaceInput('vault', 'Work', item.vault || ''));
      fields.append(createWorkspaceInput('note_path', 'Projects/orchestra', item.note_path || ''));
    } else if (type === 'desktop') {
      fields.append(
        createWorkspaceSelect(
          'desktop',
          Array.from({ length: 10 }, (_, index) => {
            const desktop = String(index + 1);
            return { value: desktop, label: `Desktop ${desktop}` };
          }),
          String(item.desktop || 1)
        )
      );
    } else {
      fields.append(createWorkspaceInput('label', 'Label (e.g. Start dev server)', item.label || ''));
      const commandDetails = document.createElement('details');
      commandDetails.className = 'workspace-command-details';
      const summary = document.createElement('summary');
      summary.textContent = 'Shell command';
      const commandRow = document.createElement('div');
      commandRow.className = 'workspace-command-input-row';
      const commandInput = createWorkspaceTextarea('command', 'Shell command', item.command || '');
      const advancedButton = document.createElement('button');
      advancedButton.type = 'button';
      advancedButton.className = 'ghost-button workspace-command-advanced';
      advancedButton.textContent = 'Advanced';
      advancedButton.addEventListener('click', () => openShellCommandEditor(commandInput));
      commandRow.append(commandInput, advancedButton);
      commandDetails.append(summary, commandRow);
      fields.append(commandDetails);
    }

    fields.querySelectorAll('input, select, textarea').forEach((field) => {
      field.addEventListener('input', () => updateWorkspaceItemPreview(row));
      field.addEventListener('change', () => updateWorkspaceItemPreview(row));
    });

    const primaryLabel = createWorkspaceCheckbox('is_primary', 'Raise last', !!item.is_primary);
    const primaryInput = primaryLabel.querySelector('input');
    primaryInput.addEventListener('change', () => {
      if (primaryInput.checked) clearOtherPrimaryWorkspaceRows(row.closest('form'), row);
      updateWorkspaceItemPreview(row);
    });
    fields.append(primaryLabel);
  }

  function addWorkspaceItemRow(form, item = defaultWorkspaceItem('shell')) {
    const container = form.querySelector('[data-workspace-items]');
    if (!container) return null;
    const normalized = { ...defaultWorkspaceItem(item.type || 'shell'), ...item };
    const row = document.createElement('div');
    row.className = 'workspace-item-row';
    row.dataset.workspaceItemId = normalized.id || workspaceItemId();

    const top = document.createElement('div');
    top.className = 'workspace-item-top';

    const typeSelect = document.createElement('select');
    typeSelect.dataset.workspaceKind = 'true';
    // Lite offers the targets its Add buttons offer; a saved target of another type keeps its own option.
    const typeOptions = (normalized.type === 'obsidian_note' ? WORKSPACE_ITEM_TYPES : DEFAULT_WORKSPACE_ITEM_TYPES)
      .filter(({ value }) => !IS_LITE_UI || LITE_FOCUS_TARGET_TYPES.includes(value) || value === normalized.type);
    typeOptions.forEach(({ value, label }) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      typeSelect.appendChild(option);
    });
    typeSelect.value = normalized.type || 'shell';

    const moveUpButton = document.createElement('button');
    moveUpButton.type = 'button';
    moveUpButton.className = 'icon-button';
    moveUpButton.textContent = 'Up';
    moveUpButton.addEventListener('click', () => {
      const previous = row.previousElementSibling;
      if (previous) container.insertBefore(row, previous);
      renderWorkspaceSummary(row.closest('form'));
    });

    const moveDownButton = document.createElement('button');
    moveDownButton.type = 'button';
    moveDownButton.className = 'icon-button';
    moveDownButton.textContent = 'Down';
    moveDownButton.addEventListener('click', () => {
      const next = row.nextElementSibling;
      if (next) container.insertBefore(next, row);
      renderWorkspaceSummary(row.closest('form'));
    });

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'icon-button launch-command-remove';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
      const form = row.closest('form');
      row.remove();
      renderWorkspaceSummary(form);
    });

    const fields = document.createElement('div');
    fields.className = 'workspace-item-fields';
    fields.dataset.workspaceFields = 'true';

    const previewDetails = document.createElement('details');
    previewDetails.className = 'workspace-preview-details';
    const previewSummary = document.createElement('summary');
    previewSummary.textContent = 'Command preview';
    const preview = document.createElement('div');
    preview.className = 'workspace-item-preview';
    preview.dataset.workspacePreview = 'true';
    previewDetails.append(previewSummary, preview);

    typeSelect.addEventListener('change', () => {
      const next = defaultWorkspaceItem(typeSelect.value);
      next.id = row.dataset.workspaceItemId;
      renderWorkspaceItemFields(row, next);
      updateWorkspaceItemPreview(row);
    });

    top.append(typeSelect, moveUpButton, moveDownButton, removeButton);
    row.append(top, fields, previewDetails);
    container.appendChild(row);
    renderWorkspaceItemFields(row, normalized);
    updateWorkspaceItemPreview(row);
    return row;
  }

  function renderWorkspaceItems(form, items = []) {
    const container = form.querySelector('[data-workspace-items]');
    if (!container) return;
    container.innerHTML = '';
    const values = Array.isArray(items) ? items : [];
    let primaryIndex = -1;
    values.forEach((item, index) => {
      if (item?.is_primary) primaryIndex = index;
    });
    values.forEach((item, index) => addWorkspaceItemRow(form, { ...item, is_primary: index === primaryIndex }));
    renderWorkspaceSummary(form);
  }

  function collectWorkspaceItems(form) {
    return [...form.querySelectorAll('[data-workspace-items] .workspace-item-row')].map(collectWorkspaceItemFromRow);
  }

  function renderProjectCommandFields(form, project = null) {
    renderWorkspaceItems(form, project ? getProjectWorkspaceItems(project) : []);
  }

  function getProjectCursorWorkspaces(project) {
    if (!Array.isArray(project?.cursor_workspaces)) return [];
    // SSH tracking was removed (2026-11-18): a saved remote workspace row is not shown, so the next save of
    // this form drops it.
    return project.cursor_workspaces
      .filter((item) => item && typeof item === 'object' && item.source !== 'ssh' && typeof item.workspace_path === 'string')
      .map((item) => {
        const row = {
          source: 'local',
          workspace_path: item.workspace_path.trim(),
        };
        return row;
      })
      .filter((item) => item.workspace_path);
  }

  function getTaskWatchTracking(task) {
    return task.watch_tracking || task.cursor_tracking || null;
  }

  function addCursorWorkspaceField(form, value = { source: 'local', workspace_path: '' }) {
    const container = form.querySelector('[data-cursor-workspaces]');
    const row = document.createElement('div');
    row.className = 'launch-command-row';
    row.dataset.cursorWorkspaceRow = 'true';

    const source = document.createElement('select');
    source.name = 'cursor_workspace_source';
    const localOption = document.createElement('option');
    localOption.value = 'local';
    localOption.textContent = 'Local';
    source.append(localOption);
    source.value = 'local';

    const input = document.createElement('input');
    input.name = 'cursor_workspace_path';
    input.type = 'text';
    input.placeholder = '/Users/you/Repos/orchestra';
    input.value = value.workspace_path || '';

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'icon-button launch-command-remove';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => row.remove());

    row.append(source, input, removeButton);
    container.appendChild(row);
    return input;
  }

  function renderCursorWorkspaceFields(form, workspaces = []) {
    const container = form.querySelector('[data-cursor-workspaces]');
    container.innerHTML = '';
    const normalized = Array.isArray(workspaces) ? workspaces : [];
    normalized.forEach((workspace) => addCursorWorkspaceField(form, workspace));
  }

  function collectCursorWorkspaces(form) {
    const rows = [...form.querySelectorAll('[data-cursor-workspaces] [data-cursor-workspace-row]')];
    const out = [];
    rows.forEach((row) => {
      const workspace_path = row.querySelector('[name="cursor_workspace_path"]')?.value?.trim() || '';
      if (!workspace_path) return;
      const entry = { source: 'local', workspace_path };
      out.push(entry);
    });
    return out;
  }

  function setWorkspacePanelOpen(form, isOpen) {
    const panel = form.querySelector('[data-workspace-panel]');
    if (panel) panel.open = !!isOpen;
  }

  function setupProjectCommandFields(form) {
    form.querySelector('[data-configure-workspace]')?.addEventListener('click', () => {
      setWorkspacePanelOpen(form, true);
      form.querySelector('[data-workspace-panel]')?.scrollIntoView({ block: 'nearest' });
    });
    form.querySelector('[data-add-workspace-item]')?.addEventListener('click', () => {
      const row = addWorkspaceItemRow(form, defaultWorkspaceItem('shell'));
      row?.querySelector('[data-workspace-kind]')?.focus();
    });
    form.querySelector('[data-add-cursor-workspace]')?.addEventListener('click', () => {
      addCursorWorkspaceField(form).focus();
    });
    renderProjectCommandFields(form);
    renderCursorWorkspaceFields(form);
  }

  function setupLaunchPresetModal() {
    const helper = window.DefaultLaunchCommands;
    if (!helper) return;

    els.launchPresetModal.addEventListener('click', (e) => {
      if (e.target === els.launchPresetModal) closeLaunchPresetModal();
    });
    els.launchPresetCancel.addEventListener('click', () => closeLaunchPresetModal());
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.launchPresetModal.hidden) {
        e.preventDefault();
        closeLaunchPresetModal();
      }
    });

    els.launchPresetModal.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-launch-preset]');
      if (!btn || !launchPresetContext) return;
      const preset = btn.dataset.launchPreset;
      launchPresetContext.preset = preset;
      renderLaunchPresetFields(preset);
    });

    els.launchPresetUse.addEventListener('click', () => {
      if (!launchPresetContext || !launchPresetContext.input || !launchPresetContext.preset) return;
      const values = {};
      [...els.launchPresetFields.querySelectorAll('input')].forEach((input) => {
        values[input.name] = input.value || '';
      });
      [...els.launchPresetFields.querySelectorAll('select')].forEach((select) => {
        values[select.name] = select.value || '';
      });
      try {
        const cmd = helper.buildDefaultLaunchCommand(launchPresetContext.preset, values);
        launchPresetContext.input.value = cmd;
        closeLaunchPresetModal();
      } catch (err) {
        toast(err.message || String(err), true);
      }
    });
  }

  function setupShellCommandEditor() {
    els.shellCommandTextarea.addEventListener('input', syncShellCommandHighlight);
    els.shellCommandTextarea.addEventListener('scroll', () => {
      const highlight = els.shellCommandHighlight?.parentElement;
      if (!highlight) return;
      highlight.scrollTop = els.shellCommandTextarea.scrollTop;
      highlight.scrollLeft = els.shellCommandTextarea.scrollLeft;
    });
    els.shellCommandModal.addEventListener('click', (e) => {
      if (e.target === els.shellCommandModal) closeShellCommandEditor();
    });
    els.shellCommandCancel.addEventListener('click', () => closeShellCommandEditor());
    els.shellCommandUse.addEventListener('click', () => useShellCommandEditorValue());
    document.addEventListener('keydown', (e) => {
      if (els.shellCommandModal.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeShellCommandEditor();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        useShellCommandEditorValue();
      }
    });
  }

  function getTaskFocusModalTarget() {
    if (!taskFocusContext) return {};
    const project = state.data.projects.find((p) => p.id === taskFocusContext.projectId);
    const task = project?.tasks.find((t) => t.id === taskFocusContext.taskId);
    return { project, task };
  }

  function setupTaskFocusModal() {
    const form = els.taskFocusForm;
    const focusTargetOptions = form.querySelector('[data-focus-target-options]');

    const addFocusTarget = (type) => {
      const row = addWorkspaceItemRow(form, defaultWorkspaceItem(type || 'shell'));
      if (focusTargetOptions) focusTargetOptions.hidden = true;
      row?.querySelector('[data-workspace-field]')?.focus();
    };

    els.taskFocusAddCommand.addEventListener('click', () => {
      if (!focusTargetOptions) {
        addFocusTarget('shell');
        return;
      }
      focusTargetOptions.hidden = !focusTargetOptions.hidden;
    });

    focusTargetOptions?.addEventListener('click', (e) => {
      const copyButton = e.target.closest('[data-copy-workspace-focus]');
      if (copyButton) {
        const { project } = getTaskFocusModalTarget();
        if (!project) return;
        const workspaceItems = getProjectWorkspaceItems(project);
        if (workspaceItems.length === 0) {
          toast('No workspace launch targets configured', true);
          return;
        }
        workspaceItems.forEach((item) => {
          addWorkspaceItemRow(form, { ...item, id: workspaceItemId() });
        });
        if (focusTargetOptions) focusTargetOptions.hidden = true;
        return;
      }
      const button = e.target.closest('[data-focus-target-type]');
      if (!button) return;
      addFocusTarget(button.dataset.focusTargetType || 'shell');
    });

    els.taskFocusCancel.addEventListener('click', () => closeTaskFocusModal());
    els.taskFocusModal.addEventListener('click', (e) => {
      if (e.target === els.taskFocusModal) closeTaskFocusModal();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || els.taskFocusModal.hidden || !els.launchPresetModal.hidden) return;
      e.preventDefault();
      closeTaskFocusModal();
    });

    els.taskFocusClear.addEventListener('click', async () => {
      const { project, task } = getTaskFocusModalTarget();
      if (!project || !task) return;
      closeTaskFocusModal();
      await patchTask(project, task, { focus_items: [], focus_commands: [] });
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const { project, task } = getTaskFocusModalTarget();
      if (!project || !task) return;
      const focus_items = collectWorkspaceItems(form);
      closeTaskFocusModal();
      await patchTask(project, task, { focus_items, focus_commands: [] });
    });

    // A textarea keeps the box honest about a long title, but the FIELD is still a one-line title,
    // so the two things a textarea would otherwise change are put back: Enter submits (it does not
    // open a new line), and a pasted multi-line string collapses to one line.
    els.addTitleText.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      els.addTitleForm.requestSubmit();
    });
    els.addTitleText.addEventListener('input', () => {
      if (/[\r\n]/.test(els.addTitleText.value)) {
        const caret = els.addTitleText.selectionStart;
        els.addTitleText.value = els.addTitleText.value.replace(/\s*[\r\n]+\s*/g, ' ');
        const at = Math.min(caret ?? els.addTitleText.value.length, els.addTitleText.value.length);
        els.addTitleText.setSelectionRange(at, at);
      }
      fitAddTitleTextHeight();
    });
    els.addTitleCancel.addEventListener('click', () => closeAddTitleModal());
    els.addTitleModal.addEventListener('pointerdown', (e) => {
      addTitlePressStartedInside = els.addTitleForm.contains(e.target);
    });
    els.addTitleModal.addEventListener('pointercancel', () => {
      addTitlePressStartedInside = false;
    });
    els.addTitleModal.addEventListener('click', (e) => {
      const startedInside = addTitlePressStartedInside;
      addTitlePressStartedInside = false;
      if (e.target === els.addTitleModal && !startedInside) closeAddTitleModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || els.addTitleModal.hidden) return;
      e.preventDefault();
      closeAddTitleModal();
    });
    els.addTitleForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const { project, task } = addTitleModalTarget();
      if (!project || !task) return;
      const title_binding = addTitleContext.titleBinding;
      const title_form_opened_with = typeof addTitleContext.titleOpenedWith === 'string' ? addTitleContext.titleOpenedWith : null;
      const title_provider = els.addTitleProvider.value.trim();
      const chat_title = els.addTitleText.value.trim();
      const manual_location = els.addTitleLocation.value.trim();
      // A recognized provider name yields its brand glyph; the chosen platform yields its surface
      // glyph. Capture surface before closeAddTitleModal() resets addTitleSurface.
      const provider_kind = providerKindFromText(title_provider);
      const surface_kind = addTitleSurface;
      closeAddTitleModal();
      await patchTask(project, task, {
        title_provider,
        chat_title,
        manual_location,
        provider_kind,
        surface_kind,
        title_binding,
        title_form_opened_with,
      });
    });

    // Context note modal wiring.
    els.autoContextRegenerate.addEventListener('click', async () => {
      const { project, task } = contextNoteModalTarget();
      if (!project || !task) return;
      els.autoContextRegenerate.disabled = true;
      try {
        await api('POST', `/api/projects/${project.id}/tasks/${task.id}/auto-context/regenerate`, { viewing: true });
        await refresh({ preserveTaskList: true });
      } catch (err) { toast(err.message, true); els.autoContextRegenerate.disabled = false; }
    });
    els.autoContextToggle.addEventListener('change', async () => {
      const { project, task } = contextNoteModalTarget();
      if (!project || !task) return;
      try { await patchTask(project, task, { auto_context_off: !els.autoContextToggle.checked }); }
      catch (err) { toast(err.message, true); }
    });
    els.settingAutoContextTool.addEventListener('change', () => {
      const tool = els.settingAutoContextTool.value;
      saveAutoContextSettings(tool ? { auto_context_tool: tool,
        auto_context_model: autoContextToolChoices[tool]?.default_model || '' }
        : { auto_context_tool: '' });
    });
    els.settingAutoContextModel.addEventListener('change', () => {
      if (els.settingAutoContextTool.value)
        saveAutoContextSettings({ auto_context_model: els.settingAutoContextModel.value.trim() });
    });
    els.settingAutoContextTest.addEventListener('click', async () => {
      const button = els.settingAutoContextTest;
      button.disabled = true;
      els.settingAutoContextStatus.textContent = 'Testing…';
      els.settingAutoContextTestResult.hidden = true;
      try {
        const data = await api('POST', '/api/auto-context/test', {});
        const tokens = formatAutoContextUsage(data.usage);
        els.settingAutoContextStatus.textContent = `Last summary: ${Math.round(data.duration_ms / 1000)} s, OK`;
        const picker = data.picker_check === 'clear_after_exit'
          ? 'Not seen in the local session picker after completion.'
          : 'Session picker check unavailable for this run.';
        els.settingAutoContextTestResult.textContent = `${data.text}\n${tokens ? `${tokens}\n` : ''}${picker}`.trim();
        els.settingAutoContextTestResult.hidden = false;
      } catch (err) {
        els.settingAutoContextStatus.textContent = err.message;
        els.settingAutoContextTestResult.textContent = err.message;
        els.settingAutoContextTestResult.hidden = false;
      } finally { button.disabled = !els.settingAutoContextTool.value; }
    });
    els.contextNoteEdit.addEventListener('click', () => setContextNoteMode(true));
    els.contextNoteView.addEventListener('click', (e) => {
      // Follow a link if one was clicked; don't hijack a text selection; otherwise start editing.
      if (e.target.closest('a')) return;
      if (window.getSelection && String(window.getSelection()).length) return;
      setContextNoteMode(true);
    });
    els.contextNoteSave.addEventListener('click', () => saveContextNote());
    els.contextNoteCancel.addEventListener('click', () => {
      const { task } = contextNoteModalTarget();
      const saved = String(task?.context_note || '');
      els.contextNoteTextarea.value = saved;
      renderContextNote(els.contextNoteView, saved);
      setContextNoteMode(false);
      const summaryOnly = !saved.trim() && !!task?.auto_context?.text;
      els.contextNoteHint.hidden = summaryOnly;
      if (summaryOnly) els.contextNoteView.hidden = true;
    });
    els.contextNoteClose.addEventListener('click', () => closeContextModal());
    els.contextNoteModal.addEventListener('click', (e) => {
      if (e.target === els.contextNoteModal) closeContextModal();
    });
    els.contextNoteTextarea.addEventListener('keydown', (e) => {
      // On a `[ ]` line Shift+Control+Return continues the checklist INSTEAD of saving; on every
      // other line it is still the save shortcut below.
      if (continueTodoLine(e, els.contextNoteTextarea)) return;
      // ⌘/Ctrl+Enter saves (plain Enter inserts a newline, as expected in a textarea).
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        saveContextNote();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || els.contextNoteModal.hidden) return;
      e.preventDefault();
      closeContextModal();
    });
  }

  function setupNewProjectForm() {
    const form = els.newProjectForm;
    let selectedColor = 'teal';
    const colorRow = form.querySelector('.color-row');

    const reset = () => {
      form.reset();
      renderProjectCommandFields(form);
      renderCursorWorkspaceFields(form);
      setWorkspacePanelOpen(form, false);
      selectedColor = 'teal';
      buildColorRow(colorRow, selectedColor, (c) => (selectedColor = c));
    };

    setupProjectCommandFields(form);
    buildColorRow(colorRow, selectedColor, (c) => (selectedColor = c));

    els.newProjectBtn.addEventListener('click', () => {
      setWorkspacePanelOpen(form, false);
      form.hidden = false;
      els.newProjectBtn.hidden = true;
      form.querySelector('[name="name"]').focus();
    });

    form.querySelector('[data-cancel]').addEventListener('click', () => {
      form.hidden = true;
      els.newProjectBtn.hidden = false;
      reset();
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = form.querySelector('[name="name"]').value.trim();
      const workspace_items = collectWorkspaceItems(form);
      const cursor_workspaces = collectCursorWorkspaces(form);
      const task_summary = form.querySelector('[name="task_summary"]').value;
      const is_backlog = form.querySelector('[name="is_backlog"]').checked;
      if (!name) return;
      try {
        const created = await api('POST', '/api/projects', {
          name,
          launch_command: '',
          launch_commands: [],
          workspace_items,
          cursor_workspaces,
          task_summary,
          is_backlog,
          color: selectedColor,
        });
        state.selectedProjectId = created.id;
        form.hidden = true;
        els.newProjectBtn.hidden = false;
        reset();
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  function setupEditProjectForm() {
    const form = els.editProjectForm;
    let selectedColor = 'teal';
    const colorRow = form.querySelector('.color-row');

    const open = () => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      selectedColor = project.color || 'teal';
      form.querySelector('[name="name"]').value = project.name;
      renderProjectCommandFields(form, project);
      renderCursorWorkspaceFields(form, getProjectCursorWorkspaces(project));
      form.querySelector('[name="task_summary"]').value = project.task_summary || '';
      form.querySelector('[name="is_backlog"]').checked = isBacklogProject(project);
      // Live mode is a per-project display preference (persisted by LiveFeedUI in localStorage).
      form.querySelector('[name="live_mode"]').checked = !!(window.LiveFeedUI && LiveFeedUI.isLive(project));
      buildColorRow(colorRow, selectedColor, (c) => (selectedColor = c));
      form.hidden = false;
      form.querySelector('[name="name"]').focus();
    };

    setupProjectCommandFields(form);
    els.editProjectBtn.addEventListener('click', open);

    form.querySelector('[data-cancel]').addEventListener('click', () => {
      form.hidden = true;
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      const name = form.querySelector('[name="name"]').value.trim();
      const workspace_items = collectWorkspaceItems(form);
      const cursor_workspaces = collectCursorWorkspaces(form);
      const task_summary = form.querySelector('[name="task_summary"]').value;
      const is_backlog = form.querySelector('[name="is_backlog"]').checked;
      const live = form.querySelector('[name="live_mode"]').checked;
      if (!name) return;
      try {
        const updated = await api('PATCH', `/api/projects/${project.id}`, {
          name,
          launch_command: '',
          launch_commands: [],
          workspace_items,
          cursor_workspaces,
          task_summary,
          is_backlog,
          color: selectedColor,
        });
        form.hidden = true;
        // Apply the per-project live-mode preference (writes localStorage, re-renders, and
        // starts/stops the live poll + ticker).
        if (window.LiveFeedUI) LiveFeedUI.setMode(project, live ? 'live' : 'plain');
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  function setupDeleteProject() {
    els.deleteProjectBtn.addEventListener('click', async () => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      if (!confirm(`Delete project "${project.name}" and all its tasks?`)) return;
      try {
        await api('DELETE', `/api/projects/${project.id}`);
        state.selectedProjectId = null;
        await refresh();
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  function applyAutoSortHeaderButton() {
    if (!els.toggleAutoSortBtn) return;
    els.toggleAutoSortBtn.textContent = state.autoSort ? 'Manual order' : 'Auto sort';
    els.toggleAutoSortBtn.title = state.autoSort
      ? 'Back to your own row order'
      : 'Sort rows by state: HOME, needs input, done, deep, working, stuck, waiting, no state';
  }

  function setupAutoSortHeaderButton() {
    els.toggleAutoSortBtn?.addEventListener('click', () => {
      state.autoSort = !state.autoSort;
      try {
        localStorage.setItem(AUTO_SORT_KEY, state.autoSort ? 'true' : 'false');
      } catch {
        // Ignore storage failures.
      }
      applyAutoSortHeaderButton();
      state.autoSortShownIds = null;
      renderPane();
    });
    // Rows held still under the pointer take their sorted places once it leaves the list.
    els.taskList.addEventListener('mouseleave', () => {
      if (state.autoSort && state.autoSortPending && !sortableDragInFlight()) renderPane();
    });
    applyAutoSortHeaderButton();
  }

  function setupTaskBacklogHeaderButton() {
    els.toggleTaskBacklogBtn?.addEventListener('click', () => {
      state.showTaskBacklog = !state.showTaskBacklog;
      writeShowTaskBacklogPreference(state.showTaskBacklog);
      applyTaskBacklogHeaderButton();
      renderPane();
    });
    applyTaskBacklogHeaderButton();
  }

  function setupToggleAllProgressButton() {
    els.toggleAllProgressBtn?.addEventListener('click', () => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      const tasks = window.TaskInteractions.hideableProgressTasks(project, state.showTaskBacklog);
      if (tasks.length === 0) return;
      const anyHidden = tasks.some((t) => state.taskProgressHiddenIds.has(t.id));
      // Any collapsed → reveal all; otherwise collapse all.
      tasks.forEach((t) => {
        if (anyHidden) state.taskProgressHiddenIds.delete(t.id);
        else state.taskProgressHiddenIds.add(t.id);
      });
      writeTaskProgressHiddenIds(state.taskProgressHiddenIds);
      renderPane();
    });
  }

  function setupFocusButton() {
    if (!els.focusBtn) return;
    els.focusBtn.addEventListener('click', async () => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      try {
        const result = await api('POST', `/api/projects/${project.id}/focus`);
        if (!result.ok) {
          toast(result.error || 'Focus failed', true);
        } else if (result.error) {
          toast(`Warning: ${result.error}`, true);
        }
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  function setupWorkspaceButton() {
    els.workspaceBtn.addEventListener('click', async () => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      try {
        const result = await api('POST', `/api/projects/${project.id}/workspace`);
        if (!result.ok) {
          toast(result.error || 'Open Workspace failed', true);
        } else if (result.error) {
          toast(`Warning: ${result.error}`, true);
        }
      } catch (err) {
        toast(err.message, true);
      }
    });
  }

  function setupNewTaskForm() {
    els.newTaskForm.addEventListener('keydown', (e) => {
      const t = e.target;
      const isTextBox =
        t && t.getAttribute && t.getAttribute('name') === 'text'
        && (t.tagName || '').toLowerCase() === 'textarea';
      if (!isTextBox) return;
      // Same Tab-indents rule as the task editor, so checkboxes can be drafted at depth here too.
      if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        insertTabSpaces(t);
        return;
      }
      // Same Shift+Control+Return checklist continuation as the task editor (U15).
      if (continueTodoLine(e, t)) return;
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      els.newTaskForm.requestSubmit();
    });
    els.newTaskForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = els.newTaskForm.querySelector('[name="text"]');
      const text = input.value.trim();
      if (!text) return;
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      input.value = '';
      try {
        await api('POST', `/api/projects/${project.id}/tasks`, taskBodyFromText(text));
        await refresh();
      } catch (err) {
        toast(err.message, true);
        input.value = text;
      }
    });

    // Monitor pill on the add-task box: create the task, then open the watcher/state modal on it.
    if (els.newTaskMonitor) {
      setPillContent(els.newTaskMonitor, EYE_ICON_SVG, 'monitor');
      els.newTaskMonitor.title =
        'Add this task, then choose an agent to watch (fills in provider + title) or set its state';
      els.newTaskMonitor.addEventListener('click', async () => {
        const input = els.newTaskForm.querySelector('[name="text"]');
        const text = input.value.trim();
        const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
        if (!project) return;
        input.value = '';
        const body = text ? taskBodyFromText(text) : { text: '', allow_blank: true };
        let created;
        try {
          created = await api('POST', `/api/projects/${project.id}/tasks`, body);
          await refresh();
        } catch (err) {
          toast(err.message, true);
          input.value = text;
          return;
        }
        const proj = state.data.projects.find((p) => p.id === project.id);
        const task = proj?.tasks.find((t) => t.id === created.id);
        if (proj && task) await openCursorWaitModal(proj, task);
      });
    }
  }

  function setupDesktopBridge() {
    const bridge = window.orchestraDesktop || window.agentTaskTrackerDesktop;
    if (!bridge) return;
    if (typeof bridge.onSpellcheckMenuState === 'function') {
      bridge.onSpellcheckMenuState(({ open } = {}) => {
        state.spellcheckContextMenuOpen = !!open;
        if (state.spellcheckContextMenuOpen || !state.pendingSpellcheckBlurFinish) return;
        const finish = state.pendingSpellcheckBlurFinish;
        state.pendingSpellcheckBlurFinish = null;
        setTimeout(finish, 0);
      });
    }
    if (typeof bridge.onAutoTodo === 'function') {
      // The native menu's Auto TODO item, matched to the right-click that built it.
      bridge.onAutoTodo(({ token } = {}) => {
        const target = autoTodoMenuTarget;
        if (!target || token !== autoTodoMenuToken) return;
        autoTodoMenuTarget = null;
        runAutoTodo(target);
      });
    }
    if (typeof bridge.onBackendRestarted === 'function') {
      // A fresh background service after file access stopped (O45): show its notice now.
      bridge.onBackendRestarted(() => {
        refresh({ preserveTaskList: true }).catch(() => {});
      });
    }
    if (typeof bridge.onTaskShortcut === 'function') {
      bridge.onTaskShortcut(({ key } = {}) => {
        if (key !== 'h' || !state.selectedTaskId) return;
        if (document.querySelector('.modal-overlay:not([hidden])')) return;
        toggleTaskProgressHidden(state.selectedTaskId);
      });
    }
    syncDesktopSelectedTaskShortcut();
  }

  function syncDesktopSelectedTaskShortcut() {
    const bridge = window.orchestraDesktop || window.agentTaskTrackerDesktop;
    if (bridge && typeof bridge.setSelectedTaskShortcutActive === 'function') {
      bridge.setSelectedTaskShortcutActive(!!state.selectedTaskId);
    }
  }

  function setupProjectsSidebarToggle() {
    els.projectsToggleBtn.addEventListener('click', () => {
      state.projectsSidebarVisible = !state.projectsSidebarVisible;
      applyProjectsSidebarVisibility();
    });
    els.toggleProjectWaitingBadgesBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      state.projectWaitingBadgesHidden = !state.projectWaitingBadgesHidden;
      writeProjectWaitingBadgesHiddenPreference(state.projectWaitingBadgesHidden);
      applyProjectsSidebarVisibility();
    });
    applyProjectsSidebarVisibility();
  }

  // Drag the divider between the sidebar and the pane to resize the projects panel.
  // The width feeds the CSS var --sidebar-w-open; --sidebar-w (and thus the grid + the
  // window-centered project column) follow it automatically.
  function setupSidebarResize() {
    const handle = els.sidebarResizer;
    if (!handle) return;

    function setOpenWidth(px) {
      els.app.style.setProperty('--sidebar-w-open', `${clampSidebarWidth(px)}px`);
    }
    function currentOpenWidth() {
      const raw = getComputedStyle(els.app).getPropertyValue('--sidebar-w-open');
      const n = parseInt(raw, 10);
      return Number.isFinite(n) ? n : SIDEBAR_WIDTH_DEFAULT;
    }

    // Apply the persisted width up front, without animating the sidebar open on load.
    els.app.style.transition = 'none';
    setOpenWidth(readSidebarWidthPreference());
    requestAnimationFrame(() => {
      els.app.style.transition = '';
    });

    let startX = 0;
    let startW = SIDEBAR_WIDTH_DEFAULT;

    function onMove(e) {
      setOpenWidth(startW + (e.clientX - startX));
    }
    function onUp() {
      els.app.classList.remove('sidebar-resizing');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      writeSidebarWidthPreference(currentOpenWidth());
    }

    handle.addEventListener('mousedown', (e) => {
      if (!state.projectsSidebarVisible) return; // no resize while collapsed
      e.preventDefault();
      startX = e.clientX;
      startW = currentOpenWidth();
      els.app.classList.add('sidebar-resizing');
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });

    // Double-click the divider to restore the default width.
    handle.addEventListener('dblclick', () => {
      setOpenWidth(SIDEBAR_WIDTH_DEFAULT);
      writeSidebarWidthPreference(SIDEBAR_WIDTH_DEFAULT);
    });
  }

  async function undoDeleteTask() {
    if (!state.deletedTasksStack || state.deletedTasksStack.length === 0) {
      toast('No recently deleted tasks to undo');
      return;
    }
    const deletedInfo = state.deletedTasksStack.pop();
    try {
      const projectExists = state.data.projects.some((p) => p.id === deletedInfo.projectId);
      if (!projectExists) {
        toast('Cannot restore task: Project no longer exists', true);
        return;
      }
      state.selectedProjectId = deletedInfo.projectId;
      await api('POST', `/api/projects/${deletedInfo.projectId}/tasks`, {
        ...deletedInfo.task,
        insert_at_index: deletedInfo.index,
      });
      await refresh();
      toast('Restored deleted task');
    } catch (err) {
      toast(err.message, true);
      state.deletedTasksStack.push(deletedInfo);
    }
  }

  function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
      if (document.querySelector('.modal-overlay:not([hidden]), dialog[open]')) return;

      const active = document.activeElement;
      const tag = (active?.tagName || '').toLowerCase();
      const isTextBox =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        (active && active.isContentEditable);
      if (isTextBox) return;

      const arrowAction = window.TaskInteractions.taskArrowAction(e);
      const hasCommandModifier = e.metaKey || e.ctrlKey;
      if (arrowAction?.type === 'select') {
        e.preventDefault();
        selectAdjacentVisibleTask(arrowAction.delta);
        return;
      }
      // Shift+arrow extends the selection. preventDefault matters twice here: it stops the page
      // scrolling, and it stops the browser starting a document text selection from the focused row.
      if (arrowAction?.type === 'extend') {
        e.preventDefault();
        extendSelectionToAdjacentTask(arrowAction.delta);
        return;
      }

      // Modified arrows keep their established reorder meaning.
      if (!hasCommandModifier || e.altKey || e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (key === 'z') {
        e.preventDefault();
        undoDeleteTask();
        return;
      }

      // Shortcuts that act on the currently selected task row.
      if (state.selectedTaskId) {
        const platform = (window.orchestraDesktop || window.agentTaskTrackerDesktop)?.platform
          || window.navigator?.platform
          || '';
        if (window.TaskInteractions.selectedTaskShortcutAction(e, platform) === 'toggle-progress') {
          e.preventDefault();
          toggleTaskProgressHidden(state.selectedTaskId);
          return;
        }
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          deleteSelectedTask();
          return;
        }
        if (arrowAction?.type === 'reorder') {
          e.preventDefault();
          moveSelectedTask(arrowAction.delta);
          return;
        }
      }

      if (e.key >= '1' && e.key <= '9') {
        const idx = parseInt(e.key, 10) - 1;
        const project = getActiveProjects()[idx];
        if (project) {
          e.preventDefault();
          state.selectedProjectId = project.id;
          render();
        }
      }
    });
  }

  function startWaitingTicker() {
    setInterval(() => {
      const project = state.data.projects.find((p) => p.id === state.selectedProjectId);
      if (!project) return;
      if (!project.tasks.some((t) => t.status === 'waiting' || window.TaskInteractions.taskOnHold(t))) return;
      if (state.editingTaskId || state.editingTitleTaskId) {
        updateWaitingPillLabels(project);
        renderSummary(project);
        return;
      }
      // Only the elapsed "waiting Xm" labels age with the clock here, so this tick patches them
      // in place (skipTaskList) instead of rebuilding the task list. A rebuild detached and
      // re-attached every row — including an OPEN live-feed card and its L2 history, and the
      // pixel-bot canvas — which read as the history flashing/refreshing every 30s with no new
      // output (Megalist L06). Real data changes still rebuild through refresh()'s signature.
      renderPane({ skipTaskList: true });
    }, 30000);
  }

  // --- Boot ---

  if (IS_LITE_UI) {
    delete WATCH_GROUPS.grok;
    document.querySelector('[data-watch-kind="grok"]')?.remove();
    document.querySelectorAll('[data-focus-target-type]').forEach(button => {
      button.hidden = !LITE_FOCUS_TARGET_TYPES.includes(button.dataset.focusTargetType);
    });
    // Settings for surfaces Lite does not track (Claude in Chrome, Claude Desktop Cowork, ChatGPT Work, Grok),
    // and the Antigravity quota reader, which reads the macOS keychain. A section left empty goes too.
    for (const id of ['setting-cic-panel-text', 'setting-desktop-cloud-text', 'setting-chatgpt-subagent-status',
      'setting-claude-cowork-background-reads', 'setting-grok-account-period', 'setting-grok-cursor-account-period',
      'setting-agy-cli-account-limits']) {
      document.getElementById(`${id}-option`)?.setAttribute('hidden', '');
    }
    document.querySelectorAll('#settings-modal .settings-section').forEach(section => {
      const options = section.querySelectorAll('.settings-option');
      if (options.length && [...options].every(option => option.hidden)) section.hidden = true;
    });
    document.querySelectorAll('button[data-launch-preset]').forEach(button => {
      button.hidden = button.dataset.launchPreset !== 'open_app';
    });
  }
  setupRecoveryNotice();
  setupNewProjectForm();
  setupEditProjectForm();
  setupDeleteProject();
  setupTaskBacklogHeaderButton();
  setupAutoSortHeaderButton();
  setupToggleAllProgressButton();
  setupFocusButton();
  setupWorkspaceButton();
  setupNewTaskForm();
  setupDesktopBridge();
  setupAutoTodoContextMenu();
  setupProjectsSidebarToggle();
  setupSidebarResize();
  setupKeyboardShortcuts();
  setupCursorRunModal();
  els.settingsBtn.addEventListener('click', openSettings);
  els.settingsDone.addEventListener('click', closeSettings);
  els.settingsModal.addEventListener('click', (e) => {
    if (e.target === els.settingsModal) closeSettings();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || els.settingsModal.hidden) return;
    e.preventDefault();
    closeSettings();
  });
  setupTaskFocusModal();
  setupLaunchPresetModal();
  setupShellCommandEditor();
  // Live-feed UI glue (plain/live toggle, row cells, 2s delta poll). Everything it renders is
  // gated on live mode per project; with the default 'plain' it changes nothing.
  if (window.LiveFeedUI) {
    LiveFeedUI.init({
      getProject: () => state.data.projects.find((p) => p.id === state.selectedProjectId) || null,
      getDesktopCloudTasks: () => state.data.projects.flatMap(p => p.tasks || []),
      rerenderPane: () => renderPane(),
      isTaskProgressHidden: (taskId) => state.taskProgressHiddenIds.has(taskId),
      taskListEl: els.taskList,
      // The chip body opens the tracking picker; ⌘-click on the chip toggles hidden. Resolve the
      // task from the current project so LiveFeedUI can stay project-agnostic.
      openTracking: (taskId) => {
        const project = state.data.projects.find((p) => p.id === state.selectedProjectId) || null;
        const task = project && project.tasks.find((t) => t.id === taskId);
        if (project && task) openCursorWaitModal(project, task);
      },
      refreshDesktopAccount: async taskId => {
        const project = state.data.projects.find(p => p.id === state.selectedProjectId);
        if (!project?.tasks.some(task => task.id === taskId)) return false;
        try {
          await api('POST', `/api/projects/${encodeURIComponent(project.id)}/tasks/${encodeURIComponent(taskId)}/claude-desktop-account/refresh`, {});
          return true;
        } catch (err) {
          toast(err.message, true);
          return false;
        }
      },
      setOrdinaryContentConsent: async (taskId, enabled, binding, birth) => {
        const project = state.data.projects.find(p => p.id === state.selectedProjectId);
        if (!project) return;
        try {
          await api('PUT', `/api/projects/${project.id}/tasks/${taskId}/claude-ordinary-content`, {
            ordinary_content_optin: enabled, watch_binding: binding, task_created_at: birth,
          });
          await refresh(); LiveFeedUI.pollTick();
        } catch (err) { toast(err.message, true); }
      },
      setDesktopCoworkContentConsent: async (taskId, enabled, sessionId, linkedAt) => {
        const project = state.data.projects.find(p => p.id === state.selectedProjectId);
        if (!project?.tasks.some(task => task.id === taskId)) return;
        try {
          await api('PUT', `/api/projects/${encodeURIComponent(project.id)}/tasks/${encodeURIComponent(taskId)}/claude-desktop-cowork-content`, {
            stream_optin: enabled, session_id: sessionId, linked_at: linkedAt,
          });
          await refresh(); LiveFeedUI.pollTick();
        } catch (err) { toast(err.message, true); }
      },
      toggleHideProgress: (taskId) => toggleTaskProgressHidden(taskId),
    });
  }
  startLinkedWaitingRefresh();
  startWaitingTicker();

  async function loadBoard() {
    if (IS_LITE_UI && window.OrchestraLiteMigration) {
      await window.OrchestraLiteMigration.migrate({
        runtime: window.ORCHESTRA_RUNTIME,
        storage: localStorage,
        fetch: window.fetch.bind(window),
        onWarning: message => toast(message, true),
      });
    }
    await refresh();
  }
  loadBoard().catch((err) => {
    toast(`Failed to load: ${err.message}`, true);
  });
})();
