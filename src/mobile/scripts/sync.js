/* Mobile PWA Sync & Merge Helpers (zero-dependency, plain browser + vm testable) */

const MOBILE_CONFIG_KEY = 'cork_mobile_config';
const MOBILE_CACHE_KEY = 'cork_mobile_cache';
const MOBILE_OUTBOX_KEY = 'cork_mobile_outbox';
const MOBILE_THEME_KEY = 'cork_mobile_theme';
const MOBILE_E2E_SNAPSHOTS_AAD = 'cork-e2e-v1:cork-snapshots.json';
const MOBILE_E2E_OPS_AAD = 'cork-e2e-v1:cork-ops.json';

function bytesToBase64Url(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) {
    throw new Error('Base64 value is required');
  }
  const b64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '==='.slice((b64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isEncryptedEnvelope(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value.corkEncrypted === 1 &&
      value.alg === 'A256GCM' &&
      typeof value.iv === 'string' &&
      value.iv.length > 0 &&
      typeof value.ct === 'string' &&
      value.ct.length > 0
  );
}

async function importMobileAesKey(base64UrlKey) {
  const subtle = typeof crypto !== 'undefined' && crypto && crypto.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable (requires HTTPS or the cork Android APK)');
  }
  const rawKey = base64UrlToBytes(base64UrlKey);
  if (rawKey.length !== 32) {
    throw new Error('Invalid E2E encryption key length');
  }
  return subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function encryptMobileJsonPayload(data, encryptionKey, aad) {
  const key = await importMobileAesKey(encryptionKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const params = { name: 'AES-GCM', iv, tagLength: 128 };
  if (aad) {
    params.additionalData = new TextEncoder().encode(aad);
  }
  const encryptedBuf = await crypto.subtle.encrypt(params, key, encoded);
  const ctBytes = new Uint8Array(encryptedBuf);
  return JSON.stringify(
    {
      corkEncrypted: 1,
      alg: 'A256GCM',
      iv: bytesToBase64Url(iv),
      ct: bytesToBase64Url(ctBytes),
    },
    null,
    2
  );
}

async function decryptMobileJsonPayload(envelope, encryptionKey, aad) {
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error('Unsupported encrypted payload format');
  }
  const key = await importMobileAesKey(encryptionKey);
  const iv = base64UrlToBytes(envelope.iv);
  if (iv.length !== 12) {
    throw new Error('Invalid AES-GCM IV');
  }
  const ctBytes = base64UrlToBytes(envelope.ct);
  if (ctBytes.length < 16) {
    throw new Error('Encrypted payload is truncated');
  }
  const params = { name: 'AES-GCM', iv, tagLength: 128 };
  if (aad) {
    params.additionalData = new TextEncoder().encode(aad);
  }
  const decryptedBuf = await crypto.subtle.decrypt(params, key, ctBytes);
  const jsonText = new TextDecoder().decode(decryptedBuf);
  return JSON.parse(jsonText);
}

function normalizeRelayUrlInput(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.' || trimmed === './') return '';
  return trimmed.replace(/\/+$/, '');
}

function extractPairTokenFromHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!cleaned) return null;
  const params = new URLSearchParams(cleaned);
  const token = params.get('pair');
  if (token && token.trim()) {
    return token.trim();
  }
  return null;
}

function extractPairingFromHash(hash) {
  if (typeof hash !== 'string' || !hash) return null;
  const cleaned = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!cleaned) return null;
  const params = new URLSearchParams(cleaned);

  const ghToken = params.get('pair-gh');
  const gistId = params.get('gist');
  if (ghToken && ghToken.trim() && gistId && gistId.trim()) {
    const apiBase = params.get('api');
    const ek = params.get('ek') || params.get('key');
    return {
      provider: 'github-gist',
      token: ghToken.trim(),
      gistId: gistId.trim(),
      apiBaseUrl: apiBase && apiBase.trim() ? normalizeRelayUrlInput(apiBase) : '',
      encryptionKey: ek && ek.trim() ? ek.trim() : '',
      relayUrl: '',
    };
  }

  const pairToken = params.get('pair');
  if (pairToken && pairToken.trim()) {
    const urlParam = params.get('url');
    return {
      provider: 'relay',
      token: pairToken.trim(),
      relayUrl: urlParam && urlParam.trim() ? normalizeRelayUrlInput(urlParam) : '',
      gistId: '',
      apiBaseUrl: '',
      encryptionKey: '',
    };
  }

  return null;
}

