/* User Interactions, Drag-and-Drop, Modals & Sidebars */

/* Navigation & Filters */
function switchTab(tab) {
  if (
    activeTab === 'annotator' &&
    tab !== 'annotator' &&
    typeof flushPendingAnnotationTextSave === 'function'
  ) {
    void flushPendingAnnotationTextSave();
  }
  activeTab = tab;
  const isBoard = tab === 'board';
  const isArchive = tab === 'archive';
  const isAnnotator = tab === 'annotator';
  document.getElementById('tab-board')?.classList.toggle('active', isBoard);
  document.getElementById('tab-archive')?.classList.toggle('active', isArchive);
  document.getElementById('tab-annotator')?.classList.toggle('active', isAnnotator);
  document.getElementById('workspace-shell').style.display = isBoard ? 'flex' : 'none';
  document.getElementById('board-controls').style.display = isBoard ? 'flex' : 'none';
  document.getElementById('archive-view').style.display = isArchive ? 'block' : 'none';
  const annView = document.getElementById('annotator-view');
  if (annView) annView.style.display = isAnnotator ? 'flex' : 'none';
  if (!isBoard) {
    hideTilePopover(true);
  }
  if (isArchive) {
    loadArchive();
  } else if (isAnnotator && typeof loadAnnotatorState === 'function') {
    loadAnnotatorState();
  }
}

function onSearchInput() {
  const input = document.getElementById('filter-search');
  document.getElementById('search-wrap').classList.toggle('has-value', input.value.length > 0);
  renderBoard();
}

function clearSearch() {
  const input = document.getElementById('filter-search');
  input.value = '';
  document.getElementById('search-wrap').classList.remove('has-value');
  renderBoard();
  input.focus();
}

function setPrioFilter(prio) {
  filters.prio = prio;
  document.querySelectorAll('[data-prio]').forEach((btn) => {
    if (btn.closest('#modal-prio-group')) return;
    btn.classList.toggle('active', btn.dataset.prio === prio);
  });
  renderBoard();
}

function setActorFilter(actor) {
  filters.actor = actor;
  document.querySelectorAll('[data-actor]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.actor === actor);
  });
  renderBoard();
}

function setStageFilter(stage) {
  filters.stage = stage || 'all';
  document.querySelectorAll('#stage-filter-group [data-stage]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.stage === filters.stage);
  });
  renderBoard();
}

function toggleQuestionsFilter() {
  filters.questionsOnly = !filters.questionsOnly;
  renderBoard();
}

function openLinkedCard(taskId) {
  if (!taskId) return;
  const task = (state.board.tasks || []).find((t) => t.id === taskId);
  if (!task) {
    showToast(`Card ${taskId} is archived or not on the active board`);
    return;
  }
  hideTilePopover(true);
  if (activeView === 'list' && window.innerWidth >= 1040) {
    openDetailPane(task.id);
  } else {
    openEditModal(task.id);
  }
}

/* Project Sidebar Actions */
function onProjectItemClick(projectPath, exists) {
  if (!exists) {
    showToast(`Directory not found: ${projectPath}`);
    return;
  }
  switchProject(projectPath);
}

function startAddProject() {
  addingProject = true;
  renderSidebar();
  const input = document.getElementById('add-project-input');
  if (input) input.focus();
}

function cancelAddProject() {
  addingProject = false;
  renderSidebar();
}

function onAddProjectKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelAddProject();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    submitAddProject();
  }
}

async function submitAddProject() {
  const input = document.getElementById('add-project-input');
  const folderPath = input ? input.value.trim() : '';
  if (!folderPath) {
    if (input) input.focus();
    return;
  }

  const res = await api('/api/projects', {
    method: 'POST',
    body: JSON.stringify({ path: folderPath }),
  });
  addingProject = false;
  if (Array.isArray(res.projects)) {
    state.projects = res.projects;
  }
  renderSidebar();
  const added = res.project;
  showToast(`Added project ${added ? added.name : folderPath}`);
  if (added && added.path) {
    await switchProject(added.path);
  }
}

async function removeProject(projectPath) {
  const res = await api('/api/projects', {
    method: 'DELETE',
    body: JSON.stringify({ path: projectPath }),
  });
  if (Array.isArray(res.projects)) {
    state.projects = res.projects;
  }
  showToast('Project removed from sidebar');
  if (isSameProjectPath(projectPath, activeProjectPath)) {
    const fallback =
      (state.defaultProject && !isSameProjectPath(state.defaultProject, projectPath)
        ? state.defaultProject
        : null) ||
      state.projects.find((p) => p.exists && !isSameProjectPath(p.path, projectPath))?.path ||
      state.projects.find((p) => !isSameProjectPath(p.path, projectPath))?.path;
    if (fallback) {
      await switchProject(fallback);
      return;
    }
  }
  renderSidebar();
}

/* Title Expansion & Auto-Resizing Title Textareas */
function toggleExpandTitle(taskId) {
  if (expandedTitleIds.has(taskId)) {
    expandedTitleIds.delete(taskId);
  } else {
    expandedTitleIds.add(taskId);
  }
  renderBoard();
}

function onTitleTextareaKeydown(e) {
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
  }
}

function onTitleTextareaInput(el, markDirty = false) {
  if (/[\r\n]/.test(el.value)) {
    const start = el.selectionStart;
    el.value = el.value.replace(/[\r\n]+/g, ' ');
    if (typeof start === 'number') {
      const pos = Math.min(start, el.value.length);
      el.setSelectionRange(pos, pos);
    }
  }
  autoResizeTextarea(el);
  if (markDirty) markDetailPaneDirty();
}

/* Inline Quick-Add */
function openComposer(categoryId) {
  if (!categoryId) return;
  if (collapsedCategories.has(categoryId)) {
    collapsedCategories.delete(categoryId);
    saveCollapsedCategories();
  }
  activeComposer = { categoryId, priority: 'normal', draft: '', needsReview: false };
  renderBoard();
  const input = document.getElementById('quick-add-input');
  if (input) input.focus();
}

function setComposerNeedsReview(checked) {
  if (!activeComposer) return;
  activeComposer.needsReview = Boolean(checked);
}

function closeComposer() {
  activeComposer = null;
  renderBoard();
}

function onQuickAddInput(value) {
  if (!activeComposer) return;
  activeComposer.draft = value;
  const parsed = extractInlinePriority(value, activeComposer.priority);
  if (parsed.priority !== activeComposer.priority && /(?:^|\s)!(high|normal|low|hold|on-hold|onhold|h|l)(?=\s|$)/i.test(value)) {
    activeComposer.priority = parsed.priority;
    document.querySelectorAll('.prio-mini').forEach((btn) => {
      const p = btn.dataset.composerPrio || btn.textContent.toLowerCase();
      btn.className = 'prio-mini' + (p === parsed.priority ? ` active-${p}` : '');
    });
  }
}

function setComposerPriority(prio) {
  if (!activeComposer) return;
  activeComposer.priority = prio;
  renderBoard();
  const input = document.getElementById('quick-add-input');
  if (input) input.focus();
}

function onQuickAddKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeComposer();
    return;
  }
  if (e.key === 'Enter' && e.shiftKey) {
    e.preventDefault();
    openModalFromComposer();
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    submitQuickAdd();
  }
}

