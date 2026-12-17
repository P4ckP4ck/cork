import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

let tempRoot = '';
let tempCorkHome = '';
let prevCorkHome;

let BoardStorage;
let normalizePriority;
let registerProject;
let unregisterProject;
let listProjectsWithStats;
let AGENT_SNIPPET;
let getAgentInstructionStatus;
let injectAgentInstructions;
let startServer;
let probeRunningServer;
let writeServerInfo;
let readServerInfo;
let stopRunningServer;
let writeSyncConfig;
let clearSyncConfig;
let resolveModuleDir;

function createProjectDir(prefix) {
  return fs.mkdtempSync(path.join(tempRoot, prefix));
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function findMatchingProjects(projects, targetPath) {
  const expected = normalizeForCompare(targetPath);
  return projects.filter((project) => normalizeForCompare(project.path) === expected);
}

function extractInstructionTargets(statusResult) {
  return Array.isArray(statusResult) ? statusResult : statusResult?.targets ?? [];
}

function countOccurrences(text, substring) {
  if (!substring) return 0;
  return text.split(substring).length - 1;
}

async function requestJson(url, options = {}) {
  const { method = 'GET', body } = options;
  const headers = body !== undefined ? { 'Content-Type': 'application/json' } : undefined;
  const response = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: response.status, ok: response.ok, data };
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function createMockElement(id = '') {
  const classes = new Set();
  const listeners = new Map();
  const children = [];
  let html = '';
  const el = {
    id,
    value: '',
    checked: false,
    textContent: '',
    title: '',
    className: '',
    style: {},
    dataset: {},
    children,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild: (child) => {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild: (child) => {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    closest: () => null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: (event) => {
      for (const fn of listeners.get(event.type) || []) {
        fn(event);
      }
    },
    get innerHTML() {
      return html;
    },
    set innerHTML(val) {
      html = String(val);
    },
  };
  return el;
}

function parseProjectItems(html) {
  const items = [];
  const marker = 'class="project-item ';
  let idx = 0;
  while ((idx = html.indexOf(marker, idx)) !== -1) {
    const nextIdx = html.indexOf(marker, idx + marker.length);
    const chunk = nextIdx === -1 ? html.slice(idx) : html.slice(idx, nextIdx);
    const pathMatch = chunk.match(/data-project-path="([^"]*)"/);
    const existsMatch = chunk.match(/data-project-exists="([^"]*)"/);
    const hasRemoveBtn = chunk.includes('class="project-remove-btn"');
    const itemNode = {
      dataset: {
        projectPath: pathMatch ? decodeHtmlEntities(pathMatch[1]) : '',
        projectExists: existsMatch ? decodeHtmlEntities(existsMatch[1]) : 'false',
      },
      closest: (sel) => (sel === '.project-item' ? itemNode : null),
    };
    const removeBtnNode = hasRemoveBtn
      ? {
          closest: (sel) =>
            sel === '.project-remove-btn'
              ? removeBtnNode
              : sel === '.project-item'
                ? itemNode
                : null,
        }
      : null;
    items.push({ itemNode, removeBtnNode });
    idx += marker.length;
  }
  return items;
}

function createUiHarness({ initialSearch = '', fetchHandler, includeSyncWizard = false }) {
  const uiScripts = [
    'src/ui/scripts/state.js',
    'src/ui/scripts/render.js',
    'src/ui/scripts/interactions.js',
    ...(includeSyncWizard ? ['src/ui/scripts/sync-wizard.js'] : []),
    'src/ui/scripts/main.js',
  ]
    .map((rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8'))
    .join('\n');

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  };

  const storageMap = new Map();
  const replaceCalls = [];
  const eventSourceUrls = [];
  const fetchCalls = [];
  const toasts = [];

  const toastContainer = getEl('toast-container');
  const origAppendChild = toastContainer.appendChild;
  toastContainer.appendChild = (child) => {
    toasts.push(child.children?.[0]?.textContent || child.textContent || '');
    return origAppendChild(child);
  };

  const locationObj = {
    pathname: '/',
    search: initialSearch,
  };

  class MockEventSource {
    constructor(url) {
      this.url = url;
      eventSourceUrls.push(url);
    }
    addEventListener() {}
    close() {}
  }

  const context = vm.createContext({
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    JSON,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    Promise,
    CSS: { escape: (s) => s },
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (fn) => fn(),
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    history: {
      replaceState: (_s, _t, url) => {
        replaceCalls.push(url);
        const qIdx = url.indexOf('?');
        locationObj.search = qIdx === -1 ? '' : url.slice(qIdx);
      },
    },
    window: {
      location: locationObj,
      innerWidth: 1280,
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    },
    document: {
      title: 'cork',
      activeElement: null,
      documentElement: createMockElement('html'),
      createElement: (tag) => createMockElement(tag),
      getElementById: (id) => getEl(id),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    EventSource: MockEventSource,
    fetch: async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      const res = await fetchHandler(url, opts);
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        json: async () => res.body,
      };
    },
  });

  const wrapped = `${uiScripts}
;globalThis.__testExports = {
  get activeProjectPath() { return activeProjectPath; },
  get state() { return state; },
  get filters() { return filters; },
  switchProject,
  isSameProjectPath,
  renderSidebar,
  renderBoard,
  setView,
  setPrioFilter,
  setStageFilter,
  cyclePriority,
  extractInlinePriority,
  toggleQuestionsFilter,
  approveTaskToReady,
  sendBackToReady,
  signOffAndArchiveTask,
  openEditModal,
  saveTaskModal,
  openDetailPane,
  saveDetailPane,
  loadArchive,
  renderArchive,
  handleDeleteArchived,
  triggerSyncNow: typeof triggerSyncNow !== 'undefined' ? triggerSyncNow : undefined,
  loadSyncStatus: typeof loadSyncStatus !== 'undefined' ? loadSyncStatus : undefined,
  handleDisconnectSync: typeof handleDisconnectSync !== 'undefined' ? handleDisconnectSync : undefined,
  syncWizardState: typeof syncWizardState !== 'undefined' ? syncWizardState : undefined,
};`;
  vm.runInContext(wrapped, context);

  return {
    exports: context.__testExports,
    getEl,
    replaceCalls,
    eventSourceUrls,
    fetchCalls,
    toasts,
    locationObj,
  };
}

describe('cork core test suite', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cork-test-'));
    tempCorkHome = path.join(tempRoot, 'cork-home');
    fs.mkdirSync(tempCorkHome, { recursive: true });

    prevCorkHome = process.env.CORK_HOME;
    process.env.CORK_HOME = tempCorkHome;

    const bundlePath = path.join(tempRoot, 'cork-bundle.mjs');
    const entryContents = [
      "export { BoardStorage, normalizePriority } from './src/storage.ts';",
      "export { registerProject, unregisterProject, listProjectsWithStats, probeRunningServer, writeServerInfo, readServerInfo, stopRunningServer } from './src/registry.ts';",
      "export { AGENT_SNIPPET, getAgentInstructionStatus, injectAgentInstructions } from './src/agent-instructions.ts';",
      "export { startServer } from './src/server.ts';",
      "export { writeSyncConfig, clearSyncConfig } from './src/sync.ts';",
      "export { resolveModuleDir } from './src/fs-utils.ts';",
    ].join('\n');

    await esbuild.build({
      stdin: {
        contents: entryContents,
        resolveDir: repoRoot,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: bundlePath,
      define: {
        __CORK_VERSION__: JSON.stringify('test-ver'),
        __CORK_BUILD_ID__: JSON.stringify('test-build-123'),
        __CORK_UI_HTML__: JSON.stringify('<html><body>test</body></html>'),
      },
    });

    const mod = await import(pathToFileURL(bundlePath).href);
    BoardStorage = mod.BoardStorage;
    normalizePriority = mod.normalizePriority;
    registerProject = mod.registerProject;
    unregisterProject = mod.unregisterProject;
    listProjectsWithStats = mod.listProjectsWithStats;
    probeRunningServer = mod.probeRunningServer;
    writeServerInfo = mod.writeServerInfo;
    readServerInfo = mod.readServerInfo;
    stopRunningServer = mod.stopRunningServer;
    AGENT_SNIPPET = mod.AGENT_SNIPPET;
    getAgentInstructionStatus = mod.getAgentInstructionStatus;
    injectAgentInstructions = mod.injectAgentInstructions;
    startServer = mod.startServer;
    writeSyncConfig = mod.writeSyncConfig;
    clearSyncConfig = mod.clearSyncConfig;
    resolveModuleDir = mod.resolveModuleDir;
  });

  after(() => {
    if (prevCorkHome === undefined) {
      delete process.env.CORK_HOME;
    } else {
      process.env.CORK_HOME = prevCorkHome;
    }

    if (tempRoot && fs.existsSync(tempRoot)) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        // Ignore transient cleanup locks on Windows
      }
    }
  });

  it('t-104: default initialization creates Backlog, Bugs, and Questions categories', () => {
    const tempDir = createProjectDir('t104-init-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const board = storage.readBoard();
    assert.equal(board.categories.length, 3);
    assert.deepEqual(
      board.categories.map((c) => c.name),
      ['Backlog', 'Bugs', 'Questions']
    );
    assert.equal(
      board.categories.some((c) => c.id === 'cat-questions' && c.name === 'Questions'),
      true
    );
    assert.equal(
      board.categories.some((c) => c.name === 'In Progress' || c.id === 'cat-in-progress'),
      false
    );
    assert.equal(fs.existsSync(path.join(tempDir, '.cork', 'backlog.jsonc')), true);
    assert.equal(fs.existsSync(path.join(tempDir, '.cork', 'archive.json')), true);
  });

  it('t-108: reorderCategories persists on disk and PATCH /api/categories/reorder updates order', async () => {
    const tempDir = createProjectDir('t108-reorder-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const initial = storage.readBoard();
    const backlogCat = initial.categories.find((c) => c.name === 'Backlog');
    const bugsCat = initial.categories.find((c) => c.name === 'Bugs');
    const questionsCat = initial.categories.find((c) => c.name === 'Questions');
    assert.ok(backlogCat && bugsCat && questionsCat);

    storage.reorderCategories([bugsCat.id, questionsCat.id, backlogCat.id]);

    const afterStorageReorder = new BoardStorage(tempDir).readBoard();
    assert.deepEqual(
      afterStorageReorder.categories.map((c) => c.id),
      [bugsCat.id, questionsCat.id, backlogCat.id]
    );
    assert.deepEqual(
      afterStorageReorder.categories.map((c) => c.order),
      [0, 1, 2]
    );

    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });

    try {
      assert.ok(handle.port > 0);
      const url = `http://127.0.0.1:${handle.port}/api/categories/reorder?project=${encodeURIComponent(tempDir)}`;
      const res = await requestJson(url, {
        method: 'PATCH',
        body: {
          orderedIds: [backlogCat.id, bugsCat.id, questionsCat.id],
        },
      });
      assert.equal(res.status, 200);

      const afterHttpReorder = new BoardStorage(tempDir).readBoard();
      assert.deepEqual(
        afterHttpReorder.categories.map((c) => c.id),
        [backlogCat.id, bugsCat.id, questionsCat.id]
      );
      assert.deepEqual(
        afterHttpReorder.categories.map((c) => c.order),
        [0, 1, 2]
      );
    } finally {
      await handle.close();
    }
  });

  it('t-106: CLI done archives task, deleteTask deletes permanently, reopenTask restores archived task', () => {
    const tempDir = createProjectDir('t106-lifecycle-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const taskForCliDone = storage.addTask({
      title: 'Complete via CLI',
      category: 'Backlog',
      priority: 'high',
      description: 'Should move to archive',
      createdBy: 'human',
    });
    const taskForDelete = storage.addTask({
      title: 'Delete permanently',
      category: 'Bugs',
      priority: 'low',
      createdBy: 'human',
    });

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    execFileSync(process.execPath, [cliPath, 'done', taskForCliDone.id, '--by', 'agent'], {
      cwd: tempDir,
      env: { ...process.env, CORK_HOME: tempCorkHome },
      encoding: 'utf-8',
    });

    const boardAfterDone = storage.readBoard();
    assert.equal(
      boardAfterDone.tasks.some((t) => t.id === taskForCliDone.id),
      false
    );

    const archiveOnDisk = JSON.parse(
      fs.readFileSync(path.join(tempDir, '.cork', 'archive.json'), 'utf-8')
    );
    const archivedItem = archiveOnDisk.archived.find((t) => t.id === taskForCliDone.id);
    assert.ok(archivedItem, 'Completed task must be present in .cork/archive.json');
    assert.equal(archivedItem.completedBy, 'agent');
    assert.equal(archivedItem.title, 'Complete via CLI');

    const deleted = storage.deleteTask(taskForDelete.id);
    assert.equal(deleted, true);
    assert.equal(
      storage.readBoard().tasks.some((t) => t.id === taskForDelete.id),
      false
    );
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === taskForDelete.id),
      false
    );

    const reopened = storage.reopenTask(taskForCliDone.id);
    assert.ok(reopened);
    assert.equal(reopened.id, taskForCliDone.id);
    assert.equal(reopened.done, false);
    assert.equal(
      storage.readBoard().tasks.some((t) => t.id === taskForCliDone.id && !t.done),
      true
    );
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === taskForCliDone.id),
      false
    );
  });

  it('t-109: agent instruction status, idempotent injection, updateExisting, nested dir creation, and traversal safety', () => {
    const tempDir = createProjectDir('t109-agent-instructions-');
    const expectedFiles = [
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      '.github/copilot-instructions.md',
    ];

    const initialTargets = extractInstructionTargets(getAgentInstructionStatus(tempDir));
    for (const expectedFile of expectedFiles) {
      const entry = initialTargets.find(
        (t) => (t.file ?? t.target ?? t.relativePath ?? t.path) === expectedFile
      );
      assert.ok(entry, `Expected agent instruction target ${expectedFile}`);
      assert.equal(entry.exists, false);
      assert.equal(entry.hasInstructions, false);
    }

    const firstInject = injectAgentInstructions(tempDir, 'AGENTS.md');
    assert.equal(firstInject.status, 'added');
    const agentsPath = path.join(tempDir, 'AGENTS.md');
    assert.equal(fs.existsSync(agentsPath), true);
    const contentAfterAdd = fs.readFileSync(agentsPath, 'utf-8');
    assert.ok(contentAfterAdd.includes('## Project Backlog (cork)'));

    const statusAfterAdd = extractInstructionTargets(getAgentInstructionStatus(tempDir));
    const agentsStatus = statusAfterAdd.find(
      (t) => (t.file ?? t.target ?? t.relativePath ?? t.path) === 'AGENTS.md'
    );
    assert.ok(agentsStatus);
    assert.equal(agentsStatus.exists, true);
    assert.equal(agentsStatus.hasInstructions, true);

    const secondInject = injectAgentInstructions(tempDir, 'AGENTS.md');
    assert.equal(secondInject.status, 'already_present');

    const updateInject = injectAgentInstructions(tempDir, 'AGENTS.md', { updateExisting: true });
    assert.equal(updateInject.status, 'updated');
    const contentAfterUpdate = fs.readFileSync(agentsPath, 'utf-8');
    assert.equal(countOccurrences(contentAfterUpdate, '## Project Backlog (cork)'), 1);

    const copilotInject = injectAgentInstructions(tempDir, '.github/copilot-instructions.md');
    assert.equal(copilotInject.status, 'added');
    assert.equal(fs.existsSync(path.join(tempDir, '.github')), true);
    assert.equal(
      fs.existsSync(path.join(tempDir, '.github', 'copilot-instructions.md')),
      true
    );

    const outsideTarget = path.resolve(tempDir, '..', 'outside.md');
    const traversalResult = injectAgentInstructions(tempDir, '../outside.md');
    assert.equal(traversalResult.status, 'error');
    assert.equal(fs.existsSync(outsideTarget), false);
  });

  it('t-103: project registry deduplication, stats, unregister, and multi-project HTTP server', async () => {
    const regProjectA = createProjectDir('t103-reg-a-');
    const regProjectNoBoard = createProjectDir('t103-reg-noboard-');
    const regProjectMissing = createProjectDir('t103-reg-missing-');

    const regStorageA = new BoardStorage(regProjectA);
    regStorageA.ensureInitialized();
    regStorageA.addTask({ title: 'Open Task 1', category: 'Backlog' });
    regStorageA.addTask({ title: 'Open Task 2', category: 'Bugs' });
    regStorageA.addTask({ title: 'Done Task', category: 'Backlog', done: true });

    registerProject(regProjectA);
    registerProject(regProjectA);
    if (process.platform === 'win32') {
      registerProject(regProjectA.toUpperCase());
    } else {
      registerProject(regProjectA + path.sep);
      const regProjectASymlink = path.join(tempRoot, 't103-reg-a-link');
      fs.symlinkSync(regProjectA, regProjectASymlink);
      try {
        registerProject(regProjectASymlink);
      } finally {
        fs.unlinkSync(regProjectASymlink);
      }
    }
    registerProject(regProjectNoBoard);
    registerProject(regProjectMissing);
    fs.rmSync(regProjectMissing, { recursive: true, force: true });

    const statsList = listProjectsWithStats();
    const matchesA = findMatchingProjects(statsList, regProjectA);
    assert.equal(matchesA.length, 1);
    assert.equal(matchesA[0].exists, true);
    assert.equal(matchesA[0].hasBoard, true);
    assert.equal(matchesA[0].openCount, 2);

    const matchesNoBoard = findMatchingProjects(statsList, regProjectNoBoard);
    assert.equal(matchesNoBoard.length, 1);
    assert.equal(matchesNoBoard[0].exists, true);
    assert.equal(matchesNoBoard[0].hasBoard, false);
    assert.equal(matchesNoBoard[0].openCount, 0);

    const matchesMissing = findMatchingProjects(statsList, regProjectMissing);
    assert.equal(matchesMissing.length, 1);
    assert.equal(matchesMissing[0].exists, false);
    assert.equal(matchesMissing[0].hasBoard, false);
    assert.equal(matchesMissing[0].openCount, 0);

    unregisterProject(regProjectA);
    const afterUnregister = listProjectsWithStats();
    assert.equal(findMatchingProjects(afterUnregister, regProjectA).length, 0);
    assert.equal(fs.existsSync(path.join(regProjectA, '.cork', 'backlog.jsonc')), true);

    unregisterProject(regProjectNoBoard);
    unregisterProject(regProjectMissing);

    const tempProjectA = createProjectDir('t103-srv-a-');
    const tempProjectB = createProjectDir('t103-srv-b-');
    const storageA = new BoardStorage(tempProjectA);
    const storageB = new BoardStorage(tempProjectB);
    storageA.ensureInitialized();
    storageB.ensureInitialized();
    storageA.addTask({ title: 'Isolated Task A', category: 'Backlog' });

    const handle = await startServer(storageA, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    try {
      assert.ok(handle.port > 0);

      const healthRes = await requestJson(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.data?.ok, true);
      assert.equal(healthRes.data?.service, 'cork');

      const addProjectRes = await requestJson(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: { path: tempProjectB },
      });
      assert.ok(addProjectRes.status === 200 || addProjectRes.status === 201);
      assert.equal(findMatchingProjects(listProjectsWithStats(), tempProjectB).length, 1);

      const boardARes = await requestJson(
        `${baseUrl}/api/board?project=${encodeURIComponent(tempProjectA)}`
      );
      const boardBRes = await requestJson(
        `${baseUrl}/api/board?project=${encodeURIComponent(tempProjectB)}`
      );
      assert.equal(boardARes.status, 200);
      assert.equal(boardBRes.status, 200);
      assert.equal(
        boardARes.data.board.tasks.some((t) => t.title === 'Isolated Task A'),
        true
      );
      assert.equal(
        boardBRes.data.board.tasks.some((t) => t.title === 'Isolated Task A'),
        false
      );

      const addTaskBRes = await requestJson(
        `${baseUrl}/api/tasks?project=${encodeURIComponent(tempProjectB)}`,
        {
          method: 'POST',
          body: { title: 'Isolated Task B', priority: 'high' },
        }
      );
      assert.equal(addTaskBRes.status, 201);
      assert.equal(
        storageB.readBoard().tasks.some((t) => t.title === 'Isolated Task B'),
        true
      );
      assert.equal(
        storageA.readBoard().tasks.some((t) => t.title === 'Isolated Task B'),
        false
      );

      const getInstrRes = await requestJson(
        `${baseUrl}/api/agent-instructions?project=${encodeURIComponent(tempProjectB)}`
      );
      assert.equal(getInstrRes.status, 200);
      const instrTargets = extractInstructionTargets(getInstrRes.data);
      assert.ok(
        instrTargets.some(
          (t) => (t.file ?? t.target ?? t.relativePath ?? t.path) === 'AGENTS.md'
        )
      );

      const postInstrRes = await requestJson(
        `${baseUrl}/api/agent-instructions?project=${encodeURIComponent(tempProjectB)}`,
        {
          method: 'POST',
          body: { files: ['AGENTS.md'] },
        }
      );
      assert.ok(postInstrRes.status === 200 || postInstrRes.status === 201);
      assert.equal(fs.existsSync(path.join(tempProjectB, 'AGENTS.md')), true);
      assert.equal(fs.existsSync(path.join(tempProjectA, 'AGENTS.md')), false);
    } finally {
      await handle.close();
    }

    await assert.rejects(() => fetch(`${baseUrl}/api/health`));
  });

  it('project switching API handles quoted paths, unregistered errors, and canonical path casing', async () => {
    const projDefault = createProjectDir('proj-switch-default-');
    const projQuoted = createProjectDir('proj-switch-quoted-');
    const projUnregistered = createProjectDir('proj-switch-unreg-');

    new BoardStorage(projDefault).ensureInitialized();
    new BoardStorage(projQuoted).ensureInitialized();

    const canonicalExpected = (p) => {
      const resolved = path.resolve(p);
      return process.platform === 'win32'
        ? resolved.replace(/^[a-z]:/, (d) => d.toUpperCase())
        : resolved;
    };

    const handle = await startServer(new BoardStorage(projDefault), {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    try {
      const quotedRes = await requestJson(`${baseUrl}/api/projects`, {
        method: 'POST',
        body: { path: `"${projQuoted}"` },
      });
      assert.equal(quotedRes.status, 201);
      assert.equal(quotedRes.data?.project?.path, canonicalExpected(projQuoted));

      const unregRes = await requestJson(
        `${baseUrl}/api/board?project=${encodeURIComponent(projUnregistered)}`
      );
      assert.equal(unregRes.status, 404);
      assert.equal(unregRes.data?.error, 'Project is not registered');

      if (process.platform === 'win32') {
        const lowerMixed = projQuoted
          .replace(/^[A-Za-z]:/, (d) => d.toLowerCase())
          .replace(/\\/g, '/');
        const canonRes = await requestJson(
          `${baseUrl}/api/board?project=${encodeURIComponent(lowerMixed)}`
        );
        assert.equal(canonRes.status, 200);
        assert.equal(canonRes.data?.projectPath, canonicalExpected(projQuoted));
      }
    } finally {
      unregisterProject(projQuoted);
      await handle.close();
    }
  });

  it('UI sidebar and switchProject handle Windows escape paths, quotes, failed switches, and boot fallback', async () => {
    const flush = () => new Promise((r) => setTimeout(r, 15));

    const defaultPath = 'C:\\Users\\patri\\PycharmProjects\\cork';
    const fdmPath = 'C:\\Users\\patri\\PycharmProjects\\fdm';
    const trickyPath = "C:\\users\\O'Brien\\notes\\temp\\utils\\xml";

    let registered = [
      { path: defaultPath, name: 'cork', exists: true, openCount: 0 },
      { path: fdmPath, name: 'fdm', exists: true, openCount: 2 },
      { path: trickyPath, name: 'xml', exists: true, openCount: 1 },
    ];

    const makeBoardBody = (projPath) => ({
      projectName: path.win32.basename(projPath),
      projectPath: projPath,
      files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
      board: { categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }], tasks: [] },
    });

    const harness = createUiHarness({
      fetchHandler: async (url, opts) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects' && (!opts.method || opts.method === 'GET')) {
          return { status: 200, body: { defaultProject: defaultPath, projects: registered } };
        }
        if (parsed.pathname === '/api/projects' && opts.method === 'DELETE') {
          const reqBody = JSON.parse(opts.body);
          registered = registered.filter((p) => p.path !== reqBody.path);
          return { status: 200, body: { ok: true, projects: registered } };
        }
        if (parsed.pathname === '/api/board') {
          const requested = parsed.searchParams.get('project') || defaultPath;
          const match = registered.find((p) => p.path === requested);
          if (!match) {
            return { status: 404, body: { error: 'Project is not registered' } };
          }
          return { status: 200, body: makeBoardBody(match.path) };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: defaultPath, snippet: '', targets: [] } };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();
    assert.equal(harness.exports.activeProjectPath, defaultPath);

    const projectListEl = harness.getEl('project-list');
    assert.ok(projectListEl.innerHTML.includes('data-project-path='));
    assert.equal(projectListEl.innerHTML.includes('onclick='), false);
    assert.equal(projectListEl.innerHTML.includes('onkeydown='), false);

    // Click fdmPath (\U, \p, \P, \f)
    let items = parseProjectItems(projectListEl.innerHTML);
    assert.equal(items.length, 3);
    assert.equal(items[1].itemNode.dataset.projectPath, fdmPath);
    projectListEl.dispatchEvent({ type: 'click', target: items[1].itemNode });
    await flush();

    assert.equal(harness.exports.activeProjectPath, fdmPath);
    assert.ok(
      harness.fetchCalls.some(
        (c) => c.url === `/api/board?project=${encodeURIComponent(fdmPath)}`
      )
    );
    assert.equal(harness.replaceCalls.at(-1), `?project=${encodeURIComponent(fdmPath)}`);
    assert.equal(
      harness.eventSourceUrls.at(-1),
      `/api/events?project=${encodeURIComponent(fdmPath)}`
    );

    // Click trickyPath (\u, \n, \t, \x, and single quote ')
    items = parseProjectItems(projectListEl.innerHTML);
    assert.equal(items[2].itemNode.dataset.projectPath, trickyPath);
    projectListEl.dispatchEvent({ type: 'click', target: items[2].itemNode });
    await flush();

    assert.equal(harness.exports.activeProjectPath, trickyPath);
    assert.ok(
      harness.fetchCalls.some(
        (c) => c.url === `/api/board?project=${encodeURIComponent(trickyPath)}`
      )
    );

    // Failed switch should preserve active project, URL, and SSE, and show a single toast
    const replaceCountBeforeFail = harness.replaceCalls.length;
    const esCountBeforeFail = harness.eventSourceUrls.length;
    const toastsBeforeFail = harness.toasts.length;

    await harness.exports.switchProject('C:\\Users\\patri\\PycharmProjects\\not_registered');
    await flush();

    assert.equal(harness.exports.activeProjectPath, trickyPath);
    assert.equal(harness.replaceCalls.length, replaceCountBeforeFail);
    assert.equal(harness.eventSourceUrls.length, esCountBeforeFail);
    assert.equal(harness.toasts.length, toastsBeforeFail + 1);
    assert.equal(harness.toasts.at(-1), 'Project is not registered');

    // Click remove button on trickyPath; verifies exact path in DELETE body and fallback switch
    items = parseProjectItems(projectListEl.innerHTML);
    assert.ok(items[2].removeBtnNode);
    projectListEl.dispatchEvent({
      type: 'click',
      target: items[2].removeBtnNode,
      stopPropagation: () => {},
    });
    await flush();

    const deleteCall = harness.fetchCalls.find(
      (c) => c.url === '/api/projects' && c.opts.method === 'DELETE'
    );
    assert.ok(deleteCall);
    assert.deepEqual(JSON.parse(deleteCall.opts.body), { path: trickyPath });
    assert.equal(harness.exports.activeProjectPath, defaultPath);

    // Path comparison semantics (Windows case-insensitive/slashes vs POSIX case-sensitive)
    assert.equal(
      harness.exports.isSameProjectPath(
        'c:/Users/patri/cork/',
        'C:\\Users\\patri\\cork'
      ),
      true
    );
    assert.equal(
      harness.exports.isSameProjectPath('/tmp/MyProject/', '/tmp/MyProject'),
      true
    );
    assert.equal(
      harness.exports.isSameProjectPath('/tmp/MyProject', '/tmp/myproject'),
      false
    );

    // Boot with an unregistered ?project= query string recovers cleanly to default project
    const fallbackHarness = createUiHarness({
      initialSearch: `?project=${encodeURIComponent('C:\\Users\\patri\\missing')}`,
      fetchHandler: async (url) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return { status: 200, body: { defaultProject: defaultPath, projects: registered } };
        }
        if (parsed.pathname === '/api/board') {
          const requested = parsed.searchParams.get('project');
          if (requested && requested !== defaultPath) {
            return { status: 404, body: { error: 'Project is not registered' } };
          }
          return { status: 200, body: makeBoardBody(defaultPath) };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: defaultPath, snippet: '', targets: [] } };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();
    assert.equal(fallbackHarness.exports.activeProjectPath, defaultPath);
    assert.equal(fallbackHarness.replaceCalls.at(-1), '/');
    assert.equal(fallbackHarness.locationObj.search, '');
    assert.equal(
      fallbackHarness.eventSourceUrls.at(-1),
      `/api/events?project=${encodeURIComponent(defaultPath)}`
    );
  });

  it('UI HTML includes a valid inline SVG favicon for browser tabs', () => {
    for (const relPath of ['src/ui/index.html', 'dist/ui.html']) {
      const html = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      const match = html.match(/<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="([^"]+)"\s*\/?>/);
      assert.ok(match, `${relPath} must declare an SVG favicon link`);

      const href = match[1];
      assert.ok(href.startsWith('data:image/svg+xml,'), `${relPath} favicon must use an inline SVG data URI`);
      assert.equal(href.includes('#'), false, `${relPath} favicon data URI must escape '#' as '%23'`);

      const decodedSvg = decodeURIComponent(href.slice('data:image/svg+xml,'.length));
      assert.ok(decodedSvg.includes('<svg '), 'decoded favicon must contain <svg>');
      assert.ok(decodedSvg.includes("xmlns='http://www.w3.org/2000/svg'"), 'decoded favicon must include SVG xmlns');
      assert.ok(decodedSvg.includes('</svg>'), 'decoded favicon must close </svg>');
    }
  });

  it('archive deletion works via HTTP API, UI confirmation flow, and CSS overflow rules', async () => {
    const archProj = createProjectDir('arch-delete-');
    const storage = new BoardStorage(archProj);
    storage.ensureInitialized();

    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const q = `project=${encodeURIComponent(archProj)}`;

    try {
      const createRes = await requestJson(`${baseUrl}/api/tasks?${q}`, {
        method: 'POST',
        body: {
          title: 'Archive me',
          description: 'C:\\very\\long\\unbroken\\path\\without\\spaces\\example_file_name.ts',
        },
      });
      assert.equal(createRes.status, 201);
      const taskId = createRes.data.id;

      const archiveTaskRes = await requestJson(
        `${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/archive?${q}`,
        { method: 'POST' }
      );
      assert.equal(archiveTaskRes.status, 200);

      const listArchRes = await requestJson(`${baseUrl}/api/archive?${q}`);
      assert.equal(listArchRes.status, 200);
      assert.equal(
        listArchRes.data.archived.some((t) => t.id === taskId),
        true
      );

      const delArchRes = await requestJson(
        `${baseUrl}/api/tasks/${encodeURIComponent(taskId)}?${q}`,
        { method: 'DELETE' }
      );
      assert.equal(delArchRes.status, 200);
      assert.deepEqual(delArchRes.data, { ok: true });

      const afterArchRes = await requestJson(`${baseUrl}/api/archive?${q}`);
      assert.equal(afterArchRes.status, 200);
      assert.equal(
        afterArchRes.data.archived.some((t) => t.id === taskId),
        false
      );

      const diskArchive = JSON.parse(
        fs.readFileSync(path.join(archProj, '.cork', 'archive.json'), 'utf-8')
      );
      assert.equal(
        diskArchive.archived.some((t) => t.id === taskId),
        false
      );
    } finally {
      await handle.close();
    }

    const flush = () => new Promise((r) => setTimeout(r, 15));
    const projPath = 'C:\\Users\\patri\\PycharmProjects\\cork';
    let archivedItems = [
      {
        id: 't-201',
        categoryId: 'cat-backlog',
        categoryName: 'Backlog',
        title: 'Archived task',
        description: 'Details',
        priority: 'normal',
        createdBy: 'human',
        completedBy: 'human',
        completedAt: '2026-11-20T20:00:00.000Z',
      },
    ];

    const harness = createUiHarness({
      fetchHandler: async (url, opts) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: {
              defaultProject: projPath,
              projects: [{ path: projPath, name: 'cork', exists: true, openCount: 0 }],
            },
          };
        }
        if (parsed.pathname === '/api/board') {
          return {
            status: 200,
            body: {
              projectName: 'cork',
              projectPath: projPath,
              files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
              board: { categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }], tasks: [] },
            },
          };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: '', targets: [] } };
        }
        if (parsed.pathname === '/api/archive') {
          return { status: 200, body: { version: 1, archived: archivedItems } };
        }
        if (parsed.pathname === '/api/tasks/t-201' && opts.method === 'DELETE') {
          archivedItems = archivedItems.filter((t) => t.id !== 't-201');
          return { status: 200, body: { ok: true } };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();
    await harness.exports.loadArchive();

    const tbodyEl = harness.getEl('archive-tbody');
    assert.ok(tbodyEl.innerHTML.includes('class="archive-title-cell"'));
    assert.ok(tbodyEl.innerHTML.includes('class="archive-desc"'));
    assert.ok(tbodyEl.innerHTML.includes('class="archive-actions-cell"'));
    assert.ok(tbodyEl.innerHTML.includes('title="Permanently delete archived task"'));
    assert.ok(tbodyEl.innerHTML.includes('aria-label="Delete archived task t-201"'));
    assert.ok(tbodyEl.innerHTML.includes("onclick=\"handleDeleteArchived('t-201')\""));
    assert.ok(tbodyEl.innerHTML.includes('>Delete</button>'));

    // First click switches button into Delete? confirmation without issuing DELETE
    await harness.exports.handleDeleteArchived('t-201');
    assert.equal(
      harness.fetchCalls.some((c) => c.opts.method === 'DELETE'),
      false
    );
    assert.ok(tbodyEl.innerHTML.includes('btn-danger confirming'));
    assert.ok(tbodyEl.innerHTML.includes('>Delete?</button>'));

    // Second click issues DELETE and removes item from archive UI
    await harness.exports.handleDeleteArchived('t-201');
    await flush();
    assert.ok(
      harness.fetchCalls.some(
        (c) =>
          c.opts.method === 'DELETE' &&
          c.url === `/api/tasks/t-201?project=${encodeURIComponent(projPath)}`
      )
    );
    assert.equal(harness.exports.state.archive.length, 0);
    assert.ok(tbodyEl.innerHTML.includes('No archived tasks yet.'));

    const indexHtml = fs.readFileSync(path.join(repoRoot, 'src', 'ui', 'index.html'), 'utf-8');
    assert.ok(indexHtml.includes('<th style="text-align:right;">Actions</th>'));

    const viewsCss = fs.readFileSync(
      path.join(repoRoot, 'src', 'ui', 'styles', 'views.css'),
      'utf-8'
    );
    const wrapMatch = viewsCss.match(/\.archive-table-wrap\s*\{([^}]*)\}/);
    assert.ok(wrapMatch);
    assert.ok(wrapMatch[1].includes('overflow-x: auto;'));
    assert.equal(wrapMatch[1].includes('overflow: hidden;'), false);
  });

  it('cork rebrand: legacy .cboard storage compatibility, agent section upgrade, and CLI help output', () => {
    // 1. Legacy .cboard/ directory is still read seamlessly, while fresh projects use .cork/
    const legacyDir = createProjectDir('legacy-cboard-');
    const legacyStoragePath = path.join(legacyDir, '.cboard');
    fs.mkdirSync(legacyStoragePath, { recursive: true });
    fs.writeFileSync(
      path.join(legacyStoragePath, 'backlog.jsonc'),
      JSON.stringify({
        version: 1,
        nextTaskId: 102,
        categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }],
        tasks: [
          {
            id: 't-101',
            categoryId: 'cat-backlog',
            title: 'Legacy task',
            description: 'From legacy .cboard folder',
            priority: 'normal',
            done: false,
            createdBy: 'human',
            updatedAt: '2026-11-20T00:00:00.000Z',
          },
        ],
      }),
      'utf-8'
    );

    const legacyStorage = new BoardStorage(legacyDir);
    assert.equal(legacyStorage.dirName, '.cboard');
    const legacyBoard = legacyStorage.readBoard();
    assert.equal(legacyBoard.tasks.length, 1);
    assert.equal(legacyBoard.tasks[0].title, 'Legacy task');
    assert.equal(fs.existsSync(path.join(legacyDir, '.cork')), false);

    // 2. injectAgentInstructions detects and upgrades legacy cboard sections in place
    const upgradeDir = createProjectDir('upgrade-agent-');
    const agentsFile = path.join(upgradeDir, 'AGENTS.md');
    fs.writeFileSync(
      agentsFile,
      [
        '# Repo Guide',
        '',
        '## Project Backlog (cboard)',
        'This project uses `cboard` for tasks.',
        '',
        '## Other Section',
        'Keep me.',
        '',
      ].join('\n'),
      'utf-8'
    );

    const statusBefore = extractInstructionTargets(getAgentInstructionStatus(upgradeDir)).find(
      (t) => t.file === 'AGENTS.md'
    );
    assert.ok(statusBefore);
    assert.equal(statusBefore.hasInstructions, true);

    const upgradeResult = injectAgentInstructions(upgradeDir, 'AGENTS.md', {
      updateExisting: true,
    });
    assert.equal(upgradeResult.status, 'updated');

    const upgradedContent = fs.readFileSync(agentsFile, 'utf-8');
    assert.equal(countOccurrences(upgradedContent, '## Project Backlog (cork)'), 1);
    assert.equal(upgradedContent.includes('## Project Backlog (cboard)'), false);
    assert.ok(upgradedContent.includes('cork init-agent') === false);
    assert.ok(upgradedContent.includes('cork list --json'));
    assert.ok(upgradedContent.includes('## Other Section'));
    assert.ok(upgradedContent.includes('Keep me.'));

    // 3. Built CLI help uses cork for all commands including cork init-agent
    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const helpOutput = execFileSync(process.execPath, [cliPath, '--help'], {
      cwd: repoRoot,
      env: { ...process.env, CORK_HOME: tempCorkHome },
      encoding: 'utf-8',
    });
    assert.ok(helpOutput.includes('cork init-agent'));
    assert.ok(helpOutput.includes('cork [serve]'));
    assert.equal(/cboard/i.test(helpOutput), false);
  });

  it('agent questions: storage lifecycle, auto-creating Questions column, legacy normalization, and archive/reopen', () => {
    // 1. Legacy board without Questions column auto-normalizes type='task' and auto-creates Questions on askQuestion
    const legacyBoardDir = createProjectDir('q-legacy-');
    const corkDir = path.join(legacyBoardDir, '.cork');
    fs.mkdirSync(corkDir, { recursive: true });
    fs.writeFileSync(
      path.join(corkDir, 'backlog.jsonc'),
      JSON.stringify({
        version: 1,
        nextTaskId: 102,
        categories: [
          { id: 'cat-backlog', name: 'Backlog', order: 0 },
          { id: 'cat-bugs', name: 'Bugs', order: 1 },
        ],
        tasks: [
          {
            id: 't-101',
            categoryId: 'cat-backlog',
            title: 'Implement OAuth callback',
            description: 'Needs redirect URL decision',
            priority: 'high',
            done: false,
            createdBy: 'human',
            updatedAt: '2026-11-20T00:00:00.000Z',
          },
        ],
      }),
      'utf-8'
    );

    const storage = new BoardStorage(legacyBoardDir);
    const initialBoard = storage.readBoard();
    assert.equal(initialBoard.tasks[0].type, 'task');
    assert.equal(initialBoard.tasks[0].answer, undefined);

    // Asking a question auto-creates the Questions category
    const question = storage.askQuestion({
      title: 'Should OAuth redirect to /app or /home?',
      description: 'Option A: /app, Option B: /home',
      relatedTaskId: 't-101',
      priority: 'high',
    });
    assert.equal(question.type, 'question');
    assert.equal(question.categoryId, 'cat-questions');
    assert.equal(question.answer, '');
    assert.equal(question.relatedTaskId, 't-101');
    assert.equal(question.createdBy, 'agent');

    const boardAfterAsk = storage.readBoard();
    assert.equal(
      boardAfterAsk.categories.some((c) => c.id === 'cat-questions' && c.name === 'Questions'),
      true
    );

    // answerQuestion rejects non-question cards
    assert.throws(() => storage.answerQuestion('t-101', 'Invalid'), /not a question card/);

    // answerQuestion updates question answer
    const answered = storage.answerQuestion(question.id, 'Redirect to /app');
    assert.ok(answered);
    assert.equal(answered.answer, 'Redirect to /app');

    // updateTask can clear relatedTaskId and convert types cleanly
    const task2 = storage.addTask({ title: 'Convertible item', category: 'Backlog' });
    const convertedQ = storage.updateTask(task2.id, {
      type: 'question',
      answer: 'Draft answer',
      relatedTaskId: 't-101',
    });
    assert.equal(convertedQ?.type, 'question');
    assert.equal(convertedQ?.answer, 'Draft answer');
    assert.equal(convertedQ?.relatedTaskId, 't-101');

    const clearedRel = storage.updateTask(task2.id, { relatedTaskId: null });
    assert.equal(clearedRel?.relatedTaskId, undefined);

    const backToTask = storage.updateTask(task2.id, { type: 'task' });
    assert.equal(backToTask?.type, 'task');
    assert.equal(backToTask?.answer, undefined);
    assert.equal(backToTask?.relatedTaskId, undefined);

    // Archive and reopen preserve question type, answer, and relatedTaskId
    const archived = storage.archiveDoneTasks('agent', question.id);
    assert.equal(archived.length, 1);
    assert.equal(archived[0].type, 'question');
    assert.equal(archived[0].answer, 'Redirect to /app');
    assert.equal(archived[0].relatedTaskId, 't-101');

    const reopened = storage.reopenTask(question.id);
    assert.ok(reopened);
    assert.equal(reopened.type, 'question');
    assert.equal(reopened.answer, 'Redirect to /app');
    assert.equal(reopened.relatedTaskId, 't-101');
    assert.equal(reopened.done, false);
  });

  it('agent questions: CLI commands (ask, answer, list filters, done, help) and agent instructions snippet', () => {
    const cliDir = createProjectDir('q-cli-');
    const storage = new BoardStorage(cliDir);
    storage.ensureInitialized();
    const task = storage.addTask({
      title: 'Configure session lifetime',
      category: 'Backlog',
      priority: 'high',
    });

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: cliDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    // cork ask
    const askJson = runCli([
      'ask',
      'What session TTL should we use?',
      '-d',
      '24h vs 7d',
      '--for',
      task.id,
      '-p',
      'high',
      '--by',
      'agent',
    ]);
    const asked = JSON.parse(askJson);
    assert.equal(asked.type, 'question');
    assert.equal(asked.categoryId, 'cat-questions');
    assert.equal(asked.relatedTaskId, task.id);
    assert.equal(asked.answer, '');
    assert.equal(asked.createdBy, 'agent');

    // cork list plain text highlights blocked task and unanswered question
    const plainListBefore = runCli(['list']);
    assert.ok(plainListBefore.includes(`[BLOCKED by ${asked.id}]`));
    assert.ok(plainListBefore.includes(`[?] ${asked.id}`));
    assert.ok(plainListBefore.includes('[UNANSWERED]'));

    // cork list --type question --unanswered / --answered
    const unansweredList = JSON.parse(
      runCli(['list', '--json', '--type', 'question', '--unanswered'])
    );
    assert.equal(unansweredList.tasks.length, 1);
    assert.equal(unansweredList.tasks[0].id, asked.id);

    const answeredListBefore = JSON.parse(
      runCli(['list', '--json', '--type', 'question', '--answered'])
    );
    assert.equal(answeredListBefore.tasks.length, 0);

    // cork answer rejects non-question cards
    assert.throws(() =>
      execFileSync(process.execPath, [cliPath, 'answer', task.id, 'Should fail'], {
        cwd: cliDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
        stdio: 'pipe',
      })
    );

    // cork answer records human answer
    const answered = JSON.parse(runCli(['answer', asked.id, 'Use 7d sliding sessions']));
    assert.equal(answered.answer, 'Use 7d sliding sessions');

    const plainListAfter = runCli(['list']);
    assert.equal(plainListAfter.includes('[BLOCKED by'), false);
    assert.ok(plainListAfter.includes(`[A] ${asked.id}`));
    assert.ok(plainListAfter.includes('[ANSWERED]'));

    const answeredListAfter = JSON.parse(
      runCli(['list', '--json', '--type', 'question', '--answered'])
    );
    assert.equal(answeredListAfter.tasks.length, 1);
    assert.equal(answeredListAfter.tasks[0].answer, 'Use 7d sliding sessions');

    // cork done archives resolved question and preserves answer in archive
    const doneRes = JSON.parse(runCli(['done', asked.id, '--by', 'agent']));
    assert.equal(doneRes.type, 'question');
    assert.equal(doneRes.answer, 'Use 7d sliding sessions');

    const archOutput = runCli(['archived']);
    assert.ok(archOutput.includes(`[ARCHIVE] [Q] ${asked.id}`));

    // help includes ask & answer
    const helpOut = runCli(['--help']);
    assert.ok(helpOut.includes('cork ask'));
    assert.ok(helpOut.includes('cork answer'));

    // Agent instructions snippet contains clarification guidance and avoids init-agent self-reference
    const instr = getAgentInstructionStatus(cliDir);
    assert.ok(instr.snippet.includes('cork ask'));
    assert.ok(instr.snippet.includes('--for'));
    assert.ok(instr.snippet.includes('Clarification'));
    assert.equal(instr.snippet.includes('cork init-agent'), false);
  });

  it('agent questions: HTTP API CRUD and project unansweredQuestionCount stats', async () => {
    const apiDir = createProjectDir('q-api-');
    const storage = new BoardStorage(apiDir);
    storage.ensureInitialized();
    const t1 = storage.addTask({ title: 'Blocked task', category: 'Backlog' });
    registerProject(apiDir);

    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const q = `project=${encodeURIComponent(apiDir)}`;

    try {
      const postRes = await requestJson(`${baseUrl}/api/tasks?${q}`, {
        method: 'POST',
        body: {
          title: 'Use REST or GraphQL?',
          description: 'Need API style confirmation',
          type: 'question',
          relatedTaskId: t1.id,
          priority: 'high',
          createdBy: 'agent',
        },
      });
      assert.equal(postRes.status, 201);
      assert.equal(postRes.data.type, 'question');
      assert.equal(postRes.data.categoryId, 'cat-questions');
      assert.equal(postRes.data.relatedTaskId, t1.id);
      assert.equal(postRes.data.answer, '');

      const qId = postRes.data.id;

      const projRes1 = await requestJson(`${baseUrl}/api/projects`);
      assert.equal(projRes1.status, 200);
      const projEntry1 = findMatchingProjects(projRes1.data.projects, apiDir)[0];
      assert.ok(projEntry1);
      assert.equal(projEntry1.unansweredQuestionCount, 1);

      const patchAnswerRes = await requestJson(
        `${baseUrl}/api/tasks/${encodeURIComponent(qId)}?${q}`,
        {
          method: 'PATCH',
          body: {
            answer: 'Use REST for simplicity',
          },
        }
      );
      assert.equal(patchAnswerRes.status, 200);
      assert.equal(patchAnswerRes.data.answer, 'Use REST for simplicity');

      const projRes2 = await requestJson(`${baseUrl}/api/projects`);
      const projEntry2 = findMatchingProjects(projRes2.data.projects, apiDir)[0];
      assert.equal(projEntry2.unansweredQuestionCount, 0);

      const patchClearRel = await requestJson(
        `${baseUrl}/api/tasks/${encodeURIComponent(qId)}?${q}`,
        {
          method: 'PATCH',
          body: {
            relatedTaskId: null,
          },
        }
      );
      assert.equal(patchClearRel.status, 200);
      assert.equal(patchClearRel.data.relatedTaskId, undefined);
    } finally {
      unregisterProject(apiDir);
      await handle.close();
    }
  });

  it('agent questions: UI rendering across board, list, tiles, sidebar, and archive', async () => {
    const flush = () => new Promise((r) => setTimeout(r, 15));
    const projPath = 'C:\\Users\\patri\\PycharmProjects\\cork';

    const boardData = {
      projectName: 'cork',
      projectPath: projPath,
      files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
      board: {
        categories: [
          { id: 'cat-backlog', name: 'Backlog', order: 0 },
          { id: 'cat-questions', name: 'Questions', order: 1 },
        ],
        tasks: [
          {
            id: 't-101',
            categoryId: 'cat-backlog',
            type: 'task',
            title: 'Implement auth',
            description: 'Needs decision',
            priority: 'high',
            done: false,
            createdBy: 'human',
            updatedAt: '2026-11-20T00:00:00.000Z',
          },
          {
            id: 't-102',
            categoryId: 'cat-questions',
            type: 'question',
            title: 'Which OAuth provider?',
            description: 'GitHub vs Google',
            answer: '',
            relatedTaskId: 't-101',
            priority: 'high',
            done: false,
            createdBy: 'agent',
            updatedAt: '2026-11-20T00:00:00.000Z',
          },
          {
            id: 't-103',
            categoryId: 'cat-questions',
            type: 'question',
            title: 'Use strict CSP?',
            description: '',
            answer: 'Yes, enable strict CSP',
            priority: 'normal',
            done: false,
            createdBy: 'agent',
            updatedAt: '2026-11-20T00:00:00.000Z',
          },
        ],
      },
    };

    const archiveItems = [
      {
        id: 't-99',
        categoryId: 'cat-questions',
        categoryName: 'Questions',
        type: 'question',
        title: 'Store tokens in cookie?',
        description: 'HttpOnly vs localStorage',
        answer: 'Use HttpOnly cookies',
        relatedTaskId: 't-101',
        priority: 'high',
        createdBy: 'agent',
        completedBy: 'agent',
        completedAt: '2026-11-19T12:00:00.000Z',
      },
    ];

    const harness = createUiHarness({
      fetchHandler: async (url) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: {
              defaultProject: projPath,
              projects: [
                {
                  path: projPath,
                  name: 'cork',
                  exists: true,
                  openCount: 3,
                  unansweredQuestionCount: 1,
                },
              ],
            },
          };
        }
        if (parsed.pathname === '/api/board') {
          return { status: 200, body: boardData };
        }
        if (parsed.pathname === '/api/archive') {
          return { status: 200, body: { version: 1, archived: archiveItems } };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: '', targets: [] } };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();

    // Sidebar shows ?1 badge without inline handlers
    const sidebarHtml = harness.getEl('project-list').innerHTML;
    assert.ok(sidebarHtml.includes('class="project-question-badge"'));
    assert.ok(sidebarHtml.includes('?1'));
    assert.equal(sidebarHtml.includes('onclick='), false);

    // Toolbar questions button updates with unanswered count
    assert.equal(harness.getEl('filter-questions-label').textContent, '1 needs answer');
    assert.equal(harness.getEl('filter-questions-btn').classList.contains('has-unanswered'), true);

    // Board view renders question cards, status badges, and blocked link chips
    const boardEl = harness.getEl('board-view');
    assert.ok(boardEl.innerHTML.includes('card-question question-unanswered'));
    assert.ok(boardEl.innerHTML.includes('card-question question-answered'));
    assert.ok(boardEl.innerHTML.includes('Needs answer'));
    assert.ok(boardEl.innerHTML.includes('Answered'));
    assert.ok(boardEl.innerHTML.includes('Blocks t-101'));
    assert.ok(boardEl.innerHTML.includes('Waiting on t-102'));
    assert.ok(boardEl.innerHTML.includes('Yes, enable strict CSP'));

    // List and Tiles views also render question/blocked indicators
    harness.exports.setView('list');
    assert.ok(boardEl.innerHTML.includes('list-row-question question-unanswered'));
    assert.ok(boardEl.innerHTML.includes('Waiting on t-102'));

    harness.exports.setView('tiles');
    assert.ok(boardEl.innerHTML.includes('tile-question question-unanswered'));
    assert.ok(boardEl.innerHTML.includes('Waiting'));

    // Archive renders archived question badge & answer
    await harness.exports.loadArchive();
    const tbodyHtml = harness.getEl('archive-tbody').innerHTML;
    assert.ok(tbodyHtml.includes('badge-question-archive'));
    assert.ok(tbodyHtml.includes('Use HttpOnly cookies'));
    assert.ok(tbodyHtml.includes('for t-101'));
  });

  it('server build identity, embedded UI precedence, and legacy server auto-replacement', async () => {
    const projDir = createProjectDir('stale-server-');
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();

    // Place a decoy ui.html next to cork-bundle.mjs to verify embedded __CORK_UI_HTML__ takes precedence
    const decoyUiPath = path.join(tempRoot, 'ui.html');
    fs.writeFileSync(decoyUiPath, '<html><body>DECOY-STALE-UI</body></html>', 'utf-8');

    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });

    try {
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const healthRes = await requestJson(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.data?.version, 'test-ver');
      assert.equal(healthRes.data?.buildId, 'test-build-123');

      const uiRes = await fetch(`${baseUrl}/`);
      const uiBody = await uiRes.text();
      assert.equal(uiRes.status, 200);
      assert.equal(uiBody, '<html><body>test</body></html>');
      assert.equal(uiBody.includes('DECOY-STALE-UI'), false);
    } finally {
      await handle.close();
      fs.rmSync(decoyUiPath, { force: true });
    }

    // Spawn a mock legacy v1.0.0 server returning /api/health without version/buildId
    const mockScript = `
      const http = require('node:http');
      const server = http.createServer((req, res) => {
        if (req.url === '/api/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, service: 'cork', pid: process.pid }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Route not found' }));
      });
      server.listen(0, '127.0.0.1', () => {
        process.stdout.write(String(server.address().port) + '\\n');
      });
      process.on('SIGTERM', () => server.close(() => process.exit(0)));
    `;

    const child = spawn(process.execPath, ['-e', mockScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const legacyPort = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Mock legacy server start timeout')), 5000);
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString();
          const line = buf.trim();
          if (line) {
            clearTimeout(timer);
            resolve(Number(line));
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Mock server exited early with code ${code}`));
        });
      });

      assert.ok(Number.isInteger(legacyPort) && legacyPort > 0);
      const legacyInfo = {
        pid: child.pid,
        port: legacyPort,
        url: `http://127.0.0.1:${legacyPort}`,
        startedAt: '2026-11-20T21:14:21.176Z',
      };
      writeServerInfo(legacyInfo);

      const probed = await probeRunningServer();
      assert.ok(probed);
      assert.equal(probed.pid, child.pid);
      assert.equal(probed.buildId, undefined);
      assert.equal(probed.version, undefined);

      const stopped = await stopRunningServer(probed);
      assert.equal(stopped, true);
      assert.equal(readServerInfo(), null);
      assert.equal(await probeRunningServer(), null);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  });

  it('t-105: hold priority lifecycle across storage, CLI, HTTP API, agent snippet, and desktop UI', async () => {
    // 1. normalizePriority aliases & storage lifecycle (add, readBoard normalization, archive, reopen)
    assert.equal(normalizePriority('hold'), 'hold');
    assert.equal(normalizePriority('on-hold'), 'hold');
    assert.equal(normalizePriority('ON_HOLD'), 'hold');
    assert.equal(normalizePriority('On Hold'), 'hold');
    assert.equal(normalizePriority('unknown'), undefined);

    const tempDir = createProjectDir('t105-hold-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const holdTask = storage.addTask({
      title: 'Hold off feature',
      category: 'Backlog',
      priority: 'hold',
      description: 'Do not implement yet',
    });
    assert.equal(holdTask.priority, 'hold');

    const diskBoard = JSON.parse(
      fs
        .readFileSync(storage.backlogPath, 'utf-8')
        .replace(/^\s*\/\/.*$/gm, '')
    );
    diskBoard.tasks.push({
      id: 't-999',
      categoryId: 'cat-backlog',
      type: 'task',
      title: 'Alias priority task',
      description: '',
      priority: 'on-hold',
      done: false,
      createdBy: 'human',
      updatedAt: '2026-11-22T00:00:00.000Z',
    });
    fs.writeFileSync(storage.backlogPath, JSON.stringify(diskBoard, null, 2), 'utf-8');

    const normalizedBoard = storage.readBoard();
    assert.equal(normalizedBoard.tasks.find((t) => t.id === 't-999')?.priority, 'hold');

    const archived = storage.archiveDoneTasks('human', holdTask.id);
    assert.equal(archived.length, 1);
    assert.equal(archived[0].priority, 'hold');

    const reopened = storage.reopenTask(holdTask.id);
    assert.ok(reopened);
    assert.equal(reopened.priority, 'hold');

    // 2. CLI add, list, update, --help, and AGENT_SNIPPET
    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: tempDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    const addedCli = JSON.parse(runCli(['add', 'Defer API v2', '-p', 'hold', '-c', 'Backlog']));
    assert.equal(addedCli.priority, 'hold');

    const aliasCli = JSON.parse(runCli(['add', 'Defer billing', '-p', 'on-hold', '-c', 'Backlog']));
    assert.equal(aliasCli.priority, 'hold');

    const normalCli = JSON.parse(runCli(['add', 'Normal work', '-p', 'normal', '-c', 'Backlog']));
    const updatedCli = JSON.parse(runCli(['update', normalCli.id, '-p', 'hold']));
    assert.equal(updatedCli.priority, 'hold');

    const filteredJson = JSON.parse(runCli(['list', '--json', '-p', 'hold']));
    assert.ok(filteredJson.tasks.every((t) => t.priority === 'hold'));
    assert.ok(filteredJson.tasks.some((t) => t.id === addedCli.id));
    assert.ok(filteredJson.tasks.some((t) => t.id === aliasCli.id));
    assert.ok(filteredJson.tasks.some((t) => t.id === normalCli.id));

    const plainOut = runCli(['list', '-p', 'hold']);
    assert.ok(plainOut.includes('HOLD'));
    assert.ok(plainOut.includes('[ON HOLD]'));

    const helpOut = runCli(['--help']);
    assert.ok(helpOut.includes('<hold|low|normal|high>'));
    assert.ok(helpOut.includes('hold|low|normal|high'));

    assert.ok(AGENT_SNIPPET.includes('<hold|low|normal|high>'));
    assert.ok(AGENT_SNIPPET.includes('priority: "hold"'));

    // 3. HTTP API POST & PATCH
    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const q = `project=${encodeURIComponent(tempDir)}`;
    try {
      const postRes = await requestJson(`${baseUrl}/api/tasks?${q}`, {
        method: 'POST',
        body: { title: 'HTTP hold task', priority: 'hold' },
      });
      assert.equal(postRes.status, 201);
      assert.equal(postRes.data.priority, 'hold');

      const patchRes = await requestJson(
        `${baseUrl}/api/tasks/${encodeURIComponent(postRes.data.id)}?${q}`,
        {
          method: 'PATCH',
          body: { priority: 'on-hold' },
        }
      );
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.data.priority, 'hold');
    } finally {
      await handle.close();
    }

    // 4. Desktop UI harness: inline tokens, board/list/tiles/archive rendering, filter, cyclePriority
    const flush = () => new Promise((r) => setTimeout(r, 15));
    const projPath = 'C:\\Users\\patri\\PycharmProjects\\cork';
    const uiTasks = [
      {
        id: 't-101',
        categoryId: 'cat-backlog',
        type: 'task',
        title: 'Parked redesign',
        description: '',
        priority: 'hold',
        done: false,
        createdBy: 'human',
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
      {
        id: 't-102',
        categoryId: 'cat-backlog',
        type: 'task',
        title: 'Active task',
        description: '',
        priority: 'normal',
        done: false,
        createdBy: 'human',
        updatedAt: '2026-11-22T00:00:00.000Z',
      },
    ];
    const archiveItems = [
      {
        id: 't-90',
        categoryId: 'cat-backlog',
        categoryName: 'Backlog',
        type: 'task',
        title: 'Old parked task',
        description: '',
        priority: 'hold',
        createdBy: 'human',
        completedBy: 'human',
        completedAt: '2026-11-20T00:00:00.000Z',
      },
    ];

    const harness = createUiHarness({
      fetchHandler: async (url, opts) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: {
              defaultProject: projPath,
              projects: [{ path: projPath, name: 'cork', exists: true, openCount: 2 }],
            },
          };
        }
        if (parsed.pathname === '/api/board') {
          return {
            status: 200,
            body: {
              projectName: 'cork',
              projectPath: projPath,
              syncConfigured: false,
              files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
              board: {
                categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }],
                tasks: uiTasks,
              },
            },
          };
        }
        if (parsed.pathname === '/api/archive') {
          return { status: 200, body: { version: 1, archived: archiveItems } };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: '', targets: [] } };
        }
        if (parsed.pathname.startsWith('/api/tasks/') && opts.method === 'PATCH') {
          const taskId = decodeURIComponent(parsed.pathname.slice('/api/tasks/'.length));
          const patch = JSON.parse(opts.body);
          const task = uiTasks.find((t) => t.id === taskId);
          if (task && patch.priority) task.priority = patch.priority;
          return { status: 200, body: task || {} };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();

    const p1 = harness.exports.extractInlinePriority('Park for later !hold', 'normal');
    assert.equal(p1.title, 'Park for later');
    assert.equal(p1.priority, 'hold');

    const p2 = harness.exports.extractInlinePriority('Park !on-hold now', 'normal');
    assert.equal(p2.title, 'Park now');
    assert.equal(p2.priority, 'hold');

    const p3 = harness.exports.extractInlinePriority('Keep high !h', 'normal');
    assert.equal(p3.title, 'Keep high');
    assert.equal(p3.priority, 'high');

    const boardEl = harness.getEl('board-view');
    assert.ok(boardEl.innerHTML.includes('prio-hold'));
    assert.ok(boardEl.innerHTML.includes('badge-hold'));
    assert.ok(boardEl.innerHTML.includes('>On hold</button>'));

    harness.exports.setView('list');
    assert.ok(boardEl.innerHTML.includes('list-row prio-hold'));
    assert.ok(boardEl.innerHTML.includes('badge-hold'));

    harness.exports.setView('tiles');
    assert.ok(boardEl.innerHTML.includes('tile prio-hold'));
    assert.ok(boardEl.innerHTML.includes('tile-hold-badge'));

    await harness.exports.loadArchive();
    const tbodyHtml = harness.getEl('archive-tbody').innerHTML;
    assert.ok(tbodyHtml.includes('badge-hold'));
    assert.ok(tbodyHtml.includes('>On hold</span>'));

    // Filter to hold only
    harness.exports.setView('board');
    harness.exports.setPrioFilter('hold');
    assert.ok(boardEl.innerHTML.includes('Parked redesign'));
    assert.equal(boardEl.innerHTML.includes('Active task'), false);
    harness.exports.setPrioFilter('all');

    // Cycle priority: hold -> low -> normal -> high -> hold
    await harness.exports.cyclePriority('t-101');
    assert.equal(uiTasks[0].priority, 'low');
    await harness.exports.cyclePriority('t-101');
    assert.equal(uiTasks[0].priority, 'normal');
    await harness.exports.cyclePriority('t-101');
    assert.equal(uiTasks[0].priority, 'high');
    await harness.exports.cyclePriority('t-101');
    assert.equal(uiTasks[0].priority, 'hold');

    for (const relPath of ['src/ui/index.html', 'dist/ui.html']) {
      const html = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      assert.ok(html.includes('data-prio="hold"'), `${relPath} missing filter/modal hold button`);
      assert.ok(html.includes('data-dp-prio="hold"'), `${relPath} missing detail pane hold button`);
      assert.ok(html.includes('!hold'), `${relPath} missing !hold shortcut hint`);
    }
  });

  it('t-106: header Sync now button visibility, pending state, sync execution, error toast, and /api/board syncConfigured', async () => {
    clearSyncConfig();
    const tempDir = createProjectDir('t106-header-sync-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const handle = await startServer(storage, {
      port: 0,
      shouldOpen: false,
      registerAsSharedServer: false,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const resUnconfigured = await requestJson(`${baseUrl}/api/board`);
      assert.equal(resUnconfigured.status, 200);
      assert.equal(resUnconfigured.data.syncConfigured, false);

      writeSyncConfig({
        version: 1,
        provider: 'relay',
        relayUrl: 'http://127.0.0.1:4180',
        token: 'test-token-123',
        autoSync: true,
      });

      const resConfigured = await requestJson(`${baseUrl}/api/board`);
      assert.equal(resConfigured.status, 200);
      assert.equal(resConfigured.data.syncConfigured, true);

      clearSyncConfig();
      const resAfterClear = await requestJson(`${baseUrl}/api/board`);
      assert.equal(resAfterClear.status, 200);
      assert.equal(resAfterClear.data.syncConfigured, false);
    } finally {
      clearSyncConfig();
      await handle.close();
    }

    const flush = () => new Promise((r) => setTimeout(r, 15));
    const projPath = 'C:\\Users\\patri\\PycharmProjects\\cork';

    // 1. Unconfigured boot hides #sync-now-btn
    const unconfHarness = createUiHarness({
      includeSyncWizard: true,
      fetchHandler: async (url) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: { defaultProject: projPath, projects: [{ path: projPath, name: 'cork', exists: true, openCount: 0 }] },
          };
        }
        if (parsed.pathname === '/api/board') {
          return {
            status: 200,
            body: {
              projectName: 'cork',
              projectPath: projPath,
              syncConfigured: false,
              files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
              board: { categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }], tasks: [] },
            },
          };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: '', targets: [] } };
        }
        if (parsed.pathname === '/api/sync/status') {
          return { status: 200, body: { configured: false, config: null, projects: [] } };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });
    await flush();
    assert.equal(unconfHarness.getEl('sync-now-btn').style.display, 'none');

    // 2. Configured boot shows #sync-now-btn immediately, highlights pending ops, triggers sync, handles error, hides on disconnect
    let syncConfigured = true;
    let pendingOpsTotal = 2;
    let resolveSyncRequest = null;
    let failNextSync = false;

    const confHarness = createUiHarness({
      includeSyncWizard: true,
      fetchHandler: async (url, opts) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: { defaultProject: projPath, projects: [{ path: projPath, name: 'cork', exists: true, openCount: 0 }] },
          };
        }
        if (parsed.pathname === '/api/board') {
          return {
            status: 200,
            body: {
              projectName: 'cork',
              projectPath: projPath,
              syncConfigured,
              files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
              board: { categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }], tasks: [] },
            },
          };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: '', targets: [] } };
        }
        if (parsed.pathname === '/api/sync/status') {
          return {
            status: 200,
            body: syncConfigured
              ? {
                  configured: true,
                  relayReachable: true,
                  remoteProjectCount: 1,
                  pendingOpsTotal,
                  config: { provider: 'relay', relayUrl: 'http://127.0.0.1:4180', autoSync: true },
                  projects: [],
                }
              : { configured: false, config: null, projects: [] },
          };
        }
        if (parsed.pathname === '/api/sync/environment') {
          return { status: 200, body: { links: {}, tailscale: {}, wrangler: {}, docker: {} } };
        }
        if (parsed.pathname === '/api/sync/pairing') {
          return { status: 200, body: { configured: syncConfigured } };
        }
        if (parsed.pathname === '/api/sync/config' && opts.method === 'DELETE') {
          syncConfigured = false;
          return { status: 200, body: { ok: true, removed: true } };
        }
        if (parsed.pathname === '/api/sync' && opts.method === 'POST') {
          if (failNextSync) {
            return { status: 500, body: { error: 'Relay unreachable' } };
          }
          pendingOpsTotal = 0;
          return await new Promise((resolve) => {
            resolveSyncRequest = () =>
              resolve({
                status: 200,
                body: {
                  synced: [{ projectId: 'p1', projectName: 'cork', appliedCount: 2, pushed: true }],
                  skippedMissing: [],
                  errors: [],
                },
              });
          });
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();
    const syncNowBtn = confHarness.getEl('sync-now-btn');
    const syncNowLabel = confHarness.getEl('sync-now-label');
    assert.equal(syncNowBtn.style.display, 'inline-flex');
    assert.equal(syncNowBtn.classList.contains('has-pending'), true);

    const fetchCountBeforeSync = confHarness.fetchCalls.length;
    const syncPromise = confHarness.exports.triggerSyncNow();
    await flush();

    // While in-flight: disabled, spinning, label updated
    assert.equal(syncNowBtn.disabled, true);
    assert.equal(syncNowBtn.classList.contains('syncing'), true);
    assert.equal(syncNowLabel.textContent, 'Syncing...');

    assert.ok(typeof resolveSyncRequest === 'function');
    resolveSyncRequest();
    await syncPromise;

    assert.equal(syncNowBtn.disabled, false);
    assert.equal(syncNowBtn.classList.contains('syncing'), false);
    assert.equal(syncNowBtn.classList.contains('has-pending'), false);
    assert.equal(syncNowLabel.textContent, 'Sync now');
    assert.equal(confHarness.toasts.at(-1), 'Synced 1 project(s), applied 2 mobile update(s)');

    const postSyncCalls = confHarness.fetchCalls.slice(fetchCountBeforeSync);
    const syncPost = postSyncCalls.find((c) => c.url === '/api/sync' && c.opts.method === 'POST');
    assert.ok(syncPost);
    assert.deepEqual(JSON.parse(syncPost.opts.body), { all: true });
    assert.equal(postSyncCalls.some((c) => c.url === '/api/sync/environment'), false);
    assert.equal(postSyncCalls.some((c) => c.url === '/api/sync/pairing'), false);

    // Failed sync while modal is closed surfaces toast & resets button
    failNextSync = true;
    await confHarness.exports.triggerSyncNow();
    assert.equal(syncNowBtn.disabled, false);
    assert.equal(syncNowBtn.classList.contains('syncing'), false);
    assert.equal(confHarness.toasts.at(-1), 'Relay unreachable');

    // Disconnecting hides header button
    await confHarness.exports.handleDisconnectSync();
    await confHarness.exports.handleDisconnectSync();
    await flush();
    assert.equal(syncNowBtn.style.display, 'none');

    for (const relPath of ['src/ui/index.html', 'dist/ui.html']) {
      const html = fs.readFileSync(path.join(repoRoot, relPath), 'utf-8');
      assert.ok(html.includes('id="sync-now-btn"'), `${relPath} missing sync-now-btn`);
      assert.ok(html.includes('onclick="triggerSyncNow()"'), `${relPath} missing triggerSyncNow()`);
      assert.ok(html.includes('style="display:none;"'), `${relPath} missing initial display:none`);
    }
  });

  it('triage workflow: stage transitions, --actionable filter, blockedBy, and opt-in needsReview gate', () => {
    const cliDir = createProjectDir('triage-cli-');
    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: cliDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    // 1. Add task defaults to stage: inbox
    const added = JSON.parse(runCli(['add', 'Fix wheel spin jitter', '-c', 'Bugs', '-p', 'high']));
    assert.equal(added.stage, 'inbox');

    // 2. Add a hold task in ready stage and a blocked task in ready stage
    const holdReady = JSON.parse(
      runCli(['add', 'Hold task in ready', '-c', 'Backlog', '-p', 'hold', '--stage', 'ready'])
    );
    assert.equal(holdReady.stage, 'ready');
    assert.equal(holdReady.priority, 'hold');

    const blockedReady = JSON.parse(
      runCli(['add', 'Blocked task in ready', '-c', 'Backlog', '-p', 'normal', '--stage', 'ready'])
    );
    const blockingQ = JSON.parse(
      runCli(['ask', 'Which easing curve?', '--for', blockedReady.id, '--by', 'agent'])
    );
    assert.equal(blockingQ.stage, undefined);

    // 3. cork list --json includes blockedBy and --actionable excludes inbox, hold, and blocked
    const listBefore = JSON.parse(runCli(['list', '--json']));
    const blockedEntry = listBefore.tasks.find((t) => t.id === blockedReady.id);
    assert.deepEqual(blockedEntry.blockedBy, [blockingQ.id]);

    const actionableBefore = JSON.parse(runCli(['list', '--actionable', '--json']));
    assert.equal(actionableBefore.tasks.length, 0);

    // 4. Triage blocked task -> metadata saved, stage NOT changed to triaged while blocked
    const triagedBlocked = JSON.parse(
      runCli([
        'triage',
        added.id,
        '--desc',
        'Inspect wheel physics step',
        '--files',
        'src/wheel.ts,src/state.ts',
        '--acceptance',
        'npm test passes',
        '--acceptance',
        '60fps under --preset=finale_wheel',
        '--blast-state',
        'Wheel angle accumulator',
        '--blast-ui',
        'Spin HUD overlay',
        '--blast-lifecycle',
        'Reset timer on unmount',
        '--verify',
        '--preset=finale_wheel',
        '--by',
        'agent',
      ])
    );
    assert.equal(triagedBlocked.stage, 'triaged');
    assert.deepEqual(triagedBlocked.files, ['src/wheel.ts', 'src/state.ts']);
    assert.deepEqual(triagedBlocked.acceptance, [
      'npm test passes',
      '60fps under --preset=finale_wheel',
    ]);
    assert.deepEqual(triagedBlocked.blastRadius, {
      state: 'Wheel angle accumulator',
      ui: 'Spin HUD overlay',
      lifecycle: 'Reset timer on unmount',
    });
    assert.equal(triagedBlocked.verifyHint, '--preset=finale_wheel');

    // Also test triage on a task blocked by an unanswered question keeps its stage
    const inboxBlocked = JSON.parse(runCli(['add', 'Needs answer before triage', '-c', 'Backlog']));
    const q2 = JSON.parse(runCli(['ask', 'Keep or drop?', '--for', inboxBlocked.id, '--by', 'agent']));
    const afterBlockedTriage = JSON.parse(
      runCli(['triage', inboxBlocked.id, '--files', 'src/foo.ts', '--by', 'agent'])
    );
    assert.equal(afterBlockedTriage.stage, 'inbox');
    assert.deepEqual(afterBlockedTriage.files, ['src/foo.ts']);

    // 5. cork list --stage triaged
    const triagedList = JSON.parse(runCli(['list', '--stage', 'triaged', '--json']));
    assert.deepEqual(
      triagedList.tasks.map((t) => t.id),
      [added.id]
    );

    // 6. Move to ready -> now appears in --actionable
    const movedReady = JSON.parse(runCli(['move', added.id, 'ready']));
    assert.equal(movedReady.stage, 'ready');
    const actionableNow = JSON.parse(runCli(['list', '--actionable', '--json']));
    assert.deepEqual(
      actionableNow.tasks.map((t) => t.id),
      [added.id]
    );

    // Move to in_progress -> no longer in --actionable
    const movedIp = JSON.parse(runCli(['move', added.id, 'in_progress']));
    assert.equal(movedIp.stage, 'in_progress');
    assert.equal(JSON.parse(runCli(['list', '--actionable', '--json'])).tasks.length, 0);

    // 7. Regular task WITHOUT needsReview: cork done --by agent archives directly and saves --notes
    const directTask = JSON.parse(
      runCli(['add', 'Direct agent archive task', '-c', 'Backlog', '--stage', 'ready'])
    );
    assert.equal(directTask.needsReview, undefined);
    const directDone = JSON.parse(
      runCli(['done', directTask.id, '--by', 'agent', '--notes', 'Auto verified'])
    );
    assert.equal(directDone.completedBy, 'agent');
    assert.equal(directDone.reviewNotes, 'Auto verified');
    const storage = new BoardStorage(cliDir);
    assert.equal(
      storage.readBoard().tasks.some((t) => t.id === directTask.id),
      false
    );
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === directTask.id && t.reviewNotes === 'Auto verified'),
      true
    );

    // 7b. Opt-in needsReview gate: flag task via --needs-review, verify plain list badge, and test agent routing to review
    const flagged = JSON.parse(runCli(['update', added.id, '--needs-review']));
    assert.equal(flagged.needsReview, true);
    const plainList = runCli(['list']);
    assert.ok(plainList.includes('[NEEDS REVIEW]'));

    const guardRes = spawnSync(
      process.execPath,
      [cliPath, 'done', added.id, '--by', 'agent', '--notes', 'Fixed damping constant'],
      {
        cwd: cliDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      }
    );
    assert.equal(guardRes.status, 0);
    assert.ok(guardRes.stderr.includes('needsReview'));
    const guarded = JSON.parse(guardRes.stdout);
    assert.equal(guarded.stage, 'review');
    assert.equal(guarded.done, false);
    assert.equal(guarded.needsReview, true);
    assert.equal(guarded.reviewNotes, 'Fixed damping constant');

    // Task must still be in active backlog, NOT archive
    assert.equal(
      storage.readBoard().tasks.some((t) => t.id === added.id && t.stage === 'review'),
      true
    );
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === added.id),
      false
    );

    // cork review also moves to review with notes/verify without archiving
    const reviewed = JSON.parse(
      runCli(['review', added.id, '--notes', 'Verified with unit test', '--verify', '--preset=wheel2'])
    );
    assert.equal(reviewed.stage, 'review');
    assert.equal(reviewed.reviewNotes, 'Verified with unit test');
    assert.equal(reviewed.verifyHint, '--preset=wheel2');

    // 8. cork done --by agent on answered question STILL archives normally
    runCli(['answer', q2.id, 'Drop it']);
    const archivedQ = JSON.parse(runCli(['done', q2.id, '--by', 'agent']));
    assert.equal(archivedQ.type, 'question');
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === q2.id),
      true
    );

    // 9. Human sign-off (default without --by agent) archives the task and preserves metadata & needsReview
    const signedOff = JSON.parse(runCli(['done', added.id]));
    assert.equal(signedOff.stage, 'review');
    assert.equal(signedOff.needsReview, true);
    assert.equal(signedOff.reviewNotes, 'Verified with unit test');
    assert.equal(
      storage.readBoard().tasks.some((t) => t.id === added.id),
      false
    );
    const archivedTask = storage.readArchive().archived.find((t) => t.id === added.id);
    assert.ok(archivedTask);
    assert.equal(archivedTask.needsReview, true);
    assert.deepEqual(archivedTask.files, ['src/wheel.ts', 'src/state.ts']);

    // Reopen preserves stage, needsReview, and metadata
    const reopened = storage.reopenTask(added.id);
    assert.ok(reopened);
    assert.equal(reopened.stage, 'review');
    assert.equal(reopened.needsReview, true);
    assert.deepEqual(reopened.files, ['src/wheel.ts', 'src/state.ts']);

    // Clearing needsReview with --no-needs-review omits the field and allows direct agent done; --force also overrides
    const unflagged = JSON.parse(runCli(['update', added.id, '--no-needs-review']));
    assert.equal('needsReview' in unflagged, false);
    const forcedTask = JSON.parse(
      runCli(['add', 'Forced override task', '-c', 'Backlog', '--stage', 'ready', '--needs-review'])
    );
    assert.equal(forcedTask.needsReview, true);
    runCli(['done', forcedTask.id, '--by', 'agent', '--force']);
    assert.equal(
      storage.readArchive().archived.some((t) => t.id === forcedTask.id),
      true
    );
  });

  it('attachments & legacy compatibility: CLI --attach, HTTP snapshot/upload/download, traversal rejection, and legacy board loading', async () => {
    // 1. Legacy board.json without stage or new fields loads cleanly
    const legacyDir = createProjectDir('legacy-stage-');
    const legacyCork = path.join(legacyDir, '.cork');
    fs.mkdirSync(legacyCork, { recursive: true });
    fs.writeFileSync(
      path.join(legacyCork, 'board.json'),
      JSON.stringify({
        version: 1,
        nextTaskId: 5,
        categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }],
        tasks: [
          {
            id: 't-4',
            categoryId: 'cat-backlog',
            type: 'task',
            title: 'Legacy card without stage',
            description: 'Old format',
            priority: 'normal',
            done: false,
            createdBy: 'human',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
      'utf-8'
    );
    const legacyStorage = new BoardStorage(legacyDir);
    const legacyBoard = legacyStorage.readBoard();
    assert.equal(legacyBoard.tasks[0].stage, 'inbox');
    assert.equal(legacyBoard.tasks[0].files, undefined);
    assert.equal(legacyBoard.tasks[0].attachments, undefined);

    // 2. CLI --attach on add & update stores files under .cork/attachments/ and excludes bodies from backlog & list --json
    const projDir = createProjectDir('attach-proj-');
    const sampleLog = path.join(projDir, 'crash.log');
    const sampleCfg = path.join(projDir, 'state.json');
    fs.writeFileSync(sampleLog, 'PANIC at tick 42\nstack frame 1', 'utf-8');
    fs.writeFileSync(sampleCfg, JSON.stringify({ seed: 99, level: 3 }), 'utf-8');

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: projDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    const added = JSON.parse(
      runCli(['add', 'Crash on tick 42', '-c', 'Bugs', '--attach', sampleLog])
    );
    assert.equal(added.attachments.length, 1);
    assert.equal(added.attachments[0].name, 'crash.log');
    assert.equal(added.attachments[0].path, `.cork/attachments/${added.id}-crash.log`);
    assert.equal(
      fs.existsSync(path.join(projDir, '.cork', 'attachments', `${added.id}-crash.log`)),
      true
    );

    const updated = JSON.parse(runCli(['update', added.id, '--attach', sampleCfg]));
    assert.equal(updated.attachments.length, 2);

    const backlogRaw = fs.readFileSync(path.join(projDir, '.cork', 'backlog.jsonc'), 'utf-8');
    assert.equal(backlogRaw.includes('PANIC at tick 42'), false);
    const listOut = runCli(['list', '--json']);
    assert.equal(listOut.includes('PANIC at tick 42'), false);

    // 3. Path traversal rejection in storage
    const projStorage = new BoardStorage(projDir);
    assert.throws(() => projStorage.attachBuffer(added.id, 'bad', '../evil.txt'), /traversal/i);
    assert.throws(() => projStorage.attachBuffer(added.id, 'bad', 'a\\b.txt'), /traversal/i);
    assert.throws(() => projStorage.resolveAttachmentFile(added.id, '../backlog.jsonc'), /Invalid/);

    // 4. HTTP API: POST /api/tasks with inline snapshot, POST /api/tasks/:id/attachments (JSON + multipart), GET download & traversal rejection
    registerProject(projDir);
    const srv = await startServer(projStorage, { port: 0, shouldOpen: false });
    try {
      const postRes = await requestJson(`${srv.url}/api/tasks`, {
        method: 'POST',
        body: {
          title: 'In-app bug report',
          category: 'Bugs',
          priority: 'high',
          stage: 'inbox',
          needsReview: true,
          snapshot: { fps: 12, scene: 'finale_wheel', error: 'NaN velocity' },
          snapshotSummary: 'Auto-captured game state',
        },
      });
      assert.equal(postRes.status, 201);
      assert.equal(postRes.data.needsReview, true);
      assert.equal(postRes.data.attachments.length, 1);
      assert.equal(postRes.data.attachments[0].name, 'context.json');
      assert.equal(
        postRes.data.attachments[0].path,
        `.cork/attachments/${postRes.data.id}-context.json`
      );
      assert.equal(postRes.data.attachments[0].summary, 'Auto-captured game state');

      // GET attachment content
      const dlRes = await fetch(
        `${srv.url}/api/tasks/${encodeURIComponent(postRes.data.id)}/attachments/context.json`
      );
      assert.equal(dlRes.status, 200);
      const dlJson = await dlRes.json();
      assert.equal(dlJson.scene, 'finale_wheel');

      // Traversal via URL-encoded %2e%2e%2f must be rejected with 400
      const travRes = await fetch(
        `${srv.url}/api/tasks/${encodeURIComponent(postRes.data.id)}/attachments/..%2fbacklog.jsonc`
      );
      assert.equal(travRes.status, 400);

      // Multipart upload to POST /api/tasks/:id/attachments
      const form = new FormData();
      form.append('file', new Blob(['hello world\n'], { type: 'text/plain' }), 'notes.txt');
      form.append('summary', 'Playtest log');
      const mpRes = await fetch(
        `${srv.url}/api/tasks/${encodeURIComponent(postRes.data.id)}/attachments`,
        {
          method: 'POST',
          body: form,
        }
      );
      assert.equal(mpRes.status, 201);
      const mpData = await mpRes.json();
      assert.equal(mpData.attachment.name, 'notes.txt');
      assert.equal(mpData.attachment.summary, 'Playtest log');

      // PATCH stage, needsReview, and triage fields
      const patchRes = await requestJson(`${srv.url}/api/tasks/${postRes.data.id}`, {
        method: 'PATCH',
        body: {
          stage: 'ready',
          needsReview: false,
          files: ['src/physics.ts'],
          acceptance: ['No NaN velocity'],
          verifyHint: '--preset=finale_wheel',
        },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.data.stage, 'ready');
      assert.equal('needsReview' in patchRes.data, false);
      assert.deepEqual(patchRes.data.files, ['src/physics.ts']);

      // Oversized payload > 5MB rejected with 413
      const hugeRes = await requestJson(
        `${srv.url}/api/tasks/${encodeURIComponent(postRes.data.id)}/attachments`,
        {
          method: 'POST',
          body: {
            name: 'huge.txt',
            content: 'a'.repeat(5 * 1024 * 1024 + 128),
          },
        }
      );
      assert.equal(hugeRes.status, 413);
    } finally {
      await srv.close();
      unregisterProject(projDir);
    }
  });

  it('desktop UI: stage filter, pipeline view, blocked-by-N count, Approve -> Ready, Sign Off & Archive, and AGENT_SNIPPET workflow', async () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
    const projPath = 'C:\\work\\triage-ui';
    const patchCalls = [];
    const archiveCalls = [];
    const uiTasks = [
      {
        id: 't-101',
        categoryId: 'cat-backlog',
        type: 'task',
        title: 'Triaged card ready for approval',
        description: 'Spec mapped',
        priority: 'normal',
        stage: 'triaged',
        needsReview: true,
        files: ['src/a.ts'],
        acceptance: ['npm test'],
        blastRadius: { state: 'store', ui: 'panel' },
        attachments: [{ name: 'context.json', path: '.cork/attachments/t-101-context.json' }],
        done: false,
        createdBy: 'human',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 't-102',
        categoryId: 'cat-backlog',
        type: 'task',
        title: 'Review card awaiting signoff',
        description: 'Implemented fix',
        priority: 'high',
        stage: 'review',
        verifyHint: '--preset=finale_wheel',
        reviewNotes: 'All checks passed',
        done: false,
        createdBy: 'agent',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 't-103',
        categoryId: 'cat-backlog',
        type: 'task',
        title: 'Blocked task',
        description: '',
        priority: 'normal',
        stage: 'inbox',
        done: false,
        createdBy: 'human',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 't-104',
        categoryId: 'cat-questions',
        type: 'question',
        title: 'Q1?',
        description: '',
        answer: '',
        relatedTaskId: 't-103',
        priority: 'high',
        done: false,
        createdBy: 'agent',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
      {
        id: 't-105',
        categoryId: 'cat-questions',
        type: 'question',
        title: 'Q2?',
        description: '',
        answer: '',
        relatedTaskId: 't-103',
        priority: 'normal',
        done: false,
        createdBy: 'agent',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
    ];

    const harness = createUiHarness({
      fetchHandler: async (url, opts) => {
        const parsed = new URL(url, 'http://127.0.0.1:4174');
        if (parsed.pathname === '/api/projects') {
          return {
            status: 200,
            body: { defaultProject: projPath, projects: [{ path: projPath, name: 'triage-ui', exists: true, openCount: uiTasks.length }] },
          };
        }
        if (parsed.pathname === '/api/board') {
          return {
            status: 200,
            body: {
              projectName: 'triage-ui',
              projectPath: projPath,
              syncConfigured: false,
              files: { dir: '.cork', backlog: 'backlog.jsonc', archive: 'archive.json' },
              board: {
                categories: [
                  { id: 'cat-backlog', name: 'Backlog', order: 0 },
                  { id: 'cat-questions', name: 'Questions', order: 1 },
                ],
                tasks: uiTasks,
              },
            },
          };
        }
        if (parsed.pathname === '/api/archive') {
          return {
            status: 200,
            body: {
              archived: [
                {
                  id: 't-99',
                  categoryId: 'cat-backlog',
                  categoryName: 'Backlog',
                  type: 'task',
                  title: 'Completed agent task',
                  description: '',
                  reviewNotes: 'All 12 tests passed',
                  priority: 'normal',
                  createdBy: 'human',
                  completedBy: 'agent',
                  completedAt: '2026-12-01T10:00:00.000Z',
                },
              ],
            },
          };
        }
        if (parsed.pathname === '/api/agent-instructions') {
          return { status: 200, body: { projectDir: projPath, snippet: AGENT_SNIPPET, targets: [] } };
        }
        if (parsed.pathname.endsWith('/archive') && opts.method === 'POST') {
          const tid = decodeURIComponent(parsed.pathname.split('/')[3]);
          archiveCalls.push(tid);
          const idx = uiTasks.findIndex((t) => t.id === tid);
          if (idx !== -1) uiTasks.splice(idx, 1);
          return { status: 200, body: { id: tid } };
        }
        if (parsed.pathname.startsWith('/api/tasks/') && opts.method === 'PATCH') {
          const tid = decodeURIComponent(parsed.pathname.slice('/api/tasks/'.length));
          const body = JSON.parse(opts.body);
          patchCalls.push({ tid, body });
          const task = uiTasks.find((t) => t.id === tid);
          if (task && body.stage) task.stage = body.stage;
          if (task && typeof body.needsReview === 'boolean') {
            if (body.needsReview) task.needsReview = true;
            else delete task.needsReview;
          }
          return { status: 200, body: task || {} };
        }
        return { status: 404, body: { error: 'Not found' } };
      },
    });

    await flush();
    const boardEl = harness.getEl('board-view');
    assert.ok(boardEl.innerHTML.includes('badge-stage-triaged'));
    assert.ok(boardEl.innerHTML.includes('badge-needs-review'));
    assert.ok(boardEl.innerHTML.includes('Approve → Ready'));
    assert.ok(boardEl.innerHTML.includes('Sign Off &amp; Archive'));
    assert.ok(boardEl.innerHTML.includes('Send Back → Ready'));
    assert.ok(boardEl.innerHTML.includes('Blocked by 2 questions'));
    assert.ok(boardEl.innerHTML.includes('--preset=finale_wheel'));

    // Pipeline view renders all 5 stage columns
    harness.exports.setView('pipeline');
    assert.ok(boardEl.innerHTML.includes('data-stage="inbox"'));
    assert.ok(boardEl.innerHTML.includes('data-stage="triaged"'));
    assert.ok(boardEl.innerHTML.includes('data-stage="ready"'));
    assert.ok(boardEl.innerHTML.includes('data-stage="in_progress"'));
    assert.ok(boardEl.innerHTML.includes('data-stage="review"'));

    // Stage filter
    harness.exports.setView('board');
    harness.exports.setStageFilter('review');
    assert.ok(boardEl.innerHTML.includes('Review card awaiting signoff'));
    assert.equal(boardEl.innerHTML.includes('Triaged card ready for approval'), false);
    harness.exports.setStageFilter('all');

    // One-click actions
    await harness.exports.approveTaskToReady('t-101');
    assert.equal(patchCalls.at(-1).tid, 't-101');
    assert.equal(patchCalls.at(-1).body.stage, 'ready');

    await harness.exports.signOffAndArchiveTask('t-102');
    assert.deepEqual(archiveCalls, ['t-102']);

    // Edit modal renders triage fields, needsReview toggle & attachments
    harness.exports.openEditModal('t-101');
    assert.equal(harness.getEl('edit-needs-review').checked, true);
    assert.equal(harness.getEl('edit-files').value, 'src/a.ts');
    assert.equal(harness.getEl('edit-acceptance').value, 'npm test');
    assert.equal(harness.getEl('edit-blast-state').value, 'store');
    assert.ok(harness.getEl('modal-attachments-list').innerHTML.includes('context.json'));

    harness.exports.openEditModal('t-103');
    assert.equal(harness.getEl('edit-needs-review').checked, false);
    harness.getEl('edit-needs-review').checked = true;
    await harness.exports.saveTaskModal();
    assert.equal(patchCalls.at(-1).tid, 't-103');
    assert.equal(patchCalls.at(-1).body.needsReview, true);

    // Detail pane syncs and saves needsReview toggle
    harness.exports.openDetailPane('t-103');
    assert.equal(harness.getEl('dp-needs-review').checked, true);
    harness.getEl('dp-needs-review').checked = false;
    await harness.exports.saveDetailPane();
    assert.equal(patchCalls.at(-1).tid, 't-103');
    assert.equal(patchCalls.at(-1).body.needsReview, false);

    // Archive renders reviewNotes when present
    await harness.exports.loadArchive();
    assert.ok(harness.getEl('archive-tbody').innerHTML.includes('All 12 tests passed'));

    // AGENT_SNIPPET documents two-phase workflow, opt-in needsReview gate, annotations, and disk paths
    assert.ok(AGENT_SNIPPET.includes('.cork/backlog.jsonc'));
    assert.ok(AGENT_SNIPPET.includes('.cork/archive.json'));
    assert.ok(AGENT_SNIPPET.includes('.cork/attachments/'));
    assert.ok(AGENT_SNIPPET.includes('.cork/annotations/'));
    assert.ok(AGENT_SNIPPET.includes('cork triage'));
    assert.ok(AGENT_SNIPPET.includes('cork list --actionable --json'));
    assert.ok(AGENT_SNIPPET.includes('cork review'));
    assert.ok(AGENT_SNIPPET.includes('needsReview'));
    assert.ok(AGENT_SNIPPET.includes('cork annotations list'));
    assert.ok(AGENT_SNIPPET.includes('cork annotations done'));
  });

  it('resolveModuleDir safely resolves existing, non-existent, and virtual URLs', () => {
    const existingUrl = pathToFileURL(path.join(repoRoot, 'package.json')).href;
    assert.equal(resolveModuleDir(existingUrl), fs.realpathSync(repoRoot));

    const missingVirtualFile = path.join(tempRoot, 'virtual-bunfs', 'cork-bin');
    const missingVirtualUrl = pathToFileURL(missingVirtualFile).href;
    assert.equal(resolveModuleDir(missingVirtualUrl), path.join(tempRoot, 'virtual-bunfs'));

    const nonFileResult = resolveModuleDir('bunfs://root/cork');
    assert.equal(typeof nonFileResult, 'string');
    assert.ok(nonFileResult.length > 0);
    assert.equal(
      nonFileResult,
      process.execPath ? path.dirname(process.execPath) : process.cwd()
    );
  });
});
