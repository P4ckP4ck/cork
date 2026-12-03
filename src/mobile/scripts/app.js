/* Mobile PWA UI Controller */

(function () {
  const store = createMobileSyncStore();
  let config = store.getConfig();
  let cachedState = store.getCachedState();
  let outbox = store.getOutbox();
  let themePref = store.getTheme();

  let activeProjectId = null;
  let activeCategoryByProject = Object.create(null);
  let lastQuickAddProjectId = null;
  let searchQuery = '';
  let hubQuestionsOnly = false;
  let projectQuestionsOnly = false;
  let projectStageFilter = 'all';
  let isSyncing = false;
  let isOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
  let syncError = '';
  let activeSheet = null; // { kind: 'quick-add' | 'edit' | 'settings', ... }
  let pairingError = '';
  let pairingTab = 'github-gist'; // 'github-gist' | 'relay'
  let pairingDraft = { url: '', token: '', gistId: '', encryptionKey: '' };
  let toastTimer = null;
  let deferredInstallPrompt = null;
  let installBannerDismissed = false;
  const retractedOpIds = new Set();
  let qrScanSession = null;

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function resolveTheme(pref) {
    if (pref === 'dark' || pref === 'light') return pref;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return 'light';
  }

  function applyTheme(pref) {
    themePref = pref || 'system';
    store.saveTheme(themePref);
    const resolved = resolveTheme(themePref);
    document.documentElement.setAttribute('data-theme', resolved);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', resolved === 'dark' ? '#141720' : '#5e6ad2');
    }
  }

  function isNativeApp() {
    return Boolean(
      typeof window !== 'undefined' &&
        window.Capacitor &&
        typeof window.Capacitor.isNativePlatform === 'function' &&
        window.Capacitor.isNativePlatform()
    );
  }

  function isStandalonePwa() {
    if (isNativeApp()) return true;
    if (typeof window === 'undefined') return false;
    if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
      return true;
    }
    return Boolean(typeof navigator !== 'undefined' && navigator.standalone === true);
  }

  function isIosDevice() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) && !(typeof window !== 'undefined' && window.MSStream);
  }

  const STAGE_ORDER = ['inbox', 'triaged', 'ready', 'in_progress', 'review'];
  const STAGE_LABELS = {
    inbox: 'Inbox',
    triaged: 'Triaged',
    ready: 'Ready',
    in_progress: 'In Progress',
    review: 'Review',
  };

  function formatPriorityLabel(prio) {
    return prio === 'hold' ? 'on hold' : prio || 'normal';
  }

  function formatStageLabel(stage) {
    return STAGE_LABELS[stage] || 'Inbox';
  }

  function getTaskStage(task) {
    if (!task || task.type === 'question') return null;
    return normalizeStageValue(task.stage) || 'inbox';
  }

  function parseLines(raw) {
    return String(raw || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function formatLines(arr) {
    return Array.isArray(arr) ? arr.join('\n') : '';
  }

  function isQuestionsCategoryObj(cat) {
    if (!cat) return false;
    const id = String(cat.id || '').toLowerCase();
    const name = String(cat.name || '').trim().toLowerCase();
    return id === 'cat-questions' || name === 'questions';
  }

  function getClient(cfg) {
    const active = cfg || config;
    if (!active) return null;
    if (active.provider === 'github-gist') {
      return new MobileGitHubGistClient(
        active.token,
        active.gistId,
        active.apiBaseUrl,
        active.encryptionKey
      );
    }
    return new MobileRelayClient(active.relayUrl, active.token);
  }

  function getMergedProjects() {
    const snapshots = Array.isArray(cachedState.projects) ? cachedState.projects : [];
    const relayOps = Array.isArray(cachedState.pendingOps) ? cachedState.pendingOps : [];
    return snapshots
      .map((snap) => mergeSnapshotWithOps(snap, relayOps, outbox))
      .sort((a, b) => {
        const nameA = String(a.projectName || a.projectId || '').toLowerCase();
        const nameB = String(b.projectName || b.projectId || '').toLowerCase();
        return nameA.localeCompare(nameB);
      });
  }

  function getActiveProject(mergedProjects) {
    if (!activeProjectId) return null;
    return mergedProjects.find((p) => p.projectId === activeProjectId) || null;
  }

  function getBlockedQuestionCounts(project) {
    const tasks = (project && project.board && project.board.tasks) || [];
    const counts = new Map();
    for (const t of tasks) {
      if (!t.done && t.type === 'question' && !(t.answer || '').trim() && t.relatedTaskId) {
        counts.set(t.relatedTaskId, (counts.get(t.relatedTaskId) || 0) + 1);
      }
    }
    return counts;
  }

  function showToast(message, actionLabel, actionHandler, durationMs) {
    const wrap = document.getElementById('toast-wrap');
    if (!wrap) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    wrap.innerHTML = '';

    const el = document.createElement('div');
    el.className = 'toast';
    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    el.appendChild(textSpan);

    if (actionLabel && typeof actionHandler === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        wrap.innerHTML = '';
        if (toastTimer) {
          clearTimeout(toastTimer);
          toastTimer = null;
        }
        actionHandler();
      });
      el.appendChild(btn);
    }

    wrap.appendChild(el);
    toastTimer = setTimeout(() => {
      wrap.innerHTML = '';
      toastTimer = null;
    }, durationMs || 3500);
  }

  async function flushOutboxAndSync(silent) {
    const client = getClient();
    if (!client || isSyncing) return false;
    isSyncing = true;
    renderHeader();

    try {
      outbox = store.getOutbox();
      if (outbox.length > 0) {
        await client.pushOps(outbox);
        outbox = [];
        store.saveOutbox([]);
      }
      const freshState = await client.fetchState();
      cachedState = freshState;
      store.saveCachedState(freshState);
      isOnline = true;
      syncError = '';
      isSyncing = false;
      renderAll();
      if (!silent) {
        showToast(
          config && config.provider === 'github-gist' ? 'Synced with GitHub Gist' : 'Synced with relay',
          null,
          null,
          2000
        );
      }
      return true;
    } catch (err) {
      isSyncing = false;
      if (err && err.status === 401) {
        syncError = 'Authentication failed — check token or re-scan QR code in Settings.';
        showToast(syncError, null, null, 4500);
      } else if (err && err.status === 400) {
        syncError = (err && err.message) || 'Encryption key error — re-scan QR code in Settings.';
        showToast(syncError, null, null, 5000);
      } else if (err && err.status === 404) {
        syncError = (err && err.message) || 'Sync target not found (404) — check Settings.';
        showToast(syncError, null, null, 4500);
      } else {
        syncError = '';
        isOnline = false;
        if (!silent) {
          showToast('Offline — changes queued locally', null, null, 3000);
        }
      }
      renderAll();
      return false;
    }
  }

  async function enqueueOp(op) {
    outbox = store.enqueueOutbox(op);
    renderAll();

    const client = getClient();
    if (!client) return;
    try {
      await client.pushOps([op]);
      store.removeOutboxById(op.opId);
      outbox = store.getOutbox();
      if (retractedOpIds.has(op.opId)) {
        void client.retractOp(op.opId).catch(() => {});
        isOnline = true;
        renderAll();
        return;
      }
      const pendingOps = Array.isArray(cachedState.pendingOps) ? [...cachedState.pendingOps] : [];
      if (!pendingOps.some((p) => p.opId === op.opId)) {
        pendingOps.push(op);
        cachedState = { ...cachedState, pendingOps };
        store.saveCachedState(cachedState);
      }
      isOnline = true;
      renderAll();
    } catch {
      isOnline = false;
      renderAll();
    }
  }

  async function retractCompletedOp(op) {
    retractedOpIds.add(op.opId);
    const removedLocally = store.removeOutboxById(op.opId);
    outbox = store.getOutbox();
    if (Array.isArray(cachedState.pendingOps)) {
      cachedState = {
        ...cachedState,
        pendingOps: cachedState.pendingOps.filter((p) => p.opId !== op.opId),
      };
      store.saveCachedState(cachedState);
    }
    renderAll();

    const client = getClient();
    if (!client) {
      return;
    }
    try {
      await client.retractOp(op.opId);
      await flushOutboxAndSync(true);
    } catch (err) {
      if (err && err.status === 404) {
        if (!removedLocally) {
          showToast('Already synced by laptop', null, null, 3000);
          await flushOutboxAndSync(true);
        }
      } else if (!removedLocally) {
        showToast('Could not undo while offline', null, null, 3000);
      }
    }
  }

  function completeTaskWithUndo(projectId, task) {
    const op = {
      opId: generateOpId(),
      projectId,
      type: 'COMPLETE_TASK',
      createdAt: new Date().toISOString(),
      payload: { taskId: task.id },
    };
    void enqueueOp(op);
    showToast(
      'Completed: ' + task.title,
      'Undo',
      () => {
        void retractCompletedOp(op);
      },
      5000
    );
  }

  function openEditSheetForTask(pid, task) {
    const isQ = task.type === 'question';
    const stage = isQ ? 'inbox' : getTaskStage(task) || 'inbox';
    const blast = task.blastRadius || {};
    const filesText = formatLines(task.files);
    const acceptanceText = formatLines(task.acceptance);
    activeSheet = {
      kind: 'edit',
      projectId: pid,
      taskId: task.id,
      originalTitle: task.title,
      originalDescription: task.description || '',
      originalCategoryId: task.categoryId,
      originalPriority: task.priority || 'normal',
      originalStage: stage,
      originalNeedsReview: Boolean(task.needsReview),
      originalType: isQ ? 'question' : 'task',
      originalAnswer: task.answer || '',
      originalRelatedTaskId: task.relatedTaskId || '',
      originalFilesText: filesText,
      originalAcceptanceText: acceptanceText,
      originalBlastState: blast.state || '',
      originalBlastUi: blast.ui || '',
      originalBlastLifecycle: blast.lifecycle || '',
      originalVerifyHint: task.verifyHint || '',
      originalReviewNotes: task.reviewNotes || '',
      title: task.title,
      description: task.description || '',
      categoryId: task.categoryId,
      priority: task.priority || 'normal',
      stage,
      needsReview: Boolean(task.needsReview),
      type: isQ ? 'question' : 'task',
      answer: task.answer || '',
      relatedTaskId: task.relatedTaskId || '',
      filesText,
      acceptanceText,
      blastState: blast.state || '',
      blastUi: blast.ui || '',
      blastLifecycle: blast.lifecycle || '',
      verifyHint: task.verifyHint || '',
      reviewNotes: task.reviewNotes || '',
      attachments: Array.isArray(task.attachments) ? task.attachments : [],
      confirmDelete: false,
      autoFocusAnswer: isQ && !(task.answer || '').trim(),
    };
    renderSheet();
  }

  function queueStageUpdate(pid, taskId, nextStage, toastMsg) {
    const op = {
      opId: generateOpId(),
      projectId: pid,
      type: 'UPDATE_TASK',
      createdAt: new Date().toISOString(),
      payload: {
        taskId,
        stage: nextStage,
      },
    };
    void enqueueOp(op);
    if (toastMsg) {
      showToast(toastMsg, null, null, 2400);
    }
  }

  /* Rendering */
  function renderHeader() {
    const header = document.getElementById('app-header');
    if (!header) return;

    const merged = getMergedProjects();
    const project = getActiveProject(merged);
    const totalPending =
      outbox.length +
      (Array.isArray(cachedState.pendingOps)
        ? cachedState.pendingOps.filter((p) => !outbox.some((o) => o.opId === p.opId)).length
        : 0);

    let statusClass = 'status-pill';
    let statusText = 'Synced';
    if (syncError) {
      statusClass += ' offline';
      statusText = 'Sync error';
    } else if (!isOnline) {
      statusClass += ' offline';
      statusText = outbox.length > 0 ? outbox.length + ' queued' : 'Offline';
    } else if (totalPending > 0) {
      statusClass += ' pending';
      statusText = totalPending + ' pending';
    }

    const syncIcon =
      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M20 12a8 8 0 0 1-14.9 4M4 12A8 8 0 0 1 18.9 8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
      '<path d="M19 4v4h-4M5 20v-4h4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>';

    const gearIcon =
      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/>' +
      '<path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z" stroke="currentColor" stroke-width="1.6"/>' +
      '</svg>';

    if (!config) {
      header.innerHTML =
        '<div class="header-left">' +
        '  <div class="brand">' +
        '    <span class="logo-mark" aria-hidden="true">' +
        '      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">' +
        '        <rect x="2" y="2.5" width="3.2" height="11" rx="1" fill="currentColor"/>' +
        '        <rect x="6.4" y="2.5" width="3.2" height="7.5" rx="1" fill="currentColor" opacity="0.85"/>' +
        '        <rect x="10.8" y="2.5" width="3.2" height="9.5" rx="1" fill="currentColor" opacity="0.7"/>' +
        '      </svg>' +
        '    </span>' +
        '    <span>cork</span>' +
        '  </div>' +
        '</div>' +
        '<div class="header-right">' +
        '  <button type="button" class="icon-btn" data-action="toggle-theme" title="Toggle theme">' +
        (resolveTheme(themePref) === 'dark' ? '☀' : '☾') +
        '  </button>' +
        '</div>';
      return;
    }

    if (project) {
      header.innerHTML =
        '<div class="header-left">' +
        '  <button type="button" class="icon-btn" data-action="back-hub" aria-label="All projects">' +
        '    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M15 18l-6-6 6-6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
        '  </button>' +
        '  <div class="header-title-wrap">' +
        '    <div class="header-project-title">' + esc(project.projectName || project.projectId) + '</div>' +
        '    <div class="header-sub">Synced ' + esc(formatRelativeTime(project.syncedAt)) + '</div>' +
        '  </div>' +
        '</div>' +
        '<div class="header-right">' +
        '  <span class="' + statusClass + '"><span class="status-dot"></span>' + esc(statusText) + '</span>' +
        '  <button type="button" class="icon-btn' + (isSyncing ? ' spinning' : '') + '" data-action="refresh" aria-label="Refresh">' + syncIcon + '</button>' +
        '  <button type="button" class="icon-btn" data-action="open-settings" aria-label="Settings">' + gearIcon + '</button>' +
        '</div>';
      return;
    }

    header.innerHTML =
      '<div class="header-left">' +
      '  <div class="brand">' +
      '    <span class="logo-mark" aria-hidden="true">' +
      '      <svg width="15" height="15" viewBox="0 0 16 16" fill="none">' +
      '        <rect x="2" y="2.5" width="3.2" height="11" rx="1" fill="currentColor"/>' +
      '        <rect x="6.4" y="2.5" width="3.2" height="7.5" rx="1" fill="currentColor" opacity="0.85"/>' +
      '        <rect x="10.8" y="2.5" width="3.2" height="9.5" rx="1" fill="currentColor" opacity="0.7"/>' +
      '      </svg>' +
      '    </span>' +
      '    <span>cork</span>' +
      '  </div>' +
      '</div>' +
      '<div class="header-right">' +
      '  <span class="' + statusClass + '"><span class="status-dot"></span>' + esc(statusText) + '</span>' +
      '  <button type="button" class="icon-btn' + (isSyncing ? ' spinning' : '') + '" data-action="refresh" aria-label="Refresh">' + syncIcon + '</button>' +
      '  <button type="button" class="icon-btn" data-action="open-settings" aria-label="Settings">' + gearIcon + '</button>' +
      '</div>';
  }

  function renderTaskCardHtml(projectId, task, projectLabel, blockedCount) {
    const prio = task.priority || 'normal';
    const isQ = task.type === 'question';
    const isAnswered = isQ && Boolean((task.answer || '').trim());
    const stage = getTaskStage(task);
    const numBlocked = typeof blockedCount === 'number' ? blockedCount : blockedCount ? 1 : 0;
    const attachCount = Array.isArray(task.attachments) ? task.attachments.length : 0;
    const cloudIcon =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<path d="M7 18h10a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 8.7 4 4 0 0 0 7 18z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>' +
      '</svg>';

    const leftActionBtn =
      isQ && !isAnswered
        ? '<button type="button" class="task-question-btn" data-action="open-edit" data-project-id="' +
          esc(projectId) +
          '" data-task-id="' +
          esc(task.id) +
          '" aria-label="Answer question">?</button>'
        : '<button type="button" class="task-check-btn' +
          (task.done ? ' done' : '') +
          '" data-action="complete-task" data-project-id="' +
          esc(projectId) +
          '" data-task-id="' +
          esc(task.id) +
          '" aria-label="Mark task done">' +
          (task.done ? '✓' : '') +
          '</button>';

    const cardClasses = [
      'task-card',
      'prio-' + esc(prio),
      isQ ? 'is-question' : '',
      isQ ? (isAnswered ? 'is-answered' : 'is-unanswered') : '',
    ]
      .filter(Boolean)
      .join(' ');

    let quickActionsHtml = '';
    if (!isQ && !task.done) {
      if (stage === 'triaged' && numBlocked === 0) {
        quickActionsHtml =
          '<div class="task-card-actions">' +
          '  <button type="button" class="card-action-btn is-ready" data-action="approve-ready" data-project-id="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '">Approve → Ready</button>' +
          '</div>';
      } else if (stage === 'review') {
        quickActionsHtml =
          '<div class="task-card-actions">' +
          '  <button type="button" class="card-action-btn is-signoff" data-action="signoff-archive" data-project-id="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '">Sign Off &amp; Archive</button>' +
          '  <button type="button" class="card-action-btn" data-action="send-back-ready" data-project-id="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '">Send Back → Ready</button>' +
          '</div>';
      }
    }

    return (
      '<div class="task-swipe-wrap" data-project-id="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '">' +
      '  <div class="task-swipe-underlay" aria-hidden="true">' +
      '    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      '    <span>' + (isQ && !isAnswered ? 'Answer' : 'Complete') + '</span>' +
      '  </div>' +
      '  <div class="' + cardClasses + '" data-action="open-edit" data-project-id="' + esc(projectId) + '" data-task-id="' + esc(task.id) + '">' +
      '    ' + leftActionBtn +
      '    <div class="task-body">' +
      '      <div class="task-title' + (task.done ? ' done' : '') + '">' + esc(task.title) + '</div>' +
      (task.description ? '<div class="task-desc">' + esc(task.description) + '</div>' : '') +
      (stage === 'review' && task.verifyHint
        ? '<div class="task-verify-preview"><strong>Verify:</strong> ' + esc(task.verifyHint) + '</div>'
        : '') +
      (isQ && isAnswered
        ? '<div class="task-answer-preview"><strong>Answer:</strong> ' + esc(task.answer) + '</div>'
        : '') +
      '      <div class="task-meta">' +
      (stage ? '<span class="meta-pill stage-' + esc(stage) + '">' + esc(formatStageLabel(stage)) + '</span>' : '') +
      (!isQ && task.needsReview ? '<span class="meta-pill needs-review">Needs review</span>' : '') +
      '        <span class="meta-pill prio-' + esc(prio) + '">' + esc(formatPriorityLabel(prio)) + '</span>' +
      (isQ
        ? '<span class="meta-pill ' +
          (isAnswered ? 'question-answered' : 'question-waiting') +
          '">' +
          (isAnswered ? 'Answered' : 'Needs answer') +
          '</span>'
        : '') +
      (isQ && task.relatedTaskId
        ? '<span class="meta-pill project">for ' + esc(task.relatedTaskId) + '</span>'
        : '') +
      (!isQ && numBlocked > 0
        ? '<span class="meta-pill question-waiting">Blocked by ' + numBlocked + ' ' + (numBlocked === 1 ? 'question' : 'questions') + '</span>'
        : '') +
      (attachCount > 0
        ? '<span class="meta-pill project">' + attachCount + ' ' + (attachCount === 1 ? 'file' : 'files') + '</span>'
        : '') +
      (projectLabel ? '<span class="meta-pill project">' + esc(projectLabel) + '</span>' : '') +
      (task.createdBy === 'agent' ? '<span class="meta-pill agent">agent</span>' : '') +
      (task.pendingSync ? '<span class="meta-pill cloud">' + cloudIcon + ' Pending sync</span>' : '') +
      '      </div>' +
      quickActionsHtml +
      '    </div>' +
      '  </div>' +
      '</div>'
    );
  }

  function renderPairingGate(main) {
    const isGh = pairingTab === 'github-gist';
    const qrIcon =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '<rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/>' +
      '<rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/>' +
      '<rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="2"/>' +
      '<path d="M14 14h3v3h-3zM18 18h3v3h-3zM14 20h2M20 14v2" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
      '</svg>';
    main.innerHTML =
      '<div class="pairing-card">' +
      '  <h1>Connect cork mobile</h1>' +
      '  <p>Scan the QR code shown in cork on your computer for 1-tap setup, or connect manually below.</p>' +
      '  <button type="button" class="btn btn-primary btn-full" data-action="open-qr-scan">' + qrIcon + '<span>Scan QR Code</span></button>' +
      '  <div class="pairing-divider">or connect manually</div>' +
      '  <div class="pairing-tabs" role="tablist">' +
      '    <button type="button" class="pairing-tab' + (isGh ? ' active' : '') + '" data-action="pair-tab" data-tab="github-gist">GitHub Gist</button>' +
      '    <button type="button" class="pairing-tab' + (!isGh ? ' active' : '') + '" data-action="pair-tab" data-tab="relay">Self-Hosted Relay</button>' +
      '  </div>' +
      '  <form id="pairing-form" class="field-group">' +
      (isGh
        ? '    <div class="field-group">' +
          '      <label class="field-label" for="pair-gh-token">GitHub Token (gist scope)</label>' +
          '      <input id="pair-gh-token" class="input" type="password" placeholder="ghp_... or github_pat_..." value="' + esc(pairingDraft.token) + '" required autocomplete="off" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="pair-gh-gist">Gist ID</label>' +
          '      <input id="pair-gh-gist" class="input" type="text" placeholder="32-char secret Gist ID" value="' + esc(pairingDraft.gistId) + '" required autocomplete="off" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="pair-gh-key">Encryption Key (auto-filled by QR)</label>' +
          '      <input id="pair-gh-key" class="input" type="password" placeholder="43-char AES-256-GCM E2E key" value="' + esc(pairingDraft.encryptionKey) + '" autocomplete="off" />' +
          '    </div>'
        : '    <div class="field-group">' +
          '      <label class="field-label" for="pair-url">Relay URL (optional if same host)</label>' +
          '      <input id="pair-url" class="input" type="url" placeholder="Same origin (leave empty)" value="' + esc(pairingDraft.url) + '" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="pair-token">API Token</label>' +
          '      <input id="pair-token" class="input" type="password" placeholder="Paste token from cork relay" value="' + esc(pairingDraft.token) + '" required autocomplete="off" />' +
          '    </div>') +
      (pairingError ? '<div class="error-text">' + esc(pairingError) + '</div>' : '') +
      '    <button type="submit" class="btn btn-primary btn-full">Connect</button>' +
      '  </form>' +
      '  <div class="pairing-hint">' +
      (isGh
        ? 'Tip: Click "Mobile sync" in cork on your desktop (or run `cork sync wizard`) to create your secret Gist and scan the QR code.'
        : 'Tip: Run `cork relay` on your server and scan the QR code / open the #pair=... URL for 1-tap setup.') +
      '</div>' +
      '</div>';
  }

  function renderInstallBannerHtml() {
    if (isStandalonePwa() || installBannerDismissed) return '';
    if (deferredInstallPrompt) {
      return (
        '<div class="install-banner">' +
        '  <div class="install-banner-text"><strong>Install cork</strong> on your home screen for instant offline access.</div>' +
        '  <div class="install-banner-actions">' +
        '    <button type="button" class="install-banner-btn" data-action="install-pwa">Install App</button>' +
        '    <button type="button" class="install-banner-close" data-action="dismiss-install" aria-label="Dismiss">×</button>' +
        '  </div>' +
        '</div>'
      );
    }
    if (isIosDevice()) {
      return (
        '<div class="install-banner">' +
        '  <div class="install-banner-text"><strong>Install cork:</strong> Tap Safari\'s <strong>Share</strong> button, then <strong>Add to Home Screen</strong>.</div>' +
        '  <button type="button" class="install-banner-close" data-action="dismiss-install" aria-label="Dismiss">×</button>' +
        '</div>'
      );
    }
    return '';
  }

  function renderQuestionFilterButtonHtml(action, isActive, totalQuestions, unansweredCount) {
    const cls = [
      'filter-pill',
      isActive ? 'active' : '',
      unansweredCount > 0 ? 'has-unanswered' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const badgeText =
      unansweredCount > 0
        ? unansweredCount + ' needs answer'
        : totalQuestions > 0
          ? String(totalQuestions)
          : '';
    const iconSvg =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/>' +
      '<path d="M6.3 6.2a1.8 1.8 0 0 1 3.4.7c0 1.1-1.7 1.3-1.7 2.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
      '<circle cx="8" cy="11.8" r="0.85" fill="currentColor"/>' +
      '</svg>';
    return (
      '<button type="button" class="' + cls + '" data-action="' + esc(action) + '" aria-pressed="' + (isActive ? 'true' : 'false') + '">' +
      iconSvg +
      '<span>Questions</span>' +
      (badgeText ? '<span class="filter-pill-badge">' + esc(badgeText) + '</span>' : '') +
      '</button>'
    );
  }

  function renderHub(main, merged) {
    const q = searchQuery.trim().toLowerCase();
    const allHubQuestions = filterQuestionsAcrossProjects(merged, '');
    const totalHubQuestions = allHubQuestions.length;
    const unansweredHubQuestions = allHubQuestions.filter(
      (m) => !(m.task.answer || '').trim()
    ).length;

    let bannerHtml = '';
    if (syncError) {
      bannerHtml =
        '<div class="sync-banner offline">' +
        '  <span>' + esc(syncError) + '</span>' +
        '  <button type="button" class="sync-banner-btn" data-action="open-settings">Settings</button>' +
        '</div>';
    } else if (outbox.length > 0) {
      bannerHtml =
        '<div class="sync-banner' + (!isOnline ? ' offline' : '') + '">' +
        '  <span>' + outbox.length + ' offline change(s) waiting to upload</span>' +
        '  <button type="button" class="sync-banner-btn" data-action="refresh">Retry</button>' +
        '</div>';
    } else if (!isOnline) {
      bannerHtml =
        '<div class="sync-banner offline">' +
        '  <span>Offline — showing cached projects</span>' +
        '  <button type="button" class="sync-banner-btn" data-action="refresh">Reconnect</button>' +
        '</div>';
    }

    let contentHtml = '';
    if (merged.length === 0) {
      contentHtml = syncError
        ? '<div class="empty-state">' +
          '  <h2>Unable to sync</h2>' +
          '  <p>' + esc(syncError) + '</p>' +
          '</div>'
        : '<div class="empty-state">' +
          '  <h2>No synced projects yet</h2>' +
          '  <p>On your computer, run <code>cork sync --all</code> (or click Sync Now in cork) to push your boards here.</p>' +
          '</div>';
    } else if (hubQuestionsOnly) {
      const matches = filterQuestionsAcrossProjects(merged, searchQuery);
      if (matches.length === 0) {
        contentHtml =
          '<div class="empty-state">' +
          '  <h2>' + (q ? 'No matching questions' : 'No open questions') + '</h2>' +
          '  <p>' +
          (q
            ? 'Try another keyword across your synced questions.'
            : 'All caught up — no open questions across your synced projects.') +
          '</p>' +
          '</div>';
      } else {
        contentHtml =
          '<div class="section-label">' +
          (q ? 'Matching questions' : 'Questions') +
          ' (' + matches.length + ')</div>' +
          '<div class="task-list">' +
          matches
            .map((m) =>
              renderTaskCardHtml(
                m.proj.projectId,
                m.task,
                m.proj.projectName || m.proj.projectId,
                false
              )
            )
            .join('') +
          '</div>';
      }
    } else if (q) {
      const matches = [];
      for (const proj of merged) {
        const blockedCounts = getBlockedQuestionCounts(proj);
        const tasks = (proj.board && proj.board.tasks) || [];
        for (const t of tasks) {
          if (t.done) continue;
          const hay = (
            t.title +
            '\n' +
            (t.description || '') +
            '\n' +
            (t.answer || '') +
            '\n' +
            (t.relatedTaskId || '') +
            '\n' +
            (t.verifyHint || '') +
            '\n' +
            (t.reviewNotes || '') +
            '\n' +
            t.id
          ).toLowerCase();
          if (hay.includes(q)) {
            matches.push({ proj, task: t, blockedCount: blockedCounts.get(t.id) || 0 });
          }
        }
      }

      if (matches.length === 0) {
        contentHtml =
          '<div class="empty-state">' +
          '  <h2>No matching tasks</h2>' +
          '  <p>Try another keyword across your synced projects.</p>' +
          '</div>';
      } else {
        contentHtml =
          '<div class="section-label">Search results (' + matches.length + ')</div>' +
          '<div class="task-list">' +
          matches
            .map((m) =>
              renderTaskCardHtml(
                m.proj.projectId,
                m.task,
                m.proj.projectName || m.proj.projectId,
                m.blockedCount
              )
            )
            .join('') +
          '</div>';
      }
    } else {
      contentHtml =
        '<div class="section-label">Projects (' + merged.length + ')</div>' +
        '<div class="project-cards">' +
        merged
          .map((proj) => {
            const cats = (proj.board && proj.board.categories) || [];
            const tasks = (proj.board && proj.board.tasks) || [];
            const catChips = cats
              .map((c) => {
                const cnt = tasks.filter((t) => !t.done && t.categoryId === c.id).length;
                return '<span class="cat-chip">' + esc(c.name) + ' · ' + cnt + '</span>';
              })
              .join('');
            return (
              '<button type="button" class="project-card" data-action="open-project" data-project-id="' + esc(proj.projectId) + '">' +
              '  <div class="project-card-top">' +
              '    <div>' +
              '      <div class="project-card-name">' + esc(proj.projectName || proj.projectId) + '</div>' +
              '      <div class="project-card-time">Synced ' + esc(formatRelativeTime(proj.syncedAt)) + '</div>' +
              '    </div>' +
              '    <div class="project-card-badges">' +
              (proj.unansweredQuestionCount > 0
                ? '<span class="badge badge-question">? ' + proj.unansweredQuestionCount + '</span>'
                : '') +
              (proj.pendingCount > 0
                ? '<span class="badge badge-pending">' + proj.pendingCount + ' pending</span>'
                : '') +
              (proj.highCount > 0
                ? '<span class="badge badge-high">' + proj.highCount + ' high</span>'
                : '') +
              '      <span class="badge badge-open">' + proj.openCount + ' open</span>' +
              '    </div>' +
              '  </div>' +
              (catChips ? '<div class="project-card-cats">' + catChips + '</div>' : '') +
              '</button>'
            );
          })
          .join('') +
        '</div>';
    }

    const filterRowHtml =
      merged.length > 0
        ? '<div class="hub-filter-row">' +
          renderQuestionFilterButtonHtml(
            'toggle-hub-questions',
            hubQuestionsOnly,
            totalHubQuestions,
            unansweredHubQuestions
          ) +
          '</div>'
        : '';

    main.innerHTML =
      '<div class="hub-controls">' +
      '  <div class="search-box">' +
      '    <span class="search-box-icon" aria-hidden="true">' +
      '      <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="2"/><path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' +
      '    </span>' +
      '    <input id="hub-search-input" class="search-input" type="search" placeholder="' +
      (hubQuestionsOnly ? 'Search questions...' : 'Search tasks & questions...') +
      '" value="' + esc(searchQuery) + '" />' +
      (searchQuery
        ? '<button type="button" class="search-clear-btn" data-action="clear-search" aria-label="Clear search">×</button>'
        : '') +
      '  </div>' +
      filterRowHtml +
      bannerHtml +
      '</div>' +
      renderInstallBannerHtml() +
      contentHtml;
  }

  function renderProjectView(main, project) {
    const categories = (project.board && project.board.categories) || [];
    const tasks = (project.board && project.board.tasks) || [];
    const blockedCounts = getBlockedQuestionCounts(project);

    let currentCatId = activeCategoryByProject[project.projectId];
    if (!currentCatId || !categories.some((c) => c.id === currentCatId)) {
      currentCatId = categories[0] ? categories[0].id : null;
      if (currentCatId) activeCategoryByProject[project.projectId] = currentCatId;
    }

    const allProjectQuestions = filterQuestionsFromTasks(tasks, { includeDone: true });
    const totalQuestions = allProjectQuestions.length;
    const unansweredQuestions = allProjectQuestions.filter(
      (t) => !t.done && !(t.answer || '').trim()
    ).length;

    const stageCounts = Object.create(null);
    for (const s of STAGE_ORDER) stageCounts[s] = 0;
    for (const t of tasks) {
      if (t.done || t.type === 'question') continue;
      const st = getTaskStage(t) || 'inbox';
      stageCounts[st] = (stageCounts[st] || 0) + 1;
    }

    const tabsHtml = categories
      .map((cat) => {
        const count = tasks.filter((t) => !t.done && t.categoryId === cat.id).length;
        const isActive = !projectQuestionsOnly && projectStageFilter === 'all' && cat.id === currentCatId;
        return (
          '<button type="button" class="cat-tab' + (isActive ? ' active' : '') + '" data-action="select-cat" data-cat-id="' + esc(cat.id) + '">' +
          '  <span>' + esc(cat.name) + '</span>' +
          (cat.pendingSync ? '<span class="cat-tab-pending" title="Pending sync" aria-hidden="true"></span>' : '') +
          '  <span class="cat-tab-count">' + count + '</span>' +
          '</button>'
        );
      })
      .join('');

    const addColBtnHtml =
      '<button type="button" class="cat-tab-add" data-action="open-add-column" aria-label="Add column" title="Add column">' +
      '  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
      '    <path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>' +
      '  </svg>' +
      '  <span>Column</span>' +
      '</button>';

    const stageFilterHtml =
      '<div class="stage-filter-bar" role="group" aria-label="Stage filter">' +
      '<button type="button" class="filter-pill' + (projectStageFilter === 'all' && !projectQuestionsOnly ? ' active' : '') + '" data-action="select-stage-filter" data-stage="all">All</button>' +
      STAGE_ORDER.map((s) => {
        const cnt = stageCounts[s] || 0;
        const isActive = !projectQuestionsOnly && projectStageFilter === s;
        return (
          '<button type="button" class="filter-pill stage-filter-pill' +
          (isActive ? ' active' : '') +
          '" data-action="select-stage-filter" data-stage="' + esc(s) + '">' +
          '<span>' + esc(formatStageLabel(s)) + '</span>' +
          (cnt > 0 ? '<span class="filter-pill-badge">' + cnt + '</span>' : '') +
          '</button>'
        );
      }).join('') +
      '</div>';

    const filterBarHtml =
      '<div class="project-filter-bar">' +
      renderQuestionFilterButtonHtml(
        'toggle-project-questions',
        projectQuestionsOnly,
        totalQuestions,
        unansweredQuestions
      ) +
      (projectQuestionsOnly
        ? '<span class="filter-bar-meta">All columns</span>'
        : projectStageFilter !== 'all'
          ? '<span class="filter-bar-meta">' + esc(formatStageLabel(projectStageFilter)) + ' · All columns</span>'
          : '') +
      '</div>' +
      stageFilterHtml;

    const catNameById = Object.create(null);
    for (const c of categories) {
      catNameById[c.id] = c.name;
    }

    let listHtml = '';
    if (projectQuestionsOnly) {
      listHtml =
        allProjectQuestions.length === 0
          ? '<div class="empty-state"><h2>No questions</h2><p>Tap + below to add a question, or tap a column tab to view all tasks.</p></div>'
          : '<div class="task-list">' +
            allProjectQuestions
              .map((t) =>
                renderTaskCardHtml(
                  project.projectId,
                  t,
                  catNameById[t.categoryId] || '',
                  0
                )
              )
              .join('') +
            '</div>';
    } else if (projectStageFilter !== 'all') {
      const stageTasks = tasks.filter(
        (t) => !t.done && t.type !== 'question' && getTaskStage(t) === projectStageFilter
      );
      listHtml =
        stageTasks.length === 0
          ? '<div class="empty-state"><h2>No ' + esc(formatStageLabel(projectStageFilter).toLowerCase()) + ' tasks</h2><p>Switch stages or tap All to return to column tabs.</p></div>'
          : '<div class="task-list">' +
            stageTasks
              .map((t) =>
                renderTaskCardHtml(
                  project.projectId,
                  t,
                  catNameById[t.categoryId] || '',
                  blockedCounts.get(t.id) || 0
                )
              )
              .join('') +
            '</div>';
    } else {
      const catTasks = tasks.filter((t) => t.categoryId === currentCatId);
      listHtml =
        catTasks.length === 0
          ? '<div class="empty-state"><h2>All clear here</h2><p>Tap + below to add a task or question to this category.</p></div>'
          : '<div class="task-list">' +
            catTasks.map((t) => renderTaskCardHtml(project.projectId, t, '', blockedCounts.get(t.id) || 0)).join('') +
            '</div>';
    }

    const errBannerHtml = syncError
      ? '<div class="sync-banner offline" style="margin: 10px 12px 0;">' +
        '  <span>' + esc(syncError) + '</span>' +
        '  <button type="button" class="sync-banner-btn" data-action="open-settings">Settings</button>' +
        '</div>'
      : '';

    main.innerHTML =
      errBannerHtml +
      '<div class="cat-tabs-bar" role="tablist">' + tabsHtml + addColBtnHtml + '</div>' +
      filterBarHtml +
      listHtml;

    const activeTabEl = main.querySelector('.cat-tab.active');
    if (activeTabEl && typeof activeTabEl.scrollIntoView === 'function') {
      try {
        activeTabEl.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      } catch {
        // ignore smooth scroll options unsupported
      }
    }
  }

  function stopQrScanner() {
    if (!qrScanSession) return;
    qrScanSession.active = false;
    if (qrScanSession.rafId) {
      cancelAnimationFrame(qrScanSession.rafId);
    }
    if (qrScanSession.stream && typeof qrScanSession.stream.getTracks === 'function') {
      for (const track of qrScanSession.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore track cleanup errors
        }
      }
    }
    qrScanSession = null;
  }

  function closeSheet() {
    stopQrScanner();
    activeSheet = null;
    renderSheet();
  }

  async function applyPairingCandidate(pairInfo) {
    const candidate = {
      provider: pairInfo.provider,
      relayUrl: pairInfo.relayUrl || '',
      token: pairInfo.token,
      gistId: pairInfo.gistId || '',
      apiBaseUrl: pairInfo.apiBaseUrl || '',
      encryptionKey: pairInfo.encryptionKey || '',
    };
    try {
      const client = getClient(candidate);
      const freshState = await client.fetchState();
      config = store.saveConfig(candidate);
      cachedState = freshState;
      store.saveCachedState(freshState);
      isOnline = true;
      syncError = '';
      pairingError = '';
      closeSheet();
      renderAll();
      showToast('Paired successfully!', null, null, 2500);
      if (store.getOutbox().length > 0) {
        await flushOutboxAndSync(true);
      }
      return true;
    } catch (err) {
      pairingTab = pairInfo.provider === 'github-gist' ? 'github-gist' : 'relay';
      pairingDraft = {
        url: pairInfo.relayUrl || '',
        token: pairInfo.token || '',
        gistId: pairInfo.gistId || '',
        encryptionKey: pairInfo.encryptionKey || '',
      };
      const msg =
        err && err.status === 401
          ? 'Pairing token was rejected (401 Unauthorized). Please generate a fresh QR link.'
          : 'Could not verify pairing: ' + (err && err.message ? err.message : 'Network error');
      pairingError = msg;
      if (activeSheet && activeSheet.kind === 'qr-scan') {
        activeSheet.error = msg;
        renderSheet();
      } else {
        renderAll();
      }
      return false;
    }
  }

  function setQrStatusText(msg) {
    if (activeSheet && activeSheet.kind === 'qr-scan') {
      activeSheet.statusText = msg;
    }
    const el = document.getElementById('qr-scan-status');
    if (el) el.textContent = msg;
  }

  async function startQrCamera() {
    stopQrScanner();
    if (!activeSheet || activeSheet.kind !== 'qr-scan') return;

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      activeSheet.error = 'Camera access is not supported in this browser/context.';
      renderSheet();
      return;
    }

    const session = { stream: null, rafId: 0, active: true };
    qrScanSession = session;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      if (!session.active || qrScanSession !== session) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      session.stream = stream;

      const video = document.getElementById('qr-video');
      if (!video) {
        stopQrScanner();
        return;
      }
      video.srcObject = stream;
      video.setAttribute('playsinline', 'true');
      video.muted = true;
      await video.play();
      setQrStatusText('Point your camera at the QR code in cork on your PC.');

      let detector = null;
      if (typeof window !== 'undefined' && typeof window.BarcodeDetector === 'function') {
        try {
          detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch {
          detector = null;
        }
      }

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      let lastScanMs = 0;

      const tick = async (now) => {
        if (!session.active || qrScanSession !== session) return;
        if (video.readyState >= 2 && video.videoWidth > 0 && now - lastScanMs >= 130) {
          lastScanMs = now;
          let decoded = '';

          if (detector) {
            try {
              const codes = await detector.detect(video);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                decoded = codes[0].rawValue;
              }
            } catch {
              detector = null;
            }
          }

          if (!decoded && ctx && typeof jsQR === 'function') {
            const maxW = 640;
            const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
            const w = Math.max(1, Math.floor(video.videoWidth * scale));
            const h = Math.max(1, Math.floor(video.videoHeight * scale));
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            ctx.drawImage(video, 0, 0, w, h);
            const img = ctx.getImageData(0, 0, w, h);
            const code = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
            if (code && code.data) {
              decoded = code.data;
            }
          }

          if (decoded) {
            const pairInfo = parseScannedPairingUrl(decoded);
            if (pairInfo) {
              stopQrScanner();
              setQrStatusText('QR code detected — connecting...');
              await applyPairingCandidate(pairInfo);
              return;
            }
            setQrStatusText('QR code found, but it is not a cork pairing link.');
          }
        }

        if (session.active && qrScanSession === session) {
          session.rafId = requestAnimationFrame((ts) => {
            void tick(ts);
          });
        }
      };

      session.rafId = requestAnimationFrame((ts) => {
        void tick(ts);
      });
    } catch (err) {
      stopQrScanner();
      if (activeSheet && activeSheet.kind === 'qr-scan') {
        activeSheet.error =
          err && err.name === 'NotAllowedError'
            ? 'Camera permission was denied. Allow camera access and tap Retry.'
            : 'Could not start camera: ' + (err && err.message ? err.message : 'Camera error');
        renderSheet();
      }
    }
  }

  function openQrScanner() {
    stopQrScanner();
    activeSheet = {
      kind: 'qr-scan',
      error: '',
      statusText: 'Starting camera...',
    };
    renderSheet();
    void startQrCamera();
  }

  function renderMain() {
    const main = document.getElementById('app-main');
    const fab = document.getElementById('fab-add');
    if (!main) return;

    if (!config) {
      if (fab) fab.classList.add('hidden');
      renderPairingGate(main);
      return;
    }

    const merged = getMergedProjects();
    if (fab) {
      fab.classList.toggle('hidden', merged.length === 0);
    }

    const project = getActiveProject(merged);
    if (activeProjectId && !project) {
      activeProjectId = null;
    }

    if (project) {
      renderProjectView(main, project);
    } else {
      renderHub(main, merged);
    }
  }

  function renderSheet() {
    const backdrop = document.getElementById('sheet-backdrop');
    const panel = document.getElementById('sheet-panel');
    if (!backdrop || !panel) return;

    if (!activeSheet) {
      backdrop.classList.add('hidden');
      backdrop.setAttribute('aria-hidden', 'true');
      panel.innerHTML = '';
      return;
    }

    backdrop.classList.remove('hidden');
    backdrop.setAttribute('aria-hidden', 'false');

    const merged = getMergedProjects();

    if (activeSheet.kind === 'quick-add') {
      const selectedProj =
        merged.find((p) => p.projectId === activeSheet.projectId) || merged[0] || null;
      const cats = (selectedProj && selectedProj.board && selectedProj.board.categories) || [];
      if (selectedProj && !cats.some((c) => c.id === activeSheet.categoryId)) {
        activeSheet.categoryId = cats[0] ? cats[0].id : '';
      }
      const isQ = activeSheet.type === 'question';
      const projTasks = (selectedProj && selectedProj.board && selectedProj.board.tasks) || [];
      const linkableTasks = projTasks.filter((t) => !t.done && t.type !== 'question');

      panel.innerHTML =
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-header">' +
        '  <div class="sheet-title">' + (isQ ? 'New Question' : 'Quick Add Task') + '</div>' +
        '  <button type="button" class="icon-btn" data-action="close-sheet" aria-label="Close">×</button>' +
        '</div>' +
        '<form id="quick-add-form" class="field-group">' +
        '  <div class="field-group">' +
        '    <label class="field-label" for="qa-project">Project</label>' +
        '    <select id="qa-project" class="select">' +
        merged
          .map(
            (p) =>
              '<option value="' + esc(p.projectId) + '"' +
              (selectedProj && p.projectId === selectedProj.projectId ? ' selected' : '') +
              '>' + esc(p.projectName || p.projectId) + '</option>'
          )
          .join('') +
        '    </select>' +
        '  </div>' +
        '  <div class="field-group">' +
        '    <label class="field-label">Card Type</label>' +
        '    <div class="pill-row">' +
        '      <button type="button" class="choice-pill' + (!isQ ? ' active' : '') + '" data-action="sheet-type" data-card-type="task">Task</button>' +
        '      <button type="button" class="choice-pill' + (isQ ? ' active' : '') + '" data-action="sheet-type" data-card-type="question">Question</button>' +
        '    </div>' +
        '  </div>' +
        '  <div class="field-group">' +
        '    <label class="field-label">Category</label>' +
        '    <div class="pill-row">' +
        cats
          .map(
            (c) =>
              '<button type="button" class="choice-pill' +
              (c.id === activeSheet.categoryId ? ' active' : '') +
              '" data-action="sheet-cat" data-cat-id="' + esc(c.id) + '">' + esc(c.name) + '</button>'
          )
          .join('') +
        '    </div>' +
        '  </div>' +
        '  <div class="field-group">' +
        '    <label class="field-label" for="qa-title">' + (isQ ? 'Question' : 'Title') + '</label>' +
        '    <input id="qa-title" class="input" type="text" placeholder="' +
        (isQ ? 'What needs clarifying? (!high / !low / !hold)' : 'What needs doing? (!high / !low / !hold)') +
        '" value="' + esc(activeSheet.title || '') + '" required />' +
        '  </div>' +
        (isQ && linkableTasks.length > 0
          ? '  <div class="field-group">' +
            '    <label class="field-label" for="qa-related">Blocks task (optional)</label>' +
            '    <select id="qa-related" class="select">' +
            '      <option value="">(None — standalone question)</option>' +
            linkableTasks
              .map(
                (t) =>
                  '<option value="' + esc(t.id) + '"' +
                  (activeSheet.relatedTaskId === t.id ? ' selected' : '') +
                  '>' + esc(t.id + ' — ' + t.title) + '</option>'
              )
              .join('') +
            '    </select>' +
            '  </div>'
          : '') +
        '  <div class="field-group">' +
        '    <label class="field-label">Priority</label>' +
        '    <div class="pill-row">' +
        ['hold', 'low', 'normal', 'high']
          .map(
            (p) =>
              '<button type="button" class="choice-pill' +
              (activeSheet.priority === p ? ' active-' + p : '') +
              '" data-action="sheet-prio" data-prio="' + p + '">' + esc(formatPriorityLabel(p)) + '</button>'
          )
          .join('') +
        '    </div>' +
        '  </div>' +
        (!isQ
          ? '  <div class="field-group">' +
            '    <label class="toggle-check-row" for="qa-needs-review">' +
            '      <input id="qa-needs-review" type="checkbox"' + (activeSheet.needsReview ? ' checked' : '') + ' />' +
            '      <span>Require human review before archiving</span>' +
            '    </label>' +
            '  </div>'
          : '') +
        '  <div class="field-group">' +
        '    <label class="field-label" for="qa-desc">Details (optional)</label>' +
        '    <textarea id="qa-desc" class="textarea" placeholder="Extra context for you or your agent...">' + esc(activeSheet.description || '') + '</textarea>' +
        '  </div>' +
        '  <div class="sheet-actions">' +
        '    <button type="button" class="btn" data-action="close-sheet">Cancel</button>' +
        '    <button type="submit" class="btn btn-primary">' + (isQ ? 'Add Question' : 'Add Task') + '</button>' +
        '  </div>' +
        '</form>';

      setTimeout(() => {
        const titleEl = document.getElementById('qa-title');
        if (titleEl && !activeSheet.skipFocus) titleEl.focus();
      }, 40);
      return;
    }

    if (activeSheet.kind === 'edit') {
      const proj = merged.find((p) => p.projectId === activeSheet.projectId);
      const cats = (proj && proj.board && proj.board.categories) || [];
      const projTasks = (proj && proj.board && proj.board.tasks) || [];
      const linkableTasks = projTasks.filter(
        (t) => t.id !== activeSheet.taskId && t.type !== 'question'
      );
      const isQ = activeSheet.type === 'question';
      const isUnanswered = isQ && !(activeSheet.answer || '').trim();
      const sheetHeading = isQ
        ? (isUnanswered ? 'Answer Question · ' : 'Question · ') + esc(activeSheet.taskId)
        : 'Edit Task · ' + esc(activeSheet.taskId);

      const blockedCount = !isQ
        ? projTasks.filter(
            (t) =>
              !t.done &&
              t.type === 'question' &&
              !(t.answer || '').trim() &&
              t.relatedTaskId === activeSheet.taskId
          ).length
        : 0;
      const curStage = activeSheet.stage || 'inbox';
      let workflowBarHtml = '';
      if (!isQ) {
        if (curStage === 'triaged' && blockedCount === 0) {
          workflowBarHtml =
            '<div class="sheet-workflow-bar">' +
            '  <button type="button" class="btn btn-primary btn-full" data-action="sheet-approve-ready">Approve → Ready</button>' +
            '</div>';
        } else if (curStage === 'review') {
          workflowBarHtml =
            '<div class="sheet-workflow-bar">' +
            '  <button type="button" class="btn btn-success" style="flex:1;" data-action="sheet-signoff-archive">Sign Off &amp; Archive</button>' +
            '  <button type="button" class="btn" data-action="sheet-send-back-ready">Send Back → Ready</button>' +
            '</div>';
        }
      }

      const hasTriageData = Boolean(
        (activeSheet.filesText || '').trim() ||
          (activeSheet.acceptanceText || '').trim() ||
          (activeSheet.blastState || '').trim() ||
          (activeSheet.blastUi || '').trim() ||
          (activeSheet.blastLifecycle || '').trim() ||
          (activeSheet.verifyHint || '').trim() ||
          (activeSheet.reviewNotes || '').trim() ||
          (activeSheet.attachments && activeSheet.attachments.length > 0)
      );

      const attachmentsHtml =
        activeSheet.attachments && activeSheet.attachments.length > 0
          ? '<div class="field-group">' +
            '  <div class="field-label">Attachments (desktop files)</div>' +
            '  <div class="attachment-chips">' +
            activeSheet.attachments
              .map(
                (a) =>
                  '<div class="attachment-chip">' +
                  '  <span class="attachment-chip-name">' + esc(a.name) + '</span>' +
                  '  <span class="attachment-chip-path">' + esc(a.path) + '</span>' +
                  (a.summary ? '<span class="attachment-chip-summary">' + esc(a.summary) + '</span>' : '') +
                  '</div>'
              )
              .join('') +
            '  </div>' +
            '</div>'
          : '';

      const triageSectionHtml = !isQ
        ? '<details class="triage-details"' + (hasTriageData ? ' open' : '') + '>' +
          '  <summary class="triage-details-summary">Triage, Verification &amp; Attachments</summary>' +
          '  <div class="triage-details-body">' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-verify">Verify Hint</label>' +
          '      <input id="ed-verify" class="input" type="text" placeholder="e.g. --preset=finale_wheel or URL/steps" value="' + esc(activeSheet.verifyHint || '') + '" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-notes">Review Notes</label>' +
          '      <textarea id="ed-notes" class="textarea" placeholder="What changed and what checks passed...">' + esc(activeSheet.reviewNotes || '') + '</textarea>' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-files">Pinned Files (one per line)</label>' +
          '      <textarea id="ed-files" class="textarea" placeholder="src/storage.ts">' + esc(activeSheet.filesText || '') + '</textarea>' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-acceptance">Acceptance Criteria (one per line)</label>' +
          '      <textarea id="ed-acceptance" class="textarea" placeholder="npm test passes">' + esc(activeSheet.acceptanceText || '') + '</textarea>' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-blast-state">Blast Radius · State</label>' +
          '      <input id="ed-blast-state" class="input" type="text" placeholder="State / store impact" value="' + esc(activeSheet.blastState || '') + '" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-blast-ui">Blast Radius · UI</label>' +
          '      <input id="ed-blast-ui" class="input" type="text" placeholder="UI / rendering impact" value="' + esc(activeSheet.blastUi || '') + '" />' +
          '    </div>' +
          '    <div class="field-group">' +
          '      <label class="field-label" for="ed-blast-lifecycle">Blast Radius · Lifecycle</label>' +
          '      <input id="ed-blast-lifecycle" class="input" type="text" placeholder="Init / cleanup / sync impact" value="' + esc(activeSheet.blastLifecycle || '') + '" />' +
          '    </div>' +
          attachmentsHtml +
          '  </div>' +
          '</details>'
        : '';

      panel.innerHTML =
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-header">' +
        '  <div class="sheet-title">' + sheetHeading + '</div>' +
        '  <button type="button" class="icon-btn" data-action="close-sheet" aria-label="Close">×</button>' +
        '</div>' +
        workflowBarHtml +
        '<form id="edit-task-form" class="field-group">' +
        (isQ
          ? '  <div class="field-group">' +
            '    <label class="field-label" for="ed-answer">Your Answer</label>' +
            '    <textarea id="ed-answer" class="textarea" placeholder="Write your clarification or decision for the agent...">' + esc(activeSheet.answer || '') + '</textarea>' +
            '    <div class="field-hint">Saving keeps the question open so your agent can read your answer and continue.</div>' +
            '  </div>'
          : '') +
        '  <div class="field-group">' +
        '    <label class="field-label" for="ed-title">' + (isQ ? 'Question' : 'Title') + '</label>' +
        '    <input id="ed-title" class="input" type="text" value="' + esc(activeSheet.title) + '" required />' +
        '  </div>' +
        '  <div class="field-group">' +
        '    <label class="field-label">Card Type</label>' +
        '    <div class="pill-row">' +
        '      <button type="button" class="choice-pill' + (!isQ ? ' active' : '') + '" data-action="sheet-type" data-card-type="task">Task</button>' +
        '      <button type="button" class="choice-pill' + (isQ ? ' active' : '') + '" data-action="sheet-type" data-card-type="question">Question</button>' +
        '    </div>' +
        '  </div>' +
        (!isQ
          ? '  <div class="field-group">' +
            '    <label class="field-label">Stage</label>' +
            '    <div class="pill-row">' +
            STAGE_ORDER.map(
              (s) =>
                '<button type="button" class="choice-pill' +
                (curStage === s ? ' active-stage-' + s : '') +
                '" data-action="sheet-stage" data-stage="' + esc(s) + '">' + esc(formatStageLabel(s)) + '</button>'
            ).join('') +
            '    </div>' +
            '  </div>'
          : '') +
        (isQ && (linkableTasks.length > 0 || activeSheet.relatedTaskId)
          ? '  <div class="field-group">' +
            '    <label class="field-label" for="ed-related">Blocks task</label>' +
            '    <select id="ed-related" class="select">' +
            '      <option value="">(None — standalone question)</option>' +
            linkableTasks
              .map(
                (t) =>
                  '<option value="' + esc(t.id) + '"' +
                  (activeSheet.relatedTaskId === t.id ? ' selected' : '') +
                  '>' + esc(t.id + ' — ' + t.title) + '</option>'
              )
              .join('') +
            (activeSheet.relatedTaskId &&
            !linkableTasks.some((t) => t.id === activeSheet.relatedTaskId)
              ? '<option value="' + esc(activeSheet.relatedTaskId) + '" selected>' + esc(activeSheet.relatedTaskId) + '</option>'
              : '') +
            '    </select>' +
            '  </div>'
          : '') +
        '  <div class="field-group">' +
        '    <label class="field-label">Category</label>' +
        '    <div class="pill-row">' +
        cats
          .map(
            (c) =>
              '<button type="button" class="choice-pill' +
              (c.id === activeSheet.categoryId ? ' active' : '') +
              '" data-action="sheet-cat" data-cat-id="' + esc(c.id) + '">' + esc(c.name) + '</button>'
          )
          .join('') +
        '    </div>' +
        '  </div>' +
        '  <div class="field-group">' +
        '    <label class="field-label">Priority</label>' +
        '    <div class="pill-row">' +
        ['hold', 'low', 'normal', 'high']
          .map(
            (p) =>
              '<button type="button" class="choice-pill' +
              (activeSheet.priority === p ? ' active-' + p : '') +
              '" data-action="sheet-prio" data-prio="' + p + '">' + esc(formatPriorityLabel(p)) + '</button>'
          )
          .join('') +
        '    </div>' +
        '  </div>' +
        (!isQ
          ? '  <div class="field-group">' +
            '    <label class="toggle-check-row" for="ed-needs-review">' +
            '      <input id="ed-needs-review" type="checkbox"' + (activeSheet.needsReview ? ' checked' : '') + ' />' +
            '      <span>Require human review before archiving</span>' +
            '    </label>' +
            '  </div>'
          : '') +
        '  <div class="field-group">' +
        '    <label class="field-label" for="ed-desc">' + (isQ ? 'Agent Context' : 'Description') + '</label>' +
        '    <textarea id="ed-desc" class="textarea">' + esc(activeSheet.description) + '</textarea>' +
        '  </div>' +
        triageSectionHtml +
        '  <div class="sheet-actions">' +
        '    <button type="button" class="btn btn-danger" data-action="edit-delete">' +
        (activeSheet.confirmDelete ? 'Confirm Delete?' : 'Delete') +
        '    </button>' +
        '    <button type="button" class="btn btn-success" data-action="edit-complete">Done</button>' +
        '    <button type="submit" class="btn btn-primary">' + (isQ ? 'Save Answer' : 'Save') + '</button>' +
        '  </div>' +
        '</form>';

      if (activeSheet.autoFocusAnswer) {
        activeSheet.autoFocusAnswer = false;
        setTimeout(() => {
          const ansEl = document.getElementById('ed-answer');
          if (ansEl) ansEl.focus();
        }, 40);
      }
      return;
    }

    if (activeSheet.kind === 'settings') {
      const isGh = config && config.provider === 'github-gist';
      const syncDisplay = isGh
        ? 'Provider: GitHub Gist (' +
          config.gistId +
          ')\nEncryption: ' +
          (config.encryptionKey ? 'End-to-end encrypted (AES-256-GCM)' : 'Not encrypted (legacy)')
        : 'Relay: ' + ((config && config.relayUrl) || window.location.origin);
      panel.innerHTML =
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-header">' +
        '  <div class="sheet-title">Settings</div>' +
        '  <button type="button" class="icon-btn" data-action="close-sheet" aria-label="Close">×</button>' +
        '</div>' +
        '<div class="field-group">' +
        '  <div class="field-label">Connection</div>' +
        '  <div class="pairing-hint">' + esc(syncDisplay) + '\nOutbox queued: ' + outbox.length + '</div>' +
        '</div>' +
        '<div class="field-group">' +
        '  <div class="field-label">Theme</div>' +
        '  <div class="pill-row">' +
        ['system', 'light', 'dark']
          .map(
            (mode) =>
              '<button type="button" class="choice-pill' +
              (themePref === mode ? ' active' : '') +
              '" data-action="set-theme" data-theme-mode="' + mode + '">' + mode + '</button>'
          )
          .join('') +
        '  </div>' +
        '</div>' +
        '<div class="sheet-actions">' +
        '  <button type="button" class="btn btn-primary" data-action="sync-now">Sync Now</button>' +
        '  <button type="button" class="btn" data-action="copy-pair-url">Copy Pair Link</button>' +
        '</div>' +
        '<div class="sheet-actions">' +
        '  <button type="button" class="btn btn-full" data-action="open-qr-scan">Scan New QR Code</button>' +
        '</div>' +
        '<div class="sheet-actions">' +
        '  <button type="button" class="btn btn-danger btn-full" data-action="disconnect-relay">' +
        (activeSheet.confirmDisconnect ? 'Tap again to disconnect' : 'Disconnect') +
        '  </button>' +
        '</div>';
      return;
    }

    if (activeSheet.kind === 'add-column') {
      panel.innerHTML =
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-header">' +
        '  <div class="sheet-title">Add Column</div>' +
        '  <button type="button" class="icon-btn" data-action="close-sheet" aria-label="Close">×</button>' +
        '</div>' +
        '<form id="add-column-form" class="field-group">' +
        '  <div class="field-group">' +
        '    <label class="field-label" for="add-col-name">Column Name</label>' +
        '    <input id="add-col-name" class="input" type="text" maxlength="60" placeholder="e.g. In Progress, Review, Ideas..." value="' +
        esc(activeSheet.name || '') +
        '" autocomplete="off" required />' +
        '  </div>' +
        '  <div id="add-col-error" class="error-text' +
        (activeSheet.error ? '' : ' hidden') +
        '">' +
        esc(activeSheet.error || '') +
        '</div>' +
        '  <div class="sheet-actions">' +
        '    <button type="button" class="btn" data-action="close-sheet">Cancel</button>' +
        '    <button type="submit" class="btn btn-primary">Add Column</button>' +
        '  </div>' +
        '</form>';

      if (!activeSheet.skipFocus) {
        setTimeout(() => {
          const nameEl = document.getElementById('add-col-name');
          if (nameEl) nameEl.focus();
        }, 40);
      }
      return;
    }

    if (activeSheet.kind === 'qr-scan') {
      panel.innerHTML =
        '<div class="sheet-handle"></div>' +
        '<div class="sheet-header">' +
        '  <div class="sheet-title">Scan Pairing QR Code</div>' +
        '  <button type="button" class="icon-btn" data-action="close-sheet" aria-label="Close">×</button>' +
        '</div>' +
        (activeSheet.error
          ? '<div class="error-text">' + esc(activeSheet.error) + '</div>' +
            '<div class="sheet-actions">' +
            '  <button type="button" class="btn" data-action="close-sheet">Cancel</button>' +
            '  <button type="button" class="btn btn-primary" data-action="open-qr-scan">Retry Camera</button>' +
            '</div>'
          : '<div class="qr-scanner-box">' +
            '  <video id="qr-video" class="qr-scanner-video" autoplay playsinline muted></video>' +
            '  <div class="qr-scanner-reticle" aria-hidden="true"></div>' +
            '</div>' +
            '<div id="qr-scan-status" class="qr-scanner-status">' + esc(activeSheet.statusText || 'Starting camera...') + '</div>' +
            '<div class="sheet-actions">' +
            '  <button type="button" class="btn btn-full" data-action="close-sheet">Cancel</button>' +
            '</div>');
    }
  }

  function renderAll() {
    renderHeader();
    renderMain();
    renderSheet();
  }

  /* Event Delegation */
  document.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) {
      if (e.target && e.target.id === 'sheet-backdrop') {
        closeSheet();
      }
      return;
    }

    const action = target.getAttribute('data-action');
    if (action === 'toggle-theme') {
      const next = resolveTheme(themePref) === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      renderAll();
    } else if (action === 'open-qr-scan') {
      openQrScanner();
    } else if (action === 'pair-tab') {
      pairingTab = target.getAttribute('data-tab') === 'relay' ? 'relay' : 'github-gist';
      pairingError = '';
      renderMain();
    } else if (action === 'install-pwa') {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        void deferredInstallPrompt.userChoice.finally(() => {
          deferredInstallPrompt = null;
          renderMain();
        });
      }
    } else if (action === 'dismiss-install') {
      installBannerDismissed = true;
      renderMain();
    } else if (action === 'back-hub') {
      activeProjectId = null;
      projectQuestionsOnly = false;
      projectStageFilter = 'all';
      renderAll();
    } else if (action === 'refresh') {
      void flushOutboxAndSync(false);
    } else if (action === 'open-settings') {
      activeSheet = { kind: 'settings', confirmDisconnect: false };
      renderSheet();
    } else if (action === 'clear-search') {
      searchQuery = '';
      renderMain();
    } else if (action === 'toggle-hub-questions') {
      hubQuestionsOnly = !hubQuestionsOnly;
      renderMain();
    } else if (action === 'toggle-project-questions') {
      projectQuestionsOnly = !projectQuestionsOnly;
      renderMain();
    } else if (action === 'select-stage-filter') {
      projectStageFilter = target.getAttribute('data-stage') || 'all';
      projectQuestionsOnly = false;
      renderMain();
    } else if (action === 'open-add-column') {
      if (activeProjectId) {
        activeSheet = {
          kind: 'add-column',
          projectId: activeProjectId,
          name: '',
          error: '',
        };
        renderSheet();
      }
    } else if (action === 'open-project') {
      activeProjectId = target.getAttribute('data-project-id');
      lastQuickAddProjectId = activeProjectId;
      projectQuestionsOnly = false;
      projectStageFilter = 'all';
      renderAll();
    } else if (action === 'select-cat') {
      if (activeProjectId) {
        activeCategoryByProject[activeProjectId] = target.getAttribute('data-cat-id');
        projectQuestionsOnly = false;
        projectStageFilter = 'all';
        renderMain();
      }
    } else if (action === 'approve-ready' || action === 'send-back-ready') {
      e.stopPropagation();
      const pid = target.getAttribute('data-project-id');
      const tid = target.getAttribute('data-task-id');
      if (pid && tid) {
        queueStageUpdate(
          pid,
          tid,
          'ready',
          action === 'approve-ready' ? 'Approved → Ready' : 'Sent back → Ready'
        );
      }
    } else if (action === 'signoff-archive') {
      e.stopPropagation();
      const pid = target.getAttribute('data-project-id');
      const tid = target.getAttribute('data-task-id');
      const proj = getMergedProjects().find((p) => p.projectId === pid);
      const task = proj && proj.board && proj.board.tasks.find((t) => t.id === tid);
      if (proj && task) {
        completeTaskWithUndo(pid, task);
      }
    } else if (action === 'complete-task') {
      e.stopPropagation();
      const pid = target.getAttribute('data-project-id');
      const tid = target.getAttribute('data-task-id');
      const proj = getMergedProjects().find((p) => p.projectId === pid);
      const task = proj && proj.board && proj.board.tasks.find((t) => t.id === tid);
      if (proj && task) {
        completeTaskWithUndo(pid, task);
      }
    } else if (action === 'open-edit') {
      e.stopPropagation();
      const pid = target.getAttribute('data-project-id');
      const tid = target.getAttribute('data-task-id');
      const proj = getMergedProjects().find((p) => p.projectId === pid);
      const task = proj && proj.board && proj.board.tasks.find((t) => t.id === tid);
      if (proj && task) {
        openEditSheetForTask(pid, task);
      }
    } else if (action === 'close-sheet') {
      closeSheet();
    } else if (action === 'sheet-type' && activeSheet) {
      activeSheet.type = target.getAttribute('data-card-type') === 'question' ? 'question' : 'task';
      activeSheet.typeUserChosen = true;
      activeSheet.skipFocus = true;
      if (activeSheet.kind === 'quick-add' && activeSheet.type === 'question') {
        const proj = getMergedProjects().find((p) => p.projectId === activeSheet.projectId);
        const qCat =
          proj && proj.board && Array.isArray(proj.board.categories)
            ? proj.board.categories.find(isQuestionsCategoryObj)
            : null;
        if (qCat) activeSheet.categoryId = qCat.id;
      }
      renderSheet();
    } else if (action === 'sheet-cat' && activeSheet) {
      activeSheet.categoryId = target.getAttribute('data-cat-id');
      activeSheet.skipFocus = true;
      if (activeSheet.kind === 'quick-add' && !activeSheet.typeUserChosen) {
        const proj = getMergedProjects().find((p) => p.projectId === activeSheet.projectId);
        const cat =
          proj && proj.board && Array.isArray(proj.board.categories)
            ? proj.board.categories.find((c) => c.id === activeSheet.categoryId)
            : null;
        if (cat) {
          activeSheet.type = isQuestionsCategoryObj(cat) ? 'question' : 'task';
        }
      }
      renderSheet();
    } else if (action === 'sheet-prio' && activeSheet) {
      activeSheet.priority = target.getAttribute('data-prio');
      activeSheet.skipFocus = true;
      renderSheet();
    } else if (action === 'sheet-stage' && activeSheet) {
      activeSheet.stage = target.getAttribute('data-stage') || 'inbox';
      activeSheet.skipFocus = true;
      renderSheet();
    } else if (
      (action === 'sheet-approve-ready' || action === 'sheet-send-back-ready') &&
      activeSheet &&
      activeSheet.kind === 'edit'
    ) {
      const pid = activeSheet.projectId;
      const tid = activeSheet.taskId;
      activeSheet = null;
      renderSheet();
      queueStageUpdate(
        pid,
        tid,
        'ready',
        action === 'sheet-approve-ready' ? 'Approved → Ready' : 'Sent back → Ready'
      );
    } else if (
      (action === 'edit-complete' || action === 'sheet-signoff-archive') &&
      activeSheet &&
      activeSheet.kind === 'edit'
    ) {
      const pid = activeSheet.projectId;
      const tid = activeSheet.taskId;
      const proj = getMergedProjects().find((p) => p.projectId === pid);
      const task = proj && proj.board && proj.board.tasks.find((t) => t.id === tid);
      activeSheet = null;
      renderSheet();
      if (task) completeTaskWithUndo(pid, task);
    } else if (action === 'edit-delete' && activeSheet && activeSheet.kind === 'edit') {
      if (!activeSheet.confirmDelete) {
        activeSheet.confirmDelete = true;
        renderSheet();
        return;
      }
      const op = {
        opId: generateOpId(),
        projectId: activeSheet.projectId,
        type: 'DELETE_TASK',
        createdAt: new Date().toISOString(),
        payload: { taskId: activeSheet.taskId },
      };
      activeSheet = null;
      void enqueueOp(op);
      showToast('Task deleted', null, null, 2500);
    } else if (action === 'set-theme') {
      applyTheme(target.getAttribute('data-theme-mode'));
      renderAll();
    } else if (action === 'sync-now') {
      activeSheet = null;
      void flushOutboxAndSync(false);
    } else if (action === 'copy-pair-url') {
      if (config) {
        let url;
        if (config.provider === 'github-gist') {
          const base = window.location.origin + window.location.pathname.replace(/\/+$/, '');
          const parts = [
            'pair-gh=' + encodeURIComponent(config.token),
            'gist=' + encodeURIComponent(config.gistId),
          ];
          if (config.encryptionKey) {
            parts.push('ek=' + encodeURIComponent(config.encryptionKey));
          }
          if (config.apiBaseUrl) {
            parts.push('api=' + encodeURIComponent(config.apiBaseUrl));
          }
          url = base + '/#' + parts.join('&');
        } else {
          const base = config.relayUrl || window.location.origin;
          url = base + '/#pair=' + encodeURIComponent(config.token);
        }
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(url).then(
            () => showToast('Pairing link copied', null, null, 2500),
            () => showToast('Copy failed', null, null, 2500)
          );
        }
      }
    } else if (action === 'disconnect-relay' && activeSheet && activeSheet.kind === 'settings') {
      if (!activeSheet.confirmDisconnect) {
        activeSheet.confirmDisconnect = true;
        renderSheet();
        return;
      }
      store.clearConfig();
      store.saveOutbox([]);
      store.saveCachedState({ projects: [], pendingOps: [], serverTime: '' });
      config = null;
      outbox = [];
      cachedState = { projects: [], pendingOps: [], serverTime: '' };
      syncError = '';
      activeProjectId = null;
      hubQuestionsOnly = false;
      projectQuestionsOnly = false;
      projectStageFilter = 'all';
      activeSheet = null;
      renderAll();
    }
  });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el) return;
    if (el.id === 'hub-search-input') {
      searchQuery = el.value;
      const cursor = el.selectionStart;
      renderMain();
      const restored = document.getElementById('hub-search-input');
      if (restored) {
        restored.focus();
        if (typeof cursor === 'number') restored.setSelectionRange(cursor, cursor);
      }
    } else if (el.id === 'pair-url') {
      pairingDraft.url = el.value;
    } else if (el.id === 'pair-token' || el.id === 'pair-gh-token') {
      pairingDraft.token = el.value;
    } else if (el.id === 'pair-gh-gist') {
      pairingDraft.gistId = el.value;
    } else if (el.id === 'pair-gh-key') {
      pairingDraft.encryptionKey = el.value;
    } else if (activeSheet && activeSheet.kind === 'quick-add') {
      if (el.id === 'qa-title') activeSheet.title = el.value;
      if (el.id === 'qa-desc') activeSheet.description = el.value;
    } else if (activeSheet && activeSheet.kind === 'edit') {
      if (el.id === 'ed-title') activeSheet.title = el.value;
      if (el.id === 'ed-desc') activeSheet.description = el.value;
      if (el.id === 'ed-answer') activeSheet.answer = el.value;
      if (el.id === 'ed-verify') activeSheet.verifyHint = el.value;
      if (el.id === 'ed-notes') activeSheet.reviewNotes = el.value;
      if (el.id === 'ed-files') activeSheet.filesText = el.value;
      if (el.id === 'ed-acceptance') activeSheet.acceptanceText = el.value;
      if (el.id === 'ed-blast-state') activeSheet.blastState = el.value;
      if (el.id === 'ed-blast-ui') activeSheet.blastUi = el.value;
      if (el.id === 'ed-blast-lifecycle') activeSheet.blastLifecycle = el.value;
    } else if (activeSheet && activeSheet.kind === 'add-column') {
      if (el.id === 'add-col-name') {
        activeSheet.name = el.value;
        if (activeSheet.error) {
          activeSheet.error = '';
          const errEl = document.getElementById('add-col-error');
          if (errEl) {
            errEl.textContent = '';
            errEl.classList.add('hidden');
          }
        }
      }
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!el) return;
    if (el.id === 'qa-project' && activeSheet && activeSheet.kind === 'quick-add') {
      activeSheet.projectId = el.value;
      activeSheet.categoryId = activeCategoryByProject[el.value] || '';
      activeSheet.relatedTaskId = '';
      activeSheet.skipFocus = true;
      renderSheet();
    } else if (el.id === 'qa-related' && activeSheet && activeSheet.kind === 'quick-add') {
      activeSheet.relatedTaskId = el.value;
    } else if (el.id === 'ed-related' && activeSheet && activeSheet.kind === 'edit') {
      activeSheet.relatedTaskId = el.value;
    } else if (el.id === 'qa-needs-review' && activeSheet && activeSheet.kind === 'quick-add') {
      activeSheet.needsReview = Boolean(el.checked);
    } else if (el.id === 'ed-needs-review' && activeSheet && activeSheet.kind === 'edit') {
      activeSheet.needsReview = Boolean(el.checked);
    }
  });

  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (!form) return;

    if (form.id === 'pairing-form') {
      e.preventDefault();
      let candidateCfg;
      if (pairingTab === 'github-gist') {
        const tokInput = document.getElementById('pair-gh-token');
        const gistInput = document.getElementById('pair-gh-gist');
        const keyInput = document.getElementById('pair-gh-key');
        const token = tokInput ? tokInput.value.trim() : '';
        const gistId = gistInput ? gistInput.value.trim() : '';
        const encryptionKey = keyInput ? keyInput.value.trim() : '';
        if (!token || !gistId) {
          pairingError = 'Both GitHub token and Gist ID are required.';
          renderMain();
          return;
        }
        candidateCfg = {
          provider: 'github-gist',
          relayUrl: '',
          token,
          gistId,
          apiBaseUrl: '',
          encryptionKey,
        };
      } else {
        const urlInput = document.getElementById('pair-url');
        const tokInput = document.getElementById('pair-token');
        const relayUrl = normalizeRelayUrlInput(urlInput ? urlInput.value : '');
        const token = tokInput ? tokInput.value.trim() : '';
        if (!token) {
          pairingError = 'Token is required.';
          renderMain();
          return;
        }
        candidateCfg = {
          provider: 'relay',
          relayUrl,
          token,
          gistId: '',
          apiBaseUrl: '',
          encryptionKey: '',
        };
      }

      pairingError = '';
      const client = getClient(candidateCfg);
      try {
        const freshState = await client.fetchState();
        config = store.saveConfig(candidateCfg);
        cachedState = freshState;
        store.saveCachedState(freshState);
        isOnline = true;
        syncError = '';
        renderAll();
        showToast(
          candidateCfg.provider === 'github-gist' ? 'Connected to GitHub Gist' : 'Connected to relay',
          null,
          null,
          2500
        );
      } catch (err) {
        pairingError =
          err && err.status === 401
            ? 'Invalid token (401 Unauthorized).'
            : 'Could not connect: ' + (err && err.message ? err.message : 'Network error');
        renderMain();
      }
    } else if (form.id === 'quick-add-form' && activeSheet && activeSheet.kind === 'quick-add') {
      e.preventDefault();
      const rawTitle = activeSheet.title || '';
      const parsed = parseQuickPriority(rawTitle, activeSheet.priority);
      if (!parsed.title) return;

      const merged = getMergedProjects();
      const proj = merged.find((p) => p.projectId === activeSheet.projectId) || merged[0];
      if (!proj) return;

      const catObj =
        ((proj.board && proj.board.categories) || []).find((c) => c.id === activeSheet.categoryId) ||
        (proj.board && proj.board.categories && proj.board.categories[0]);

      const cardType = activeSheet.type === 'question' ? 'question' : 'task';
      const op = {
        opId: generateOpId(),
        projectId: proj.projectId,
        type: 'ADD_TASK',
        createdAt: new Date().toISOString(),
        payload: {
          tempId: generateTempTaskId(),
          type: cardType,
          title: parsed.title,
          categoryId: catObj ? catObj.id : undefined,
          categoryName: catObj ? catObj.name : undefined,
          priority: parsed.priority,
          description: (activeSheet.description || '').trim(),
          ...(cardType === 'task' && activeSheet.needsReview ? { needsReview: true } : {}),
          ...(cardType === 'question' && activeSheet.relatedTaskId
            ? { relatedTaskId: activeSheet.relatedTaskId }
            : {}),
        },
      };

      lastQuickAddProjectId = proj.projectId;
      activeSheet = null;
      void enqueueOp(op);
      showToast('Added to ' + (proj.projectName || proj.projectId), null, null, 2500);
    } else if (form.id === 'edit-task-form' && activeSheet && activeSheet.kind === 'edit') {
      e.preventDefault();
      const nextTitle = (activeSheet.title || '').trim();
      if (!nextTitle) return;

      const payload = { taskId: activeSheet.taskId };
      let changed = false;
      if (nextTitle !== activeSheet.originalTitle) {
        payload.title = nextTitle;
        changed = true;
      }
      if ((activeSheet.description || '') !== activeSheet.originalDescription) {
        payload.description = activeSheet.description || '';
        changed = true;
      }
      if (activeSheet.priority !== activeSheet.originalPriority) {
        payload.priority = activeSheet.priority;
        changed = true;
      }
      if (activeSheet.categoryId !== activeSheet.originalCategoryId) {
        const proj = getMergedProjects().find((p) => p.projectId === activeSheet.projectId);
        const catObj = ((proj && proj.board && proj.board.categories) || []).find(
          (c) => c.id === activeSheet.categoryId
        );
        payload.categoryId = activeSheet.categoryId;
        if (catObj) payload.categoryName = catObj.name;
        changed = true;
      }
      const nextType = activeSheet.type === 'question' ? 'question' : 'task';
      if (nextType !== activeSheet.originalType) {
        payload.type = nextType;
        changed = true;
      }
      if (nextType === 'question') {
        const nextAnswer = (activeSheet.answer || '').trim();
        if (nextAnswer !== (activeSheet.originalAnswer || '').trim()) {
          payload.answer = nextAnswer;
          changed = true;
        }
        const nextRelated = (activeSheet.relatedTaskId || '').trim();
        if (nextRelated !== (activeSheet.originalRelatedTaskId || '').trim()) {
          payload.relatedTaskId = nextRelated || null;
          changed = true;
        }
      } else {
        if ((activeSheet.stage || 'inbox') !== (activeSheet.originalStage || 'inbox')) {
          payload.stage = activeSheet.stage || 'inbox';
          changed = true;
        }
        if (Boolean(activeSheet.needsReview) !== Boolean(activeSheet.originalNeedsReview)) {
          payload.needsReview = Boolean(activeSheet.needsReview);
          changed = true;
        }
        if ((activeSheet.filesText || '') !== (activeSheet.originalFilesText || '')) {
          const parsedFiles = parseLines(activeSheet.filesText);
          payload.files = parsedFiles.length > 0 ? parsedFiles : null;
          changed = true;
        }
        if ((activeSheet.acceptanceText || '') !== (activeSheet.originalAcceptanceText || '')) {
          const parsedAcc = parseLines(activeSheet.acceptanceText);
          payload.acceptance = parsedAcc.length > 0 ? parsedAcc : null;
          changed = true;
        }
        if (
          (activeSheet.blastState || '').trim() !== (activeSheet.originalBlastState || '').trim() ||
          (activeSheet.blastUi || '').trim() !== (activeSheet.originalBlastUi || '').trim() ||
          (activeSheet.blastLifecycle || '').trim() !== (activeSheet.originalBlastLifecycle || '').trim()
        ) {
          const nextBlast = {};
          if ((activeSheet.blastState || '').trim()) nextBlast.state = activeSheet.blastState.trim();
          if ((activeSheet.blastUi || '').trim()) nextBlast.ui = activeSheet.blastUi.trim();
          if ((activeSheet.blastLifecycle || '').trim()) {
            nextBlast.lifecycle = activeSheet.blastLifecycle.trim();
          }
          payload.blastRadius = Object.keys(nextBlast).length > 0 ? nextBlast : null;
          changed = true;
        }
        if ((activeSheet.verifyHint || '').trim() !== (activeSheet.originalVerifyHint || '').trim()) {
          payload.verifyHint = (activeSheet.verifyHint || '').trim() || null;
          changed = true;
        }
        if ((activeSheet.reviewNotes || '').trim() !== (activeSheet.originalReviewNotes || '').trim()) {
          payload.reviewNotes = (activeSheet.reviewNotes || '').trim() || null;
          changed = true;
        }
      }

      const targetProjId = activeSheet.projectId;
      const wasQuestion = nextType === 'question';
      activeSheet = null;
      renderSheet();
      if (!changed) return;

      const op = {
        opId: generateOpId(),
        projectId: targetProjId,
        type: 'UPDATE_TASK',
        createdAt: new Date().toISOString(),
        payload,
      };
      void enqueueOp(op);
      showToast(wasQuestion ? 'Question updated' : 'Task updated', null, null, 2200);
    } else if (form.id === 'add-column-form' && activeSheet && activeSheet.kind === 'add-column') {
      e.preventDefault();
      const trimmed = (activeSheet.name || '').trim();
      if (!trimmed) {
        activeSheet.error = 'Column name is required.';
        renderSheet();
        return;
      }
      const merged = getMergedProjects();
      const proj = merged.find((p) => p.projectId === activeSheet.projectId);
      if (!proj) return;
      const cats = (proj.board && proj.board.categories) || [];
      if (cats.some((c) => String(c.name || '').trim().toLowerCase() === trimmed.toLowerCase())) {
        activeSheet.error = 'A column named "' + trimmed + '" already exists.';
        renderSheet();
        return;
      }
      const tempId = generateTempCategoryId();
      const op = {
        opId: generateOpId(),
        projectId: proj.projectId,
        type: 'ADD_CATEGORY',
        createdAt: new Date().toISOString(),
        payload: {
          tempId,
          name: trimmed,
        },
      };
      activeCategoryByProject[proj.projectId] = tempId;
      projectQuestionsOnly = false;
      activeSheet = null;
      void enqueueOp(op);
      showToast('Column added: ' + trimmed, null, null, 2500);
    }
  });

  const fabBtn = document.getElementById('fab-add');
  if (fabBtn) {
    fabBtn.addEventListener('click', () => {
      const merged = getMergedProjects();
      if (merged.length === 0) return;
      const defaultPid =
        activeProjectId ||
        (merged.some((p) => p.projectId === lastQuickAddProjectId) ? lastQuickAddProjectId : null) ||
        merged[0].projectId;
      const proj = merged.find((p) => p.projectId === defaultPid) || merged[0];
      const preferQuestion = Boolean(
        (activeProjectId && projectQuestionsOnly) || (!activeProjectId && hubQuestionsOnly)
      );
      const projCats = (proj.board && proj.board.categories) || [];
      const qCat = preferQuestion ? projCats.find(isQuestionsCategoryObj) : null;
      const defaultCatId =
        (qCat && qCat.id) ||
        activeCategoryByProject[proj.projectId] ||
        (projCats[0] && projCats[0].id) ||
        '';
      const defaultCat = projCats.find((c) => c.id === defaultCatId) || null;
      activeSheet = {
        kind: 'quick-add',
        projectId: proj.projectId,
        categoryId: defaultCatId,
        type: preferQuestion || isQuestionsCategoryObj(defaultCat) ? 'question' : 'task',
        typeUserChosen: preferQuestion,
        relatedTaskId: '',
        title: '',
        priority: 'normal',
        needsReview: false,
        description: '',
      };
      renderSheet();
    });
  }

  /* Swipe-right to complete on task cards (or open Answer sheet for unanswered questions) */
  let swipeState = null;
  document.addEventListener(
    'touchstart',
    (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      const wrap = e.target.closest('.task-swipe-wrap');
      if (!wrap) return;
      const card = wrap.querySelector('.task-card');
      if (!card) return;
      swipeState = {
        wrap,
        card,
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        dx: 0,
        axis: null,
      };
    },
    { passive: true }
  );

  document.addEventListener(
    'touchmove',
    (e) => {
      if (!swipeState || !e.touches || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - swipeState.startX;
      const dy = e.touches[0].clientY - swipeState.startY;
      if (!swipeState.axis) {
        if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
          swipeState.axis = 'y';
          return;
        }
        if (dx > 12 && dx > Math.abs(dy) * 1.4) {
          swipeState.axis = 'x';
          swipeState.wrap.classList.add('swiping');
          swipeState.card.style.transition = 'none';
        }
      }
      if (swipeState.axis === 'x') {
        const clamped = Math.max(0, Math.min(dx, 140));
        swipeState.dx = clamped;
        swipeState.card.style.transform = 'translateX(' + clamped + 'px)';
      }
    },
    { passive: true }
  );

  document.addEventListener('touchend', () => {
    if (!swipeState) return;
    const { wrap, card, dx, axis } = swipeState;
    swipeState = null;
    card.style.transition = '';
    if (axis === 'x' && dx >= 84) {
      const pid = wrap.getAttribute('data-project-id');
      const tid = wrap.getAttribute('data-task-id');
      const proj = getMergedProjects().find((p) => p.projectId === pid);
      const task = proj && proj.board && proj.board.tasks.find((t) => t.id === tid);
      if (task) {
        if (task.type === 'question' && !(task.answer || '').trim()) {
          card.style.transform = '';
          wrap.classList.remove('swiping');
          openEditSheetForTask(pid, task);
          return;
        }
        completeTaskWithUndo(pid, task);
        return;
      }
    }
    card.style.transform = '';
    wrap.classList.remove('swiping');
  });

  document.addEventListener('touchcancel', () => {
    if (!swipeState) return;
    swipeState.card.style.transition = '';
    swipeState.card.style.transform = '';
    swipeState.wrap.classList.remove('swiping');
    swipeState = null;
  });

  /* Connectivity, Install Prompt & Lifecycle */
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (config && !activeProjectId) {
      renderMain();
    }
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    renderMain();
  });

  window.addEventListener('online', () => {
    isOnline = true;
    void flushOutboxAndSync(true);
  });
  window.addEventListener('offline', () => {
    isOnline = false;
    renderHeader();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && config) {
      void flushOutboxAndSync(true);
    }
  });

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', () => {
        if (themePref === 'system') applyTheme('system');
      });
    }
  }

  /* Boot */
  async function boot() {
    applyTheme(themePref);

    if (!isNativeApp() && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        void navigator.serviceWorker.register('./sw.js');
      } catch {
        // ignore SW registration failure in unsupported contexts
      }
    }

    const capApp =
      typeof window !== 'undefined' &&
      window.Capacitor &&
      window.Capacitor.Plugins &&
      window.Capacitor.Plugins.App;
    if (capApp && typeof capApp.addListener === 'function') {
      capApp.addListener('backButton', () => {
        if (activeSheet) {
          closeSheet();
          return;
        }
        if (activeProjectId) {
          activeProjectId = null;
          projectQuestionsOnly = false;
          projectStageFilter = 'all';
          renderAll();
          return;
        }
        if (typeof capApp.exitApp === 'function') {
          capApp.exitApp();
        }
      });
      capApp.addListener('appUrlOpen', (event) => {
        if (event && event.url) {
          const deepPair = parseScannedPairingUrl(event.url);
          if (deepPair) {
            void applyPairingCandidate(deepPair);
          }
        }
      });
      capApp.addListener('appStateChange', (state) => {
        if (state && state.isActive && config) {
          void flushOutboxAndSync(true);
        }
      });
    }

    const pairInfo = extractPairingFromHash(window.location.hash);
    if (pairInfo) {
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      renderAll();
      await applyPairingCandidate(pairInfo);
      return;
    }

    renderAll();

    if (config) {
      await flushOutboxAndSync(true);
    }
  }

  void boot();
})();