async function submitQuickAdd() {
  if (!activeComposer) return;
  const input = document.getElementById('quick-add-input');
  const rawTitle = input ? input.value : activeComposer.draft || '';
  const { title, priority } = extractInlinePriority(rawTitle, activeComposer.priority);
  if (!title) return;

  const categoryId = activeComposer.categoryId;
  const cat = state.board.categories.find((c) => c.id === categoryId);
  const type = isQuestionsCategory(cat) ? 'question' : 'task';
  const needsReview = type === 'task' && Boolean(activeComposer.needsReview);
  activeComposer.draft = '';
  activeComposer.needsReview = false;
  if (input) input.value = '';
  const nrCheck = document.getElementById('quick-add-needs-review');
  if (nrCheck) nrCheck.checked = false;

  const created = await api(withProject('/api/tasks'), {
    method: 'POST',
    body: JSON.stringify({
      title,
      categoryId,
      priority,
      description: '',
      type,
      ...(needsReview ? { needsReview: true } : {}),
    }),
  });

  showToast(`Added ${created.id}`);
  await Promise.all([loadBoard(), loadProjects()]);
  const reopenedInput = document.getElementById('quick-add-input');
  if (reopenedInput && typeof reopenedInput.focus === 'function') reopenedInput.focus();
}

function openModalFromComposer() {
  if (!activeComposer) return;
  const input = document.getElementById('quick-add-input');
  const rawTitle = input ? input.value : activeComposer.draft || '';
  const { title, priority } = extractInlinePriority(rawTitle, activeComposer.priority);
  const catId = activeComposer.categoryId;
  const cat = state.board.categories.find((c) => c.id === catId);
  const type = isQuestionsCategory(cat) ? 'question' : 'task';
  const needsReview = type === 'task' && Boolean(activeComposer.needsReview);
  activeComposer = null;
  renderBoard();
  openCreateModal(catId, { title, priority, type, needsReview });
}

/* Task Drag & Drop Reordering */
function isGridContainer(list) {
  return window.getComputedStyle(list).display === 'grid';
}

function getDragAfterElement1D(list, y) {
  const items = [...list.querySelectorAll('[data-task-id]:not(.dragging)')];
  let closest = { offset: Number.NEGATIVE_INFINITY, element: null };
  for (const item of items) {
    const box = item.getBoundingClientRect();
    const offset = y - box.top - box.height / 2;
    if (offset < 0 && offset > closest.offset) {
      closest = { offset, element: item };
    }
  }
  return closest.element;
}

function getDragAfterElement2D(list, x, y) {
  const items = [...list.querySelectorAll('[data-task-id]:not(.dragging)')];
  for (const item of items) {
    const box = item.getBoundingClientRect();
    if (y < box.top) return item;
    if (y >= box.top && y <= box.bottom && x < box.left + box.width / 2) {
      return item;
    }
  }
  return null;
}

function clearGridMarkers() {
  document.querySelectorAll('#board-view .drop-before, #board-view .drop-after-last').forEach((el) => {
    el.classList.remove('drop-before', 'drop-after-last');
  });
}

function clearDropIndicators() {
  if (dropIndicator.parentNode) {
    dropIndicator.parentNode.removeChild(dropIndicator);
  }
  clearGridMarkers();
  if (activeDropList) {
    activeDropList.classList.remove('drag-over');
    activeDropList = null;
  }
  if (activeDropCategoryTarget) {
    activeDropCategoryTarget.classList.remove('drag-over');
    activeDropCategoryTarget = null;
  }
  document.querySelectorAll('#board-view .empty-column, #board-view .list-empty, #board-view .tile-empty').forEach((el) => {
    if (el.style.display === 'none') el.style.display = '';
  });
}

function onDragStart(e, taskId) {
  e.stopPropagation();
  hideTilePopover(true);
  draggedTaskId = taskId;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', taskId);
  const el = e.currentTarget;
  requestAnimationFrame(() => el.classList.add('dragging'));
}

function onDragEnd(e) {
  e.currentTarget.classList.remove('dragging');
  clearDropIndicators();
  draggedTaskId = null;
}

function onDragOverList(e) {
  if (!draggedTaskId) return;
  e.preventDefault();
  const list = e.currentTarget;
  if (activeDropCategoryTarget) {
    activeDropCategoryTarget.classList.remove('drag-over');
    activeDropCategoryTarget = null;
  }
  if (activeDropList && activeDropList !== list) {
    activeDropList.classList.remove('drag-over');
  }
  activeDropList = list;
  list.classList.add('drag-over');

  const empty = list.querySelector('.empty-column, .list-empty, .tile-empty');
  if (empty) empty.style.display = 'none';

  clearGridMarkers();
  if (isGridContainer(list)) {
    if (dropIndicator.parentNode) dropIndicator.parentNode.removeChild(dropIndicator);
    const afterEl = getDragAfterElement2D(list, e.clientX, e.clientY);
    if (afterEl) {
      afterEl.classList.add('drop-before');
    } else {
      const items = [...list.querySelectorAll('[data-task-id]:not(.dragging)')];
      if (items.length > 0) {
        items[items.length - 1].classList.add('drop-after-last');
      }
    }
  } else {
    const afterEl = getDragAfterElement1D(list, e.clientY);
    if (afterEl) {
      list.insertBefore(dropIndicator, afterEl);
    } else {
      list.appendChild(dropIndicator);
    }
  }
}

function onDragLeaveList(e) {
  if (!draggedTaskId) return;
  const list = e.currentTarget;
  if (!list.contains(e.relatedTarget)) {
    list.classList.remove('drag-over');
    clearGridMarkers();
    if (dropIndicator.parentNode === list) {
      list.removeChild(dropIndicator);
    }
    const empty = list.querySelector('.empty-column, .list-empty, .tile-empty');
    if (empty) empty.style.display = '';
  }
}

async function onDropTask(e, targetCategoryId) {
  if (!draggedTaskId) return;
  e.preventDefault();
  e.stopPropagation();
  const list = e.currentTarget;
  const taskId = draggedTaskId;
  const afterEl = isGridContainer(list)
    ? getDragAfterElement2D(list, e.clientX, e.clientY)
    : getDragAfterElement1D(list, e.clientY);
  const beforeTaskId = afterEl ? afterEl.dataset.taskId : null;

  clearDropIndicators();
  draggedTaskId = null;
  if (!taskId || taskId === beforeTaskId) return;

  await api(withProject(`/api/tasks/${encodeURIComponent(taskId)}`), {
    method: 'PATCH',
    body: JSON.stringify({ categoryId: targetCategoryId, beforeTaskId }),
  });
  await loadBoard();
}

async function onDropTaskOnStage(e, targetStage) {
  if (!draggedTaskId) return;
  e.preventDefault();
  e.stopPropagation();
  const taskId = draggedTaskId;
  clearDropIndicators();
  draggedTaskId = null;
  if (!taskId || !targetStage) return;

  await api(withProject(`/api/tasks/${encodeURIComponent(taskId)}`), {
    method: 'PATCH',
    body: JSON.stringify({ stage: targetStage }),
  });
  showToast(`Moved ${taskId} to ${formatStageLabel(targetStage)}`);
  await loadBoard();
}

function onDragOverCategoryTarget(e) {
  if (!draggedTaskId) return;
  e.preventDefault();
  const target = e.currentTarget;
  if (activeDropList) {
    activeDropList.classList.remove('drag-over');
    if (dropIndicator.parentNode) dropIndicator.parentNode.removeChild(dropIndicator);
    clearGridMarkers();
    activeDropList = null;
  }
  if (activeDropCategoryTarget && activeDropCategoryTarget !== target) {
    activeDropCategoryTarget.classList.remove('drag-over');
  }
  activeDropCategoryTarget = target;
  target.classList.add('drag-over');
}

