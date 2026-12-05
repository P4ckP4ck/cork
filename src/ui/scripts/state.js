/* Global Application State & Core Utilities */
let state = {
  projectName: 'project',
  projectPath: '',
  defaultProject: '',
  projects: [],
  files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
  syncConfigured: false,
  board: { categories: [], tasks: [] },
  archive: [],
  agentInstructions: { projectDir: '', snippet: '', targets: [] },
};

let activeProjectPath = '';
let projectSwitchSeq = 0;
let pendingProjectPath = '';
let sidebarOpen = false;
let addingProject = false;
let filters = { prio: 'all', actor: 'all', stage: 'all', questionsOnly: false };
let activeTab = 'board';
let activeView = 'board';
let collapsedCategories = new Set();
let collapsedLoadedForProject = null;
let expandedTitleIds = new Set();
let activeComposer = null; // { categoryId, priority, draft }
let addingColumn = false;
let editingCategoryId = null;
let pendingDeleteCategory = null; // { id, timer }
let pendingDeleteArchive = null; // { id, timer }
let pendingModalDeleteTimer = null;
let pendingDetailDeleteTimer = null;
let modalPriority = 'normal';
let modalType = 'task';
let selectedTaskId = null;
let detailPanePriority = 'normal';
let detailPaneType = 'task';
let detailPaneDirty = false;
let hoveredTaskId = null;
let popoverShowTimer = null;
let popoverHideTimer = null;
let popoverAnchorEl = null;
let draggedTaskId = null;
let activeDropList = null;
let activeDropCategoryTarget = null;
let draggedCategoryId = null;
let activeCatDropTarget = null;
let eventSource = null;

const CHEVRON_DOWN_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
const CHEVRON_RIGHT_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
const COLLAPSE_COL_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M10.5 3.5L6 8l4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M3.5 3v10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;
const EXPAND_COL_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M5.5 3.5L10 8l-4.5 4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M12.5 3v10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;
const AGENT_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <rect x="3" y="4.5" width="10" height="8" rx="2" stroke="currentColor" stroke-width="1.4"/>
  <path d="M8 2v2.5M6 8.5h.01M10 8.5h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
</svg>`;
const DESC_ICON_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M3 4.5h10M3 8h10M3 11.5h6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
</svg>`;
const GRIP_ICON_SVG = `<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">
  <circle cx="3" cy="3" r="1.15"/><circle cx="7" cy="3" r="1.15"/>
  <circle cx="3" cy="7" r="1.15"/><circle cx="7" cy="7" r="1.15"/>
  <circle cx="3" cy="11" r="1.15"/><circle cx="7" cy="11" r="1.15"/>
</svg>`;
const QUESTION_ICON_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/>
  <path d="M6.3 6.2a1.8 1.8 0 0 1 3.4.7c0 1.1-1.7 1.3-1.7 2.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
  <circle cx="8" cy="11.8" r="0.85" fill="currentColor"/>
