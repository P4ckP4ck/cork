/* View Rendering Functions */
function renderSidebar() {
  const listEl = document.getElementById('project-list');
  const addWrap = document.getElementById('add-project-wrap');
  if (!listEl || !addWrap) return;

  if (state.projects.length === 0) {
    listEl.innerHTML = `<div class="list-empty" style="text-align:center;">No projects registered</div>`;
  } else {
    listEl.innerHTML = state.projects
      .map((p) => {
        const isActive =
          isSameProjectPath(p.path, activeProjectPath) ||
          (!activeProjectPath && isSameProjectPath(p.path, state.defaultProject));
        const canRemove = !isSameProjectPath(p.path, state.defaultProject);
        const countLabel = p.exists ? String(p.openCount ?? 0) : '!';
        return `
          <div class="project-item ${isActive ? 'active' : ''} ${p.exists ? '' : 'missing'}"
               role="button" tabindex="0"
               title="${esc(p.path)}"
               data-project-path="${esc(p.path)}"
               data-project-exists="${p.exists ? 'true' : 'false'}">
            <span class="project-item-indicator" aria-hidden="true"></span>
            <div class="project-item-info">
              <div class="project-item-top">
                <span class="project-item-name">${esc(p.name)}</span>
                ${!p.exists ? '<span class="project-missing-badge">Missing</span>' : ''}
              </div>
              <div class="project-item-path">${esc(p.path)}</div>
            </div>
            <div class="project-item-right">
              ${p.exists && p.unansweredQuestionCount > 0 ? `<span class="project-question-badge" title="${p.unansweredQuestionCount} unanswered question(s)">?${p.unansweredQuestionCount}</span>` : ''}
              <span class="project-count-badge" title="${p.exists ? 'Open tasks' : 'Directory missing'}">${esc(countLabel)}</span>
              ${canRemove ? '<button type="button" class="project-remove-btn" title="Unregister project">×</button>' : ''}
            </div>
          </div>`;
      })
      .join('');
  }

  if (addingProject) {
    addWrap.innerHTML = `
      <div class="add-project-form">
        <input type="text" id="add-project-input" placeholder="Path to project folder..."
               onkeydown="onAddProjectKeydown(event)" />
        <div class="add-project-actions">
          <button type="button" class="btn" onclick="cancelAddProject()">Cancel</button>
          <button type="button" class="btn btn-primary" onclick="submitAddProject()">Add</button>
        </div>
      </div>`;
  } else {
    addWrap.innerHTML = `<button type="button" class="add-project-trigger" onclick="startAddProject()">+ Add project</button>`;
  }
}