function onDragLeaveCategoryTarget(e) {
  if (!draggedTaskId) return;
  const target = e.currentTarget;
  if (!target.contains(e.relatedTarget)) {
    target.classList.remove('drag-over');
    if (activeDropCategoryTarget === target) {
      activeDropCategoryTarget = null;
    }
  }
}

async function onDropOnCategoryTarget(e, targetCategoryId) {
  if (!draggedTaskId) return;
  e.preventDefault();
  e.stopPropagation();
  const taskId = draggedTaskId;
  clearDropIndicators();
  draggedTaskId = null;
  if (!taskId) return;

  await api(withProject(`/api/tasks/${encodeURIComponent(taskId)}`), {
    method: 'PATCH',
    body: JSON.stringify({ categoryId: targetCategoryId, beforeTaskId: null }),
  });
  await loadBoard();
}

/* Category Drag & Drop Reordering (Board, List & Tiles) */
function clearCategoryDropMarkers() {
  document
    .querySelectorAll('#board-view .col-drop-before, #board-view .col-drop-after, #board-view .section-drop-before, #board-view .section-drop-after')
    .forEach((el) => {
      el.classList.remove('col-drop-before', 'col-drop-after', 'section-drop-before', 'section-drop-after');
    });
  activeCatDropTarget = null;
}

function clearCategoryDropIndicators() {
  clearCategoryDropMarkers();
  document.querySelectorAll('#board-view .cat-dragging').forEach((el) => {
    el.classList.remove('cat-dragging');
  });
}

function getCategoryDropPosition(e, el) {
  const box = el.getBoundingClientRect();
  if (activeView === 'board') {
    return e.clientX < box.left + box.width / 2 ? 'before' : 'after';
  }
  return e.clientY < box.top + box.height / 2 ? 'before' : 'after';
}

function onCategoryDragStart(e, catId) {
  if (editingCategoryId || e.target.closest('input, button, textarea, select, [data-task-id]')) {
    e.preventDefault();
    return;
  }
  e.stopPropagation();
  hideTilePopover(true);
  draggedCategoryId = catId;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', `category:${catId}`);
  const colEl = e.currentTarget.closest('[data-category-id]') || e.currentTarget;
  requestAnimationFrame(() => colEl.classList.add('cat-dragging'));
}

function onCategoryDragEnd() {
  clearCategoryDropIndicators();
  draggedCategoryId = null;
}

function onCategoryDragOver(e, catId) {
  if (!draggedCategoryId) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  if (catId === draggedCategoryId) {
    clearCategoryDropMarkers();
    return;
  }

  const targetEl = e.currentTarget;
  const pos = getCategoryDropPosition(e, targetEl);
  const cls = activeView === 'board'
    ? (pos === 'before' ? 'col-drop-before' : 'col-drop-after')
    : (pos === 'before' ? 'section-drop-before' : 'section-drop-after');

  if (activeCatDropTarget && activeCatDropTarget !== targetEl) {
    clearCategoryDropMarkers();
  } else if (activeCatDropTarget === targetEl) {
    targetEl.classList.remove('col-drop-before', 'col-drop-after', 'section-drop-before', 'section-drop-after');
  }
  activeCatDropTarget = targetEl;
  targetEl.classList.add(cls);
}

function onCategoryDragLeave(e) {
  if (!draggedCategoryId) return;
  const targetEl = e.currentTarget;
  if (!targetEl.contains(e.relatedTarget)) {
    targetEl.classList.remove('col-drop-before', 'col-drop-after', 'section-drop-before', 'section-drop-after');
    if (activeCatDropTarget === targetEl) {
      activeCatDropTarget = null;
    }
  }
}

async function onCategoryDrop(e, targetCatId) {
  if (!draggedCategoryId) return;
  e.preventDefault();
  e.stopPropagation();

  const sourceId = draggedCategoryId;
  const pos = getCategoryDropPosition(e, e.currentTarget);
  clearCategoryDropIndicators();
  draggedCategoryId = null;

  if (!sourceId || sourceId === targetCatId) return;

  const currentIds = state.board.categories.map((c) => c.id);
  const remaining = currentIds.filter((id) => id !== sourceId);
  let insertIdx = remaining.indexOf(targetCatId);
  if (insertIdx === -1) return;
  if (pos === 'after') insertIdx += 1;

  const orderedIds = [
    ...remaining.slice(0, insertIdx),
    sourceId,
    ...remaining.slice(insertIdx),
  ];

  if (orderedIds.every((id, idx) => id === currentIds[idx])) return;

  const catMap = new Map(state.board.categories.map((c) => [c.id, c]));
  state.board.categories = orderedIds
    .map((id, idx) => {
      const cat = catMap.get(id);
      return cat ? { ...cat, order: idx } : null;
    })
    .filter(Boolean);
  renderBoard();

  try {
    await api(withProject('/api/categories/reorder'), {
      method: 'PATCH',
      body: JSON.stringify({ orderedIds }),
    });
    await loadBoard();
  } catch {
    await loadBoard();
  }
}

/* Category Management */
function toggleCollapseCategory(catId) {
  if (collapsedCategories.has(catId)) {
    collapsedCategories.delete(catId);
  } else {
    collapsedCategories.add(catId);
    if (activeComposer && activeComposer.categoryId === catId) {
      activeComposer = null;
    }
  }
  saveCollapsedCategories();
  hideTilePopover(true);
  renderBoard();
}

function startAddColumn() {
  addingColumn = true;
  renderBoard();
  const input = document.getElementById('new-cat-name');
  if (input) input.focus();
}

function cancelAddColumn() {
  addingColumn = false;
  renderBoard();
}

function onNewColKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelAddColumn();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    createCategory();
  }
}

async function createCategory() {
  const input = document.getElementById('new-cat-name');
  const name = input ? input.value.trim() : '';
  if (!name) return;
  addingColumn = false;
  await api(withProject('/api/categories'), {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  showToast(`Added column "${name}"`);
  await loadBoard();
}

function startRenameCategory(id) {
  editingCategoryId = id;
  renderBoard();
  const input = document.getElementById('cat-rename-input');
  if (input) {
    input.focus();
    input.select();
  }
}

function onRenameKeydown(e, id) {
  if (e.key === 'Escape') {
    e.preventDefault();
    editingCategoryId = null;
    renderBoard();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    commitRename(id);
  }
}

async function commitRename(id) {
  if (editingCategoryId !== id) return;
  const input = document.getElementById('cat-rename-input');
  const next = input ? input.value.trim() : '';
  const cat = state.board.categories.find((c) => c.id === id);
  editingCategoryId = null;

  if (!next || (cat && next === cat.name)) {
    renderBoard();
    return;
  }

  await api(withProject(`/api/categories/${encodeURIComponent(id)}`), {
    method: 'PATCH',
    body: JSON.stringify({ name: next }),
  });
  await loadBoard();
}

async function handleDeleteCategory(id) {
  if (state.board.categories.length <= 1) {
    showToast('At least one category is required.');
    return;
  }
  if (pendingDeleteCategory && pendingDeleteCategory.id === id) {
    clearTimeout(pendingDeleteCategory.timer);
    pendingDeleteCategory = null;
    await api(withProject(`/api/categories/${encodeURIComponent(id)}`), { method: 'DELETE' });
    showToast('Column deleted (tasks moved)');
    await loadBoard();
    return;
  }
  if (pendingDeleteCategory) clearTimeout(pendingDeleteCategory.timer);
  const timer = setTimeout(() => {
    pendingDeleteCategory = null;
    renderBoard();
  }, 3000);
  pendingDeleteCategory = { id, timer };
  renderBoard();
}

/* Task Actions (Complete-to-Archive, Priority, Restore, Delete) */
async function completeTask(id) {
  if (selectedTaskId === id) closeDetailPane();
  if (hoveredTaskId === id) hideTilePopover(true);
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}/archive`), { method: 'POST' });
  await Promise.all([loadBoard(), loadProjects()]);
  if (activeTab === 'archive') {
    await loadArchive();
  }
  showToast(`Completed ${id}`, {
    label: 'Undo',
    onClick: async () => {
      await api(withProject(`/api/tasks/${encodeURIComponent(id)}/reopen`), { method: 'POST' });
      await Promise.all([loadBoard(), loadProjects()]);
      if (activeTab === 'archive') {
        await loadArchive();
      }
    },
  });
}

async function cyclePriority(id) {
  const task = state.board.tasks.find((t) => t.id === id);
  if (!task) return;
  const order = ['hold', 'low', 'normal', 'high'];
  const next = order[(order.indexOf(task.priority) + 1) % order.length];
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), {
    method: 'PATCH',
    body: JSON.stringify({ priority: next }),
  });
  await loadBoard();
}

async function approveTaskToReady(id) {
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), {
    method: 'PATCH',
    body: JSON.stringify({ stage: 'ready' }),
  });
  showToast(`Approved ${id} → Ready`);
  await Promise.all([loadBoard(), loadProjects()]);
}

async function sendBackToReady(id) {
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), {
    method: 'PATCH',
    body: JSON.stringify({ stage: 'ready' }),
  });
  showToast(`Sent ${id} back → Ready`);
  await Promise.all([loadBoard(), loadProjects()]);
}

async function signOffAndArchiveTask(id) {
  await completeTask(id);
}

async function reopenArchived(id) {
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}/reopen`), { method: 'POST' });
  showToast(`Restored ${id} to backlog`);
  await Promise.all([loadArchive(), loadBoard(), loadProjects()]);
}

