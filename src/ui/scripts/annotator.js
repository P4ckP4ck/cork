/* Image Annotator Mode State, Capture Controls, Canvas Gestures & Popover */
const annotatorState = {
  loadedForProject: null,
  sessions: [],
  activeSession: null,
  activeImageId: null,
  selectedAnnId: null,
  captureStatus: null,
  recordingHotkey: false,
  renamingSession: false,
  pendingDeleteSessionId: null,
  pendingDeleteSessionTimer: null,
  dragState: null, // { startPx, currentPx, startClient, moved }
  popoverAnnKey: null,
  textSaves: new Map(), // key -> { sessionId, imgId, annId, latestText, revision, ackedRevision, timer, inFlight, inFlightPromise, hasError, cancelled }
  displayStream: null,
  displayVideo: null,
  listenersAttached: false,
};

const ANN_DRAG_THRESHOLD_PX = 6;

function isAnnotatorRecordingHotkey() {
  return Boolean(annotatorState.recordingHotkey);
}

function getActiveAnnotationImage() {
  const session = annotatorState.activeSession;
  if (!session || !Array.isArray(session.images) || session.images.length === 0) return null;
  const match = session.images.find((img) => img.id === annotatorState.activeImageId);
  return match || session.images[0];
}

function getSelectedAnnotation() {
  const img = getActiveAnnotationImage();
  if (!img || !annotatorState.selectedAnnId) return null;
  return (img.annotations || []).find((a) => a.id === annotatorState.selectedAnnId) || null;
}

function makeAnnotationTextKey(sessionId, imgId, annId) {
  if (!sessionId || !imgId || !annId) return null;
  return `${sessionId}\0${imgId}\0${annId}`;
}

function getSelectedAnnotationKey() {
  return makeAnnotationTextKey(
    annotatorState.activeSession?.id,
    getActiveAnnotationImage()?.id,
    annotatorState.selectedAnnId
  );
}

function findAnnotationInSession(session, imgId, annId) {
  if (!session || !Array.isArray(session.images) || !imgId || !annId) return null;
  const img = session.images.find((item) => item.id === imgId);
  if (!img || !Array.isArray(img.annotations)) return null;
  const ann = img.annotations.find((item) => item.id === annId);
  return ann ? { img, ann } : null;
}

function applyLocalTextDraftsToSession(session) {
  if (!session || !Array.isArray(session.images)) return session;
  for (const entry of annotatorState.textSaves.values()) {
    if (entry.cancelled || entry.sessionId !== session.id) continue;
    const match = findAnnotationInSession(session, entry.imgId, entry.annId);
    if (match) {
      match.ann.text = entry.latestText;
    }
  }
  const activeEl = document.activeElement;
  if (
    activeEl &&
    activeEl.id === 'ann-popover-text' &&
    typeof activeEl.value === 'string' &&
    annotatorState.popoverAnnKey
  ) {
    const parts = annotatorState.popoverAnnKey.split('\0');
    if (parts.length === 3 && parts[0] === session.id) {
      const match = findAnnotationInSession(session, parts[1], parts[2]);
      if (match) {
        match.ann.text = activeEl.value;
      }
    }
  }
  return session;
}

function setActiveAnnotationSession(session) {
  annotatorState.activeSession = session ? applyLocalTextDraftsToSession(session) : null;
  return annotatorState.activeSession;
}

function cancelAnnotationTextSaves(predicate) {
  for (const [key, entry] of annotatorState.textSaves.entries()) {
    if (!predicate(entry, key)) continue;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.cancelled = true;
    annotatorState.textSaves.delete(key);
  }
}

function updatePopoverSaveStatus(annKey) {
  if (!annKey || getSelectedAnnotationKey() !== annKey) return;
  const statusEl = document.getElementById('ann-popover-status');
  if (!statusEl) return;
  const entry = annotatorState.textSaves.get(annKey);
  if (entry?.hasError) {
    statusEl.textContent = 'Save failed';
  } else if (entry && (entry.timer || entry.inFlight || entry.revision !== entry.ackedRevision)) {
    statusEl.textContent = 'Saving...';
  } else {
    statusEl.textContent = 'Saved';
  }
}

function updateAnnotatorTabCount() {
  const badge = document.getElementById('annotator-image-count');
  if (!badge) return;
  let total = 0;
  if (annotatorState.activeSession && Array.isArray(annotatorState.activeSession.images)) {
    const activeSummary = annotatorState.sessions.find((s) => s.id === annotatorState.activeSession.id);
    if (activeSummary) {
      activeSummary.imageCount = annotatorState.activeSession.images.length;
    }
  }
  for (const s of annotatorState.sessions) {
    total += Number(s.imageCount || 0);
  }
  badge.textContent = String(total);
}

async function loadAnnotatorBadge() {
  try {
    const data = await api(withProject('/api/annotations/sessions'));
    annotatorState.sessions = Array.isArray(data.sessions) ? data.sessions : [];
    updateAnnotatorTabCount();
  } catch {
    // non-fatal during initial boot
  }
}

async function loadAnnotatorState(forceSessionId) {
  attachAnnotatorDomListeners();
  const [sessionsRes, captureRes] = await Promise.all([
    api(withProject('/api/annotations/sessions')),
    api('/api/capture/status').catch(() => null),
  ]);

  annotatorState.loadedForProject = activeProjectPath || state.projectPath;
  annotatorState.sessions = Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : [];
  if (captureRes) annotatorState.captureStatus = captureRes;

  let targetSessionId = forceSessionId || annotatorState.activeSession?.id || null;
  if (
    targetSessionId &&
    !annotatorState.sessions.some((s) => s.id === targetSessionId)
  ) {
    targetSessionId = null;
  }
  if (!targetSessionId && annotatorState.sessions.length > 0) {
    targetSessionId = annotatorState.sessions[0].id;
  }

  if (targetSessionId) {
    await loadAnnotationSession(targetSessionId, { allowFallback: false });
  } else {
    setActiveAnnotationSession(null);
    annotatorState.activeImageId = null;
    annotatorState.selectedAnnId = null;
    renderAnnotator();
  }
  updateAnnotatorTabCount();
}

async function loadAnnotationSession(sessionId, options) {
  let session;
  try {
    session = await api(
      withProject(`/api/annotations/sessions/${encodeURIComponent(sessionId)}`)
    );
  } catch (err) {
    if (options?.allowFallback !== false) {
      await loadAnnotatorState();
      return;
    }
    throw err;
  }
  setActiveAnnotationSession(session);
  const imgs = Array.isArray(session.images) ? session.images : [];
  if (options && options.selectImageId) {
    annotatorState.activeImageId = options.selectImageId;
  } else if (!imgs.some((img) => img.id === annotatorState.activeImageId)) {
    annotatorState.activeImageId = imgs.length > 0 ? imgs[0].id : null;
  }
  const activeImg = getActiveAnnotationImage();
  if (
    !activeImg ||
    !(activeImg.annotations || []).some((a) => a.id === annotatorState.selectedAnnId)
  ) {
    annotatorState.selectedAnnId = null;
  }
  renderAnnotator();
  updateAnnotatorTabCount();
}