function taskMatchesCommonFilters(t, search) {
  if (filters.questionsOnly && !isQuestion(t)) return false;
  if (filters.prio !== 'all' && t.priority !== filters.prio) return false;
  if (filters.actor !== 'all' && t.createdBy !== filters.actor) return false;
  if (filters.stage && filters.stage !== 'all') {
    if (isQuestion(t) || getTaskStage(t) !== filters.stage) return false;
  }
  if (search) {
    const hay = [
      t.title,
      t.description,
      t.answer,
      t.relatedTaskId,
      t.verifyHint,
      t.reviewNotes,
      Array.isArray(t.files) ? t.files.join(' ') : '',
      Array.isArray(t.acceptance) ? t.acceptance.join(' ') : '',
      t.id,
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    if (!hay.includes(search)) return false;
  }
  return true;
}

function getFilteredTasks(catId, search) {
  return state.board.tasks.filter((t) => {
    if (t.categoryId !== catId) return false;
    return taskMatchesCommonFilters(t, search);
  });
}

function getFilteredTasksByStage(stage, search) {
  return state.board.tasks.filter((t) => {
    if (isQuestion(t)) return false;
    if (getTaskStage(t) !== stage) return false;
    return taskMatchesCommonFilters(t, search);
  });
}

function renderStageBadgeHtml(t) {
  const stage = getTaskStage(t);
  if (!stage) return '';
  return `<span class="badge badge-stage badge-stage-${esc(stage)}">${esc(formatStageLabel(stage))}</span>`;
}

function renderNeedsReviewBadgeHtml(t) {
  if (isQuestion(t) || !t.needsReview) return '';
  return `<span class="badge badge-needs-review" title="Requires human review before archiving">Needs review</span>`;
}

function renderQuickStageActionsHtml(t, isBlocked) {
  if (isQuestion(t) || t.done) return '';
  const stage = getTaskStage(t);
  if (stage === 'triaged' && !isBlocked) {
    return `<div class="card-workflow-actions"><button type="button" class="card-quick-btn is-ready" title="Approve spec and move to Ready" onclick="event.stopPropagation(); approveTaskToReady('${esc(t.id)}')">Approve → Ready</button></div>`;
  }
  if (stage === 'review') {
    return `<div class="card-workflow-actions"><button type="button" class="card-quick-btn is-signoff" title="Sign off and archive task" onclick="event.stopPropagation(); signOffAndArchiveTask('${esc(t.id)}')">Sign Off &amp; Archive</button><button type="button" class="card-quick-btn" title="Send back to Ready for agent rework" onclick="event.stopPropagation(); sendBackToReady('${esc(t.id)}')">Send Back → Ready</button></div>`;
  }
  return '';
}

function renderCardRelationChipsHtml(t, links) {
  if (isQuestion(t)) {
    const answered = isQuestionAnswered(t);
    const statusBadge = `<span class="badge ${answered ? 'badge-answered' : 'badge-unanswered'}">${answered ? 'Answered' : 'Needs answer'}</span>`;
    const relChip = t.relatedTaskId
      ? `<button type="button" class="related-task-chip" title="Open linked task ${esc(t.relatedTaskId)}" onclick="event.stopPropagation(); openLinkedCard('${esc(t.relatedTaskId)}')">${answered ? 'For' : 'Blocks'} ${esc(t.relatedTaskId)}</button>`
      : '';
    return statusBadge + relChip;
  }

  const blockingQs = links.blockingByTaskId.get(t.id) || [];
  if (blockingQs.length > 0) {
    const firstQ = blockingQs[0];
    const n = blockingQs.length;
    const label = `Blocked by ${n} ${n === 1 ? 'question' : 'questions'}`;
    return `<button type="button" class="blocked-chip" title="Waiting on ${esc(firstQ.id)}" onclick="event.stopPropagation(); openLinkedCard('${esc(firstQ.id)}')">${esc(label)}</button>`;
  }

  const answeredQs = links.answeredByTaskId.get(t.id) || [];
  if (answeredQs.length > 0) {
    const firstQ = answeredQs[0];
    return `<button type="button" class="answer-ready-chip" title="Question ${esc(firstQ.id)} answered — ready for agent" onclick="event.stopPropagation(); openLinkedCard('${esc(firstQ.id)}')">Answer ready</button>`;
  }

  return '';
}

function renderCategoryTitleHtml(cat) {
  return editingCategoryId === cat.id
    ? `<input type="text" class="bucket-rename-input" id="cat-rename-input" value="${esc(cat.name)}"
              onkeydown="onRenameKeydown(event, '${esc(cat.id)}')"
              onblur="commitRename('${esc(cat.id)}')" />`
    : `<div class="bucket-title" title="Click to rename" onclick="startRenameCategory('${esc(cat.id)}')">${esc(cat.name)}</div>`;
}

function renderQuickComposerHtml(catId, showTrigger) {
  const cat = state.board.categories.find((c) => c.id === catId);
  const isQCat = isQuestionsCategory(cat);
  const composerOpen = activeComposer && activeComposer.categoryId === catId;
  if (composerOpen) {
    const placeholder = isQCat
      ? 'Ask a question... (!high / !low / !hold)'
      : 'Task title... (!high / !low / !hold)';
    return `<div class="quick-composer">
              <input type="text" id="quick-add-input" placeholder="${placeholder}"
                     value="${esc(activeComposer.draft || '')}"
                     oninput="onQuickAddInput(this.value)"
                     onkeydown="onQuickAddKeydown(event)" />
              ${!isQCat ? `<label class="quick-composer-check" title="Require human review before agent archives this task"><input type="checkbox" id="quick-add-needs-review" ${activeComposer.needsReview ? 'checked' : ''} onchange="setComposerNeedsReview(this.checked)" /><span>Needs review</span></label>` : ''}
              <div class="quick-composer-footer">
                <div class="prio-mini-group">
                  <button type="button" class="prio-mini ${activeComposer.priority === 'hold' ? 'active-hold' : ''}" data-composer-prio="hold" title="Hold off — do not implement yet" onclick="setComposerPriority('hold')">On hold</button>
                  <button type="button" class="prio-mini ${activeComposer.priority === 'low' ? 'active-low' : ''}" data-composer-prio="low" onclick="setComposerPriority('low')">Low</button>
                  <button type="button" class="prio-mini ${activeComposer.priority === 'normal' ? 'active-normal' : ''}" data-composer-prio="normal" onclick="setComposerPriority('normal')">Normal</button>
                  <button type="button" class="prio-mini ${activeComposer.priority === 'high' ? 'active-high' : ''}" data-composer-prio="high" onclick="setComposerPriority('high')">High</button>
                </div>
                <div style="display:flex; gap:4px;">
                  <button type="button" class="btn" style="padding:3px 7px;font-size:11px;" title="Open full details (Shift+Enter)" onclick="openModalFromComposer()">Details</button>
                  <button type="button" class="btn btn-primary" style="padding:3px 8px;font-size:11px;" onclick="submitQuickAdd()">Add</button>
                </div>
              </div>
            </div>`;
  }
  return showTrigger
    ? `<button class="quick-add-trigger" onclick="openComposer('${esc(catId)}')">
         <span>${isQCat ? '+ Add question' : '+ Add task'}</span>
       </button>`
    : '';
}

function renderAddCategoryInlineHtml(mode) {
  const cls = mode === 'board' ? 'add-bucket' : 'add-section-inline';
  const label = mode === 'board' ? '+ Add column' : '+ Add category';
  const placeholder = mode === 'board' ? 'Column name...' : 'Category name...';
  if (addingColumn) {
    return `<div class="${cls} adding">
              <div style="display:flex; flex-direction:column; gap:8px;">
                <input type="text" id="new-cat-name" placeholder="${placeholder}"
                       onkeydown="onNewColKeydown(event)" />
                <div style="display:flex; justify-content:flex-end; gap:6px;">
                  <button type="button" class="btn" onclick="cancelAddColumn()">Cancel</button>
                  <button type="button" class="btn btn-primary" onclick="createCategory()">Add</button>
                </div>
              </div>
            </div>`;
  }
  return `<div class="${cls}">
            <button type="button" class="add-col-trigger" onclick="startAddColumn()">${label}</button>
          </div>`;
}

function renderSectionHeaderHtml(cat, taskCount, isCollapsed, headerClass, unansweredInCat = 0) {
  const isConfirmingDel = pendingDeleteCategory && pendingDeleteCategory.id === cat.id;
  const isDraggable = editingCategoryId !== cat.id;
  const countCls = unansweredInCat > 0 ? 'bucket-count has-unanswered' : 'bucket-count';
  return `
    <div class="${headerClass}"
         draggable="${isDraggable}"
         ondragstart="onCategoryDragStart(event, '${esc(cat.id)}')"
         ondragend="onCategoryDragEnd(event)"
         ondragover="onDragOverCategoryTarget(event)"
         ondragleave="onDragLeaveCategoryTarget(event)"
         ondrop="onDropOnCategoryTarget(event, '${esc(cat.id)}')">
      <span class="col-drag-handle" title="Drag to reorder category" aria-hidden="true">${GRIP_ICON_SVG}</span>
      <button type="button" class="col-collapse-btn" title="${isCollapsed ? 'Expand' : 'Collapse'} category"
              onclick="toggleCollapseCategory('${esc(cat.id)}')">
        ${isCollapsed ? CHEVRON_RIGHT_SVG : CHEVRON_DOWN_SVG}
      </button>
      ${renderCategoryTitleHtml(cat)}
      <span class="${countCls}">${taskCount}</span>
      <button type="button" class="list-group-add-btn" onclick="openComposer('${esc(cat.id)}')">+ Add</button>
      <button type="button" class="col-del-btn ${isConfirmingDel ? 'confirming' : ''}"
              title="Delete category"
              onclick="handleDeleteCategory('${esc(cat.id)}')">${isConfirmingDel ? 'Delete?' : '×'}</button>
    </div>`;
}

function renderBoardCardHtml(t, links, catName) {
  const isLongTitle = t.title.length > 110;
  const isExpanded = isLongTitle && expandedTitleIds.has(t.id);
  const qMode = isQuestion(t);
  const answered = isQuestionAnswered(t);
  const isBlocked = !qMode && (links.blockingByTaskId.get(t.id)?.length || 0) > 0;
  const stage = getTaskStage(t);
  const attachCount = Array.isArray(t.attachments) ? t.attachments.length : 0;
  const cardClasses = [
    'card',
    `prio-${esc(t.priority)}`,
    t.done ? 'done' : '',
    qMode ? 'card-question' : '',
    qMode ? (answered ? 'question-answered' : 'question-unanswered') : '',
    isBlocked ? 'card-blocked' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const leadControlHtml = qMode
    ? `<span class="question-status-icon ${answered ? 'answered' : 'unanswered'}"
             title="${answered ? 'Answered — ready for agent to act & archive' : 'Needs your answer'}"
             aria-label="${answered ? 'Answered question' : 'Unanswered question'}">
         ${answered ? CHECK_CIRCLE_SVG : QUESTION_ICON_SVG}
       </span>`
    : `<input type="checkbox" class="card-check" aria-label="Complete & archive task"
              title="Complete & archive task"
              ${t.done ? 'checked' : ''}
              onclick="event.stopPropagation(); completeTask('${esc(t.id)}')" />`;
  const relationChipsHtml = renderCardRelationChipsHtml(t, links);
  const answerSectionHtml = qMode
    ? answered
      ? `<div class="card-answer-preview"><span class="card-answer-label">Answer:</span> ${esc(t.answer)}</div>`
      : `<div class="card-answer-prompt">Click to answer...</div>`
    : '';
  const verifyPreviewHtml =
    !qMode && stage === 'review' && t.verifyHint
      ? `<div class="card-verify-preview"><strong>Verify:</strong> ${esc(t.verifyHint)}</div>`
      : '';
  const quickActionsHtml = renderQuickStageActionsHtml(t, isBlocked);

  return `
    <div class="${cardClasses}"
         data-task-id="${esc(t.id)}"
         draggable="true"
         ondragstart="onDragStart(event, '${esc(t.id)}')"
         ondragend="onDragEnd(event)"
         onclick="openEditModal('${esc(t.id)}')">
      <div class="card-top">
        ${leadControlHtml}
        <div class="card-title-wrap">
          <div class="card-title ${isLongTitle && !isExpanded ? 'clamped' : ''}">${esc(t.title)}</div>
          ${isLongTitle ? `<button type="button" class="title-toggle-btn" onclick="event.stopPropagation(); toggleExpandTitle('${esc(t.id)}')">${isExpanded ? 'Show less' : 'Show more'}</button>` : ''}
        </div>
      </div>
      ${t.description ? `<div class="card-desc">${esc(t.description)}</div>` : ''}
      ${verifyPreviewHtml}
      ${answerSectionHtml}
      <div class="card-meta">
        <div class="card-meta-left">
          <button type="button" class="id-chip" title="Copy task ID"
                  onclick="event.stopPropagation(); copyTaskId('${esc(t.id)}')">${esc(t.id)}</button>
          ${renderStageBadgeHtml(t)}
          ${renderNeedsReviewBadgeHtml(t)}
          ${catName ? `<span class="badge badge-cat">${esc(catName)}</span>` : ''}
          ${relationChipsHtml}
          ${attachCount > 0 ? `<span class="badge badge-attach" title="${attachCount} attachment(s)">${attachCount} file${attachCount === 1 ? '' : 's'}</span>` : ''}
          <button type="button" class="badge badge-btn badge-${esc(t.priority)}" title="${t.priority === 'hold' ? 'On hold — do not implement yet (click to cycle)' : 'Click to cycle priority'}"
                  onclick="event.stopPropagation(); cyclePriority('${esc(t.id)}')">${esc(formatPriorityLabel(t.priority))}</button>
        </div>
        <span class="actor-meta">
          <span class="actor-chip ${t.createdBy === 'agent' ? 'agent' : ''}">${esc(t.createdBy)}</span>
          <span>${esc(formatRelativeTime(t.updatedAt))}</span>
        </span>
      </div>
      ${quickActionsHtml}
    </div>`;
}

function renderKanbanBoard(container, search) {
  const links = getTaskQuestionLinks();
  const bucketsHtml = state.board.categories
    .map((cat) => {
      const tasks = getFilteredTasks(cat.id, search);
      const isCollapsed = collapsedCategories.has(cat.id);
      const unansweredInCat = tasks.filter((t) => !t.done && isQuestionUnanswered(t)).length;
      const countCls = unansweredInCat > 0 ? 'bucket-count has-unanswered' : 'bucket-count';

      if (isCollapsed) {
        return `
          <div class="bucket collapsed" data-category-id="${esc(cat.id)}"
               draggable="true"
               title="Click to expand ${esc(cat.name)}"
               onclick="toggleCollapseCategory('${esc(cat.id)}')"
               ondragstart="onCategoryDragStart(event, '${esc(cat.id)}')"
               ondragend="onCategoryDragEnd(event)"
               ondragover="onCategoryDragOver(event, '${esc(cat.id)}'); onDragOverCategoryTarget(event);"
               ondragleave="onCategoryDragLeave(event); onDragLeaveCategoryTarget(event);"
               ondrop="if (draggedCategoryId) { onCategoryDrop(event, '${esc(cat.id)}'); } else { onDropOnCategoryTarget(event, '${esc(cat.id)}'); }">
            <button type="button" class="col-collapse-btn" title="Expand column"
                    onclick="event.stopPropagation(); toggleCollapseCategory('${esc(cat.id)}')">
              ${EXPAND_COL_SVG}
            </button>
            <span class="${countCls}">${tasks.length}</span>
            <div class="bucket-collapsed-title">${esc(cat.name)}</div>
            <span class="col-drag-handle" aria-hidden="true">${GRIP_ICON_SVG}</span>
          </div>`;
      }

      const isConfirmingDel = pendingDeleteCategory && pendingDeleteCategory.id === cat.id;
      const composerOpen = activeComposer && activeComposer.categoryId === cat.id;
      const isEmpty = tasks.length === 0;
      const emptyBucketCls = isEmpty && !composerOpen ? 'bucket-empty' : '';
      const headerDraggable = editingCategoryId !== cat.id;

      const cardsHtml = !isEmpty
        ? tasks.map((t) => renderBoardCardHtml(t, links, '')).join('')
        : `<div class="empty-column">${isQuestionsCategory(cat) ? 'No questions' : 'No tasks'}</div>`;

      return `
        <div class="bucket ${emptyBucketCls}" data-category-id="${esc(cat.id)}"
             ondragover="onCategoryDragOver(event, '${esc(cat.id)}')"
             ondragleave="onCategoryDragLeave(event)"
             ondrop="onCategoryDrop(event, '${esc(cat.id)}')">
          <div class="bucket-header"
               draggable="${headerDraggable}"
               ondragstart="onCategoryDragStart(event, '${esc(cat.id)}')"
               ondragend="onCategoryDragEnd(event)">
            <span class="col-drag-handle" title="Drag to reorder column" aria-hidden="true">${GRIP_ICON_SVG}</span>
            ${renderCategoryTitleHtml(cat)}
            <span class="${countCls}">${tasks.length}</span>
            <button type="button" class="col-collapse-btn" title="Collapse column"
                    onclick="toggleCollapseCategory('${esc(cat.id)}')">
              ${COLLAPSE_COL_SVG}
            </button>
            <button type="button" class="col-del-btn ${isConfirmingDel ? 'confirming' : ''}"
                    title="Delete column"
                    onclick="handleDeleteCategory('${esc(cat.id)}')">${isConfirmingDel ? 'Delete?' : '×'}</button>
          </div>
          ${renderQuickComposerHtml(cat.id, true)}
          <div class="task-list-wrap">
            <div class="task-list ${isEmpty ? 'is-empty' : ''}"
                 ondragover="onDragOverList(event)"
                 ondragleave="onDragLeaveList(event)"
                 ondrop="onDropTask(event, '${esc(cat.id)}')">
              ${cardsHtml}
            </div>
          </div>
        </div>`;
    })
    .join('');

  container.innerHTML = bucketsHtml + renderAddCategoryInlineHtml('board');
}

function renderPipelineView(container, search) {
  const links = getTaskQuestionLinks();
  const catMap = new Map(state.board.categories.map((c) => [c.id, c.name]));

  const colsHtml = TASK_STAGES.map((stage) => {
    const tasks = getFilteredTasksByStage(stage, search);
    const isEmpty = tasks.length === 0;
    const cardsHtml = !isEmpty
      ? tasks.map((t) => renderBoardCardHtml(t, links, catMap.get(t.categoryId) || '')).join('')
      : `<div class="empty-column">No ${esc(formatStageLabel(stage).toLowerCase())} tasks</div>`;

    return `
      <div class="bucket pipeline-bucket ${isEmpty ? 'bucket-empty' : ''}" data-stage="${esc(stage)}">
        <div class="bucket-header pipeline-header">
          <div class="bucket-title">${esc(formatStageLabel(stage))}</div>
          <span class="bucket-count">${tasks.length}</span>
        </div>
        <div class="task-list-wrap">
          <div class="task-list ${isEmpty ? 'is-empty' : ''}"
               ondragover="onDragOverList(event)"
               ondragleave="onDragLeaveList(event)"
               ondrop="onDropTaskOnStage(event, '${esc(stage)}')">
            ${cardsHtml}
          </div>
        </div>
      </div>`;
  }).join('');

  container.innerHTML = colsHtml;
}

function renderListView(container, search) {
  const links = getTaskQuestionLinks();
  const groupsHtml = state.board.categories
    .map((cat) => {
      const tasks = getFilteredTasks(cat.id, search);
      const isCollapsed = collapsedCategories.has(cat.id);
      const unansweredInCat = tasks.filter((t) => !t.done && isQuestionUnanswered(t)).length;
      const composerHtml = renderQuickComposerHtml(cat.id, false);

      const rowsHtml =
        tasks.length > 0
          ? tasks
              .map((t) => {
                const qMode = isQuestion(t);
                const answered = isQuestionAnswered(t);
                const blockingQs = !qMode ? links.blockingByTaskId.get(t.id) || [] : [];
                const isBlocked = blockingQs.length > 0;
                const stage = getTaskStage(t);
                const rowClasses = [
                  'list-row',
                  `prio-${esc(t.priority)}`,
                  t.done ? 'done' : '',
                  selectedTaskId === t.id ? 'selected' : '',
                  qMode ? 'list-row-question' : '',
                  qMode ? (answered ? 'question-answered' : 'question-unanswered') : '',
                  isBlocked ? 'card-blocked' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                const leadControlHtml = qMode
                  ? `<span class="question-status-icon ${answered ? 'answered' : 'unanswered'}"
                           title="${answered ? 'Answered question' : 'Needs your answer'}">
                       ${answered ? CHECK_CIRCLE_SVG : QUESTION_ICON_SVG}
                     </span>`
                  : `<input type="checkbox" class="card-check" aria-label="Complete & archive task"
                            title="Complete & archive task"
                            ${t.done ? 'checked' : ''}
                            onclick="event.stopPropagation(); completeTask('${esc(t.id)}')" />`;
                const subtitleHtml = qMode
                  ? answered
                    ? `<span class="list-row-desc list-row-answer">Answer: ${esc(t.answer)}</span>`
                    : t.description
                      ? `<span class="list-row-desc">${esc(t.description)}</span>`
                      : `<span class="list-row-desc list-row-prompt">Needs answer</span>`
                  : t.description
                    ? `<span class="list-row-desc">${esc(t.description)}</span>`
                    : '';
                const relationChipsHtml = renderCardRelationChipsHtml(t, links);

                return `
              <div class="${rowClasses}"
                   data-task-id="${esc(t.id)}"
                   draggable="true"
                   ondragstart="onDragStart(event, '${esc(t.id)}')"
                   ondragend="onDragEnd(event)"
                   onclick="onListRowClick('${esc(t.id)}')">
                ${leadControlHtml}
                <button type="button" class="id-chip" title="Copy task ID"
                        onclick="event.stopPropagation(); copyTaskId('${esc(t.id)}')">${esc(t.id)}</button>
                <div class="list-row-content">
                  <span class="list-row-title" title="${esc(t.title)}">${esc(t.title)}</span>
                  ${subtitleHtml}
                </div>
                <div class="list-row-meta">
                  ${renderStageBadgeHtml(t)}
                  ${renderNeedsReviewBadgeHtml(t)}
                  ${relationChipsHtml}
                  ${renderQuickStageActionsHtml(t, isBlocked)}
                  <button type="button" class="badge badge-btn badge-${esc(t.priority)}" title="${t.priority === 'hold' ? 'On hold — do not implement yet (click to cycle)' : 'Click to cycle priority'}"
                          onclick="event.stopPropagation(); cyclePriority('${esc(t.id)}')">${esc(formatPriorityLabel(t.priority))}</button>
                  <span class="actor-chip ${t.createdBy === 'agent' ? 'agent' : ''}">${esc(t.createdBy)}</span>
                  <span class="actor-meta">${esc(formatRelativeTime(t.updatedAt))}</span>
                </div>
              </div>`;
              })
              .join('')
          : `<div class="list-empty">${isQuestionsCategory(cat) ? 'No questions' : 'No tasks'}</div>`;

      const bodyHtml = isCollapsed
        ? ''
        : `${composerHtml ? `<div class="list-composer-wrap">${composerHtml}</div>` : ''}
           <div class="list-rows"
                ondragover="onDragOverList(event)"
                ondragleave="onDragLeaveList(event)"
                ondrop="onDropTask(event, '${esc(cat.id)}')">
             ${rowsHtml}
           </div>`;

      return `
        <div class="list-group ${isCollapsed ? 'collapsed' : ''}" data-category-id="${esc(cat.id)}"
             ondragover="onCategoryDragOver(event, '${esc(cat.id)}')"
             ondragleave="onCategoryDragLeave(event)"
             ondrop="onCategoryDrop(event, '${esc(cat.id)}')">
          ${renderSectionHeaderHtml(cat, tasks.length, isCollapsed, 'list-group-header', unansweredInCat)}
          ${bodyHtml}
        </div>`;
    })
    .join('');

  container.innerHTML = groupsHtml + renderAddCategoryInlineHtml('section');
}

function renderTilesView(container, search) {
  const links = getTaskQuestionLinks();
  const sectionsHtml = state.board.categories
    .map((cat) => {
      const tasks = getFilteredTasks(cat.id, search);
      const isCollapsed = collapsedCategories.has(cat.id);
      const unansweredInCat = tasks.filter((t) => !t.done && isQuestionUnanswered(t)).length;
      const composerHtml = renderQuickComposerHtml(cat.id, false);

      const tilesHtml =
        tasks.length > 0
          ? tasks
              .map((t) => {
                const qMode = isQuestion(t);
                const answered = isQuestionAnswered(t);
                const blockingQs = !qMode ? links.blockingByTaskId.get(t.id) || [] : [];
                const isBlocked = blockingQs.length > 0;
                const stage = getTaskStage(t);
                const tileClasses = [
                  'tile',
                  `prio-${esc(t.priority)}`,
                  t.done ? 'done' : '',
                  qMode ? 'tile-question' : '',
                  qMode ? (answered ? 'question-answered' : 'question-unanswered') : '',
                  isBlocked ? 'card-blocked' : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                const leadControlHtml = qMode
                  ? `<span class="question-status-icon ${answered ? 'answered' : 'unanswered'}"
                           title="${answered ? 'Answered question' : 'Needs your answer'}">
                       ${answered ? CHECK_CIRCLE_SVG : QUESTION_ICON_SVG}
                     </span>`
                  : `<input type="checkbox" class="card-check" aria-label="Complete & archive task"
                            title="Complete & archive task"
                            ${t.done ? 'checked' : ''}
                            onclick="event.stopPropagation(); completeTask('${esc(t.id)}')" />`;
                const statusBadgeHtml = qMode
                  ? `<span class="tile-q-badge ${answered ? 'answered' : 'unanswered'}">${answered ? 'Answered' : 'Needs answer'}</span>`
                  : isBlocked
                    ? `<span class="tile-blocked-badge" title="Waiting on ${esc(blockingQs[0].id)}">Blocked (${blockingQs.length})</span>`
                    : t.priority === 'hold'
                      ? `<span class="tile-hold-badge" title="On hold — do not implement yet">On hold</span>`
                      : stage && stage !== 'inbox'
                        ? `<span class="badge badge-stage badge-stage-${esc(stage)}">${esc(formatStageLabel(stage))}</span>`
                        : '';

                return `
              <div class="${tileClasses}"
                   data-task-id="${esc(t.id)}"
                   tabindex="0"
                   draggable="true"
                   ondragstart="onDragStart(event, '${esc(t.id)}')"
                   ondragend="onDragEnd(event)"
                   onmouseenter="onTileMouseEnter(event, '${esc(t.id)}')"
                   onmouseleave="onTileMouseLeave()"
                   onfocus="onTileFocus(event, '${esc(t.id)}')"
                   onblur="onTileBlur()"
                   onclick="hideTilePopover(true); openEditModal('${esc(t.id)}')">
                <div class="tile-top">
                  <div class="tile-top-left">
                    ${leadControlHtml}
                    <span class="tile-id">${esc(t.id)}</span>
                  </div>
                  <span class="tile-icons">
                    ${statusBadgeHtml}
                    ${!qMode && t.needsReview && stage !== 'review' ? renderNeedsReviewBadgeHtml(t) : ''}
                    ${t.createdBy === 'agent' ? `<span class="tile-agent-badge" title="Created by agent">${AGENT_ICON_SVG}</span>` : ''}
                    ${t.description ? `<span title="Has description">${DESC_ICON_SVG}</span>` : ''}
                  </span>
                </div>
                <div class="tile-title">${esc(t.title)}</div>
              </div>`;
              })
              .join('')
          : `<div class="tile-empty">${isQuestionsCategory(cat) ? 'No questions' : 'No tasks'}</div>`;

      const bodyHtml = isCollapsed
        ? ''
        : `${composerHtml ? `<div style="margin-bottom:10px;">${composerHtml}</div>` : ''}
           <div class="tile-grid"
                ondragover="onDragOverList(event)"
                ondragleave="onDragLeaveList(event)"
                ondrop="onDropTask(event, '${esc(cat.id)}')">
             ${tilesHtml}
           </div>`;

      return `
        <div class="tile-section ${isCollapsed ? 'collapsed' : ''}" data-category-id="${esc(cat.id)}"
             ondragover="onCategoryDragOver(event, '${esc(cat.id)}')"
             ondragleave="onCategoryDragLeave(event)"
             ondrop="onCategoryDrop(event, '${esc(cat.id)}')">
          ${renderSectionHeaderHtml(cat, tasks.length, isCollapsed, 'tile-section-header', unansweredInCat)}
          ${bodyHtml}
        </div>`;
    })
    .join('');

  container.innerHTML = sectionsHtml + renderAddCategoryInlineHtml('section');
}

function renderBoard() {
  const existingComposerInput = document.getElementById('quick-add-input');
  let composerFocusState = null;
  if (existingComposerInput && activeComposer) {
    activeComposer.draft = existingComposerInput.value;
    composerFocusState = {
      focused: document.activeElement === existingComposerInput,
      start: existingComposerInput.selectionStart,
      end: existingComposerInput.selectionEnd,
    };
  }

  const container = document.getElementById('board-view');
  const searchEl = document.getElementById('filter-search');
  const search = (searchEl && searchEl.value ? searchEl.value : '').trim().toLowerCase();

  const openCount = state.board.tasks.filter((t) => !t.done).length;
  const openCountEl = document.getElementById('board-open-count');
  if (openCountEl) openCountEl.textContent = String(openCount);

  const unansweredCount = getUnansweredQuestionsCount();
  const qBtn = document.getElementById('filter-questions-btn');
  const qLabel = document.getElementById('filter-questions-label');
  if (qBtn) {
    qBtn.classList.toggle('active', Boolean(filters.questionsOnly));
    qBtn.classList.toggle('has-unanswered', unansweredCount > 0);
    qBtn.title =
      unansweredCount > 0
        ? `${unansweredCount} question(s) waiting for your answer`
        : 'Show only question cards';
  }
  if (qLabel) {
    qLabel.textContent =
      unansweredCount > 0 ? `${unansweredCount} needs answer` : 'Questions';
  }

  const stageCounts = Object.create(null);
  for (const t of state.board.tasks || []) {
    if (t.done || isQuestion(t)) continue;
    const st = getTaskStage(t) || 'inbox';
    stageCounts[st] = (stageCounts[st] || 0) + 1;
  }
  document.querySelectorAll('#stage-filter-group [data-stage]').forEach((btn) => {
    const st = btn.dataset.stage;
    if (st && st !== 'all') {
      const cnt = stageCounts[st] || 0;
      const label = formatStageLabel(st);
      btn.textContent = cnt > 0 ? `${label} (${cnt})` : label;
    }
    btn.classList.toggle('active', st === (filters.stage || 'all'));
  });

  container.className = `view-${activeView}`;
  if (activeView === 'pipeline') {
    renderPipelineView(container, search);
  } else if (activeView === 'list') {
    renderListView(container, search);
  } else if (activeView === 'tiles') {
    renderTilesView(container, search);
  } else {
    renderKanbanBoard(container, search);
  }

  if (composerFocusState && activeComposer) {
    const input = document.getElementById('quick-add-input');
    if (input && composerFocusState.focused && typeof input.focus === 'function') {
      input.focus();
      if (typeof composerFocusState.start === 'number' && typeof input.setSelectionRange === 'function') {
        input.setSelectionRange(composerFocusState.start, composerFocusState.end);
      }
    }
  }

  if (activeView === 'list' && selectedTaskId) {
    const selectedTask = state.board.tasks.find((t) => t.id === selectedTaskId);
    const pane = document.getElementById('detail-pane');
    if (!selectedTask) {
      closeDetailPane();
    } else if (!detailPaneDirty && pane && !pane.contains(document.activeElement)) {
      syncDetailPaneFromTask(selectedTask);
    }
  }

  if (activeView === 'tiles' && hoveredTaskId) {
    const hoveredTask = state.board.tasks.find((t) => t.id === hoveredTaskId);
    const tileEl = container.querySelector(`.tile[data-task-id="${CSS.escape(hoveredTaskId)}"]`);
    if (!hoveredTask || !tileEl) {
      hideTilePopover(true);
    } else {
      popoverAnchorEl = tileEl;
      if (document.getElementById('tile-popover').classList.contains('open')) {
        renderTilePopoverContent(hoveredTask);
        positionTilePopover(tileEl);
      }
    }
  }
}

function renderArchive() {
  const tbody = document.getElementById('archive-tbody');
  const searchEl = document.getElementById('archive-search');
  const q = (searchEl && searchEl.value ? searchEl.value : '').trim().toLowerCase();
  const filtered = state.archive.filter(
    (t) =>
      !q ||
      (t.title || '').toLowerCase().includes(q) ||
      (t.description || '').toLowerCase().includes(q) ||
      (t.reviewNotes || '').toLowerCase().includes(q) ||
      (t.answer || '').toLowerCase().includes(q) ||
      (t.relatedTaskId || '').toLowerCase().includes(q) ||
      (t.categoryName || '').toLowerCase().includes(q) ||
      (t.id || '').toLowerCase().includes(q)
  );

  document.getElementById('archive-count').textContent = String(filtered.length);

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="archive-empty">${
      state.archive.length === 0 ? 'No archived tasks yet.' : 'No matching archived tasks.'
    }</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((t) => {
      const isConfirming = pendingDeleteArchive && pendingDeleteArchive.id === t.id;
      const isQ = t.type === 'question';
      return `
      <tr>
        <td>
          <button type="button" class="id-chip" title="Copy task ID" onclick="copyTaskId('${esc(t.id)}')">${esc(t.id)}</button>
        </td>
        <td class="archive-title-cell">
          <div class="archive-title-row-inline">
            ${isQ ? '<span class="badge badge-question-archive">Question</span>' : ''}
            <strong>${esc(t.title)}</strong>
            ${isQ && t.relatedTaskId ? `<span class="archive-rel-tag">for ${esc(t.relatedTaskId)}</span>` : ''}
          </div>
          ${t.description ? `<div class="archive-desc">${esc(t.description)}</div>` : ''}
          ${!isQ && t.reviewNotes ? `<div class="archive-review-notes"><strong>Notes:</strong> ${esc(t.reviewNotes)}</div>` : ''}
          ${isQ && t.answer ? `<div class="archive-answer"><strong>Answer:</strong> ${esc(t.answer)}</div>` : ''}
        </td>
        <td>${esc(t.categoryName)}</td>
        <td><span class="badge badge-${esc(t.priority)}">${esc(formatPriorityLabel(t.priority))}</span></td>
        <td><span class="actor-chip ${t.completedBy === 'agent' ? 'agent' : ''}">${esc(t.completedBy)}</span></td>
        <td style="color:var(--muted);white-space:nowrap;">${esc((t.completedAt || '').slice(0, 10))}</td>
        <td class="archive-actions-cell">
          <div class="archive-actions">
            <button type="button" class="btn" title="Restore task to active backlog" onclick="reopenArchived('${esc(t.id)}')">Restore</button>
            <button type="button" class="btn btn-danger ${isConfirming ? 'confirming' : ''}"
                    title="Permanently delete archived task"
                    aria-label="Delete archived task ${esc(t.id)}"
                    onclick="handleDeleteArchived('${esc(t.id)}')">${isConfirming ? 'Delete?' : 'Delete'}</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');
}

function renderTilePopoverContent(task) {
  const pop = document.getElementById('tile-popover');
  const cat = state.board.categories.find((c) => c.id === task.categoryId);
  const links = getTaskQuestionLinks();
  const qMode = isQuestion(task);
  const answered = isQuestionAnswered(task);
  const classes = [
    'tile-popover',
    'open',
    `prio-${esc(task.priority)}`,
    qMode ? 'card-question' : '',
    qMode ? (answered ? 'question-answered' : 'question-unanswered') : '',
  ]
    .filter(Boolean)
    .join(' ');
  pop.className = classes;
  pop.setAttribute('aria-hidden', 'false');
  const relationChipsHtml = renderCardRelationChipsHtml(task, links);
  const answerBlock = qMode
    ? answered
      ? `<div class="tile-popover-answer"><strong>Answer:</strong> ${esc(task.answer)}</div>`
      : `<div class="tile-popover-answer empty">No answer yet — click Answer to reply.</div>`
    : '';
  const completeLabel = qMode ? 'Resolve' : 'Complete';
  const completeTitle = qMode ? 'Resolve & archive question' : 'Mark done & move to Archive';
  const editLabel = qMode ? (answered ? 'Edit' : 'Answer') : 'Edit';

  pop.innerHTML = `
    <div class="tile-popover-head">
      <div class="tile-popover-badges">
        <button type="button" class="id-chip" title="Copy task ID" onclick="copyTaskId('${esc(task.id)}')">${esc(task.id)}</button>
        ${renderStageBadgeHtml(task)}
        ${renderNeedsReviewBadgeHtml(task)}
        ${relationChipsHtml}
        <button type="button" class="badge badge-btn badge-${esc(task.priority)}" title="${task.priority === 'hold' ? 'On hold — do not implement yet (click to cycle)' : 'Click to cycle priority'}" onclick="cyclePriority('${esc(task.id)}')">${esc(formatPriorityLabel(task.priority))}</button>
        ${cat ? `<span class="tile-popover-cat">${esc(cat.name)}</span>` : ''}
      </div>
      <span class="actor-meta">
        <span class="actor-chip ${task.createdBy === 'agent' ? 'agent' : ''}">${esc(task.createdBy)}</span>
        <span>${esc(formatRelativeTime(task.updatedAt))}</span>
      </span>
    </div>
    <div class="tile-popover-title ${task.done ? 'done' : ''}">${esc(task.title)}</div>
    <div class="tile-popover-desc ${task.description ? '' : 'empty'}">${task.description ? esc(task.description) : (qMode ? 'No extra context' : 'No description')}</div>
    ${answerBlock}
    <div class="tile-popover-footer">
      <div class="tile-popover-actions">
        <button type="button" class="btn" title="${completeTitle}" onclick="hideTilePopover(true); completeTask('${esc(task.id)}')">${completeLabel}</button>
        <button type="button" class="btn btn-primary" onclick="hideTilePopover(true); openEditModal('${esc(task.id)}')">${editLabel}</button>
      </div>
    </div>
  `;
}

function renderAgentModal() {
  const info = state.agentInstructions || { projectDir: '', snippet: '', targets: [] };
  const dirEl = document.getElementById('agent-project-dir');
  if (dirEl) {
    dirEl.innerHTML = `Project: <code>${esc(info.projectDir || state.projectPath || '.')}</code>`;
  }

  const targets = Array.isArray(info.targets) ? info.targets : [];
  const hasExistingWithoutInstructions = targets.some((t) => t.exists && !t.hasInstructions);
  const hasAnyInstructions = targets.some((t) => t.hasInstructions);

  const listEl = document.getElementById('agent-targets-list');
  if (listEl) {
    listEl.innerHTML = targets
      .map((t) => {
        const badgeHtml = t.hasInstructions
          ? '<span class="agent-badge agent-badge-injected">Injected</span>'
          : t.exists
            ? '<span class="agent-badge agent-badge-exists">Exists</span>'
            : '<span class="agent-badge agent-badge-new">New</span>';
        const checked = hasExistingWithoutInstructions
          ? t.exists && !t.hasInstructions
          : !hasAnyInstructions && t.file === 'AGENTS.md';
        return `
          <label class="agent-target-item">
            <div class="agent-target-left">
              <input type="checkbox" name="agent-target" value="${esc(t.file)}" ${checked ? 'checked' : ''} />
              <div class="agent-target-meta">
                <span class="agent-target-label">${esc(t.label)}</span>
                <span class="agent-target-file">${esc(t.file)}</span>
              </div>
            </div>
            ${badgeHtml}
          </label>`;
      })
      .join('');
  }

  const preEl = document.getElementById('agent-snippet-preview');
  if (preEl) {
    preEl.textContent = (info.snippet || '').trim();
  }
}