function parseScannedPairingUrl(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('#')) {
    return extractPairingFromHash(trimmed);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const fromHash = extractPairingFromHash(parsed.hash);
  if (fromHash) {
    if (
      fromHash.provider === 'relay' &&
      !fromHash.relayUrl &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ) {
      const basePath = (parsed.pathname || '').replace(/\/(index\.html)?$/i, '').replace(/\/+$/, '');
      fromHash.relayUrl = normalizeRelayUrlInput(parsed.origin + basePath);
    }
    return fromHash;
  }

  const params = parsed.searchParams;
  const ghToken = params.get('pair-gh') || (params.get('gist') ? params.get('token') : null);
  const gistId = params.get('gist');
  if (ghToken && ghToken.trim() && gistId && gistId.trim()) {
    const apiBase = params.get('api');
    const ek = params.get('ek') || params.get('key');
    return {
      provider: 'github-gist',
      token: ghToken.trim(),
      gistId: gistId.trim(),
      apiBaseUrl: apiBase && apiBase.trim() ? normalizeRelayUrlInput(apiBase) : '',
      encryptionKey: ek && ek.trim() ? ek.trim() : '',
      relayUrl: '',
    };
  }

  const relayToken = params.get('pair') || params.get('token');
  if (relayToken && relayToken.trim()) {
    const urlParam = params.get('url');
    let fallbackOrigin = '';
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const basePath = (parsed.pathname || '').replace(/\/(index\.html)?$/i, '').replace(/\/+$/, '');
      fallbackOrigin = normalizeRelayUrlInput(parsed.origin + basePath);
    }
    const resolvedUrl =
      urlParam && urlParam.trim() ? normalizeRelayUrlInput(urlParam) : fallbackOrigin;
    return {
      provider: 'relay',
      token: relayToken.trim(),
      relayUrl: resolvedUrl,
      gistId: '',
      apiBaseUrl: '',
      encryptionKey: '',
    };
  }

  return null;
}

function parseQuickPriority(rawTitle, fallbackPriority) {
  let priority =
    fallbackPriority === 'high' ||
    fallbackPriority === 'low' ||
    fallbackPriority === 'normal' ||
    fallbackPriority === 'hold'
      ? fallbackPriority
      : 'normal';
  const tokenRe = /(?:^|\s)!(high|normal|low|hold|on-hold|onhold|h|l)(?=\s|$)/gi;
  const title = String(rawTitle || '')
    .replace(tokenRe, function (_match, tok) {
      const norm = tok.toLowerCase();
      if (norm === 'high' || norm === 'h') priority = 'high';
      else if (norm === 'low' || norm === 'l') priority = 'low';
      else if (norm === 'hold' || norm === 'on-hold' || norm === 'onhold') priority = 'hold';
      else if (norm === 'normal') priority = 'normal';
      return ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  return { title, priority };
}

function formatRelativeTime(iso, nowMs) {
  if (!iso) return 'Never synced';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return 'Unknown';
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const diffSec = Math.max(0, Math.floor((now - parsed) / 1000));
  if (diffSec < 45) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + 'm ago';
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return diffHours + 'h ago';
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return diffDays + 'd ago';
  return new Date(parsed).toISOString().slice(0, 10);
}

function generateOpId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'op-' + crypto.randomUUID();
  }
  return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function generateTempTaskId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'tmp-' + crypto.randomUUID().slice(0, 8);
  }
  return 'tmp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function generateTempCategoryId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'tmp-cat-' + crypto.randomUUID().slice(0, 8);
  }
  return 'tmp-cat-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function normalizePriorityValue(prio) {
  if (typeof prio !== 'string') return null;
  const norm = prio.trim().toLowerCase();
  if (norm === 'hold' || norm === 'on-hold' || norm === 'on_hold' || norm === 'on hold') {
    return 'hold';
  }
  return norm === 'high' || norm === 'normal' || norm === 'low' ? norm : null;
}