async function ensureActiveSession() {
  if (annotatorState.activeSession) return annotatorState.activeSession;
  const created = await api(withProject('/api/annotations/sessions'), {
    method: 'POST',
    body: JSON.stringify({}),
  });
  setActiveAnnotationSession(created);
  annotatorState.activeImageId = null;
  annotatorState.selectedAnnId = null;
  const listRes = await api(withProject('/api/annotations/sessions'));
  annotatorState.sessions = Array.isArray(listRes.sessions) ? listRes.sessions : [];
  renderAnnotator();
  updateAnnotatorTabCount();
  return created;
}

async function createAnnotationSession() {
  await flushPendingAnnotationTextSave();
  const created = await api(withProject('/api/annotations/sessions'), {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const listRes = await api(withProject('/api/annotations/sessions'));
  annotatorState.sessions = Array.isArray(listRes.sessions) ? listRes.sessions : [];
  setActiveAnnotationSession(created);
  annotatorState.activeImageId = null;
  annotatorState.selectedAnnId = null;
  renderAnnotator();
  updateAnnotatorTabCount();
  showToast(`Created ${created.name}`);
}

async function onAnnotationSessionChange(sessionId) {
  if (!sessionId) return;
  await flushPendingAnnotationTextSave();
  annotatorState.selectedAnnId = null;
  annotatorState.activeImageId = null;
  await loadAnnotationSession(sessionId);
}

function startRenameAnnotationSession() {
  if (!annotatorState.activeSession) return;
  annotatorState.renamingSession = true;
  renderAnnotatorToolbar();
  const input = document.getElementById('ann-rename-input');
  if (input) {
    input.value = annotatorState.activeSession.name || '';
    input.focus();
    input.select();
  }
}

function cancelRenameAnnotationSession() {
  annotatorState.renamingSession = false;
  renderAnnotatorToolbar();
}

async function commitRenameAnnotationSession() {
  const input = document.getElementById('ann-rename-input');
  const nextName = input ? input.value.trim() : '';
  annotatorState.renamingSession = false;
  if (!nextName || !annotatorState.activeSession) {
    renderAnnotatorToolbar();
    return;
  }
  const updated = await api(
    withProject(`/api/annotations/sessions/${encodeURIComponent(annotatorState.activeSession.id)}`),
    {
      method: 'PATCH',
      body: JSON.stringify({ name: nextName }),
    }
  );
  setActiveAnnotationSession(updated);
  const listRes = await api(withProject('/api/annotations/sessions'));
  annotatorState.sessions = Array.isArray(listRes.sessions) ? listRes.sessions : [];
  renderAnnotatorToolbar();
}

function onAnnotationRenameKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    cancelRenameAnnotationSession();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    commitRenameAnnotationSession();
  }
}

async function handleDeleteAnnotationSession() {
  const session = annotatorState.activeSession;
  if (!session) return;
  if (annotatorState.pendingDeleteSessionId !== session.id) {
    annotatorState.pendingDeleteSessionId = session.id;
    clearTimeout(annotatorState.pendingDeleteSessionTimer);
    annotatorState.pendingDeleteSessionTimer = setTimeout(() => {
      annotatorState.pendingDeleteSessionId = null;
      renderAnnotatorToolbar();
    }, 3000);
    renderAnnotatorToolbar();
    showToast('Click Delete again within 3s to remove session');
    return;
  }
  clearTimeout(annotatorState.pendingDeleteSessionTimer);
  annotatorState.pendingDeleteSessionId = null;
  cancelAnnotationTextSaves((entry) => entry.sessionId === session.id);
  await api(withProject(`/api/annotations/sessions/${encodeURIComponent(session.id)}`), {
    method: 'DELETE',
  });
  setActiveAnnotationSession(null);
  annotatorState.activeImageId = null;
  annotatorState.selectedAnnId = null;
  showToast(`Deleted ${session.name}`);
  await loadAnnotatorState();
}

function copyAnnotationJsonPath() {
  const session = annotatorState.activeSession;
  if (!session) return;
  const relPath = session.jsonPath || `${state.files?.dir || '.cork'}/annotations/${session.id}/session.json`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(relPath).then(
      () => showToast(`Copied ${relPath}`),
      () => showToast(relPath)
    );
  } else {
    showToast(relPath);
  }
}

/* Capture Hotkey & Controls */
function formatBrowserHotkeyEvent(e) {
  const rawKey = e.key || '';
  const lower = rawKey.toLowerCase();
  if (['control', 'shift', 'alt', 'meta', 'os'].includes(lower)) {
    return null;
  }

  let mainKey = '';
  if (/^f([1-9]|1[0-2])$/i.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  } else if (/^[a-z]$/i.test(rawKey)) {
    mainKey = rawKey.toUpperCase();
  } else if (/^[0-9]$/.test(rawKey)) {
    mainKey = rawKey;
  } else if (e.code && /^Numpad[0-9]$/.test(e.code)) {
    mainKey = e.code;
  } else if (rawKey === ' ') {
    mainKey = 'Space';
  } else if (rawKey === 'PrintScreen') {
    mainKey = 'PrintScreen';
  } else if (rawKey === 'Pause') {
    mainKey = 'Pause';
  } else if (rawKey === 'Insert') {
    mainKey = 'Insert';
  } else if (rawKey === 'Delete') {
    mainKey = 'Delete';
  } else if (rawKey === 'Home') {
    mainKey = 'Home';
  } else if (rawKey === 'End') {
    mainKey = 'End';
  } else if (rawKey === 'PageUp') {
    mainKey = 'PageUp';
  } else if (rawKey === 'PageDown') {
    mainKey = 'PageDown';
  } else if (rawKey === '`') {
    mainKey = 'Backquote';
  } else if (rawKey === '-') {
    mainKey = 'Minus';
  } else if (rawKey === '=') {
    mainKey = 'Equal';
  } else if (rawKey === '[') {
    mainKey = 'BracketLeft';
  } else if (rawKey === ']') {
    mainKey = 'BracketRight';
  } else {
    return { error: `Unsupported key "${rawKey}". Try F1-F12, PrintScreen, or Ctrl+Shift+Key.` };
  }

  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Win');

  return { combo: [...mods, mainKey].join('+') };
}

function startRecordingCaptureHotkey() {
  annotatorState.recordingHotkey = true;
  renderAnnotatorToolbar();
}

async function onHotkeyRecorderKeydown(e) {
  if (!annotatorState.recordingHotkey) return false;
  e.preventDefault();
  e.stopPropagation();

  if (e.key === 'Escape') {
    annotatorState.recordingHotkey = false;
    renderAnnotatorToolbar();
    return true;
  }

  const parsed = formatBrowserHotkeyEvent(e);
  if (!parsed) return true; // modifier only, keep listening
  if (parsed.error) {
    showToast(parsed.error);
    return true;
  }

  annotatorState.recordingHotkey = false;
  try {
    const status = await api('/api/capture/config', {
      method: 'PATCH',
      body: JSON.stringify({ hotkey: parsed.combo }),
    });
    annotatorState.captureStatus = status;
    showToast(`Screenshot key set to ${status.config.hotkey}`);
  } catch (err) {
    showToast(err.message || 'Invalid hotkey');
  }
  renderAnnotatorToolbar();
  return true;
}

