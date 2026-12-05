/* Global Keyboard Shortcuts, Listeners & Boot Sequence */
document.addEventListener('keydown', (e) => {
  if (typeof isAnnotatorRecordingHotkey === 'function' && isAnnotatorRecordingHotkey()) {
    if (typeof handleAnnotatorKeydown === 'function') {
      handleAnnotatorKeydown(e);
    }
    return;
  }

  const taskModalOpen = document.getElementById('task-modal').classList.contains('open');
  const shortcutsOpen = document.getElementById('shortcuts-modal').classList.contains('open');
  const agentModalOpen = document.getElementById('agent-modal').classList.contains('open');
  const syncModalOpen = Boolean(document.getElementById('sync-modal')?.classList.contains('open'));

  if (e.key === 'Escape') {
    if (shortcutsOpen) {
      closeShortcutsModal();
      return;
    }
    if (agentModalOpen) {
      closeAgentModal();
      return;
    }
    if (syncModalOpen) {
      closeSyncModal();
      return;
    }
    if (taskModalOpen) {
      closeModal();
      return;
    }
    if (activeTab === 'annotator' && typeof handleAnnotatorKeydown === 'function' && handleAnnotatorKeydown(e)) {
      return;
    }
    if (activeComposer) {
      closeComposer();
      return;
    }
    if (addingColumn) {
      cancelAddColumn();
      return;
    }
    if (addingProject) {
      cancelAddProject();
      return;
    }
    if (hoveredTaskId) {
      hideTilePopover(true);
      return;
    }
    if (selectedTaskId) {
      closeDetailPane();
      return;
    }
  }

  if (taskModalOpen) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      saveTaskModal();
    }
    return;
  }

  if (agentModalOpen || syncModalOpen) return;

  if (activeTab === 'annotator' && typeof handleAnnotatorKeydown === 'function' && handleAnnotatorKeydown(e)) {
    return;
  }

  const detailPane = document.getElementById('detail-pane');
  if (
    selectedTaskId &&
    detailPane &&
    detailPane.classList.contains('open') &&
    detailPane.contains(document.activeElement) &&
    (e.ctrlKey || e.metaKey) &&
    e.key === 'Enter'
  ) {
    e.preventDefault();
    saveDetailPane();
    return;
  }

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (activeTab !== 'board') switchTab('board');
    const search = document.getElementById('filter-search');
    search.focus();
    search.select();
    return;
  }

  const tag = document.activeElement?.tagName;
  const isTyping =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    document.activeElement?.isContentEditable;
  if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.key === '?') {
    e.preventDefault();
    shortcutsOpen ? closeShortcutsModal() : openShortcutsModal();
    return;
  }
  if (shortcutsOpen) return;

  if (e.key === '1') {
    e.preventDefault();
    switchTab('board');
  } else if (e.key === '2') {
    e.preventDefault();
    switchTab('archive');
  } else if (e.key === '3') {
    e.preventDefault();
    switchTab('annotator');
  } else if (e.key === '[') {
    e.preventDefault();
    toggleSidebar();
  } else if (e.key.toLowerCase() === 'v') {
    if (activeTab === 'board') {
      e.preventDefault();
      cycleView();
    }
  } else if (e.key === '/') {
    if (activeTab === 'annotator') return;
    e.preventDefault();
    if (activeTab === 'board') {
      document.getElementById('filter-search').focus();
    } else {
      document.getElementById('archive-search').focus();
    }
  } else if (e.key.toLowerCase() === 'n' || e.key.toLowerCase() === 'c') {
    if (activeTab === 'board' && state.board.categories.length > 0) {
      e.preventDefault();
      openComposer(state.board.categories[0].id);
    }
  }
});

const tilePopoverEl = document.getElementById('tile-popover');
if (tilePopoverEl) {
  tilePopoverEl.addEventListener('mouseenter', () => {
    clearTimeout(popoverHideTimer);
  });
  tilePopoverEl.addEventListener('mouseleave', () => {
    scheduleHideTilePopover();
  });
}

const boardViewEl = document.getElementById('board-view');
if (boardViewEl) {
  boardViewEl.addEventListener(
    'scroll',
    () => {
      if (hoveredTaskId) hideTilePopover(true);
    },
    { passive: true }
  );
}

const projectListEl = document.getElementById('project-list');
if (projectListEl) {
  projectListEl.addEventListener('click', (e) => {
    const removeBtn = e.target.closest('.project-remove-btn');
    if (removeBtn) {
      e.stopPropagation();
      const item = removeBtn.closest('.project-item');
      if (item && item.dataset.projectPath) {
        removeProject(item.dataset.projectPath);
      }
      return;
    }
    const item = e.target.closest('.project-item');
    if (item && item.dataset.projectPath) {
      onProjectItemClick(item.dataset.projectPath, item.dataset.projectExists === 'true');
    }
  });

  projectListEl.addEventListener('keydown', (e) => {
    if (e.target.closest('.project-remove-btn')) return;
    if (e.key === 'Enter' || e.key === ' ') {
      const item = e.target.closest('.project-item');
      if (item && item.dataset.projectPath) {
        e.preventDefault();
        onProjectItemClick(item.dataset.projectPath, item.dataset.projectExists === 'true');
      }
    }
  });
}

/* Boot */
(async function boot() {
  const urlProject = new URLSearchParams(window.location.search).get('project');
  const hadUrlProject = Boolean(urlProject && urlProject.trim());
  if (hadUrlProject) {
    activeProjectPath = urlProject.trim();
  }

  initTheme();
  initView();
  initSidebar();

  const projectsPromise = loadProjects();
  let fellBack = false;
  try {
    await loadBoard();
  } catch {
    if (hadUrlProject) {
      fellBack = true;
      activeProjectPath = '';
      history.replaceState(null, '', window.location.pathname);
      try {
        await loadBoard();
      } catch {
        await projectsPromise;
        return;
      }
    } else {
      await projectsPromise;
      return;
    }
  }

  if (hadUrlProject && !fellBack && activeProjectPath && activeProjectPath !== urlProject.trim()) {
    history.replaceState(null, '', '?project=' + encodeURIComponent(activeProjectPath));
  }

  connectEventSource();
  await Promise.all([
    projectsPromise,
    loadAgentStatus(),
    typeof loadSyncStatus === 'function' ? loadSyncStatus() : Promise.resolve(),
    typeof loadAnnotatorBadge === 'function' ? loadAnnotatorBadge() : Promise.resolve(),
  ]);
})();
