import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

let tempRoot = '';
let tempCorkHome = '';
let prevCorkHome;

let BoardStorage;
let registerProject;
let unregisterProject;
let listProjectsWithStats;
let getAgentInstructionStatus;
let injectAgentInstructions;
let startServer;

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

function createUiHarness({ initialSearch = '', fetchHandler }) {
  const uiScripts = [
    'src/ui/scripts/state.js',
    'src/ui/scripts/render.js',
    'src/ui/scripts/interactions.js',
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
  switchProject,
  isSameProjectPath,
  renderSidebar,
  loadArchive,
  renderArchive,
  handleDeleteArchived,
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
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-test-'));
    tempCorkHome = path.join(tempRoot, 'cork-home');
    fs.mkdirSync(tempCorkHome, { recursive: true });

    prevCorkHome = process.env.CORK_HOME;
    process.env.CORK_HOME = tempCorkHome;

    const bundlePath = path.join(tempRoot, 'cork-bundle.mjs');
    const entryContents = [
      "export { BoardStorage } from './src/storage.ts';",
      "export { registerProject, unregisterProject, listProjectsWithStats } from './src/registry.ts';",
      "export { getAgentInstructionStatus, injectAgentInstructions } from './src/agent-instructions.ts';",
      "export { startServer } from './src/server.ts';",
    ].join('\n');

    await esbuild.build({
      stdin: {
        contents: entryContents,
        resolveDir: repoRoot,
        loader: 'ts',
      },
      bundle: true,
      packages: 'external',
      format: 'esm',
      platform: 'node',
      outfile: bundlePath,
      define: {
        __CORK_UI_HTML__: JSON.stringify('<html><body>test</body></html>'),
      },
    });

    const mod = await import(pathToFileURL(bundlePath).href);
    BoardStorage = mod.BoardStorage;
    registerProject = mod.registerProject;
    unregisterProject = mod.unregisterProject;
    listProjectsWithStats = mod.listProjectsWithStats;
    getAgentInstructionStatus = mod.getAgentInstructionStatus;
    injectAgentInstructions = mod.injectAgentInstructions;
    startServer = mod.startServer;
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

  it('t-104: default initialization creates only Backlog and Bugs categories', () => {
    const tempDir = createProjectDir('t104-init-');
    const storage = new BoardStorage(tempDir);
    storage.ensureInitialized();

    const board = storage.readBoard();
    assert.equal(board.categories.length, 2);
    assert.deepEqual(
      board.categories.map((c) => c.name),
      ['Backlog', 'Bugs']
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
    assert.ok(backlogCat && bugsCat);

    storage.reorderCategories([bugsCat.id, backlogCat.id]);

    const afterStorageReorder = new BoardStorage(tempDir).readBoard();
    assert.deepEqual(
      afterStorageReorder.categories.map((c) => c.id),
      [bugsCat.id, backlogCat.id]
    );
    assert.deepEqual(
      afterStorageReorder.categories.map((c) => c.order),
      [0, 1]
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
          orderedIds: [backlogCat.id, bugsCat.id],
        },
      });
      assert.equal(res.status, 200);

      const afterHttpReorder = new BoardStorage(tempDir).readBoard();
      assert.deepEqual(
        afterHttpReorder.categories.map((c) => c.id),
        [backlogCat.id, bugsCat.id]
      );
      assert.deepEqual(
        afterHttpReorder.categories.map((c) => c.order),
        [0, 1]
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
});