async function setCaptureTargetMode(target) {
  try {
    const status = await api('/api/capture/config', {
      method: 'PATCH',
      body: JSON.stringify({ target }),
    });
    annotatorState.captureStatus = status;
    renderAnnotatorToolbar();
  } catch (err) {
    showToast(err.message || 'Failed to update capture target');
  }
}

async function toggleGlobalCapture() {
  const armed = Boolean(annotatorState.captureStatus?.armed);
  if (armed) {
    const status = await api('/api/capture/stop', { method: 'POST', body: '{}' });
    annotatorState.captureStatus = status;
    renderAnnotatorToolbar();
    showToast('Global screenshot key stopped');
    return;
  }

  const session = await ensureActiveSession();
  try {
    const status = await api(withProject('/api/capture/start'), {
      method: 'POST',
      body: JSON.stringify({ sessionId: session.id }),
    });
    annotatorState.captureStatus = status;
    renderAnnotatorToolbar();
    showToast(`Armed ${status.config.hotkey} (${status.config.target}) — switch to any window to capture`);
  } catch (err) {
    showToast(err.message || 'Could not arm global hotkey');
  }
}

async function snapScreenshot() {
  const session = await ensureActiveSession();
  if (annotatorState.displayStream && annotatorState.displayVideo) {
    await captureFrameFromDisplayStream(session.id);
    return;
  }
  try {
    const res = await api(withProject('/api/capture/snap'), {
      method: 'POST',
      body: JSON.stringify({ sessionId: session.id }),
    });
    if (res.session) {
      setActiveAnnotationSession(res.session);
      annotatorState.activeImageId = res.image?.id || annotatorState.activeImageId;
      annotatorState.selectedAnnId = null;
      await refreshSessionsSummaryOnly();
      renderAnnotator();
      showToast(`Captured ${res.image?.filename || 'screenshot'}`);
    }
  } catch (err) {
    showToast(err.message || 'Screenshot capture failed');
  }
}

async function toggleDisplayShare() {
  if (annotatorState.displayStream) {
    stopDisplayShare();
    renderAnnotatorToolbar();
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    showToast('Browser screen sharing is unavailable here');
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const video = document.createElement('video');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    stream.getVideoTracks().forEach((track) => {
      track.addEventListener('ended', () => {
        stopDisplayShare();
        renderAnnotatorToolbar();
      });
    });
    annotatorState.displayStream = stream;
    annotatorState.displayVideo = video;
    renderAnnotatorToolbar();
    showToast('Screen share connected — click Snap to capture frames');
  } catch {
    showToast('Screen share cancelled');
  }
}

function stopDisplayShare() {
  if (annotatorState.displayStream) {
    annotatorState.displayStream.getTracks().forEach((t) => t.stop());
  }
  annotatorState.displayStream = null;
  annotatorState.displayVideo = null;
}

async function captureFrameFromDisplayStream(sessionId) {
  const video = annotatorState.displayVideo;
  if (!video || !video.videoWidth || !video.videoHeight) {
    showToast('Screen share stream is not ready');
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(video, 0, 0);
  const dataUrl = canvas.toDataURL('image/png');
  const res = await api(
    withProject(`/api/annotations/sessions/${encodeURIComponent(sessionId)}/images`),
    {
      method: 'POST',
      body: JSON.stringify({
        content: dataUrl,
        mime: 'image/png',
        width: canvas.width,
        height: canvas.height,
        source: 'display-share',
      }),
    }
  );
  if (res.session) {
    setActiveAnnotationSession(res.session);
    annotatorState.activeImageId = res.image?.id || annotatorState.activeImageId;
    annotatorState.selectedAnnId = null;
    await refreshSessionsSummaryOnly();
    renderAnnotator();
    showToast(`Captured ${res.image?.filename || 'frame'}`);
  }
}

async function refreshSessionsSummaryOnly() {
  try {
    const listRes = await api(withProject('/api/annotations/sessions'));
    annotatorState.sessions = Array.isArray(listRes.sessions) ? listRes.sessions : [];
    updateAnnotatorTabCount();
  } catch {
    // ignore transient error
  }
}

/* Image Import, Paste, Drag-and-Drop & Navigation */
function triggerAnnotatorFileImport() {
  const input = document.getElementById('ann-file-input');
  if (input) {
    input.value = '';
    input.click();
  }
}

async function handleAnnotatorFileInput(inputEl) {
  const files = inputEl && inputEl.files ? [...inputEl.files] : [];
  if (files.length === 0) return;
  await uploadAnnotationImageFiles(files, 'upload');
  inputEl.value = '';
}

async function uploadAnnotationImageFiles(files, sourceLabel) {
  const imageFiles = files.filter((f) => f && (!f.type || f.type.startsWith('image/')));
  if (imageFiles.length === 0) {
    showToast('Please drop or paste an image file');
    return;
  }
  const session = await ensureActiveSession();
  let lastSession = null;
  let lastImageId = null;
  for (const file of imageFiles) {
    const fd = new FormData();
    fd.append('file', file, file.name || 'image.png');
    fd.append('source', sourceLabel || 'upload');
    const res = await fetch(
      withProject(`/api/annotations/sessions/${encodeURIComponent(session.id)}/images`),
      { method: 'POST', body: fd }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || `Failed to upload ${file.name}`);
      continue;
    }
    if (data.session) lastSession = data.session;
    if (data.image) lastImageId = data.image.id;
  }
  if (lastSession) {
    setActiveAnnotationSession(lastSession);
    if (lastImageId) annotatorState.activeImageId = lastImageId;
    annotatorState.selectedAnnId = null;
    await refreshSessionsSummaryOnly();
    renderAnnotator();
    showToast(`Added ${imageFiles.length} image(s)`);
  }
}

function selectAnnotationImage(imageId) {
  void flushPendingAnnotationTextSave();
  annotatorState.activeImageId = imageId;
  annotatorState.selectedAnnId = null;
  renderAnnotator();
}

function stepAnnotationImage(delta) {
  const session = annotatorState.activeSession;
  if (!session || !Array.isArray(session.images) || session.images.length === 0) return;
  const idx = session.images.findIndex((i) => i.id === annotatorState.activeImageId);
  const currentIdx = idx === -1 ? 0 : idx;
  const nextIdx = (currentIdx + delta + session.images.length) % session.images.length;
  selectAnnotationImage(session.images[nextIdx].id);
}

async function deleteCurrentAnnotationImage() {
  const session = annotatorState.activeSession;
  const img = getActiveAnnotationImage();
  if (!session || !img) return;
  const imgs = session.images || [];
  const idx = imgs.findIndex((i) => i.id === img.id);
  cancelAnnotationTextSaves((entry) => entry.sessionId === session.id && entry.imgId === img.id);
  const res = await api(
    withProject(
      `/api/annotations/sessions/${encodeURIComponent(session.id)}/images/${encodeURIComponent(img.id)}`
    ),
    { method: 'DELETE' }
  );
  setActiveAnnotationSession(res.session || session);
  const nextImgs = annotatorState.activeSession.images || [];
  if (nextImgs.length === 0) {
    annotatorState.activeImageId = null;
  } else {
    annotatorState.activeImageId = nextImgs[Math.min(idx, nextImgs.length - 1)].id;
  }
  annotatorState.selectedAnnId = null;
  await refreshSessionsSummaryOnly();
  renderAnnotator();
}

