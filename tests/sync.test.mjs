import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

let tempRoot = '';
let tempCorkHome = '';
let prevCorkHome;

let BoardStorage;
let registerProject;
let unregisterProject;
let deriveProjectId;
let ensureProjectId;
let startServer;
let startRelayServer;
let RelayClient;
let applyOperationsLocally;
let clearSyncConfig;
let readSyncConfig;
let readSyncState;
let setupSync;
let syncAllProjects;
let syncProject;
let writeSyncState;

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(tempRoot, prefix));
}

async function reqJson(url, options = {}) {
  const { method = 'GET', token, body } = options;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, ok: res.ok, headers: res.headers, data };
}

function loadMobileSyncVm() {
  const code = fs.readFileSync(path.join(repoRoot, 'src/mobile/scripts/sync.js'), 'utf-8');
  const storageMap = new Map();
  const context = vm.createContext({
    URLSearchParams,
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
    encodeURIComponent,
    decodeURIComponent,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });

  vm.runInContext(
    `${code}
    ;globalThis.__mobileExports = {
      mergeSnapshotWithOps,
      parseQuickPriority,
      extractPairTokenFromHash,
      formatRelativeTime,
      normalizeRelayUrlInput,
      createMobileSyncStore,
    };`,
    context
  );
  return context.__mobileExports;
}

