/* Mobile PWA Sync & Merge Helpers (zero-dependency, plain browser + vm testable) */

const MOBILE_CONFIG_KEY = 'cork_mobile_config';
const MOBILE_CACHE_KEY = 'cork_mobile_cache';
const MOBILE_OUTBOX_KEY = 'cork_mobile_outbox';
const MOBILE_THEME_KEY = 'cork_mobile_theme';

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

function parseQuickPriority(rawTitle, fallbackPriority) {
  let priority =
    fallbackPriority === 'high' || fallbackPriority === 'low' || fallbackPriority === 'normal'
      ? fallbackPriority
      : 'normal';
  const tokenRe = /(?:^|\s)!(high|normal|low|h|l)(?=\s|$)/gi;
  const title = String(rawTitle || '')
    .replace(tokenRe, function (_match, tok) {
      const norm = tok.toLowerCase();
      if (norm === 'high' || norm === 'h') priority = 'high';
      else if (norm === 'low' || norm === 'l') priority = 'low';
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

function normalizePriorityValue(prio) {
  return prio === 'high' || prio === 'normal' || prio === 'low' ? prio : null;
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
    ? board.tasks.map((t) => ({ ...t, pendingSync: Boolean(t.pendingSync) }))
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

  for (const op of ops) {
    const payload = op.payload || {};
    if (op.type === 'ADD_TASK') {
      const title = typeof payload.title === 'string' ? payload.title.trim() : '';
      if (!title) continue;
      const newId =
        typeof payload.tempId === 'string' && payload.tempId ? payload.tempId : 'tmp-' + op.opId;
      const newTask = {
        id: newId,
        categoryId: resolveSnapshotCategoryId(categories, payload.categoryId, payload.categoryName),
        title,
        description: typeof payload.description === 'string' ? payload.description : '',
        priority: normalizePriorityValue(payload.priority) || 'normal',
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
        task.categoryId = resolveSnapshotCategoryId(
          categories,
          payload.categoryId,
          payload.categoryName
        );
      }
      if (typeof payload.done === 'boolean') {
        task.done = payload.done;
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
  };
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
      return {
        relayUrl: normalizeRelayUrlInput(cfg.relayUrl || ''),
        token: cfg.token.trim(),
      };
    },
    saveConfig(config) {
      const clean = {
        relayUrl: normalizeRelayUrlInput(config.relayUrl || ''),
        token: String(config.token || '').trim(),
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