/* Pointer Gesture State Machine (Click = Point + Textblock, Hold & Drag = Bounding Box + Textblock) */
function clientToNaturalPx(clientX, clientY) {
  const imgEl = document.getElementById('ann-stage-img');
  const activeImg = getActiveAnnotationImage();
  if (!imgEl || !activeImg) return null;
  const rect = imgEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const natW = imgEl.naturalWidth || activeImg.width || rect.width;
  const natH = imgEl.naturalHeight || activeImg.height || rect.height;
  const rawX = ((clientX - rect.left) / rect.width) * natW;
  const rawY = ((clientY - rect.top) / rect.height) * natH;
  return {
    x: Math.round(Math.max(0, Math.min(natW, rawX))),
    y: Math.round(Math.max(0, Math.min(natH, rawY))),
    natW,
    natH,
  };
}

function getSvgScaleFactor() {
  const imgEl = document.getElementById('ann-stage-img');
  const activeImg = getActiveAnnotationImage();
  if (!imgEl || !activeImg) return 1;
  const rect = imgEl.getBoundingClientRect();
  const natW = imgEl.naturalWidth || activeImg.width || rect.width;
  if (rect.width <= 0) return 1;
  return Math.max(0.5, natW / rect.width);
}

function onStagePointerDown(e) {
  if (e.button !== 0) return;
  const shapeEl = e.target.closest?.('[data-ann-id]');
  if (shapeEl) {
    e.stopPropagation();
    const annId = shapeEl.getAttribute('data-ann-id');
    selectAnnotationAndOpenPopover(annId);
    return;
  }

  const pt = clientToNaturalPx(e.clientX, e.clientY);
  if (!pt) return;
  const svg = document.getElementById('ann-stage-svg');
  if (svg && typeof svg.setPointerCapture === 'function') {
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic event capture errors
    }
  }
  annotatorState.dragState = {
    pointerId: e.pointerId,
    startPx: pt,
    currentPx: pt,
    startClient: { x: e.clientX, y: e.clientY },
    moved: false,
  };
}

function onStagePointerMove(e) {
  const drag = annotatorState.dragState;
  if (!drag || drag.pointerId !== e.pointerId) return;
  const distScreen = Math.hypot(e.clientX - drag.startClient.x, e.clientY - drag.startClient.y);
  if (distScreen >= ANN_DRAG_THRESHOLD_PX) {
    drag.moved = true;
  }
  const pt = clientToNaturalPx(e.clientX, e.clientY);
  if (pt) {
    drag.currentPx = pt;
  }
  if (drag.moved) {
    renderDraftBoxOverlay();
  }
}

async function onStagePointerUp(e) {
  const drag = annotatorState.dragState;
  if (!drag || drag.pointerId !== e.pointerId) return;
  annotatorState.dragState = null;

  const svg = document.getElementById('ann-stage-svg');
  if (svg && typeof svg.releasePointerCapture === 'function') {
    try {
      svg.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  }

  const endPt = clientToNaturalPx(e.clientX, e.clientY) || drag.currentPx;
  const distScreen = Math.hypot(e.clientX - drag.startClient.x, e.clientY - drag.startClient.y);
  const draftEl = document.getElementById('ann-draft-box');
  if (draftEl) draftEl.remove();

  const session = annotatorState.activeSession;
  const img = getActiveAnnotationImage();
  if (!session || !img) return;

  await flushPendingAnnotationTextSave();

  let payload;
  if (drag.moved || distScreen >= ANN_DRAG_THRESHOLD_PX) {
    const x1 = Math.min(drag.startPx.x, endPt.x);
    const y1 = Math.min(drag.startPx.y, endPt.y);
    const x2 = Math.max(drag.startPx.x, endPt.x);
    const y2 = Math.max(drag.startPx.y, endPt.y);
    const w = Math.max(2, x2 - x1);
    const h = Math.max(2, y2 - y1);
    payload = { kind: 'box', x: x1, y: y1, w, h, text: '' };
  } else {
    payload = { kind: 'point', x: drag.startPx.x, y: drag.startPx.y, text: '' };
  }

  const res = await api(
    withProject(
      `/api/annotations/sessions/${encodeURIComponent(session.id)}/images/${encodeURIComponent(img.id)}/annotations`
    ),
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  if (res.session) setActiveAnnotationSession(res.session);
  annotatorState.selectedAnnId = res.annotation?.id || null;
  await refreshSessionsSummaryOnly();
  renderAnnotator();
  openAnnotationPopover(true);
}

function renderDraftBoxOverlay() {
  const svg = document.getElementById('ann-stage-svg');
  const drag = annotatorState.dragState;
  if (!svg || !drag) return;
  let draft = document.getElementById('ann-draft-box');
  if (!draft) {
    draft = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    draft.setAttribute('id', 'ann-draft-box');
    draft.setAttribute('class', 'ann-draft-rect');
    svg.appendChild(draft);
  }
  const x = Math.min(drag.startPx.x, drag.currentPx.x);
  const y = Math.min(drag.startPx.y, drag.currentPx.y);
  const w = Math.max(1, Math.abs(drag.currentPx.x - drag.startPx.x));
  const h = Math.max(1, Math.abs(drag.currentPx.y - drag.startPx.y));
  const scale = getSvgScaleFactor();
  draft.setAttribute('x', String(x));
  draft.setAttribute('y', String(y));
  draft.setAttribute('width', String(w));
  draft.setAttribute('height', String(h));
  draft.setAttribute('stroke-width', String(2 * scale));
  draft.setAttribute('stroke-dasharray', `${6 * scale} ${4 * scale}`);
}

/* Annotation Selection & Floating Textblock Popover */
function selectAnnotationAndOpenPopover(annId) {
  if (annotatorState.selectedAnnId && annotatorState.selectedAnnId !== annId) {
    void flushPendingAnnotationTextSave();
  }
  annotatorState.selectedAnnId = annId;
  renderAnnotatorStage();
  renderAnnotatorSidebar();
  openAnnotationPopover(true);
}

function closeAnnotationPopover() {
  void flushPendingAnnotationTextSave();
  annotatorState.selectedAnnId = null;
  annotatorState.popoverAnnKey = null;
  const pop = document.getElementById('ann-popover');
  if (pop) pop.classList.remove('open');
  renderAnnotatorStage();
  renderAnnotatorSidebar();
}

function openAnnotationPopover(shouldFocus) {
  const pop = document.getElementById('ann-popover');
  const viewport = document.getElementById('ann-viewport');
  const imgEl = document.getElementById('ann-stage-img');
  const session = annotatorState.activeSession;
  const activeImg = getActiveAnnotationImage();
  const ann = getSelectedAnnotation();
  if (!pop || !viewport || !imgEl || !session || !activeImg || !ann) {
    annotatorState.popoverAnnKey = null;
    if (pop) pop.classList.remove('open');
    return;
  }

  const annKey = makeAnnotationTextKey(session.id, activeImg.id, ann.id);
  const isSameAnn = pop.classList.contains('open') && annotatorState.popoverAnnKey === annKey;
  const coordsEl = document.getElementById('ann-popover-coords');
  const textarea = document.getElementById('ann-popover-text');
  const isEditingThisTextarea =
    isSameAnn && Boolean(textarea && document.activeElement === textarea);

  if (coordsEl) {
    coordsEl.textContent =
      ann.kind === 'box'
        ? `box (${ann.x}, ${ann.y}) ${ann.w}×${ann.h}`
        : `point (${ann.x}, ${ann.y})`;
  }
  if (textarea && !isEditingThisTextarea) {
    const pending = annKey ? annotatorState.textSaves.get(annKey) : null;
    const nextVal = pending ? pending.latestText : (ann.text || '');
    if (textarea.value !== nextVal) {
      textarea.value = nextVal;
    }
  }

  annotatorState.popoverAnnKey = annKey;
  pop.classList.add('open');
  updatePopoverSaveStatus(annKey);
  positionAnnotationPopover(ann, activeImg, imgEl, viewport, pop);
  if (shouldFocus && textarea && document.activeElement !== textarea) {
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }
}

function positionAnnotationPopover(ann, activeImg, imgEl, viewport, pop) {
  const vpRect = viewport.getBoundingClientRect();
  const imgRect = imgEl.getBoundingClientRect();
  const natW = imgEl.naturalWidth || activeImg.width || imgRect.width || 1;
  const natH = imgEl.naturalHeight || activeImg.height || imgRect.height || 1;

  const anchorPxX = ann.kind === 'box' ? ann.x + (ann.w || 0) : ann.x;
  const anchorPxY = ann.kind === 'box' ? ann.y + (ann.h || 0) : ann.y;

  const anchorScreenX = imgRect.left - vpRect.left + (anchorPxX / natW) * imgRect.width;
  const anchorScreenY = imgRect.top - vpRect.top + (anchorPxY / natH) * imgRect.height;

  const popW = pop.offsetWidth || 280;
  const popH = pop.offsetHeight || 165;
  const left = Math.max(10, Math.min(vpRect.width - popW - 10, anchorScreenX + 12));
  const top = Math.max(10, Math.min(vpRect.height - popH - 10, anchorScreenY + 12));
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function updateSidebarAnnotationPreview(annId, text) {
  const itemTextEl =
    typeof document.querySelector === 'function'
      ? document.querySelector(`.ann-item[data-ann-sidebar-id="${annId}"] .ann-item-text`)
      : null;
  if (!itemTextEl) {
    renderAnnotatorSidebar();
    return;
  }
  const noteText = (text || '').trim();
  itemTextEl.classList.toggle('empty', !noteText);
  itemTextEl.textContent = noteText || 'Click to add note...';
}

function onAnnotationTextInput() {
  const ann = getSelectedAnnotation();
  const textarea = document.getElementById('ann-popover-text');
  const sessionId = annotatorState.activeSession?.id;
  const imgId = getActiveAnnotationImage()?.id;
  const key = makeAnnotationTextKey(sessionId, imgId, ann?.id);
  if (!ann || !textarea || !key) return;

  const nextText = textarea.value;
  ann.text = nextText;
  annotatorState.popoverAnnKey = key;
  updateSidebarAnnotationPreview(ann.id, nextText);

  let entry = annotatorState.textSaves.get(key);
  if (!entry || entry.cancelled) {
    entry = {
      sessionId,
      imgId,
      annId: ann.id,
      latestText: nextText,
      revision: 0,
      ackedRevision: 0,
      timer: null,
      inFlight: false,
      inFlightPromise: null,
      hasError: false,
      cancelled: false,
    };
    annotatorState.textSaves.set(key, entry);
  }
  entry.latestText = nextText;
  entry.revision += 1;
  entry.hasError = false;
  entry.cancelled = false;

  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void drainAnnotationTextSave(key);
  }, 250);
  updatePopoverSaveStatus(key);
}

function onAnnotationTextKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    closeAnnotationPopover();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeAnnotationPopover();
  }
}