describe('cork mobile PWA & sync test suite', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-sync-test-'));
    tempCorkHome = path.join(tempRoot, 'cork-home');
    fs.mkdirSync(tempCorkHome, { recursive: true });

    prevCorkHome = process.env.CORK_HOME;
    process.env.CORK_HOME = tempCorkHome;

    const distDir = path.join(repoRoot, 'dist');
    const mobileHtml = fs.readFileSync(path.join(distDir, 'mobile.html'), 'utf-8');
    const mobileSw = fs.readFileSync(path.join(distDir, 'mobile-sw.js'), 'utf-8');
    const icon192 = fs.readFileSync(path.join(distDir, 'icon-192.png')).toString('base64');
    const icon512 = fs.readFileSync(path.join(distDir, 'icon-512.png')).toString('base64');

    const bundlePath = path.join(tempRoot, 'cork-sync-bundle.mjs');
    const entryContents = [
      "export { BoardStorage } from './src/storage.ts';",
      "export { registerProject, unregisterProject, deriveProjectId, ensureProjectId } from './src/registry.ts';",
      "export { startServer } from './src/server.ts';",
      "export { startRelayServer } from './src/relay.ts';",
      "export { RelayClient, applyOperationsLocally, clearSyncConfig, readSyncConfig, readSyncState, setupSync, syncAllProjects, syncProject, writeSyncState } from './src/sync.ts';",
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
        __CORK_MOBILE_HTML__: JSON.stringify(mobileHtml),
        __CORK_MOBILE_SW__: JSON.stringify(mobileSw),
        __CORK_MOBILE_ICON_192__: JSON.stringify(icon192),
        __CORK_MOBILE_ICON_512__: JSON.stringify(icon512),
      },
    });

    const mod = await import(pathToFileURL(bundlePath).href);
    BoardStorage = mod.BoardStorage;
    registerProject = mod.registerProject;
    unregisterProject = mod.unregisterProject;
    deriveProjectId = mod.deriveProjectId;
    ensureProjectId = mod.ensureProjectId;
    startServer = mod.startServer;
    startRelayServer = mod.startRelayServer;
    RelayClient = mod.RelayClient;
    applyOperationsLocally = mod.applyOperationsLocally;
    clearSyncConfig = mod.clearSyncConfig;
    readSyncConfig = mod.readSyncConfig;
    readSyncState = mod.readSyncState;
    setupSync = mod.setupSync;
    syncAllProjects = mod.syncAllProjects;
    syncProject = mod.syncProject;
    writeSyncState = mod.writeSyncState;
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

  it('relay server enforces auth, deduplicates ops, retracts ops, persists across restart, and serves PWA assets', async () => {
    const relayDataDir = createTempDir('relay-data-');
    let relay = await startRelayServer({
      port: 0,
      dataDir: relayDataDir,
      quiet: true,
    });

    try {
      const health = await reqJson(`${relay.url}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.data?.ok, true);
      assert.equal(health.data?.service, 'cork-relay');

      // Auth checks
      const unauth = await reqJson(`${relay.url}/api/state`);
      assert.equal(unauth.status, 401);
      const wrongAuth = await reqJson(`${relay.url}/api/state`, { token: 'wrong-secret' });
      assert.equal(wrongAuth.status, 401);

      // PWA static assets
      const htmlRes = await fetch(`${relay.url}/`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes('<link rel="manifest" href="./manifest.json"'));

      const manifestRes = await reqJson(`${relay.url}/manifest.json`);
      assert.equal(manifestRes.status, 200);
      assert.equal(manifestRes.data?.short_name, 'cork');

      const swRes = await fetch(`${relay.url}/sw.js`);
      assert.equal(swRes.status, 200);
      assert.ok((await swRes.text()).includes('CACHE_NAME'));

      const svgRes = await fetch(`${relay.url}/icon.svg`);
      assert.equal(svgRes.status, 200);
      assert.ok((await svgRes.text()).includes('<svg'));

      for (const iconPath of ['/icon-192.png', '/icon-512.png']) {
        const iconRes = await fetch(`${relay.url}${iconPath}`);
        assert.equal(iconRes.status, 200);
        const buf = new Uint8Array(await iconRes.arrayBuffer());
        assert.deepEqual(Array.from(buf.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
      }

      // Snapshot upsert & op dedup + retract + ack
      const client = new RelayClient(relay.url, relay.token);
      await client.pushSnapshot({
        projectId: 'demo-proj',
        projectName: 'Demo',
        syncedAt: '2026-11-21T10:00:00.000Z',
        board: {
          version: 1,
          nextTaskId: 101,
          categories: [{ id: 'cat-backlog', name: 'Backlog', order: 0 }],
          tasks: [],
        },
      });

      const op1 = {
        opId: 'op-dup-1',
        projectId: 'demo-proj',
        type: 'ADD_TASK',
        createdAt: '2026-11-21T10:01:00.000Z',
        payload: { tempId: 'tmp-1', title: 'From mobile' },
      };
      const op2 = {
        opId: 'op-retract-2',
        projectId: 'demo-proj',
        type: 'ADD_TASK',
        createdAt: '2026-11-21T10:02:00.000Z',
        payload: { tempId: 'tmp-2', title: 'Retract me' },
      };

      await client.pushOps([op1, op1, op2]);
      let state = await client.fetchState();
      assert.equal(state.projects.length, 1);
      assert.equal(state.pendingOps.length, 2);

      const retracted = await client.retractOp('op-retract-2');
      assert.equal(retracted, true);
      const retractedAgain = await client.retractOp('op-retract-2');
      assert.equal(retractedAgain, false);

      state = await client.fetchState();
      assert.equal(state.pendingOps.length, 1);
      assert.equal(state.pendingOps[0].opId, 'op-dup-1');

      // Restart relay on same dataDir -> token and state persist
      const prevToken = relay.token;
      await relay.close();
      relay = await startRelayServer({
        port: 0,
        dataDir: relayDataDir,
        quiet: true,
      });
      assert.equal(relay.token, prevToken);

      const clientAfterRestart = new RelayClient(relay.url, relay.token);
      const stateAfterRestart = await clientAfterRestart.fetchState();
      assert.equal(stateAfterRestart.projects.length, 1);
      assert.equal(stateAfterRestart.pendingOps.length, 1);

      await clientAfterRestart.ackOps(['op-dup-1']);
      const stateAfterAck = await clientAfterRestart.fetchState();
      assert.equal(stateAfterAck.pendingOps.length, 0);

      await clientAfterRestart.deleteSnapshot('demo-proj');
      const stateAfterDelete = await clientAfterRestart.fetchState();
      assert.equal(stateAfterDelete.projects.length, 0);
    } finally {
      await relay.close();
    }
  });

  it('deriveProjectId gives SSH/HTTPS git parity, path fallback, collision suffix, and registerProject preserves projectId', () => {
    const sshRepo = createTempDir('git-ssh-');
    const httpsRepo = createTempDir('git-https-');
    const nonGitA = createTempDir('nongit-a-');
    const nonGitB = createTempDir('nongit-b-');

    fs.mkdirSync(path.join(sshRepo, '.git'));
    fs.writeFileSync(
      path.join(sshRepo, '.git', 'config'),
      '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:P4ckP4ck/cork.git\n',
      'utf-8'
    );

    fs.mkdirSync(path.join(httpsRepo, '.git'));
    fs.writeFileSync(
      path.join(httpsRepo, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/P4ckP4ck/cork.git\n',
      'utf-8'
    );

    const idSsh = deriveProjectId(sshRepo);
    const idHttps = deriveProjectId(httpsRepo);
    assert.equal(idSsh, 'p4ckp4ck-cork');
    assert.equal(idHttps, idSsh);

    const collided = deriveProjectId(httpsRepo, [idSsh]);
    assert.notEqual(collided, idSsh);
    assert.ok(collided.startsWith('p4ckp4ck-cork-'));

    const nonGitIdA = deriveProjectId(nonGitA);
    const nonGitIdB = deriveProjectId(nonGitB);
    assert.match(nonGitIdA, /^[a-z0-9][a-z0-9._-]{0,127}$/);
    assert.notEqual(nonGitIdA, nonGitIdB);

    const ensured = ensureProjectId(sshRepo);
    assert.equal(ensured.projectId, 'p4ckp4ck-cork');
    const reRegistered = registerProject(sshRepo);
    assert.equal(reRegistered.projectId, 'p4ckp4ck-cork');
    unregisterProject(sshRepo);
  });

  it('full sync cycle handles chained tempIds, cross-batch follow-ups, archive, keep, delete, skipped missing tasks, crash idempotency, and syncAllProjects', async () => {
    clearSyncConfig();
    const relayDataDir = createTempDir('sync-relay-');
    const relay = await startRelayServer({ port: 0, dataDir: relayDataDir, quiet: true });

    const projA = createTempDir('sync-proj-a-');
    const projB = createTempDir('sync-proj-b-');
    const projMissing = createTempDir('sync-proj-missing-');

    try {
      const storageA = new BoardStorage(projA);
      storageA.ensureInitialized();
      const existingTask = storageA.addTask({
        title: 'Existing Task',
        category: 'Backlog',
        priority: 'normal',
      });
      const keepTask = storageA.addTask({
        title: 'Keep Done Task',
        category: 'Backlog',
        priority: 'low',
      });
      const deleteTask = storageA.addTask({
        title: 'Delete Me Task',
        category: 'Bugs',
        priority: 'normal',
      });

      const storageB = new BoardStorage(projB);
      storageB.ensureInitialized();
      storageB.addTask({ title: 'Project B Task', category: 'Bugs', priority: 'high' });

      registerProject(projA);
      registerProject(projB);
      registerProject(projMissing);
      fs.rmSync(projMissing, { recursive: true, force: true });

      const { projectId: projectIdA } = ensureProjectId(projA);
      await setupSync(relay.url, relay.token, true);

      // Initial push preserves backlog.jsonc untouched
      const backlogBefore = fs.readFileSync(storageA.backlogPath, 'utf-8');
      const initialAll = await syncAllProjects();
      assert.equal(initialAll.synced.length, 2);
      assert.equal(initialAll.skippedMissing.length, 1);
      assert.equal(initialAll.errors.length, 0);
      assert.equal(fs.readFileSync(storageA.backlogPath, 'utf-8'), backlogBefore);

      // Batch 1: chained ADD_TASK + UPDATE_TASK on tmp-1, COMPLETE_TASK (archive + keep), DELETE_TASK, and missing task skip
      const client = new RelayClient(relay.url, relay.token);
      await client.pushOps([
        {
          opId: 'op-1-add',
          projectId: projectIdA,
          type: 'ADD_TASK',
          createdAt: '2026-11-21T11:00:00.000Z',
          payload: {
            tempId: 'tmp-1',
            title: 'Mobile initial title',
            categoryName: 'Bugs',
            priority: 'normal',
          },
        },
        {
          opId: 'op-2-upd-chained',
          projectId: projectIdA,
          type: 'UPDATE_TASK',
          createdAt: '2026-11-21T11:01:00.000Z',
          payload: {
            taskId: 'tmp-1',
            title: 'Mobile updated chained title',
            priority: 'high',
            description: 'Added details',
          },
        },
        {
          opId: 'op-3-complete-archive',
          projectId: projectIdA,
          type: 'COMPLETE_TASK',
          createdAt: '2026-11-21T11:02:00.000Z',
          payload: { taskId: existingTask.id },
        },
        {
          opId: 'op-4-complete-keep',
          projectId: projectIdA,
          type: 'COMPLETE_TASK',
          createdAt: '2026-11-21T11:03:00.000Z',
          payload: { taskId: keepTask.id, keep: true },
        },
        {
          opId: 'op-5-delete',
          projectId: projectIdA,
          type: 'DELETE_TASK',
          createdAt: '2026-11-21T11:04:00.000Z',
          payload: { taskId: deleteTask.id },
        },
        {
          opId: 'op-6-missing-skip',
          projectId: projectIdA,
          type: 'UPDATE_TASK',
          createdAt: '2026-11-21T11:05:00.000Z',
          payload: { taskId: 't-9999', title: 'Ghost task' },
        },
      ]);

      const syncRes1 = await syncProject(projA);
      assert.equal(syncRes1.appliedCount, 5);
      assert.equal(syncRes1.skippedCount, 1);
      assert.equal(syncRes1.ackedCount, 6);
      assert.equal(syncRes1.warnings.length, 1);

      const boardAfter1 = storageA.readBoard();
      const createdFromMobile = boardAfter1.tasks.find(
        (t) => t.title === 'Mobile updated chained title'
      );
      assert.ok(createdFromMobile);
      assert.equal(createdFromMobile.priority, 'high');
      assert.equal(createdFromMobile.description, 'Added details');
      assert.equal(createdFromMobile.categoryId, 'cat-bugs');

      // Archived task moved to archive.json; keep:true stayed in backlog with done=true; deleteTask removed
      assert.equal(boardAfter1.tasks.some((t) => t.id === existingTask.id), false);
      assert.equal(
        storageA.readArchive().archived.some((t) => t.id === existingTask.id),
        true
      );
      assert.equal(
        boardAfter1.tasks.some((t) => t.id === keepTask.id && t.done === true),
        true
      );
      assert.equal(boardAfter1.tasks.some((t) => t.id === deleteTask.id), false);

      // Batch 2: cross-batch follow-up op still referencing tmp-1 + crash-before-ACK idempotency check
      await client.pushOps([
        {
          opId: 'op-7-cross-batch',
          projectId: projectIdA,
          type: 'UPDATE_TASK',
          createdAt: '2026-11-21T11:06:00.000Z',
          payload: { taskId: 'tmp-1', title: 'Cross-batch follow-up title' },
        },
        {
          // Simulate op already persisted in sync-state before ACK completed
          opId: 'op-1-add',
          projectId: projectIdA,
          type: 'ADD_TASK',
          createdAt: '2026-11-21T11:00:00.000Z',
          payload: { tempId: 'tmp-1', title: 'Should not duplicate!' },
        },
      ]);

      const syncRes2 = await syncProject(projA);
      assert.equal(syncRes2.appliedCount, 1);
      assert.equal(syncRes2.ackedCount, 2);

      const boardAfter2 = storageA.readBoard();
      assert.equal(
        boardAfter2.tasks.filter((t) => t.title === 'Should not duplicate!').length,
        0
      );
      assert.equal(
        boardAfter2.tasks.filter((t) => t.id === createdFromMobile.id && t.title === 'Cross-batch follow-up title').length,
        1
      );

      const finalRelayState = await client.fetchState();
      assert.equal(finalRelayState.pendingOps.length, 0);
    } finally {
      clearSyncConfig();
      unregisterProject(projA);
      unregisterProject(projB);
      unregisterProject(projMissing);
      await relay.close();
    }
  });

  it('CLI round-trip: sync setup, sync status --json, sync --all --json, sync disconnect', async () => {
    clearSyncConfig();
    const relay = await startRelayServer({
      port: 0,
      dataDir: createTempDir('cli-relay-'),
      quiet: true,
    });
    const projDir = createTempDir('cli-proj-');
    new BoardStorage(projDir).ensureInitialized();
    registerProject(projDir);

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const env = { ...process.env, CORK_HOME: tempCorkHome };

    try {
      const { stdout: setupOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', 'setup', '--url', relay.url, '--token', relay.token, '--json'],
        { cwd: projDir, env, encoding: 'utf-8' }
      );
      const setupJson = JSON.parse(setupOut);
      assert.equal(setupJson.ok, true);
      assert.equal(setupJson.relayUrl, relay.url);

      const { stdout: syncOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', '--all', '--json'],
        { cwd: projDir, env, encoding: 'utf-8' }
      );
      const syncJson = JSON.parse(syncOut);
      assert.equal(syncJson.synced.length >= 1, true);
      assert.equal(syncJson.errors.length, 0);

      const { stdout: pushOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'push', '--json'],
        { cwd: projDir, env, encoding: 'utf-8' }
      );
      const pushJson = JSON.parse(pushOut);
      assert.equal(pushJson.pushed, true);

      const { stdout: statusOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', 'status', '--json'],
        { cwd: projDir, env, encoding: 'utf-8' }
      );
      const statusJson = JSON.parse(statusOut);
      assert.equal(statusJson.configured, true);
      assert.equal(statusJson.relayReachable, true);
      assert.ok(statusJson.remoteProjectCount >= 1);

      const { stdout: discOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', 'disconnect', '--json'],
        { cwd: projDir, env, encoding: 'utf-8' }
      );
      const discJson = JSON.parse(discOut);
      assert.equal(discJson.ok, true);
      assert.equal(discJson.removed, true);
      assert.equal(readSyncConfig(), null);
    } finally {
      clearSyncConfig();
      unregisterProject(projDir);
      await relay.close();
    }
  });

  it('startServer auto-syncs pending ops on boot and exposes /api/sync/status & /api/sync', async () => {
    clearSyncConfig();
    const relay = await startRelayServer({
      port: 0,
      dataDir: createTempDir('srv-relay-'),
      quiet: true,
    });
    const projDir = createTempDir('srv-proj-');
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();
    const { projectId } = ensureProjectId(projDir);

    let srvHandle = null;
    try {
      await setupSync(relay.url, relay.token, true);
      const client = new RelayClient(relay.url, relay.token);
      await client.pushOps([
        {
          opId: 'op-boot-sync-1',
          projectId,
          type: 'ADD_TASK',
          createdAt: '2026-11-21T12:00:00.000Z',
          payload: { tempId: 'tmp-boot', title: 'Synced at server boot', priority: 'high' },
        },
      ]);

      srvHandle = await startServer(storage, {
        port: 0,
        shouldOpen: false,
        registerAsSharedServer: false,
      });

      // Wait briefly for non-blocking initial sync to complete
      for (let i = 0; i < 40; i++) {
        if (storage.readBoard().tasks.some((t) => t.title === 'Synced at server boot')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.equal(
        storage.readBoard().tasks.some((t) => t.title === 'Synced at server boot'),
        true
      );

      const statusRes = await reqJson(`${srvHandle.url}/api/sync/status`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.data?.configured, true);
      assert.equal(statusRes.data?.relayReachable, true);

      const postSyncRes = await reqJson(`${srvHandle.url}/api/sync`, {
        method: 'POST',
        body: { pushOnly: true },
      });
      assert.equal(postSyncRes.status, 200);
      assert.equal(postSyncRes.data?.pushed, true);
    } finally {
      if (srvHandle) await srvHandle.close();
      clearSyncConfig();
      unregisterProject(projDir);
      await relay.close();
    }
  });

  it('Mobile PWA sync.js merges snapshots + relay ops + offline outbox, parses priority tokens, and extracts pair tokens', () => {
    const mobile = loadMobileSyncVm();

    assert.equal(mobile.extractPairTokenFromHash('#pair=abc%2B123'), 'abc+123');
    assert.equal(mobile.extractPairTokenFromHash(''), null);

    const parsedHigh = mobile.parseQuickPriority('Fix auth redirect !high ASAP', 'normal');
    assert.equal(parsedHigh.title, 'Fix auth redirect ASAP');
    assert.equal(parsedHigh.priority, 'high');

    const parsedLow = mobile.parseQuickPriority('Refactor icons !l', 'normal');
    assert.equal(parsedLow.title, 'Refactor icons');
    assert.equal(parsedLow.priority, 'low');

    const snapshot = {
      projectId: 'p4ckp4ck-cork',
      projectName: 'cork',
      syncedAt: '2026-11-21T12:00:00.000Z',
      board: {
        version: 1,
        nextTaskId: 103,
        categories: [
          { id: 'cat-backlog', name: 'Backlog', order: 0 },
          { id: 'cat-bugs', name: 'Bugs', order: 1 },
        ],
        tasks: [
          {
            id: 't-101',
            categoryId: 'cat-backlog',
            title: 'Existing open task',
            description: '',
            priority: 'normal',
            done: false,
            createdBy: 'agent',
            updatedAt: '2026-11-21T11:50:00.000Z',
          },
          {
            id: 't-102',
            categoryId: 'cat-bugs',
            title: 'To be completed',
            description: '',
            priority: 'high',
            done: false,
            createdBy: 'human',
            updatedAt: '2026-11-21T11:55:00.000Z',
          },
        ],
      },
    };

    const relayOps = [
      {
        opId: 'op-r1',
        projectId: 'p4ckp4ck-cork',
        type: 'ADD_TASK',
        createdAt: '2026-11-21T12:01:00.000Z',
        payload: { tempId: 'tmp-a', title: 'Queued on relay', categoryId: 'cat-bugs', priority: 'normal' },
      },
      {
        opId: 'op-r2',
        projectId: 'p4ckp4ck-cork',
        type: 'COMPLETE_TASK',
        createdAt: '2026-11-21T12:02:00.000Z',
        payload: { taskId: 't-102' },
      },
    ];

    const outboxOps = [
      // Duplicate opId should be deduped cleanly
      relayOps[0],
      {
        opId: 'op-o1',
        projectId: 'p4ckp4ck-cork',
        type: 'UPDATE_TASK',
        createdAt: '2026-11-21T12:03:00.000Z',
        payload: { taskId: 'tmp-a', title: 'Updated offline', priority: 'high' },
      },
    ];

    const merged = mobile.mergeSnapshotWithOps(snapshot, relayOps, outboxOps);
    assert.equal(merged.pendingCount, 3);
    assert.equal(merged.openCount, 2);
    assert.equal(merged.highCount, 1);
    assert.equal(merged.board.tasks.some((t) => t.id === 't-102'), false);
    const updatedTmp = merged.board.tasks.find((t) => t.id === 'tmp-a');
    assert.ok(updatedTmp);
    assert.equal(updatedTmp.title, 'Updated offline');
    assert.equal(updatedTmp.priority, 'high');
    assert.equal(updatedTmp.pendingSync, true);
  });
});