async function handleDeleteArchived(id) {
  if (pendingDeleteArchive && pendingDeleteArchive.id === id) {
    clearTimeout(pendingDeleteArchive.timer);
    pendingDeleteArchive = null;
    await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), { method: 'DELETE' });
    showToast(`Deleted ${id}`);
    await loadArchive();
    return;
  }
  if (pendingDeleteArchive) clearTimeout(pendingDeleteArchive.timer);
  const timer = setTimeout(() => {
    pendingDeleteArchive = null;
    renderArchive();
  }, 3000);
  pendingDeleteArchive = { id, timer };
  renderArchive();
}

/* Shared Type, Linked-Task & Blocked Banner Helpers */
function populateRelatedTaskSelect(selectId, selectedRelatedId, currentTaskId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  const taskOptions = (state.board.tasks || []).filter(
    (t) => !isQuestion(t) && t.id !== currentTaskId
  );
  const optionsHtml = ['<option value="">(None — standalone question)</option>'];
  let foundSelected = !selectedRelatedId;
  for (const t of taskOptions) {
    const isSel = t.id === selectedRelatedId;
    if (isSel) foundSelected = true;
    const shortTitle = t.title.length > 48 ? `${t.title.slice(0, 45)}...` : t.title;
    optionsHtml.push(
      `<option value="${esc(t.id)}" ${isSel ? 'selected' : ''}>${esc(t.id)} — ${esc(shortTitle)}</option>`
    );
  }
  if (selectedRelatedId && !foundSelected) {
    optionsHtml.push(
      `<option value="${esc(selectedRelatedId)}" selected>${esc(selectedRelatedId)} (archived/missing)</option>`
    );
  }
  sel.innerHTML = optionsHtml.join('');
}

function renderBlockedBanner(containerId, task) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!task || isQuestion(task)) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const links = getTaskQuestionLinks();
  const blockingQs = links.blockingByTaskId.get(task.id) || [];
  const answeredQs = links.answeredByTaskId.get(task.id) || [];
  if (blockingQs.length === 0 && answeredQs.length === 0) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const itemsHtml = [
    ...blockingQs.map(
      (q) => `
      <div class="blocked-banner-row is-waiting">
        <span class="blocked-banner-label">Waiting for answer on</span>
        <button type="button" class="blocked-banner-link" onclick="openLinkedCard('${esc(q.id)}')">${esc(q.id)}: ${esc(q.title)}</button>
      </div>`
    ),
    ...answeredQs.map(
      (q) => `
      <div class="blocked-banner-row is-answered">
        <span class="blocked-banner-label">Answer ready on</span>
        <button type="button" class="blocked-banner-link" onclick="openLinkedCard('${esc(q.id)}')">${esc(q.id)}: ${esc(q.answer)}</button>
      </div>`
    ),
  ].join('');
  el.innerHTML = itemsHtml;
  el.style.display = 'flex';
}