function flushPendingAnnotationTextSave() {
  const promises = [];
  for (const [key, entry] of annotatorState.textSaves.entries()) {
    if (entry.cancelled) continue;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.inFlight || entry.revision !== entry.ackedRevision) {
      promises.push(drainAnnotationTextSave(key));
    }
  }
  if (promises.length === 0) return Promise.resolve();
  return Promise.all(promises).then(() => undefined);
}

function drainAnnotationTextSave(key) {
  const entry = annotatorState.textSaves.get(key);
  if (!entry || entry.cancelled) return Promise.resolve();
  if (entry.inFlight && entry.inFlightPromise) return entry.inFlightPromise;
  if (entry.revision === entry.ackedRevision) {
    if (!entry.timer && !entry.hasError) {
      annotatorState.textSaves.delete(key);
    }
    updatePopoverSaveStatus(key);
    return Promise.resolve();
  }

  entry.inFlight = true;
  updatePopoverSaveStatus(key);

  const runPromise = (async () => {
    try {
      while (!entry.cancelled && entry.revision !== entry.ackedRevision) {
        const sentRevision = entry.revision;
        const textToSend = entry.latestText;
        const res = await api(
          withProject(
            `/api/annotations/sessions/${encodeURIComponent(entry.sessionId)}/images/${encodeURIComponent(entry.imgId)}/annotations/${encodeURIComponent(entry.annId)}`
          ),
          {
            method: 'PATCH',
            body: JSON.stringify({ text: textToSend }),
          }
        );
        if (entry.cancelled) return;
        entry.ackedRevision = sentRevision;
        entry.hasError = false;

        if (annotatorState.activeSession?.id === entry.sessionId) {
          const match = findAnnotationInSession(
            annotatorState.activeSession,
            entry.imgId,
            entry.annId
          );
          if (match) {
            if (res.annotation?.updatedAt) {
              match.ann.updatedAt = res.annotation.updatedAt;
            }
            if (entry.revision === sentRevision) {
              match.ann.text = textToSend;
            }
          }
          if (res.session?.updatedAt) {
            annotatorState.activeSession.updatedAt = res.session.updatedAt;
          }
        }

        if (entry.revision !== sentRevision && entry.timer) {
          break;
        }
      }
    } catch {
      if (!entry.cancelled) {
        entry.hasError = true;
        updatePopoverSaveStatus(key);
      }
    } finally {
      entry.inFlight = false;
      entry.inFlightPromise = null;
      if (!entry.cancelled && !entry.hasError && !entry.timer && entry.revision === entry.ackedRevision) {
        annotatorState.textSaves.delete(key);
      }
      if (!entry.cancelled) {
        updatePopoverSaveStatus(key);
      }
    }
  })();

  entry.inFlightPromise = runPromise;
  return runPromise;
}