function normalizeStageValue(stage) {
  if (typeof stage !== 'string') return null;
  const norm = stage.trim().toLowerCase();
  if (norm === 'in-progress' || norm === 'in progress' || norm === 'inprogress') {
    return 'in_progress';
  }
  return norm === 'inbox' ||
    norm === 'triaged' ||
    norm === 'ready' ||
    norm === 'in_progress' ||
    norm === 'review'
    ? norm
    : null;
}

function normalizeStringListValue(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function normalizeBlastRadiusValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  if (typeof value.state === 'string' && value.state.trim()) out.state = value.state.trim();
  if (typeof value.ui === 'string' && value.ui.trim()) out.ui = value.ui.trim();
  if (typeof value.lifecycle === 'string' && value.lifecycle.trim()) {
    out.lifecycle = value.lifecycle.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveSnapshotCategoryId(categories, categoryId, categoryName) {
  if (!Array.isArray(categories) || categories.length === 0) {
    return categoryId || 'cat-backlog';
  }
  if (typeof categoryId === 'string' && categoryId.trim()) {
    const norm = categoryId.trim().toLowerCase();
    const byId = categories.find((c) => String(c.id || '').toLowerCase() === norm);
    if (byId) return byId.id;
  }
  if (typeof categoryName === 'string' && categoryName.trim()) {
    const norm = categoryName.trim().toLowerCase();
    const byName = categories.find((c) => String(c.name || '').toLowerCase() === norm);
    if (byName) return byName.id;
  }
  return categories[0].id;
}

function mergeSnapshotWithOps(snapshot, relayOps, outboxOps) {
  const board = (snapshot && snapshot.board) || {};
  const categories = Array.isArray(board.categories)
    ? board.categories.map((c) => ({ ...c })).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];
  let tasks = Array.isArray(board.tasks)
    ? board.tasks.map((t) => {
        const cardType = t.type === 'question' ? 'question' : 'task';
        const copy = {
          ...t,
          type: cardType,
          pendingSync: Boolean(t.pendingSync),
        };
        if (cardType === 'task') {
          copy.stage = normalizeStageValue(t.stage) || 'inbox';
          if (t.needsReview === true) copy.needsReview = true;
          else delete copy.needsReview;
        } else {
          delete copy.stage;
          delete copy.needsReview;
        }
        return copy;
      })
    : [];

  const dedupedById = new Map();
  const appendOps = (list) => {
    if (!Array.isArray(list)) return;
    for (const op of list) {
      if (!op || !op.opId || op.projectId !== snapshot.projectId) continue;
      if (!dedupedById.has(op.opId)) {
        dedupedById.set(op.opId, op);
      }
    }
  };
  appendOps(relayOps);
  appendOps(outboxOps);

  const ops = Array.from(dedupedById.values()).sort((a, b) => {
    const tCmp = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    if (tCmp !== 0) return tCmp;
    return String(a.opId || '').localeCompare(String(b.opId || ''));
  });

  const tempIdMap = Object.create(null);
  const tempCatIdMap = Object.create(null);

  for (const op of ops) {
    const payload = op.payload || {};
    if (op.type === 'ADD_CATEGORY') {
      const name = typeof payload.name === 'string' ? payload.name.trim() : '';
      if (!name) continue;
      const existing = categories.find(
        (c) => String(c.name || '').trim().toLowerCase() === name.toLowerCase()
      );
      if (existing) {
        if (typeof payload.tempId === 'string' && payload.tempId) {
          tempCatIdMap[payload.tempId] = existing.id;
        }
        continue;
      }
      const newCatId =
        typeof payload.tempId === 'string' && payload.tempId
          ? payload.tempId
          : 'tmp-cat-' + op.opId;
      categories.push({
        id: newCatId,
        name,
        order: categories.length,
        pendingSync: true,
        pendingOpId: op.opId,
      });
      if (typeof payload.tempId === 'string' && payload.tempId) {
        tempCatIdMap[payload.tempId] = newCatId;
      }
    } else if (op.type === 'ADD_TASK') {
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      if (!title) continue;
      const newId =
        typeof payload.tempId === 'string' && payload.tempId ? payload.tempId : 'tmp-' + op.opId;
      const cardType = payload.type === 'question' ? 'question' : 'task';
      let defaultCatId =
        (typeof payload.categoryId === 'string' && tempCatIdMap[payload.categoryId]) ||
        payload.categoryId;
      let defaultCatName = payload.categoryName;
      if (cardType === 'question' && !defaultCatId && !defaultCatName) {
        const qCat = categories.find(
          (c) =>
            String(c.id || '').toLowerCase() === 'cat-questions' ||
            String(c.name || '').trim().toLowerCase() === 'questions'
        );
        if (qCat) defaultCatId = qCat.id;
      }
      const files = normalizeStringListValue(payload.files);
      const acceptance = normalizeStringListValue(payload.acceptance);
      const blastRadius = normalizeBlastRadiusValue(payload.blastRadius);
      const verifyHint =
        typeof payload.verifyHint === 'string' && payload.verifyHint.trim()
          ? payload.verifyHint.trim()
          : undefined;
      const reviewNotes =
        typeof payload.reviewNotes === 'string' && payload.reviewNotes.trim()
          ? payload.reviewNotes.trim()
          : undefined;
      const stage = cardType === 'task' ? normalizeStageValue(payload.stage) || 'inbox' : undefined;
      const newTask = {
        id: newId,
        categoryId: resolveSnapshotCategoryId(categories, defaultCatId, defaultCatName),
        type: cardType,
        title,
        description: typeof payload.description === 'string' ? payload.description : '',
        ...(cardType === 'question'
          ? { answer: typeof payload.answer === 'string' ? payload.answer.trim() : '' }
          : {}),
        ...(cardType === 'question' && typeof payload.relatedTaskId === 'string' && payload.relatedTaskId.trim()
          ? { relatedTaskId: payload.relatedTaskId.trim() }
          : {}),
        priority: normalizePriorityValue(payload.priority) || 'normal',
        ...(stage ? { stage } : {}),
        ...(cardType === 'task' && payload.needsReview === true ? { needsReview: true } : {}),
        ...(files ? { files } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(blastRadius ? { blastRadius } : {}),
        ...(verifyHint ? { verifyHint } : {}),
        ...(reviewNotes ? { reviewNotes } : {}),
        done: false,
        createdBy: 'human',
        updatedAt: op.createdAt || new Date().toISOString(),
        pendingSync: true,
        pendingOpId: op.opId,
      };
      tasks.push(newTask);
      if (payload.tempId) {
        tempIdMap[payload.tempId] = newId;
      }
    } else if (op.type === 'UPDATE_TASK') {
      const targetId = tempIdMap[payload.taskId] || payload.taskId;
      const task = tasks.find((t) => t.id === targetId);
      if (!task) continue;
      if (typeof payload.title === 'string' && payload.title.trim()) {
        task.title = payload.title.trim();
      }
      if (typeof payload.description === 'string') {
        task.description = payload.description;
      }
      const nextPrio = normalizePriorityValue(payload.priority);
      if (nextPrio) {
        task.priority = nextPrio;
      }
      if (payload.categoryId !== undefined || payload.categoryName !== undefined) {
        const resolvedCatId =
          (typeof payload.categoryId === 'string' && tempCatIdMap[payload.categoryId]) ||
          payload.categoryId;
        task.categoryId = resolveSnapshotCategoryId(
          categories,
          resolvedCatId,
          payload.categoryName
        );
      }
      if (typeof payload.done === 'boolean') {
        task.done = payload.done;
      }
      if (payload.type === 'question' || payload.type === 'task') {
        task.type = payload.type;
        if (task.type === 'question') {
          task.answer = typeof task.answer === 'string' ? task.answer : '';
          delete task.stage;
          delete task.needsReview;
        } else {
          delete task.answer;
          delete task.relatedTaskId;
          task.stage = normalizeStageValue(payload.stage) || task.stage || 'inbox';
        }
      }
      const nextStage = normalizeStageValue(payload.stage);
      if (nextStage && task.type === 'task') {
        task.stage = nextStage;
      }
      if (typeof payload.needsReview === 'boolean' && task.type === 'task') {
        if (payload.needsReview) task.needsReview = true;
        else delete task.needsReview;
      }
      if (payload.files !== undefined) {
        const nextFiles = payload.files === null ? undefined : normalizeStringListValue(payload.files);
        if (nextFiles) task.files = nextFiles;
        else delete task.files;
      }
      if (payload.acceptance !== undefined) {
        const nextAcc =
          payload.acceptance === null ? undefined : normalizeStringListValue(payload.acceptance);
        if (nextAcc) task.acceptance = nextAcc;
        else delete task.acceptance;
      }
      if (payload.blastRadius !== undefined) {
        const nextBlast =
          payload.blastRadius === null ? undefined : normalizeBlastRadiusValue(payload.blastRadius);
        if (nextBlast) task.blastRadius = nextBlast;
        else delete task.blastRadius;
      }
      if (payload.verifyHint !== undefined) {
        const nextHint =
          typeof payload.verifyHint === 'string' && payload.verifyHint.trim()
            ? payload.verifyHint.trim()
            : undefined;
        if (nextHint) task.verifyHint = nextHint;
        else delete task.verifyHint;
      }
      if (payload.reviewNotes !== undefined) {
        const nextNotes =
          typeof payload.reviewNotes === 'string' && payload.reviewNotes.trim()
            ? payload.reviewNotes.trim()
            : undefined;
        if (nextNotes) task.reviewNotes = nextNotes;
        else delete task.reviewNotes;
      }
      if (typeof payload.answer === 'string' && task.type === 'question') {
        task.answer = payload.answer.trim();
      }
      if (payload.relatedTaskId !== undefined && task.type === 'question') {
        const rel = typeof payload.relatedTaskId === 'string' ? payload.relatedTaskId.trim() : '';
        if (!rel || rel === task.id) {
          delete task.relatedTaskId;
        } else {
          task.relatedTaskId = rel;
        }
      }
      task.updatedAt = op.createdAt || task.updatedAt;
      task.pendingSync = true;
      task.pendingOpId = op.opId;
    } else if (op.type === 'COMPLETE_TASK') {
      const targetId = tempIdMap[payload.taskId] || payload.taskId;
      const idx = tasks.findIndex((t) => t.id === targetId);
      if (idx === -1) continue;
      if (payload.keep === true) {
        tasks[idx].done = true;
        tasks[idx].updatedAt = op.createdAt || tasks[idx].updatedAt;
        tasks[idx].pendingSync = true;
        tasks[idx].pendingOpId = op.opId;
      } else {
        tasks.splice(idx, 1);
      }
    } else if (op.type === 'DELETE_TASK') {
      const targetId = tempIdMap[payload.taskId] || payload.taskId;
      tasks = tasks.filter((t) => t.id !== targetId);
    }
  }

  const openTasks = tasks.filter((t) => !t.done);
  const highCount = openTasks.filter((t) => t.priority === 'high').length;
  const unansweredQuestionCount = openTasks.filter(
    (t) => t.type === 'question' && !(t.answer || '').trim()
  ).length;

  return {
    ...snapshot,
    board: {
      ...board,
      categories,
      tasks,
    },
    pendingCount: ops.length,
    openCount: openTasks.length,
    highCount,
    unansweredQuestionCount,
  };
}

const QUESTION_PRIORITY_ORDER = { high: 0, normal: 1, low: 2, hold: 3 };

function questionSortRank(task) {
  if (task && task.done) return 2;
  return task && (task.answer || '').trim() ? 1 : 0;
}

function compareQuestions(a, b) {
  const rankCmp = questionSortRank(a) - questionSortRank(b);
  if (rankCmp !== 0) return rankCmp;
  const prioA = QUESTION_PRIORITY_ORDER[a && a.priority] ?? 1;
  const prioB = QUESTION_PRIORITY_ORDER[b && b.priority] ?? 1;
  return prioA - prioB;
}

function filterQuestionsFromTasks(tasks, options) {
  const opts = options || {};
  const includeDone = Boolean(opts.includeDone);
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const list = Array.isArray(tasks) ? tasks : [];

  const matched = [];
  for (const t of list) {
    if (!t || t.type !== 'question') continue;
    if (!includeDone && t.done) continue;
    if (query) {
      const hay = (
        (t.title || '') +
        '\n' +
        (t.description || '') +
        '\n' +
        (t.answer || '') +
        '\n' +
        (t.relatedTaskId || '') +
        '\n' +
        (t.id || '')
      ).toLowerCase();
      if (!hay.includes(query)) continue;
    }
    matched.push(t);
  }

  return matched.sort(compareQuestions);
}

function filterQuestionsAcrossProjects(projects, query) {
  const list = Array.isArray(projects) ? projects : [];
  const matches = [];
  for (const proj of list) {
    const tasks = (proj && proj.board && proj.board.tasks) || [];
    const qs = filterQuestionsFromTasks(tasks, { includeDone: false, query });
    for (const task of qs) {
      matches.push({ proj, task });
    }
  }
  return matches.sort((a, b) => compareQuestions(a.task, b.task));
}

function createMobileSyncStore(storageObj) {
  const storage = storageObj || (typeof localStorage !== 'undefined' ? localStorage : null);

  const readJson = (key, fallback) => {
    if (!storage) return fallback;
    try {
      const raw = storage.getItem(key);
      if (!raw) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  };

  const writeJson = (key, value) => {
    if (!storage) return;
    try {
      storage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore quota/private mode errors
    }
  };

  return {
    getConfig() {
      const cfg = readJson(MOBILE_CONFIG_KEY, null);
      if (!cfg || typeof cfg.token !== 'string' || !cfg.token.trim()) return null;
      const provider = cfg.provider === 'github-gist' ? 'github-gist' : 'relay';
      const gistId = typeof cfg.gistId === 'string' ? cfg.gistId.trim() : '';
      if (provider === 'github-gist' && !gistId) return null;
      return {
        provider,
        relayUrl: normalizeRelayUrlInput(cfg.relayUrl || ''),
        token: cfg.token.trim(),
        gistId,
        apiBaseUrl: normalizeRelayUrlInput(cfg.apiBaseUrl || ''),
        encryptionKey: typeof cfg.encryptionKey === 'string' ? cfg.encryptionKey.trim() : '',
      };
    },
    saveConfig(config) {
      const provider = config.provider === 'github-gist' ? 'github-gist' : 'relay';
      const clean = {
        provider,
        relayUrl: normalizeRelayUrlInput(config.relayUrl || ''),
        token: String(config.token || '').trim(),
        gistId: typeof config.gistId === 'string' ? config.gistId.trim() : '',
        apiBaseUrl: normalizeRelayUrlInput(config.apiBaseUrl || ''),
        encryptionKey: typeof config.encryptionKey === 'string' ? config.encryptionKey.trim() : '',
      };
      writeJson(MOBILE_CONFIG_KEY, clean);
      return clean;
    },
    clearConfig() {
      if (storage && typeof storage.removeItem === 'function') {
        storage.removeItem(MOBILE_CONFIG_KEY);
      } else if (storage) {
        storage.setItem(MOBILE_CONFIG_KEY, '');
      }
    },
    getCachedState() {
      return readJson(MOBILE_CACHE_KEY, { projects: [], pendingOps: [], serverTime: '' });
    },
    saveCachedState(state) {
      writeJson(MOBILE_CACHE_KEY, {
        projects: Array.isArray(state.projects) ? state.projects : [],
        pendingOps: Array.isArray(state.pendingOps) ? state.pendingOps : [],
        serverTime: state.serverTime || new Date().toISOString(),
      });
    },
    getOutbox() {
      const list = readJson(MOBILE_OUTBOX_KEY, []);
      return Array.isArray(list) ? list : [];
    },
    saveOutbox(list) {
      writeJson(MOBILE_OUTBOX_KEY, Array.isArray(list) ? list : []);
    },
    enqueueOutbox(op) {
      const list = this.getOutbox();
      list.push(op);
      this.saveOutbox(list);
      return list;
    },
    removeOutboxById(opId) {
      const list = this.getOutbox();
      const next = list.filter((o) => o.opId !== opId);
      if (next.length !== list.length) {
        this.saveOutbox(next);
        return true;
      }
      return false;
    },
    getTheme() {
      if (!storage) return 'system';
      const val = storage.getItem(MOBILE_THEME_KEY);
      return val === 'light' || val === 'dark' || val === 'system' ? val : 'system';
    },
    saveTheme(theme) {
      if (!storage) return;
      storage.setItem(MOBILE_THEME_KEY, theme);
    },
  };
}

class MobileRelayClient {
  constructor(relayUrl, token) {
    this.relayUrl = normalizeRelayUrlInput(relayUrl || '');
    this.token = String(token || '').trim();
  }

  buildUrl(apiPath) {
    const cleanPath = String(apiPath || '').replace(/^\/+/, '');
    if (!this.relayUrl) {
      return './' + cleanPath;
    }
    return this.relayUrl + '/' + cleanPath;
  }

  async request(method, apiPath, body) {
    const headers = {
      Authorization: 'Bearer ' + this.token,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetch(this.buildUrl(apiPath), {
      method,
      headers,
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === 'object' && typeof parsed.error === 'string'
          ? parsed.error
          : 'HTTP ' + res.status;
      const err = new Error(errMsg);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  fetchState() {
    return this.request('GET', '/api/state');
  }

  pushOps(ops) {
    return this.request('POST', '/api/ops', { ops });
  }

  retractOp(opId) {
    return this.request('DELETE', '/api/ops/' + encodeURIComponent(opId));
  }
}

class MobileGitHubGistClient {
  constructor(token, gistId, apiBaseUrl, encryptionKey) {
    this.token = String(token || '').trim();
    this.gistId = String(gistId || '').trim();
    this.apiBaseUrl = normalizeRelayUrlInput(apiBaseUrl || '') || 'https://api.github.com';
    this.encryptionKey = typeof encryptionKey === 'string' ? encryptionKey.trim() : '';
  }

  headers(hasBody) {
    const h = {
      Authorization: 'Bearer ' + this.token,
      Accept: 'application/vnd.github+json',
    };
    if (hasBody) {
      h['Content-Type'] = 'application/json';
    }
    return h;
  }

  async request(method, route, body) {
    const res = await fetch(this.apiBaseUrl + route, {
      method,
      headers: this.headers(body !== undefined),
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!res.ok) {
      const errMsg =
        parsed && typeof parsed === 'object' && typeof parsed.message === 'string'
          ? parsed.message
          : 'GitHub HTTP ' + res.status;
      const err = new Error(errMsg);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  async readGistFile(fileObj) {
    if (!fileObj) return null;
    if (fileObj.truncated && fileObj.raw_url) {
      const res = await fetch(fileObj.raw_url, {
        headers: this.headers(false),
        cache: 'no-store',
      });
      if (!res.ok) {
        const err = new Error('GitHub raw fetch failed (' + res.status + ')');
        err.status = res.status;
        throw err;
      }
      return await res.text();
    }
    return typeof fileObj.content === 'string' ? fileObj.content : null;
  }

  async decodeGistDoc(raw, aad) {
    if (!raw || !raw.trim()) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, 'corkEncrypted')
    ) {
      if (!isEncryptedEnvelope(parsed)) {
        const err = new Error('Unsupported encrypted GitHub Gist format.');
        err.status = 400;
        throw err;
      }
      if (!this.encryptionKey) {
        const err = new Error(
          'This GitHub Gist is end-to-end encrypted. Scan the full QR code from cork or enter the E2E encryption key.'
        );
        err.status = 400;
        throw err;
      }
      try {
        return await decryptMobileJsonPayload(parsed, this.encryptionKey, aad);
      } catch {
        const err = new Error(
          'Failed to decrypt GitHub Gist (wrong encryption key or corrupted data). Re-scan the QR code from cork.'
        );
        err.status = 400;
        throw err;
      }
    }
    return parsed;
  }

  async encodeGistDoc(doc, aad) {
    if (this.encryptionKey) {
      return encryptMobileJsonPayload(doc, this.encryptionKey, aad);
    }
    return JSON.stringify(doc, null, 2);
  }

  normalizeSnapshots(parsed) {
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
      ? parsed.projects
      : {};
  }

  normalizeOps(parsed) {
    if (!parsed || typeof parsed !== 'object') return [];
    return Array.isArray(parsed.pendingOps) ? parsed.pendingOps : [];
  }

  async fetchState() {
    const gist = await this.request('GET', '/gists/' + encodeURIComponent(this.gistId));
    const files = (gist && gist.files) || {};
    const [snapsRaw, opsRaw] = await Promise.all([
      this.readGistFile(files['cork-snapshots.json']),
      this.readGistFile(files['cork-ops.json']),
    ]);
    const [snapsParsed, opsParsed] = await Promise.all([
      this.decodeGistDoc(snapsRaw, MOBILE_E2E_SNAPSHOTS_AAD),
      this.decodeGistDoc(opsRaw, MOBILE_E2E_OPS_AAD),
    ]);
    const projectsMap = this.normalizeSnapshots(snapsParsed);
    const pendingOps = this.normalizeOps(opsParsed);
    return {
      projects: Object.values(projectsMap),
      pendingOps,
      serverTime: new Date().toISOString(),
    };
  }

  async pushOps(ops) {
    if (!Array.isArray(ops) || ops.length === 0) return { ok: true, accepted: 0 };
    const gist = await this.request('GET', '/gists/' + encodeURIComponent(this.gistId));
    const files = (gist && gist.files) || {};
    const opsRaw = await this.readGistFile(files['cork-ops.json']);
    const opsParsed = await this.decodeGistDoc(opsRaw, MOBILE_E2E_OPS_AAD);
    const pendingOps = this.normalizeOps(opsParsed);
    const seen = new Set(pendingOps.map((o) => o && o.opId));
    let accepted = 0;
    for (const op of ops) {
      if (!op || !op.opId || seen.has(op.opId)) continue;
      seen.add(op.opId);
      pendingOps.push(op);
      accepted++;
    }
    if (accepted > 0) {
      const content = await this.encodeGistDoc({ version: 1, pendingOps }, MOBILE_E2E_OPS_AAD);
      await this.request('PATCH', '/gists/' + encodeURIComponent(this.gistId), {
        files: {
          'cork-ops.json': { content },
        },
      });
    }
    return { ok: true, accepted };
  }

  async retractOp(opId) {
    const gist = await this.request('GET', '/gists/' + encodeURIComponent(this.gistId));
    const files = (gist && gist.files) || {};
    const opsRaw = await this.readGistFile(files['cork-ops.json']);
    const opsParsed = await this.decodeGistDoc(opsRaw, MOBILE_E2E_OPS_AAD);
    const pendingOps = this.normalizeOps(opsParsed);
    const nextOps = pendingOps.filter((o) => o && o.opId !== opId);
    if (nextOps.length === pendingOps.length) {
      const err = new Error('Operation not found');
      err.status = 404;
      throw err;
    }
    const content = await this.encodeGistDoc(
      { version: 1, pendingOps: nextOps },
      MOBILE_E2E_OPS_AAD
    );
    await this.request('PATCH', '/gists/' + encodeURIComponent(this.gistId), {
      files: {
        'cork-ops.json': { content },
      },
    });
    return { ok: true, opId };
  }
}