function parseLinesInput(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatLinesInput(arr) {
  return Array.isArray(arr) ? arr.join('\n') : '';
}

function copyVerifyHint(inputId) {
  const el = document.getElementById(inputId);
  const val = el ? String(el.value || '').trim() : '';
  if (!val) return;
  copyToClipboard(val, 'Copied verify hint');
}

function renderAttachmentsListHtml(taskId, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (list.length === 0) {
    return '<div class="attachments-empty">No attachments</div>';
  }
  return list
    .map((a) => {
      const url = withProject(
        `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(a.name)}`
      );
      return `
        <div class="attachment-row">
          <a class="attachment-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a>
          <span class="attachment-path">${esc(a.path)}</span>
          ${a.summary ? `<span class="attachment-summary">${esc(a.summary)}</span>` : ''}
        </div>`;
    })
    .join('');
}

function renderWorkflowActionBar(containerId, task, fromDetailPane) {
  const el = document.getElementById(containerId);
  if (!el) return;
  if (!task || isQuestion(task) || task.done) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  const stage = getTaskStage(task);
  const links = getTaskQuestionLinks();
  const isBlocked = (links.blockingByTaskId.get(task.id)?.length || 0) > 0;
  const closeCall = fromDetailPane ? '' : 'closeModal(); ';

  if (stage === 'triaged' && !isBlocked) {
    el.style.display = 'flex';
    el.innerHTML = `<button type="button" class="btn btn-primary" onclick="${closeCall}approveTaskToReady('${esc(task.id)}')">Approve → Ready</button>`;
    return;
  }
  if (stage === 'review') {
    el.style.display = 'flex';
    el.innerHTML = `
      <button type="button" class="btn btn-primary" onclick="${closeCall}signOffAndArchiveTask('${esc(task.id)}')">Sign Off &amp; Archive</button>
      <button type="button" class="btn" onclick="${closeCall}sendBackToReady('${esc(task.id)}')">Send Back → Ready</button>
    `;
    return;
  }
  el.style.display = 'none';
  el.innerHTML = '';
}

function triggerAttachUpload(inputId) {
  const input = document.getElementById(inputId);
  if (input && typeof input.click === 'function') {
    input.click();
  }
}

async function handleAttachmentFileChange(taskId, inputEl) {
  const file = inputEl && inputEl.files && inputEl.files[0];
  if (!taskId || !file) return;
  const fd = new FormData();
  fd.append('file', file, file.name);
  const res = await fetch(withProject(`/api/tasks/${encodeURIComponent(taskId)}/attachments`), {
    method: 'POST',
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  inputEl.value = '';
  if (!res.ok) {
    showToast(data.error || `Upload failed (${res.status})`);
    return;
  }
  showToast(`Attached ${data.attachment?.name || file.name}`);
  await loadBoard();
  const refreshed = (state.board.tasks || []).find((t) => t.id === taskId);
  if (refreshed) {
    const modalList = document.getElementById('modal-attachments-list');
    if (modalList && document.getElementById('edit-id')?.value === taskId) {
      modalList.innerHTML = renderAttachmentsListHtml(taskId, refreshed.attachments);
    }
    const dpList = document.getElementById('dp-attachments-list');
    if (dpList && selectedTaskId === taskId) {
      dpList.innerHTML = renderAttachmentsListHtml(taskId, refreshed.attachments);
    }
  }
}

function syncCardTypeFieldsUi(cfg, type) {
  const isQ = type === 'question';
  document.querySelectorAll(`#${cfg.typeGroupId} .seg-btn`).forEach((btn) => {
    const t = btn.dataset[cfg.typeDataAttr];
    btn.className = 'seg-btn' + (t === type ? ` active-type-${t}` : '');
  });

  const relField = document.getElementById(cfg.relatedFieldId);
  if (relField) relField.style.display = isQ ? 'flex' : 'none';
  const stageField = cfg.stageFieldId ? document.getElementById(cfg.stageFieldId) : null;
  if (stageField) stageField.style.display = isQ ? 'none' : 'flex';
  const needsReviewField = cfg.needsReviewFieldId ? document.getElementById(cfg.needsReviewFieldId) : null;
  if (needsReviewField) needsReviewField.style.display = isQ ? 'none' : 'flex';
  const triageDetails = cfg.triageDetailsId ? document.getElementById(cfg.triageDetailsId) : null;
  if (triageDetails) triageDetails.style.display = isQ ? 'none' : 'block';
  const ansField = document.getElementById(cfg.answerFieldId);
  if (ansField) ansField.style.display = isQ ? 'flex' : 'none';

  const titleLabel = document.getElementById(cfg.titleLabelId);
  if (titleLabel) titleLabel.textContent = isQ ? 'Question' : 'Title';
  const titleEl = document.getElementById(cfg.titleId);
  if (titleEl) {
    titleEl.placeholder = isQ ? 'What clarification do you need?' : 'What needs to be done?';
  }

  const descLabel = document.getElementById(cfg.descLabelId);
  if (descLabel) {
    descLabel.textContent = isQ ? 'Context / Options (optional)' : 'Description / Agent context';
  }
  const descEl = document.getElementById(cfg.descId);
  if (descEl) {
    descEl.placeholder = isQ
      ? 'Relevant files, option A vs B, why this is blocked...'
      : 'File paths, reproduction steps, acceptance criteria...';
  }

  const completeBtn = document.getElementById(cfg.completeBtnId);
  if (completeBtn) {
    completeBtn.textContent = isQ ? 'Resolve & archive' : 'Complete';
    completeBtn.title = isQ
      ? 'Mark resolved & move to Archive'
      : 'Mark done & move to Archive';
  }

  const saveLabel = document.getElementById(cfg.saveLabelId);
  if (saveLabel) {
    saveLabel.textContent = isQ ? 'Save answer' : 'Save';
  }
}

/* List Detail Side Pane */
function onListRowClick(taskId) {
  if (window.innerWidth >= 1040) {
    openDetailPane(taskId);
  } else {
    openEditModal(taskId);
  }
}

function setDetailPaneType(type, markDirty = true) {
  detailPaneType = type === 'question' ? 'question' : 'task';
  syncCardTypeFieldsUi(
    {
      typeGroupId: 'dp-type-group',
      typeDataAttr: 'dpType',
      relatedFieldId: 'dp-related-field',
      stageFieldId: 'dp-stage-field',
      needsReviewFieldId: 'dp-needs-review-field',
      triageDetailsId: 'dp-triage-details',
      answerFieldId: 'dp-answer-field',
      titleLabelId: 'dp-title-label',
      titleId: 'dp-title',
      descLabelId: 'dp-desc-label',
      descId: 'dp-desc',
      completeBtnId: 'dp-complete-btn',
      saveLabelId: 'dp-save-label',
    },
    detailPaneType
  );
  const heading = document.getElementById('dp-heading');
  if (heading) {
    heading.textContent = detailPaneType === 'question' ? 'Question details' : 'Task details';
  }
  if (markDirty) markDetailPaneDirty();
}

function setDetailPanePriority(prio) {
  detailPanePriority = prio;
  document.querySelectorAll('#dp-prio-group .seg-btn').forEach((btn) => {
    const p = btn.dataset.dpPrio;
    btn.className = 'seg-btn' + (p === prio ? ` active-${p}` : '');
  });
  markDetailPaneDirty();
}

function markDetailPaneDirty() {
  detailPaneDirty = true;
}

function resetDetailDeleteButton() {
  if (pendingDetailDeleteTimer) {
    clearTimeout(pendingDetailDeleteTimer);
    pendingDetailDeleteTimer = null;
  }
  const delBtn = document.getElementById('dp-delete-btn');
  if (delBtn) {
    delBtn.classList.remove('confirming');
    delBtn.textContent = 'Delete';
  }
}

function syncDetailPaneFromTask(task) {
  document.getElementById('dp-id-chip').textContent = task.id;
  const titleEl = document.getElementById('dp-title');
  titleEl.value = task.title;
  document.getElementById('dp-desc').value = task.description || '';
  const ansEl = document.getElementById('dp-answer');
  if (ansEl) ansEl.value = task.answer || '';

  const stageEl = document.getElementById('dp-stage');
  if (stageEl) stageEl.value = getTaskStage(task) || 'inbox';
  const nrEl = document.getElementById('dp-needs-review');
  if (nrEl) nrEl.checked = Boolean(task.needsReview);

  const blast = task.blastRadius || {};
  const verifyEl = document.getElementById('dp-verify-hint');
  const notesEl = document.getElementById('dp-review-notes');
  const filesEl = document.getElementById('dp-files');
  const accEl = document.getElementById('dp-acceptance');
  const bStateEl = document.getElementById('dp-blast-state');
  const bUiEl = document.getElementById('dp-blast-ui');
  const bLifeEl = document.getElementById('dp-blast-lifecycle');
  if (verifyEl) verifyEl.value = task.verifyHint || '';
  if (notesEl) notesEl.value = task.reviewNotes || '';
  if (filesEl) filesEl.value = formatLinesInput(task.files);
  if (accEl) accEl.value = formatLinesInput(task.acceptance);
  if (bStateEl) bStateEl.value = blast.state || '';
  if (bUiEl) bUiEl.value = blast.ui || '';
  if (bLifeEl) bLifeEl.value = blast.lifecycle || '';

  const attachListEl = document.getElementById('dp-attachments-list');
  if (attachListEl) {
    attachListEl.innerHTML = renderAttachmentsListHtml(task.id, task.attachments);
  }
  const dpDetails = document.getElementById('dp-triage-details');
  if (dpDetails) {
    dpDetails.open = Boolean(
      task.verifyHint ||
        task.reviewNotes ||
        (task.files && task.files.length) ||
        (task.acceptance && task.acceptance.length) ||
        blast.state ||
        blast.ui ||
        blast.lifecycle ||
        (task.attachments && task.attachments.length)
    );
  }

  detailPanePriority = task.priority;
  document.querySelectorAll('#dp-prio-group .seg-btn').forEach((btn) => {
    const p = btn.dataset.dpPrio;
    btn.className = 'seg-btn' + (p === task.priority ? ` active-${p}` : '');
  });

  const sel = document.getElementById('dp-category');
  sel.innerHTML = state.board.categories
    .map((c) => `<option value="${esc(c.id)}" ${c.id === task.categoryId ? 'selected' : ''}>${esc(c.name)}</option>`)
    .join('');

  populateRelatedTaskSelect('dp-related-task', task.relatedTaskId || '', task.id);
  renderBlockedBanner('dp-blocked-banner', task);
  renderWorkflowActionBar('dp-workflow-actions', task, true);
  setDetailPaneType(isQuestion(task) ? 'question' : 'task', false);

  document.getElementById('dp-meta').innerHTML = `
    <span>Created by <span class="actor-chip ${task.createdBy === 'agent' ? 'agent' : ''}">${esc(task.createdBy)}</span></span>
    <span>Updated ${esc(formatRelativeTime(task.updatedAt))}</span>
  `;

  autoResizeTextarea(titleEl);
  requestAnimationFrame(() => autoResizeTextarea(titleEl));
}

function openDetailPane(taskId) {
  const task = state.board.tasks.find((t) => t.id === taskId);
  if (!task) return;
  selectedTaskId = taskId;
  detailPaneDirty = false;
  resetDetailDeleteButton();
  document.getElementById('detail-pane').classList.add('open');
  syncDetailPaneFromTask(task);
  document.querySelectorAll('#board-view .list-row').forEach((row) => {
    row.classList.toggle('selected', row.dataset.taskId === taskId);
  });
}

function closeDetailPane() {
  selectedTaskId = null;
  detailPaneDirty = false;
  resetDetailDeleteButton();
  const pane = document.getElementById('detail-pane');
  if (pane) pane.classList.remove('open');
  document.querySelectorAll('#board-view .list-row.selected').forEach((row) => {
    row.classList.remove('selected');
  });
}

async function saveDetailPane() {
  if (!selectedTaskId) return;
  const titleEl = document.getElementById('dp-title');
  const ansEl = document.getElementById('dp-answer');
  const relEl = document.getElementById('dp-related-task');
  const payload = {
    title: titleEl.value.trim(),
    categoryId: document.getElementById('dp-category').value,
    priority: detailPanePriority,
    description: document.getElementById('dp-desc').value,
    type: detailPaneType,
  };
  if (detailPaneType === 'question') {
    payload.answer = ansEl ? ansEl.value : '';
    const relVal = relEl ? relEl.value.trim() : '';
    payload.relatedTaskId = relVal || null;
  } else {
    const stageEl = document.getElementById('dp-stage');
    if (stageEl && stageEl.value) payload.stage = stageEl.value;
    payload.needsReview = Boolean(document.getElementById('dp-needs-review')?.checked);
    const filesArr = parseLinesInput(document.getElementById('dp-files')?.value || '');
    const accArr = parseLinesInput(document.getElementById('dp-acceptance')?.value || '');
    const blast = {};
    const bs = (document.getElementById('dp-blast-state')?.value || '').trim();
    const bu = (document.getElementById('dp-blast-ui')?.value || '').trim();
    const bl = (document.getElementById('dp-blast-lifecycle')?.value || '').trim();
    if (bs) blast.state = bs;
    if (bu) blast.ui = bu;
    if (bl) blast.lifecycle = bl;
    payload.files = filesArr.length > 0 ? filesArr : null;
    payload.acceptance = accArr.length > 0 ? accArr : null;
    payload.blastRadius = Object.keys(blast).length > 0 ? blast : null;
    const vh = (document.getElementById('dp-verify-hint')?.value || '').trim();
    const rn = (document.getElementById('dp-review-notes')?.value || '').trim();
    payload.verifyHint = vh || null;
    payload.reviewNotes = rn || null;
  }
  if (!payload.title) {
    if (typeof titleEl.focus === 'function') titleEl.focus();
    return;
  }
  detailPaneDirty = false;
  await api(withProject(`/api/tasks/${encodeURIComponent(selectedTaskId)}`), {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  const hasAnswer = detailPaneType === 'question' && Boolean((payload.answer || '').trim());
  showToast(
    hasAnswer
      ? `Saved answer for ${selectedTaskId} (ready for agent)`
      : `Saved ${selectedTaskId}`
  );
  await Promise.all([loadBoard(), loadProjects()]);
}

async function handleDetailPaneDelete() {
  if (!selectedTaskId) return;
  const id = selectedTaskId;
  const delBtn = document.getElementById('dp-delete-btn');
  if (!delBtn.classList.contains('confirming')) {
    delBtn.classList.add('confirming');
    delBtn.textContent = 'Confirm delete?';
    pendingDetailDeleteTimer = setTimeout(resetDetailDeleteButton, 3000);
    return;
  }
  resetDetailDeleteButton();
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), { method: 'DELETE' });
  closeDetailPane();
  showToast(`Deleted ${id}`);
  await Promise.all([loadBoard(), loadProjects()]);
}

async function completeFromDetailPane() {
  if (!selectedTaskId) return;
  await completeTask(selectedTaskId);
}

function openModalFromDetailPane() {
  if (!selectedTaskId) return;
  const id = selectedTaskId;
  closeDetailPane();
  openEditModal(id);
}

/* Tiles Floating Hover Popover */
function onTileMouseEnter(e, taskId) {
  if (draggedTaskId || draggedCategoryId) return;
  clearTimeout(popoverHideTimer);
  clearTimeout(popoverShowTimer);
  const anchor = e.currentTarget;
  const pop = document.getElementById('tile-popover');
  const delay = pop && pop.classList.contains('open') ? 0 : 140;
  popoverShowTimer = setTimeout(() => showTilePopover(anchor, taskId), delay);
}

function onTileMouseLeave() {
  clearTimeout(popoverShowTimer);
  scheduleHideTilePopover();
}

function onTileFocus(e, taskId) {
  if (draggedTaskId || draggedCategoryId) return;
  clearTimeout(popoverHideTimer);
  clearTimeout(popoverShowTimer);
  showTilePopover(e.currentTarget, taskId);
}

function onTileBlur() {
  clearTimeout(popoverShowTimer);
  scheduleHideTilePopover();
}

function scheduleHideTilePopover() {
  clearTimeout(popoverHideTimer);
  popoverHideTimer = setTimeout(() => {
    const pop = document.getElementById('tile-popover');
    if (pop && (pop.matches(':hover') || pop.contains(document.activeElement))) {
      return;
    }
    hideTilePopover(true);
  }, 140);
}

function hideTilePopover(immediate) {
  clearTimeout(popoverShowTimer);
  if (!immediate) {
    scheduleHideTilePopover();
    return;
  }
  clearTimeout(popoverHideTimer);
  hoveredTaskId = null;
  popoverAnchorEl = null;
  const pop = document.getElementById('tile-popover');
  if (pop) {
    pop.classList.remove(
      'open',
      'prio-high',
      'prio-normal',
      'prio-low',
      'prio-hold',
      'card-question',
      'question-answered',
      'question-unanswered'
    );
    pop.setAttribute('aria-hidden', 'true');
  }
}

function positionTilePopover(anchorEl) {
  const pop = document.getElementById('tile-popover');
  if (!pop || !anchorEl || !anchorEl.isConnected) return;
  const rect = anchorEl.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const margin = 12;

  let left = rect.left;
  if (left + popRect.width > window.innerWidth - margin) {
    left = window.innerWidth - popRect.width - margin;
  }
  if (left < margin) left = margin;

  let top = rect.bottom + 8;
  if (top + popRect.height > window.innerHeight - margin) {
    const aboveTop = rect.top - popRect.height - 8;
    top = aboveTop >= margin ? aboveTop : Math.max(margin, window.innerHeight - popRect.height - margin);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function showTilePopover(anchorEl, taskId) {
  if (!anchorEl || !anchorEl.isConnected || draggedTaskId || draggedCategoryId) return;
  const task = state.board.tasks.find((t) => t.id === taskId);
  if (!task) return;
  hoveredTaskId = taskId;
  popoverAnchorEl = anchorEl;
  renderTilePopoverContent(task);
  positionTilePopover(anchorEl);
}

/* Task Modal */
function populateCategorySelect(selectedId) {
  const sel = document.getElementById('edit-category');
  sel.innerHTML = state.board.categories
    .map((c) => `<option value="${esc(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${esc(c.name)}</option>`)
    .join('');
}

function setModalType(type) {
  modalType = type === 'question' ? 'question' : 'task';
  syncCardTypeFieldsUi(
    {
      typeGroupId: 'modal-type-group',
      typeDataAttr: 'type',
      relatedFieldId: 'edit-related-field',
      stageFieldId: 'edit-stage-field',
      needsReviewFieldId: 'edit-needs-review-field',
      triageDetailsId: 'modal-triage-details',
      answerFieldId: 'edit-answer-field',
      titleLabelId: 'edit-title-label',
      titleId: 'edit-title',
      descLabelId: 'edit-desc-label',
      descId: 'edit-desc',
      completeBtnId: 'modal-complete-btn',
      saveLabelId: 'modal-save-label',
    },
    modalType
  );
  const idVal = document.getElementById('edit-id')?.value || '';
  const heading = document.getElementById('modal-heading');
  if (heading) {
    if (!idVal) {
      heading.textContent = modalType === 'question' ? 'New question' : 'New task';
    } else {
      heading.textContent = modalType === 'question' ? 'Answer question' : 'Edit task';
    }
  }
}

function setModalPriority(prio) {
  modalPriority = prio;
  document.querySelectorAll('#modal-prio-group .seg-btn').forEach((btn) => {
    const p = btn.dataset.prio;
    btn.className = 'seg-btn' + (p === prio ? ` active-${p}` : '');
  });
}

function resetModalDeleteButton() {
  if (pendingModalDeleteTimer) {
    clearTimeout(pendingModalDeleteTimer);
    pendingModalDeleteTimer = null;
  }
  const delBtn = document.getElementById('modal-delete-btn');
  if (delBtn) {
    delBtn.classList.remove('confirming');
    delBtn.textContent = 'Delete';
  }
}

function openCreateModal(categoryId, preset = {}) {
  resetModalDeleteButton();
  document.getElementById('edit-id').value = '';
  const titleEl = document.getElementById('edit-title');
  titleEl.value = preset.title || '';
  document.getElementById('edit-desc').value = preset.description || '';
  const ansEl = document.getElementById('edit-answer');
  if (ansEl) ansEl.value = preset.answer || '';
  const stageEl = document.getElementById('edit-stage');
  if (stageEl) stageEl.value = preset.stage || 'inbox';
  const nrEl = document.getElementById('edit-needs-review');
  if (nrEl) nrEl.checked = Boolean(preset.needsReview);
  const verifyEl = document.getElementById('edit-verify-hint');
  const notesEl = document.getElementById('edit-review-notes');
  const filesEl = document.getElementById('edit-files');
  const accEl = document.getElementById('edit-acceptance');
  const bStateEl = document.getElementById('edit-blast-state');
  const bUiEl = document.getElementById('edit-blast-ui');
  const bLifeEl = document.getElementById('edit-blast-lifecycle');
  if (verifyEl) verifyEl.value = '';
  if (notesEl) notesEl.value = '';
  if (filesEl) filesEl.value = '';
  if (accEl) accEl.value = '';
  if (bStateEl) bStateEl.value = '';
  if (bUiEl) bUiEl.value = '';
  if (bLifeEl) bLifeEl.value = '';
  const attachField = document.getElementById('modal-attachments-field');
  if (attachField) attachField.style.display = 'none';
  const modalDetails = document.getElementById('modal-triage-details');
  if (modalDetails) modalDetails.open = false;
  renderWorkflowActionBar('modal-workflow-actions', null, false);

  setModalPriority(preset.priority || 'normal');
  document.getElementById('modal-delete-btn').style.display = 'none';
  document.getElementById('modal-complete-btn').style.display = 'none';
  document.getElementById('modal-meta').style.display = 'none';
  const targetCatId = categoryId || state.board.categories[0]?.id;
  populateCategorySelect(targetCatId);
  populateRelatedTaskSelect('edit-related-task', preset.relatedTaskId || '', '');
  renderBlockedBanner('modal-blocked-banner', null);
  const targetCat = state.board.categories.find((c) => c.id === targetCatId);
  setModalType(preset.type || (isQuestionsCategory(targetCat) ? 'question' : 'task'));
  document.getElementById('task-modal').classList.add('open');
  autoResizeTextarea(titleEl);
  requestAnimationFrame(() => autoResizeTextarea(titleEl));
  if (typeof titleEl.focus === 'function') titleEl.focus();
}

function openEditModal(id) {
  const task = state.board.tasks.find((t) => t.id === id);
  if (!task) return;
  resetModalDeleteButton();
  document.getElementById('edit-id').value = task.id;
  const titleEl = document.getElementById('edit-title');
  titleEl.value = task.title;
  document.getElementById('edit-desc').value = task.description;
  const ansEl = document.getElementById('edit-answer');
  if (ansEl) ansEl.value = task.answer || '';

  const stageEl = document.getElementById('edit-stage');
  if (stageEl) stageEl.value = getTaskStage(task) || 'inbox';
  const nrEl = document.getElementById('edit-needs-review');
  if (nrEl) nrEl.checked = Boolean(task.needsReview);
  const blast = task.blastRadius || {};
  const verifyEl = document.getElementById('edit-verify-hint');
  const notesEl = document.getElementById('edit-review-notes');
  const filesEl = document.getElementById('edit-files');
  const accEl = document.getElementById('edit-acceptance');
  const bStateEl = document.getElementById('edit-blast-state');
  const bUiEl = document.getElementById('edit-blast-ui');
  const bLifeEl = document.getElementById('edit-blast-lifecycle');
  if (verifyEl) verifyEl.value = task.verifyHint || '';
  if (notesEl) notesEl.value = task.reviewNotes || '';
  if (filesEl) filesEl.value = formatLinesInput(task.files);
  if (accEl) accEl.value = formatLinesInput(task.acceptance);
  if (bStateEl) bStateEl.value = blast.state || '';
  if (bUiEl) bUiEl.value = blast.ui || '';
  if (bLifeEl) bLifeEl.value = blast.lifecycle || '';
  const attachField = document.getElementById('modal-attachments-field');
  if (attachField) attachField.style.display = 'flex';
  const attachList = document.getElementById('modal-attachments-list');
  if (attachList) attachList.innerHTML = renderAttachmentsListHtml(task.id, task.attachments);
  const modalDetails = document.getElementById('modal-triage-details');
  if (modalDetails) {
    modalDetails.open = Boolean(
      task.verifyHint ||
        task.reviewNotes ||
        (task.files && task.files.length) ||
        (task.acceptance && task.acceptance.length) ||
        blast.state ||
        blast.ui ||
        blast.lifecycle ||
        (task.attachments && task.attachments.length)
    );
  }

  setModalPriority(task.priority);
  document.getElementById('modal-delete-btn').style.display = 'inline-flex';
  document.getElementById('modal-complete-btn').style.display = 'inline-flex';

  const metaEl = document.getElementById('modal-meta');
  metaEl.style.display = 'flex';
  metaEl.innerHTML = `
    <button type="button" class="id-chip" onclick="copyTaskId('${esc(task.id)}')">${esc(task.id)}</button>
    <span>Created by <span class="actor-chip ${task.createdBy === 'agent' ? 'agent' : ''}">${esc(task.createdBy)}</span></span>
    <span>Updated ${esc(formatRelativeTime(task.updatedAt))}</span>
  `;

  populateCategorySelect(task.categoryId);
  populateRelatedTaskSelect('edit-related-task', task.relatedTaskId || '', task.id);
  renderBlockedBanner('modal-blocked-banner', task);
  renderWorkflowActionBar('modal-workflow-actions', task, false);
  setModalType(isQuestion(task) ? 'question' : 'task');
  document.getElementById('task-modal').classList.add('open');
  autoResizeTextarea(titleEl);
  requestAnimationFrame(() => autoResizeTextarea(titleEl));
  if (isQuestionUnanswered(task) && ansEl && typeof ansEl.focus === 'function') {
    ansEl.focus();
  } else if (typeof titleEl.focus === 'function') {
    titleEl.focus();
  }
}

function closeModal() {
  resetModalDeleteButton();
  document.getElementById('task-modal').classList.remove('open');
}

async function saveTaskModal() {
  const id = document.getElementById('edit-id').value;
  const titleEl = document.getElementById('edit-title');
  const ansEl = document.getElementById('edit-answer');
  const relEl = document.getElementById('edit-related-task');
  const payload = {
    title: titleEl.value.trim(),
    categoryId: document.getElementById('edit-category').value,
    priority: modalPriority,
    description: document.getElementById('edit-desc').value,
    type: modalType,
  };
  if (modalType === 'question') {
    payload.answer = ansEl ? ansEl.value : '';
    const relVal = relEl ? relEl.value.trim() : '';
    if (relVal) {
      payload.relatedTaskId = relVal;
    } else if (id) {
      payload.relatedTaskId = null;
    }
  } else {
    const stageEl = document.getElementById('edit-stage');
    if (stageEl && stageEl.value) payload.stage = stageEl.value;
    const nrChecked = Boolean(document.getElementById('edit-needs-review')?.checked);
    const filesArr = parseLinesInput(document.getElementById('edit-files')?.value || '');
    const accArr = parseLinesInput(document.getElementById('edit-acceptance')?.value || '');
    const blast = {};
    const bs = (document.getElementById('edit-blast-state')?.value || '').trim();
    const bu = (document.getElementById('edit-blast-ui')?.value || '').trim();
    const bl = (document.getElementById('edit-blast-lifecycle')?.value || '').trim();
    if (bs) blast.state = bs;
    if (bu) blast.ui = bu;
    if (bl) blast.lifecycle = bl;
    const vh = (document.getElementById('edit-verify-hint')?.value || '').trim();
    const rn = (document.getElementById('edit-review-notes')?.value || '').trim();
    if (id) {
      payload.needsReview = nrChecked;
      payload.files = filesArr.length > 0 ? filesArr : null;
      payload.acceptance = accArr.length > 0 ? accArr : null;
      payload.blastRadius = Object.keys(blast).length > 0 ? blast : null;
      payload.verifyHint = vh || null;
      payload.reviewNotes = rn || null;
    } else {
      if (nrChecked) payload.needsReview = true;
      if (filesArr.length > 0) payload.files = filesArr;
      if (accArr.length > 0) payload.acceptance = accArr;
      if (Object.keys(blast).length > 0) payload.blastRadius = blast;
      if (vh) payload.verifyHint = vh;
      if (rn) payload.reviewNotes = rn;
    }
  }
  if (!payload.title) {
    if (typeof titleEl.focus === 'function') titleEl.focus();
    return;
  }

  if (id) {
    await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    if (modalType === 'question' && (payload.answer || '').trim()) {
      showToast(`Saved answer for ${id} (ready for agent)`);
    }
  } else {
    const created = await api(withProject('/api/tasks'), {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    showToast(`Added ${created.id}`);
  }
  closeModal();
  await Promise.all([loadBoard(), loadProjects()]);
}

async function handleModalDelete() {
  const id = document.getElementById('edit-id').value;
  if (!id) return;
  const delBtn = document.getElementById('modal-delete-btn');
  if (!delBtn.classList.contains('confirming')) {
    delBtn.classList.add('confirming');
    delBtn.textContent = 'Confirm delete?';
    pendingModalDeleteTimer = setTimeout(resetModalDeleteButton, 3000);
    return;
  }
  resetModalDeleteButton();
  await api(withProject(`/api/tasks/${encodeURIComponent(id)}`), { method: 'DELETE' });
  closeModal();
  showToast(`Deleted ${id}`);
  await Promise.all([loadBoard(), loadProjects()]);
}

async function completeFromModal() {
  const id = document.getElementById('edit-id').value;
  if (!id) return;
  closeModal();
  await completeTask(id);
}

/* Agent Instructions Modal */
async function openAgentModal() {
  const customInput = document.getElementById('agent-custom-path');
  const updateBox = document.getElementById('agent-update-existing');
  if (customInput) customInput.value = '';
  if (updateBox) updateBox.checked = false;

  const data = await api(withProject('/api/agent-instructions'));
  state.agentInstructions = data;
  updateAgentStatusDot();
  renderAgentModal();
  document.getElementById('agent-modal').classList.add('open');
}

function closeAgentModal() {
  document.getElementById('agent-modal').classList.remove('open');
}

function copyAgentSnippet() {
  const snippet = (state.agentInstructions?.snippet || '').trim();
  if (!snippet) return;
  copyToClipboard(snippet, 'Copied agent snippet');
}

async function submitAgentInstructions() {
  const checked = [...document.querySelectorAll('#agent-targets-list input[name="agent-target"]:checked')].map(
    (el) => el.value
  );
  const customPath = (document.getElementById('agent-custom-path')?.value || '').trim();
  const files = [...new Set(customPath ? [...checked, customPath] : checked)];

  if (files.length === 0) {
    showToast('Select at least one target file');
    return;
  }

  const updateExisting = Boolean(document.getElementById('agent-update-existing')?.checked);
  const injectBtn = document.getElementById('agent-inject-btn');
  if (injectBtn) injectBtn.disabled = true;

  try {
    const res = await api(withProject('/api/agent-instructions'), {
      method: 'POST',
      body: JSON.stringify({ files, updateExisting }),
    });
    if (Array.isArray(res.targets)) {
      state.agentInstructions.targets = res.targets;
      updateAgentStatusDot();
    }

    const results = Array.isArray(res.results) ? res.results : [];
    const errors = results.filter((r) => r.status === 'error');
    const summary = results
      .map((r) => {
        if (r.status === 'added' || r.status === 'created') return `Added to ${r.file}`;
        if (r.status === 'updated') return `Updated ${r.file}`;
        if (r.status === 'skipped' || r.status === 'exists') return `Already in ${r.file}`;
        if (r.status === 'error') return `Failed ${r.file}: ${r.error || 'error'}`;
        return `${r.file}: ${r.status}`;
      })
      .join(', ');

    if (summary) showToast(summary);
    if (errors.length === 0) {
      closeAgentModal();
    } else {
      renderAgentModal();
    }
  } finally {
    if (injectBtn) injectBtn.disabled = false;
  }
}

/* Shortcuts Modal */
function openShortcutsModal() {
  document.getElementById('shortcuts-modal').classList.add('open');
}

function closeShortcutsModal() {
  document.getElementById('shortcuts-modal').classList.remove('open');
}