async function deleteAnnotationById(annId) {
  const session = annotatorState.activeSession;
  const img = getActiveAnnotationImage();
  const targetId = annId || annotatorState.selectedAnnId;
  if (!session || !img || !targetId) return;
  cancelAnnotationTextSaves(
    (entry) => entry.sessionId === session.id && entry.imgId === img.id && entry.annId === targetId
  );
  const res = await api(
    withProject(
      `/api/annotations/sessions/${encodeURIComponent(session.id)}/images/${encodeURIComponent(img.id)}/annotations/${encodeURIComponent(targetId)}`
    ),
    { method: 'DELETE' }
  );
  if (res.session) setActiveAnnotationSession(res.session);
  if (annotatorState.selectedAnnId === targetId) {
    annotatorState.selectedAnnId = null;
    annotatorState.popoverAnnKey = null;
  }
  await refreshSessionsSummaryOnly();
  renderAnnotator();
}

async function createTaskFromAnnotationImage() {
  const session = annotatorState.activeSession;
  if (!session) return;
  const img = getActiveAnnotationImage();
  if (!img) {
    showToast('Capture or import an image first');
    return;
  }
  await flushPendingAnnotationTextSave();
  const res = await api(
    withProject(`/api/annotations/sessions/${encodeURIComponent(session.id)}/create-task`),
    {
      method: 'POST',
      body: JSON.stringify({ imageId: img.id }),
    }
  );
  if (res.session) setActiveAnnotationSession(res.session);
  await Promise.all([loadBoard(), loadProjects(), refreshSessionsSummaryOnly()]);
  renderAnnotator();
  showToast(`Created task ${res.task?.id || ''} from ${img.filename}`);
}

/* Rendering */
function renderAnnotator() {
  renderAnnotatorToolbar();
  renderAnnotatorNavBar();
  renderAnnotatorStage();
  renderAnnotatorSidebar();
  renderAnnotatorFilmstrip();
}

function renderAnnotatorToolbar() {
  const selectEl = document.getElementById('ann-session-select');
  const renameInput = document.getElementById('ann-rename-input');
  const renameBtn = document.getElementById('ann-rename-btn');
  const deleteBtn = document.getElementById('ann-delete-session-btn');
  const jsonChip = document.getElementById('ann-json-chip');
  const hotkeyBtn = document.getElementById('ann-hotkey-btn');
  const armBtn = document.getElementById('ann-arm-btn');
  const armLabel = document.getElementById('ann-arm-label');
  const shareBtn = document.getElementById('ann-share-btn');
  const createTaskBtn = document.getElementById('ann-create-task-btn');

  if (selectEl) {
    if (annotatorState.sessions.length === 0) {
      selectEl.innerHTML = '<option value="">No sessions yet</option>';
      selectEl.disabled = true;
    } else {
      selectEl.disabled = false;
      selectEl.innerHTML = annotatorState.sessions
        .map(
          (s) =>
            `<option value="${esc(s.id)}" ${annotatorState.activeSession?.id === s.id ? 'selected' : ''}>${esc(s.name)} (${s.imageCount})</option>`
        )
        .join('');
    }
    selectEl.style.display = annotatorState.renamingSession ? 'none' : 'inline-block';
  }

  if (renameInput) {
    renameInput.style.display = annotatorState.renamingSession ? 'inline-block' : 'none';
  }
  if (renameBtn) {
    renameBtn.disabled = !annotatorState.activeSession;
  }
  if (deleteBtn) {
    deleteBtn.disabled = !annotatorState.activeSession;
    const confirming =
      annotatorState.activeSession &&
      annotatorState.pendingDeleteSessionId === annotatorState.activeSession.id;
    deleteBtn.textContent = confirming ? 'Confirm' : 'Delete';
    deleteBtn.classList.toggle('btn-danger', Boolean(confirming));
  }
  if (jsonChip) {
    if (annotatorState.activeSession) {
      const rel =
        annotatorState.activeSession.jsonPath ||
        `${state.files?.dir || '.cork'}/annotations/${annotatorState.activeSession.id}/session.json`;
      jsonChip.textContent = rel;
      jsonChip.title = `Copy JSON path: ${rel}`;
      jsonChip.style.display = 'inline-block';
    } else {
      jsonChip.style.display = 'none';
    }
  }

  const cap = annotatorState.captureStatus;
  const hotkey = cap?.config?.hotkey || 'F9';
  const target = cap?.config?.target || 'screen';
  const armed = Boolean(cap?.armed);

  if (hotkeyBtn) {
    hotkeyBtn.classList.toggle('recording', annotatorState.recordingHotkey);
    hotkeyBtn.innerHTML = annotatorState.recordingHotkey
      ? '<span class="ann-hotkey-label">Press key...</span> <kbd>Esc</kbd>'
      : `<span class="ann-hotkey-label">Key:</span> <kbd>${esc(hotkey)}</kbd>`;
  }

  document.querySelectorAll('[data-cap-target]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.capTarget === target);
  });

  if (armBtn && armLabel) {
    armBtn.classList.toggle('armed', armed);
    if (cap && !cap.globalHotkeySupported) {
      armBtn.disabled = true;
      armBtn.title = 'Global hotkey listener is supported on Windows; use Snap or Share Screen here';
      armLabel.textContent = 'Windows only';
    } else {
      armBtn.disabled = false;
      armBtn.title = armed
        ? `Stop listening for ${hotkey}`
        : `Listen globally for ${hotkey} even when another window is focused`;
      armLabel.textContent = armed ? `Armed (${hotkey})` : 'Arm Hotkey';
    }
  }

  if (shareBtn) {
    const sharing = Boolean(annotatorState.displayStream);
    shareBtn.classList.toggle('sharing', sharing);
    shareBtn.textContent = sharing ? 'Stop Share' : 'Share Screen';
  }

  if (createTaskBtn) {
    createTaskBtn.disabled = !getActiveAnnotationImage();
  }
}

function renderAnnotatorNavBar() {
  const session = annotatorState.activeSession;
  const imgs = session?.images || [];
  const activeImg = getActiveAnnotationImage();
  const idx = activeImg ? imgs.findIndex((i) => i.id === activeImg.id) : -1;

  const prevBtn = document.getElementById('ann-prev-btn');
  const nextBtn = document.getElementById('ann-next-btn');
  const counterEl = document.getElementById('ann-img-counter');
  const metaEl = document.getElementById('ann-img-meta');
  const delImgBtn = document.getElementById('ann-delete-img-btn');

  if (prevBtn) prevBtn.disabled = imgs.length <= 1;
  if (nextBtn) nextBtn.disabled = imgs.length <= 1;
  if (delImgBtn) delImgBtn.disabled = !activeImg;
  if (counterEl) {
    counterEl.textContent = activeImg ? `${idx + 1} / ${imgs.length}` : '0 / 0';
  }
  if (metaEl) {
    metaEl.textContent = activeImg
      ? `${activeImg.filename} · ${activeImg.width || '?'}×${activeImg.height || '?'}`
      : 'No screenshot selected';
  }
}