</svg>`;
const CHECK_CIRCLE_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/>
  <path d="M5.4 8.2L7.2 10l3.5-3.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const dropIndicator = document.createElement('div');
dropIndicator.className = 'drop-indicator';

const TASK_STAGES = ['inbox', 'triaged', 'ready', 'in_progress', 'review'];
const STAGE_LABELS = {
  inbox: 'Inbox',
  triaged: 'Triaged',
  ready: 'Ready',
  in_progress: 'In Progress',
  review: 'Review',
};

function normalizeStageClient(value) {
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase();
  if (norm === 'in-progress' || norm === 'in progress' || norm === 'inprogress') {
    return 'in_progress';
  }
  return TASK_STAGES.includes(norm) ? norm : null;
}

function getTaskStage(t) {
  if (!t || isQuestion(t)) return null;
  return normalizeStageClient(t.stage) || 'inbox';
}

function formatStageLabel(stage) {
  return STAGE_LABELS[stage] || 'Inbox';
}

function isQuestion(t) {
  return Boolean(t && t.type === 'question');
}

function isQuestionAnswered(t) {
  return isQuestion(t) && Boolean((t.answer || '').trim());
}

function isQuestionUnanswered(t) {
  return isQuestion(t) && !(t.answer || '').trim();
}

function isQuestionsCategory(cat) {
  if (!cat) return false;
  const id = String(cat.id || '').toLowerCase();
  const name = String(cat.name || '').trim().toLowerCase();
  return id === 'cat-questions' || name === 'questions';
}

function getTaskQuestionLinks() {
  const blockingByTaskId = new Map();
  const answeredByTaskId = new Map();
  for (const item of state.board.tasks || []) {
    if (item.done || !isQuestion(item) || !item.relatedTaskId) continue;
    const targetId = item.relatedTaskId;
    if (isQuestionAnswered(item)) {
      const list = answeredByTaskId.get(targetId) || [];
      list.push(item);
      answeredByTaskId.set(targetId, list);
    } else {
      const list = blockingByTaskId.get(targetId) || [];
      list.push(item);
      blockingByTaskId.set(targetId, list);
    }
  }
  return { blockingByTaskId, answeredByTaskId };
}

function getUnansweredQuestionsCount() {
  return (state.board.tasks || []).filter((t) => !t.done && isQuestionUnanswered(t)).length;
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizePathForCompare(p) {
  if (!p) return '';
  let s = String(p).trim();
  const isWin = /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\');
  if (isWin) {
    s = s.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[a-zA-Z]:$/.test(s)) s += '\\';
    return s.toLowerCase();
  }
  s = s.replace(/\/+$/, '');
  return s || '/';
}

function isSameProjectPath(a, b) {
  if (!a || !b) return false;
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function buildProjectUrl(apiPath, projectPath) {
  if (!projectPath) return apiPath;
  const sep = apiPath.includes('?') ? '&' : '?';
  return `${apiPath}${sep}project=${encodeURIComponent(projectPath)}`;
}

function withProject(apiPath) {
  return buildProjectUrl(apiPath, activeProjectPath);
}

/* Theme Management */
const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  const btn = document.getElementById('theme-toggle');
  if (btn) {
    btn.title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    btn.innerHTML = theme === 'dark'
      ? '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="3.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13.5 10.2A5.6 5.6 0 0 1 5.8 2.5a5.8 5.8 0 1 0 7.7 7.7Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
  }
}

function initTheme() {
  const saved = localStorage.getItem('cork-theme');
  applyTheme(saved || (themeMedia.matches ? 'dark' : 'light'));
  themeMedia.addEventListener('change', (e) => {
    if (!localStorage.getItem('cork-theme')) {
      applyTheme(e.matches ? 'dark' : 'light');
    }
  });
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  localStorage.setItem('cork-theme', next);
  applyTheme(next);
}

/* Utilities */
function formatRelativeTime(iso) {
  if (!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diffMs) || diffMs < 0) return 'just now';
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days <= 30) return `${days}d`;
  return iso.slice(0, 10);
}

function formatPriorityLabel(prio) {
  if (prio === 'hold') return 'On hold';
  if (prio === 'high') return 'High';
  if (prio === 'low') return 'Low';
  return 'Normal';
}

function extractInlinePriority(rawTitle, fallbackPriority) {
  let prio = fallbackPriority || 'normal';
  const tokenRe = /(?:^|\s)!(high|normal|low|hold|on-hold|onhold|h|l)(?=\s|$)/gi;
  const cleaned = rawTitle
    .replace(tokenRe, (_m, tok) => {
      const norm = tok.toLowerCase();
      if (norm === 'high' || norm === 'h') prio = 'high';
      else if (norm === 'low' || norm === 'l') prio = 'low';
      else if (norm === 'hold' || norm === 'on-hold' || norm === 'onhold') prio = 'hold';
      else if (norm === 'normal') prio = 'normal';
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { title: cleaned, priority: prio };
}

function autoResizeTextarea(el) {
  if (!el) return;
  el.style.height = 'auto';
  const maxH = 180;
  const next = Math.min(el.scrollHeight, maxH);
  el.style.height = `${Math.max(next, 36)}px`;
  el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden';
}

function showToast(message, action) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  const msgSpan = document.createElement('span');
  msgSpan.textContent = message;
  el.appendChild(msgSpan);

  const dismiss = () => {
    if (el.parentNode) el.parentNode.removeChild(el);
  };

  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-undo';
    btn.textContent = action.label;
    btn.onclick = async () => {
      btn.disabled = true;
      dismiss();
      await action.onClick();
    };
    el.appendChild(btn);
  }

  container.appendChild(el);
  setTimeout(dismiss, action ? 6000 : 3200);
}

async function copyToClipboard(text, toastMessage) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
  if (toastMessage) showToast(toastMessage);
}

function copyTaskId(id) {
  return copyToClipboard(id, `Copied ${id}`);
}

/* API & Data Loading */
async function api(url, opts = {}) {
  const { silent = false, ...fetchOpts } = opts;
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...fetchOpts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error || `Request failed (${res.status})`;
    if (!silent) {
      showToast(msg);
    }
    throw new Error(msg);
  }
  return data;
}

async function loadProjects() {
  try {
    const data = await api('/api/projects', { silent: true });
    state.defaultProject = data.defaultProject || state.defaultProject;
    state.projects = Array.isArray(data.projects) ? data.projects : [];
    if (!activeProjectPath && state.defaultProject) {
      activeProjectPath = state.defaultProject;
    }
    renderSidebar();
  } catch {
    // Keep existing sidebar state if project endpoint is unavailable
  }
}

function applyBoardData(data) {
  state.projectName = data.projectName || 'project';
  if (data.projectPath) {
    state.projectPath = data.projectPath;
    activeProjectPath = data.projectPath;
  }
  if (data.files) state.files = data.files;
  if (typeof data.syncConfigured === 'boolean') {
    state.syncConfigured = data.syncConfigured;
    if (typeof updateSyncHeaderControls === 'function') {
      updateSyncHeaderControls();
    }
  }
  state.board = data.board;

  const projectKey = state.projectPath || state.projectName;
  loadCollapsedCategories(projectKey);

  document.title = state.projectName ? `${state.projectName} — cork` : 'cork';

  const pill = document.getElementById('project-name');
  if (pill) {
    pill.textContent = state.projectName;
    pill.title = state.projectPath
      ? `${state.projectPath} — Toggle projects sidebar ([)`
      : 'Toggle projects sidebar ([)';
  }
  const archiveLabel = document.getElementById('archive-file-label');
  if (archiveLabel) {
    archiveLabel.textContent = `${state.files.dir || '.cork'}/${state.files.archive}`;
  }
  renderBoard();
  renderSidebar();
}

async function loadBoard() {
  if (editingCategoryId) return;
  const seq = projectSwitchSeq;
  const data = await api(withProject('/api/board'));
  if (seq !== projectSwitchSeq) return;
  applyBoardData(data);
}

async function loadArchive() {
  const seq = projectSwitchSeq;
  const data = await api(withProject('/api/archive'));
  if (seq !== projectSwitchSeq) return;
  state.archive = data.archived || [];
  renderArchive();
}

async function loadAgentStatus() {
  const seq = projectSwitchSeq;
  try {
    const data = await api(withProject('/api/agent-instructions'), { silent: true });
    if (seq !== projectSwitchSeq) return;
    state.agentInstructions = data;
    updateAgentStatusDot();
  } catch {
    // Non-fatal on boot
  }
}

function updateAgentStatusDot() {
  const targets = state.agentInstructions?.targets || [];
  const configured = targets.some((t) => t.hasInstructions === true);
  const dot = document.getElementById('agent-status-dot');
  const btn = document.getElementById('agent-setup-btn');
  if (dot) dot.classList.toggle('configured', configured);
  if (btn) {
    btn.title = configured
      ? 'Agent instructions configured (click to manage)'
      : 'Set up coding agent instructions';
  }
}

/* Persistence & Sidebar */
function initView() {
  const saved = localStorage.getItem('cork-view');
  if (saved === 'board' || saved === 'pipeline' || saved === 'list' || saved === 'tiles') {
    activeView = saved;
  }
  document.querySelectorAll('#view-switcher [data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === activeView);
  });
}

function setView(view) {
  if (view !== 'board' && view !== 'pipeline' && view !== 'list' && view !== 'tiles') return;
  activeView = view;
  localStorage.setItem('cork-view', view);
  document.querySelectorAll('#view-switcher [data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  hideTilePopover(true);
  if (view !== 'list') {
    closeDetailPane();
  }
  renderBoard();
}

function cycleView() {
  const order = ['board', 'pipeline', 'list', 'tiles'];
  const next = order[(order.indexOf(activeView) + 1) % order.length];
  setView(next);
}

function initSidebar() {
  const saved = localStorage.getItem('cork-sidebar-open');
  setSidebarOpen(saved === 'true', false);
}

function setSidebarOpen(open, persist = true) {
  sidebarOpen = Boolean(open);
  const sidebar = document.getElementById('project-sidebar');
  const toggleBtn = document.getElementById('sidebar-toggle-btn');
  if (sidebar) sidebar.classList.toggle('open', sidebarOpen);
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', sidebarOpen);
    toggleBtn.setAttribute('aria-expanded', String(sidebarOpen));
  }
  if (persist) {
    try {
      localStorage.setItem('cork-sidebar-open', String(sidebarOpen));
    } catch {
      // ignore storage quota errors
    }
  }
}

function toggleSidebar() {
  setSidebarOpen(!sidebarOpen);
}

function loadCollapsedCategories(projectKey) {
  if (collapsedLoadedForProject === projectKey) return;
  collapsedLoadedForProject = projectKey;
  try {
    const raw = localStorage.getItem(`cork-collapsed-cats:${projectKey}`);
    const parsed = raw ? JSON.parse(raw) : [];
    collapsedCategories = new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    collapsedCategories = new Set();
  }
}

function saveCollapsedCategories() {
  const projectKey = state.projectPath || state.projectName;
  try {
    localStorage.setItem(
      `cork-collapsed-cats:${projectKey}`,
      JSON.stringify([...collapsedCategories])
    );
  } catch {
    // ignore storage quota errors
  }
}

/* Multi-Project Switching & Live SSE */
async function switchProject(projectPath) {
  if (!projectPath) return;
  if (isSameProjectPath(projectPath, activeProjectPath)) {
    if (pendingProjectPath) {
      projectSwitchSeq++;
      pendingProjectPath = '';
    }
    return;
  }
  if (pendingProjectPath && isSameProjectPath(projectPath, pendingProjectPath)) {
    return;
  }

  const switchId = ++projectSwitchSeq;
  pendingProjectPath = projectPath;

  let boardData;
  try {
    boardData = await api(buildProjectUrl('/api/board', projectPath));
  } catch {
    if (switchId === projectSwitchSeq) {
      pendingProjectPath = '';
      loadProjects();
    }
    return;
  }

  if (switchId !== projectSwitchSeq) return;
  pendingProjectPath = '';

  const canonicalPath = boardData.projectPath || projectPath;
  activeProjectPath = canonicalPath;
  history.replaceState(null, '', '?project=' + encodeURIComponent(canonicalPath));

  activeComposer = null;
  addingColumn = false;
  editingCategoryId = null;
  if (pendingDeleteCategory) {
    clearTimeout(pendingDeleteCategory.timer);
    pendingDeleteCategory = null;
  }
  if (pendingDeleteArchive) {
    clearTimeout(pendingDeleteArchive.timer);
    pendingDeleteArchive = null;
  }
  closeDetailPane();
  closeModal();
  closeAgentModal();
  hideTilePopover(true);
  collapsedLoadedForProject = null;
  expandedTitleIds.clear();
  state.archive = [];

  applyBoardData(boardData);
  connectEventSource();

  const tasks = [loadProjects(), loadAgentStatus()];
  if (activeTab === 'archive') {
    tasks.push(loadArchive().catch(() => {}));
  }
  if (typeof onAnnotatorProjectSwitch === 'function') {
    onAnnotatorProjectSwitch();
  }
  await Promise.all(tasks);
}

function connectEventSource() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }

  const liveBadge = document.getElementById('live-badge');
  const liveLabel = document.getElementById('live-label');
  const es = new EventSource(withProject('/api/events'));
  eventSource = es;

  es.addEventListener('connected', () => {
    if (eventSource !== es) return;
    liveBadge.classList.remove('reconnecting');
    liveLabel.textContent = 'Live';
  });

  es.addEventListener('sync', () => {
    if (eventSource !== es) return;
    liveBadge.classList.remove('reconnecting');
    liveLabel.textContent = 'Live';
    const dot = document.getElementById('live-dot');
    dot.classList.add('pulse');
    setTimeout(() => dot.classList.remove('pulse'), 300);
    loadBoard();
    loadProjects();
    loadAgentStatus();
    if (activeTab === 'archive') {
      loadArchive();
    }
  });

  es.addEventListener('annotations', (e) => {
    if (eventSource !== es) return;
    if (typeof handleAnnotatorSseEvent === 'function') {
      handleAnnotatorSseEvent(e);
    }
  });

  es.onerror = () => {
    if (eventSource !== es) return;
    liveBadge.classList.add('reconnecting');
    liveLabel.textContent = 'Reconnecting';
  };
}