function renderAnnotatorStage() {
  const emptyEl = document.getElementById('ann-empty-state');
  const stageInner = document.getElementById('ann-stage-inner');
  const imgEl = document.getElementById('ann-stage-img');
  const svgEl = document.getElementById('ann-stage-svg');
  const popEl = document.getElementById('ann-popover');
  const session = annotatorState.activeSession;
  const activeImg = getActiveAnnotationImage();

  if (!session || !activeImg) {
    annotatorState.popoverAnnKey = null;
    if (emptyEl) emptyEl.style.display = 'block';
    if (stageInner) stageInner.style.display = 'none';
    if (popEl) popEl.classList.remove('open');
    return;
  }

  if (emptyEl) emptyEl.style.display = 'none';
  if (stageInner) stageInner.style.display = 'inline-block';

  const imgSrc = withProject(
    `/api/annotations/sessions/${encodeURIComponent(session.id)}/images/${encodeURIComponent(activeImg.filename)}`
  );
  if (imgEl && imgEl.getAttribute('data-loaded-src') !== imgSrc) {
    imgEl.setAttribute('data-loaded-src', imgSrc);
    imgEl.src = imgSrc;
  }

  if (!svgEl) return;
  const natW = imgEl?.naturalWidth || activeImg.width || 1000;
  const natH = imgEl?.naturalHeight || activeImg.height || 700;
  svgEl.setAttribute('viewBox', `0 0 ${natW} ${natH}`);

  const scale = getSvgScaleFactor();
  const rPin = 11 * scale;
  const strokeW = 2.2 * scale;
  const fontSize = 11 * scale;

  const anns = activeImg.annotations || [];
  svgEl.innerHTML = anns
    .map((ann, index) => {
      const num = index + 1;
      const isSelected = ann.id === annotatorState.selectedAnnId;
      const cls = `ann-shape${isSelected ? ' selected' : ''}`;
      if (ann.kind === 'box') {
        const bx = ann.x;
        const by = ann.y;
        const bw = ann.w || 1;
        const bh = ann.h || 1;
        const badgeR = 10 * scale;
        const badgeCx = Math.max(badgeR, bx + badgeR);
        const badgeCy = Math.max(badgeR, by - badgeR > 0 ? by : by + badgeR);
        return `
          <g class="${cls}" data-ann-id="${esc(ann.id)}">
            <rect class="ann-box-rect" x="${bx}" y="${by}" width="${bw}" height="${bh}" stroke-width="${strokeW}" rx="${2 * scale}" />
            <circle class="ann-badge-bg" cx="${badgeCx}" cy="${badgeCy}" r="${badgeR}" stroke-width="${1.5 * scale}" />
            <text class="ann-badge-text" x="${badgeCx}" y="${badgeCy}" font-size="${fontSize}">${num}</text>
          </g>
        `;
      }
      return `
        <g class="${cls}" data-ann-id="${esc(ann.id)}">
          <circle class="ann-point-circle" cx="${ann.x}" cy="${ann.y}" r="${rPin}" stroke-width="${2 * scale}" />
          <text class="ann-badge-text" x="${ann.x}" y="${ann.y}" font-size="${fontSize}">${num}</text>
        </g>
      `;
    })
    .join('');

  if (annotatorState.selectedAnnId && getSelectedAnnotation()) {
    openAnnotationPopover(false);
  } else {
    annotatorState.popoverAnnKey = null;
    if (popEl) popEl.classList.remove('open');
  }
}

function renderAnnotatorSidebar() {
  const listEl = document.getElementById('ann-sidebar-list');
  const countEl = document.getElementById('ann-sidebar-count');
  const activeImg = getActiveAnnotationImage();
  const anns = activeImg?.annotations || [];

  if (countEl) countEl.textContent = String(anns.length);
  if (!listEl) return;

  if (!activeImg) {
    listEl.innerHTML = '<div class="ann-list-empty">Capture or import a screenshot to begin annotating.</div>';
    return;
  }
  if (anns.length === 0) {
    listEl.innerHTML =
      '<div class="ann-list-empty">Single-click anywhere on the image for a point note, or press &amp; hold + drag for a bounding box.</div>';
    return;
  }

  listEl.innerHTML = anns
    .map((ann, idx) => {
      const selected = ann.id === annotatorState.selectedAnnId;
      const coordText =
        ann.kind === 'box'
          ? `box (${ann.x}, ${ann.y}) ${ann.w}×${ann.h}`
          : `point (${ann.x}, ${ann.y})`;
      const noteText = (ann.text || '').trim();
      return `
        <div class="ann-item${selected ? ' selected' : ''}" data-ann-sidebar-id="${esc(ann.id)}" onclick="selectAnnotationAndOpenPopover('${esc(ann.id)}')">
          <div class="ann-item-head">
            <span class="ann-item-title">
              <span class="ann-item-num">${idx + 1}</span>
              <span>${ann.kind === 'box' ? 'Box' : 'Point'}</span>
              ${ann.taskId ? `<span class="badge badge-type">${esc(ann.taskId)}</span>` : ''}
            </span>
            <button type="button" class="btn btn-icon" title="Delete annotation" onclick="event.stopPropagation(); deleteAnnotationById('${esc(ann.id)}')">×</button>
          </div>
          <div class="ann-item-coords">${esc(coordText)}</div>
          <div class="ann-item-text${noteText ? '' : ' empty'}">${esc(noteText || 'Click to add note...')}</div>
        </div>
      `;
    })
    .join('');
}

function renderAnnotatorFilmstrip() {
  const stripEl = document.getElementById('ann-filmstrip');
  const session = annotatorState.activeSession;
  if (!stripEl) return;

  const imgs = session?.images || [];
  if (imgs.length === 0) {
    stripEl.innerHTML =
      '<div style="color:var(--muted);font-size:12px;">No images in this session yet — press your hotkey, click Snap, paste (Ctrl+V), or drop images above.</div>';
    return;
  }

  const activeImg = getActiveAnnotationImage();
  stripEl.innerHTML = imgs
    .map((img, idx) => {
      const active = activeImg && img.id === activeImg.id;
      const src = withProject(
        `/api/annotations/sessions/${encodeURIComponent(session.id)}/images/${encodeURIComponent(img.filename)}`
      );
      const count = (img.annotations || []).length;
      return `
        <button type="button" class="ann-thumb${active ? ' active' : ''}" title="${esc(img.filename)}" onclick="selectAnnotationImage('${esc(img.id)}')">
          <img src="${esc(src)}" alt="${esc(img.filename)}" />
          <span class="ann-thumb-index">${idx + 1}</span>
          ${count > 0 ? `<span class="ann-thumb-badge">${count}</span>` : ''}
        </button>
      `;
    })
    .join('');
}

/* Global & SSE Hooks */
function attachAnnotatorDomListeners() {
  if (annotatorState.listenersAttached) return;
  annotatorState.listenersAttached = true;

  const svg = document.getElementById('ann-stage-svg');
  if (svg) {
    svg.addEventListener('pointerdown', onStagePointerDown);
    svg.addEventListener('pointermove', onStagePointerMove);
    svg.addEventListener('pointerup', onStagePointerUp);
    svg.addEventListener('pointercancel', onStagePointerUp);
  }

  const imgEl = document.getElementById('ann-stage-img');
  if (imgEl) {
    imgEl.addEventListener('load', () => {
      renderAnnotatorStage();
    });
  }

  const viewport = document.getElementById('ann-viewport');
  if (viewport) {
    viewport.addEventListener('dragover', (e) => {
      e.preventDefault();
      viewport.classList.add('drag-file-over');
    });
    viewport.addEventListener('dragleave', () => {
      viewport.classList.remove('drag-file-over');
    });
    viewport.addEventListener('drop', (e) => {
      e.preventDefault();
      viewport.classList.remove('drag-file-over');
      const files = e.dataTransfer?.files ? [...e.dataTransfer.files] : [];
      if (files.length > 0) void uploadAnnotationImageFiles(files, 'drop');
    });
  }

  document.addEventListener('paste', (e) => {
    if (activeTab !== 'annotator') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const items = e.clipboardData?.items ? [...e.clipboardData.items] : [];
    const files = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void uploadAnnotationImageFiles(files, 'paste');
    }
  });
}

function handleAnnotatorSseEvent(e) {
  let payload = null;
  try {
    payload = JSON.parse(e.data || '{}');
  } catch {
    return;
  }
  if (!payload) return;

  if (payload.action === 'capture-status' && payload.status) {
    annotatorState.captureStatus = payload.status;
    if (activeTab === 'annotator') renderAnnotatorToolbar();
    return;
  }
  if (payload.action === 'capture-error' && payload.error) {
    showToast(`Capture error: ${payload.error}`);
    return;
  }

  if (payload.action === 'annotation-updated') {
    if (activeTab !== 'annotator' || annotatorState.activeSession?.id !== payload.sessionId) {
      return;
    }
    if (payload.imageId && payload.annotation?.id) {
      const match = findAnnotationInSession(
        annotatorState.activeSession,
        payload.imageId,
        payload.annotation.id
      );
      if (match) {
        const remote = payload.annotation;
        const ann = match.ann;
        const key = makeAnnotationTextKey(payload.sessionId, payload.imageId, remote.id);
        const hasLocalEdit =
          (key && annotatorState.textSaves.has(key)) ||
          (annotatorState.popoverAnnKey === key &&
            document.activeElement?.id === 'ann-popover-text');

        if (hasLocalEdit) {
          if (typeof remote.x === 'number') ann.x = remote.x;
          if (typeof remote.y === 'number') ann.y = remote.y;
          if (typeof remote.w === 'number') ann.w = remote.w;
          if (typeof remote.h === 'number') ann.h = remote.h;
          if (typeof remote.nx === 'number') ann.nx = remote.nx;
          if (typeof remote.ny === 'number') ann.ny = remote.ny;
          if (typeof remote.nw === 'number') ann.nw = remote.nw;
          if (typeof remote.nh === 'number') ann.nh = remote.nh;
          if ('taskId' in remote) ann.taskId = remote.taskId;
          if (remote.updatedAt) ann.updatedAt = remote.updatedAt;
          return;
        }

        const geomChanged =
          ann.x !== remote.x ||
          ann.y !== remote.y ||
          ann.w !== remote.w ||
          ann.h !== remote.h ||
          ann.nx !== remote.nx ||
          ann.ny !== remote.ny ||
          ann.nw !== remote.nw ||
          ann.nh !== remote.nh;
        const metaChanged = (ann.taskId || null) !== (remote.taskId || null);
        const textChanged = (ann.text || '') !== (remote.text || '');

        Object.assign(ann, remote);

        if (!geomChanged && !metaChanged && !textChanged) {
          return;
        }

        const activeImg = getActiveAnnotationImage();
        if (activeImg && activeImg.id === payload.imageId) {
          if (geomChanged) {
            renderAnnotatorStage();
          } else if (annotatorState.selectedAnnId === remote.id) {
            openAnnotationPopover(false);
          }
          if (textChanged || metaChanged || geomChanged) {
            if (!geomChanged && !metaChanged && textChanged) {
              updateSidebarAnnotationPreview(remote.id, remote.text || '');
            } else {
              renderAnnotatorSidebar();
            }
          }
        }
        return;
      }
    }
    void loadAnnotationSession(payload.sessionId);
    return;
  }

  if (payload.action === 'annotation-deleted' && payload.sessionId) {
    cancelAnnotationTextSaves(
      (entry) =>
        entry.sessionId === payload.sessionId &&
        (!payload.imageId || entry.imgId === payload.imageId) &&
        (!payload.annotationId || entry.annId === payload.annotationId)
    );
  } else if (payload.action === 'image-deleted' && payload.sessionId) {
    cancelAnnotationTextSaves(
      (entry) =>
        entry.sessionId === payload.sessionId &&
        (!payload.imageId || entry.imgId === payload.imageId)
    );
  } else if (payload.action === 'session-deleted' && payload.sessionId) {
    cancelAnnotationTextSaves((entry) => entry.sessionId === payload.sessionId);
  }

  void refreshSessionsSummaryOnly();

  if (payload.action === 'image-added' && payload.sessionId) {
    const isTypingNote = document.activeElement?.id === 'ann-popover-text';
    if (annotatorState.activeSession?.id === payload.sessionId) {
      const nextImgId = !isTypingNote && payload.image?.id ? payload.image.id : undefined;
      void loadAnnotationSession(payload.sessionId, nextImgId ? { selectImageId: nextImgId } : undefined);
      if (isTypingNote && payload.image?.filename) {
        showToast(`Captured ${payload.image.filename} into session`);
      }
    } else if (activeTab === 'annotator') {
      void loadAnnotatorState(payload.sessionId);
    }
    return;
  }

  if (payload.action === 'fs-changed') {
    if (activeTab === 'annotator' && document.activeElement?.id !== 'ann-popover-text') {
      void loadAnnotatorState();
    }
    return;
  }

  if (activeTab === 'annotator' && !annotatorState.activeSession && payload.action === 'session-created') {
    void loadAnnotatorState(payload.sessionId);
    return;
  }

  if (activeTab === 'annotator' && annotatorState.activeSession?.id === payload.sessionId) {
    if (payload.action === 'session-deleted') {
      void loadAnnotatorState();
    } else {
      void loadAnnotationSession(payload.sessionId);
    }
  }
}

function onAnnotatorProjectSwitch() {
  annotatorState.loadedForProject = null;
  annotatorState.sessions = [];
  setActiveAnnotationSession(null);
  annotatorState.activeImageId = null;
  annotatorState.selectedAnnId = null;
  annotatorState.popoverAnnKey = null;
  annotatorState.recordingHotkey = false;
  annotatorState.renamingSession = false;
  cancelAnnotationTextSaves(() => true);

  if (activeTab === 'annotator') {
    void loadAnnotatorState();
  } else {
    void loadAnnotatorBadge();
  }
}

function handleAnnotatorKeydown(e) {
  if (annotatorState.recordingHotkey) {
    void onHotkeyRecorderKeydown(e);
    return true;
  }
  if (activeTab !== 'annotator') return false;

  if (e.key === 'Escape') {
    if (annotatorState.renamingSession) {
      cancelRenameAnnotationSession();
      return true;
    }
    if (annotatorState.selectedAnnId) {
      closeAnnotationPopover();
      return true;
    }
    return false;
  }

  const tag = document.activeElement?.tagName;
  const isTyping =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    document.activeElement?.isContentEditable;
  if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return false;

  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    stepAnnotationImage(-1);
    return true;
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    stepAnnotationImage(1);
    return true;
  }
  if ((e.key === 'Delete' || e.key === 'Backspace') && annotatorState.selectedAnnId) {
    e.preventDefault();
    void deleteAnnotationById(annotatorState.selectedAnnId);
    return true;
  }
  return false;
}
