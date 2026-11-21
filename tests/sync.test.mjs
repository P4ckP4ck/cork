import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
let prevOfflineDetect;

let BoardStorage;
let registerProject;
let unregisterProject;
let deriveProjectId;
let ensureProjectId;
let startServer;
let startRelayServer;
let RelayClient;
let GitHubGistClient;
let applyOperationsLocally;
let buildConfigPairingUrl;
let clearSyncConfig;
let detectSyncEnvironment;
let parseSyncSetupInput;
let readSyncConfig;
let readSyncState;
let setupGitHubSync;
let setupSync;
let syncAllProjects;
let syncProject;
let writeSyncState;
let renderQrSvg;
let renderQrTerminal;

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
    URL,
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
    fetch: globalThis.fetch,
  });

  vm.runInContext(
    `${code}
    ;globalThis.__mobileExports = {
      mergeSnapshotWithOps,
      parseQuickPriority,
      extractPairTokenFromHash,
      extractPairingFromHash,
      parseScannedPairingUrl,
      formatRelativeTime,
      normalizeRelayUrlInput,
      createMobileSyncStore,
      MobileRelayClient,
      MobileGitHubGistClient,
    };`,
    context
  );
  return context.__mobileExports;
}

async function startMockGitHubApi() {
  const gists = new Map();
  let gistSeq = 1000;
  const tokens = new Map([
    ['ghp_valid_token', { login: 'octocat', scopes: 'repo, gist' }],
    ['ghp_no_scope', { login: 'octocat', scopes: 'repo' }],
  ]);

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        try {
          resolve(raw.trim() ? JSON.parse(raw) : {});
        } catch (err) {
          reject(err);
        }
      });
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const token = m?.[1]?.trim();
    const tokenMeta = token ? tokens.get(token) : null;
    if (!tokenMeta) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }

    const send = (status, data, extraHeaders = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'X-OAuth-Scopes': tokenMeta.scopes,
        ...extraHeaders,
      });
      res.end(JSON.stringify(data));
    };

    if (method === 'GET' && pathname === '/user') {
      return send(200, { login: tokenMeta.login });
    }

    const hasGistScope = tokenMeta.scopes
      .split(',')
      .map((s) => s.trim())
      .includes('gist');
    if (!hasGistScope) {
      return send(403, { message: 'Missing gist scope' });
    }

    if (method === 'GET' && pathname === '/gists') {
      return send(200, Array.from(gists.values()));
    }

    if (method === 'POST' && pathname === '/gists') {
      const body = await readJson(req);
      const id = `gist-${++gistSeq}`;
      const files = {};
      for (const [fname, obj] of Object.entries(body.files || {})) {
        if (obj && typeof obj.content === 'string') {
          files[fname] = { filename: fname, content: obj.content };
        }
      }
      const created = {
        id,
        html_url: `https://gist.github.com/${tokenMeta.login}/${id}`,
        description: body.description || '',
        public: Boolean(body.public),
        files,
      };
      gists.set(id, created);
      return send(201, created);
    }

    if (pathname.startsWith('/gists/')) {
      const id = decodeURIComponent(pathname.slice('/gists/'.length));
      const gist = gists.get(id);
      if (!gist) {
        return send(404, { message: 'Not Found' });
      }
      if (method === 'GET') {
        return send(200, gist);
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        for (const [fname, obj] of Object.entries(body.files || {})) {
          if (obj && typeof obj.content === 'string') {
            gist.files[fname] = { filename: fname, content: obj.content };
          }
        }
        return send(200, gist);
      }
    }

    send(404, { message: 'Not Found' });
  });

  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });

  return {
    url: `http://127.0.0.1:${port}`,
    gists,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('cork mobile PWA & sync test suite', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cork-sync-test-'));
    tempCorkHome = path.join(tempRoot, 'cork-home');
    fs.mkdirSync(tempCorkHome, { recursive: true });

    prevCorkHome = process.env.CORK_HOME;
    prevOfflineDetect = process.env.CORK_OFFLINE_DETECT;
    process.env.CORK_HOME = tempCorkHome;
    process.env.CORK_OFFLINE_DETECT = '1';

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
      "export { renderQrSvg, renderQrTerminal } from './src/qr.ts';",
      "export { RelayClient, GitHubGistClient, applyOperationsLocally, buildConfigPairingUrl, clearSyncConfig, detectSyncEnvironment, parseSyncSetupInput, readSyncConfig, readSyncState, setupGitHubSync, setupSync, syncAllProjects, syncProject, writeSyncState } from './src/sync.ts';",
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
    GitHubGistClient = mod.GitHubGistClient;
    applyOperationsLocally = mod.applyOperationsLocally;
    buildConfigPairingUrl = mod.buildConfigPairingUrl;
    clearSyncConfig = mod.clearSyncConfig;
    detectSyncEnvironment = mod.detectSyncEnvironment;
    parseSyncSetupInput = mod.parseSyncSetupInput;
    readSyncConfig = mod.readSyncConfig;
    readSyncState = mod.readSyncState;
    setupGitHubSync = mod.setupGitHubSync;
    setupSync = mod.setupSync;
    syncAllProjects = mod.syncAllProjects;
    syncProject = mod.syncProject;
    writeSyncState = mod.writeSyncState;
    renderQrSvg = mod.renderQrSvg;
    renderQrTerminal = mod.renderQrTerminal;
  });

  after(() => {
    if (prevCorkHome === undefined) {
      delete process.env.CORK_HOME;
    } else {
      process.env.CORK_HOME = prevCorkHome;
    }
    if (prevOfflineDetect === undefined) {
      delete process.env.CORK_OFFLINE_DETECT;
    } else {
      process.env.CORK_OFFLINE_DETECT = prevOfflineDetect;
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

  it('Agent Questions sync end-to-end: ADD_TASK question, UPDATE_TASK answer/link, and mobile merge unansweredQuestionCount', async () => {
    const projDir = createTempDir('q-sync-proj-');
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();
    const baseTask = storage.addTask({ title: 'Implement auth redirect', category: 'Backlog' });
    const qCard = storage.askQuestion({
      title: 'Redirect to /app or /home?',
      relatedTaskId: baseTask.id,
      priority: 'high',
    });

    const mobile = loadMobileSyncVm();
    const snapshot = {
      projectId: 'q-sync-test',
      projectName: 'q-sync',
      syncedAt: '2026-11-21T12:00:00.000Z',
      board: storage.readBoard(),
    };

    // Unanswered question counted before mobile reply
    const beforeMerge = mobile.mergeSnapshotWithOps(snapshot, [], []);
    assert.equal(beforeMerge.unansweredQuestionCount, 1);

    // Mobile answers qCard and creates a new question card
    const mobileOps = [
      {
        opId: 'op-q-ans',
        projectId: 'q-sync-test',
        type: 'UPDATE_TASK',
        createdAt: '2026-11-21T12:01:00.000Z',
        payload: { taskId: qCard.id, answer: 'Redirect to /app' },
      },
      {
        opId: 'op-q-add',
        projectId: 'q-sync-test',
        type: 'ADD_TASK',
        createdAt: '2026-11-21T12:02:00.000Z',
        payload: {
          tempId: 'tmp-q1',
          type: 'question',
          title: 'Use dark mode by default?',
          priority: 'normal',
          relatedTaskId: baseTask.id,
        },
      },
    ];

    const afterMerge = mobile.mergeSnapshotWithOps(snapshot, [], mobileOps);
    assert.equal(afterMerge.unansweredQuestionCount, 1); // qCard answered, tmp-q1 unanswered
    const mergedQ = afterMerge.board.tasks.find((t) => t.id === qCard.id);
    assert.equal(mergedQ.answer, 'Redirect to /app');

    // Apply locally via applyOperationsLocally
    const projState = { projectId: 'q-sync-test', lastSyncedAt: '', appliedOpIds: [], tempIdMap: {} };
    const outcome = applyOperationsLocally(storage, mobileOps, projState);
    assert.equal(outcome.appliedCount, 2);
    assert.equal(outcome.skippedCount, 0);

    const updatedBoard = storage.readBoard();
    const localQ = updatedBoard.tasks.find((t) => t.id === qCard.id);
    const localAddedQ = updatedBoard.tasks.find((t) => t.id === projState.tempIdMap['tmp-q1']);
    assert.equal(localQ.answer, 'Redirect to /app');
    assert.equal(localAddedQ.type, 'question');
    assert.equal(localAddedQ.relatedTaskId, baseTask.id);
    assert.equal(localAddedQ.categoryId, 'cat-questions');
  });

  it('GitHub Gist sync provider: scope validation, create/reuse secret Gist, snapshot/ops separation, MobileGitHubGistClient, and hash pairing', async () => {
    const mockGh = await startMockGitHubApi();
    const projDir = createTempDir('gh-sync-proj-');
    registerProject(projDir);
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();
    const qTask = storage.askQuestion({ title: 'Should we use Gist?' });

    try {
      // Token without gist scope must fail clearly
      await assert.rejects(
        () => setupGitHubSync('ghp_no_scope', { apiBaseUrl: mockGh.url }),
        /missing the "gist" scope/i
      );

      // Valid token creates one secret Gist
      const firstSetup = await setupGitHubSync('ghp_valid_token', {
        apiBaseUrl: mockGh.url,
        pwaUrl: 'https://example.github.io/cork',
      });
      assert.equal(firstSetup.reusedExisting, false);
      assert.equal(firstSetup.config.provider, 'github-gist');
      assert.equal(firstSetup.config.githubUser, 'octocat');
      assert.ok(firstSetup.config.gistId);
      assert.equal(mockGh.gists.get(firstSetup.config.gistId).public, false);

      // Hash pairing parser handles GitHub Gist URL & custom API
      const mobile = loadMobileSyncVm();
      const parsedHash = mobile.extractPairingFromHash(new URL(firstSetup.pairingUrl).hash);
      assert.equal(parsedHash.provider, 'github-gist');
      assert.equal(parsedHash.token, 'ghp_valid_token');
      assert.equal(parsedHash.gistId, firstSetup.config.gistId);
      assert.equal(parsedHash.apiBaseUrl, mockGh.url);

      // Re-running setup reuses the existing secret Gist
      const secondSetup = await setupGitHubSync('ghp_valid_token', {
        apiBaseUrl: mockGh.url,
        pwaUrl: 'https://example.github.io/cork',
      });
      assert.equal(secondSetup.reusedExisting, true);
      assert.equal(secondSetup.config.gistId, firstSetup.config.gistId);
      assert.equal(mockGh.gists.size, 1);

      // Push initial snapshot
      const allRes = await syncAllProjects();
      assert.equal(allRes.errors.length, 0);
      assert.equal(allRes.synced.some((s) => s.pushed), true);

      // Mobile client reads snapshot & pushes ops (answer + retract test)
      const mobileClient = new mobile.MobileGitHubGistClient(
        'ghp_valid_token',
        firstSetup.config.gistId,
        mockGh.url
      );
      const mobileState1 = await mobileClient.fetchState();
      assert.equal(mobileState1.projects.length, 1);
      const { projectId } = ensureProjectId(projDir);

      await mobileClient.pushOps([
        {
          opId: 'op-gh-1',
          projectId,
          type: 'UPDATE_TASK',
          createdAt: '2026-11-21T13:00:00.000Z',
          payload: { taskId: qTask.id, answer: 'Yes, secret Gist!' },
        },
        {
          opId: 'op-gh-retract',
          projectId,
          type: 'ADD_TASK',
          createdAt: '2026-11-21T13:01:00.000Z',
          payload: { tempId: 'tmp-r', title: 'Should be retracted' },
        },
      ]);

      await mobileClient.retractOp('op-gh-retract');
      await assert.rejects(() => mobileClient.retractOp('op-does-not-exist'), (err) => err.status === 404);

      // Pushing snapshot from PC must NOT overwrite pendingOps in cork-ops.json
      await syncProject(projDir, { pushOnly: true });
      const stateBeforePull = await mobileClient.fetchState();
      assert.equal(stateBeforePull.pendingOps.length, 1);
      assert.equal(stateBeforePull.pendingOps[0].opId, 'op-gh-1');

      // Pull & ack op-gh-1, while verifying ackOps preserves unrelated ops
      const gistClient = new GitHubGistClient('ghp_valid_token', firstSetup.config.gistId, mockGh.url);
      await gistClient.pushOps([
        {
          opId: 'op-concurrent',
          projectId: 'other-proj',
          type: 'ADD_TASK',
          createdAt: '2026-11-21T13:02:00.000Z',
          payload: { tempId: 'tmp-c', title: 'Concurrent op' },
        },
      ]);

      const pullRes = await syncProject(projDir);
      assert.equal(pullRes.appliedCount, 1);
      assert.equal(pullRes.ackedCount, 1);
      assert.equal(storage.readBoard().tasks.find((t) => t.id === qTask.id)?.answer, 'Yes, secret Gist!');

      const finalState = await gistClient.fetchState();
      assert.equal(finalState.pendingOps.length, 1);
      assert.equal(finalState.pendingOps[0].opId, 'op-concurrent');
    } finally {
      clearSyncConfig();
      unregisterProject(projDir);
      await mockGh.close();
    }
  });

  it('Local QR generator renders valid SVG and terminal Unicode QR codes', () => {
    const sampleUrl = 'https://p4ckp4ck.github.io/cork/#pair-gh=test_token&gist=gist123';
    const svg = renderQrSvg(sampleUrl);
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('role="img"'));
    assert.ok(svg.includes('fill="#ffffff"'));
    assert.ok(svg.includes('fill="#111827"'));

    const terminalQr = renderQrTerminal(sampleUrl);
    const lines = terminalQr.split('\n');
    assert.ok(lines.length > 8);
    assert.ok(/[▀▄█]/.test(terminalQr));
  });

  it('Desktop sync wizard HTTP APIs: environment, setup (github & relay rawInput), pairing QR, config patch/delete, and /mobile preview', async () => {
    const mockGh = await startMockGitHubApi();
    const relayDataDir = createTempDir('wiz-relay-');
    const relay = await startRelayServer({
      port: 0,
      dataDir: relayDataDir,
      token: 'wiz-relay-secret',
      quiet: true,
    });
    const projDir = createTempDir('wiz-proj-');
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();
    storage.addTask({ title: 'Wizard test task' });

    let srvHandle = null;
    try {
      srvHandle = await startServer(storage, {
        port: 0,
        shouldOpen: false,
        registerAsSharedServer: false,
      });

      // /mobile redirect + Mobile PWA preview
      const redirRes = await fetch(`${srvHandle.url}/mobile`, { redirect: 'manual' });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get('location'), '/mobile/');

      const mobRes = await fetch(`${srvHandle.url}/mobile/`);
      assert.equal(mobRes.status, 200);
      assert.ok((await mobRes.text()).includes('cork · Mobile'));

      // Environment detection
      const envRes = await reqJson(`${srvHandle.url}/api/sync/environment`);
      assert.equal(envRes.status, 200);
      assert.ok(envRes.data.links.githubTokenUrl.includes('github.com/settings/tokens/new'));
      assert.ok(envRes.data.suggestedToken.length >= 16);

      // Parse & setup via rawInput CLI command string (relay)
      const parsedCmd = parseSyncSetupInput(
        `cork sync setup --url ${relay.url} --token wiz-relay-secret`
      );
      assert.equal(parsedCmd.provider, 'relay');
      assert.equal(parsedCmd.relayUrl, relay.url);

      const relaySetupRes = await reqJson(`${srvHandle.url}/api/sync/setup`, {
        method: 'POST',
        body: {
          rawInput: `cork sync setup --url ${relay.url} --token wiz-relay-secret`,
          autoSync: false,
        },
      });
      assert.equal(relaySetupRes.status, 200);
      assert.equal(relaySetupRes.data.ok, true);
      assert.equal(relaySetupRes.data.provider, 'relay');
      assert.ok(relaySetupRes.data.qrSvg.includes('<svg '));
      assert.ok(relaySetupRes.data.previewUrl.startsWith('/mobile/#pair='));
      assert.equal(relaySetupRes.data.config.token, undefined);

      // Setup GitHub Gist via wizard API
      const ghSetupRes = await reqJson(`${srvHandle.url}/api/sync/setup`, {
        method: 'POST',
        body: {
          provider: 'github-gist',
          token: 'ghp_valid_token',
          apiBaseUrl: mockGh.url,
          pwaUrl: 'https://example.github.io/cork',
          autoSync: true,
        },
      });
      assert.equal(ghSetupRes.status, 200);
      assert.equal(ghSetupRes.data.ok, true);
      assert.equal(ghSetupRes.data.provider, 'github-gist');
      assert.ok(ghSetupRes.data.qrSvg.includes('<svg '));
      assert.ok(ghSetupRes.data.pairingUrl.includes('#pair-gh='));

      // GET /api/sync/pairing
      const pairingRes = await reqJson(`${srvHandle.url}/api/sync/pairing`);
      assert.equal(pairingRes.status, 200);
      assert.equal(pairingRes.data.configured, true);
      assert.equal(pairingRes.data.provider, 'github-gist');

      // PATCH /api/sync/config
      const patchRes = await reqJson(`${srvHandle.url}/api/sync/config`, {
        method: 'PATCH',
        body: { autoSync: false },
      });
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.data.status.config.autoSync, false);

      // DELETE /api/sync/config
      const delRes = await reqJson(`${srvHandle.url}/api/sync/config`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.removed, true);
      assert.equal(readSyncConfig(), null);
    } finally {
      if (srvHandle) await srvHandle.close();
      clearSyncConfig();
      unregisterProject(projDir);
      await relay.close();
      await mockGh.close();
    }
  });

  it('CLI round-trip: sync setup --github and sync qr --json', async () => {
    const mockGh = await startMockGitHubApi();
    const projDir = createTempDir('cli-gh-');
    const storage = new BoardStorage(projDir);
    storage.ensureInitialized();

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const env = {
      ...process.env,
      CORK_HOME: tempCorkHome,
      CORK_GITHUB_API_URL: mockGh.url,
    };

    try {
      const { stdout: setupOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', 'setup', '--github', '--token', 'ghp_valid_token', '--json'],
        { cwd: projDir, env }
      );
      const setupJson = JSON.parse(setupOut);
      assert.equal(setupJson.ok, true);
      assert.equal(setupJson.provider, 'github-gist');
      assert.ok(setupJson.pairingUrl.includes('#pair-gh=ghp_valid_token'));

      const { stdout: qrOut } = await execFileAsync(
        process.execPath,
        [cliPath, 'sync', 'qr', '--json'],
        { cwd: projDir, env }
      );
      const qrJson = JSON.parse(qrOut);
      assert.equal(qrJson.ok, true);
      assert.equal(qrJson.provider, 'github-gist');
      assert.ok(qrJson.qrSvg.includes('<svg '));
    } finally {
      clearSyncConfig();
      unregisterProject(projDir);
      await mockGh.close();
    }
  });

  it('Mobile APK / QR scanner: parseScannedPairingUrl handles GitHub, Relay, subpath, deep links, and built bundle includes jsQR', () => {
    const mobile = loadMobileSyncVm();

    const ghFull = mobile.parseScannedPairingUrl(
      'https://p4ckp4ck.github.io/cork/#pair-gh=ghp_abc&gist=g123'
    );
    assert.equal(ghFull.provider, 'github-gist');
    assert.equal(ghFull.token, 'ghp_abc');
    assert.equal(ghFull.gistId, 'g123');

    const relayFull = mobile.parseScannedPairingUrl('https://my-pc.tailnet.ts.net/#pair=secret123');
    assert.equal(relayFull.provider, 'relay');
    assert.equal(relayFull.relayUrl, 'https://my-pc.tailnet.ts.net');
    assert.equal(relayFull.token, 'secret123');

    const relaySubpath = mobile.parseScannedPairingUrl('https://example.com/cork/#pair=secret456');
    assert.equal(relaySubpath.provider, 'relay');
    assert.equal(relaySubpath.relayUrl, 'https://example.com/cork');
    assert.equal(relaySubpath.token, 'secret456');

    const deepGh = mobile.parseScannedPairingUrl('cork://pair#pair-gh=ghp_deep&gist=g999');
    assert.equal(deepGh.provider, 'github-gist');
    assert.equal(deepGh.token, 'ghp_deep');
    assert.equal(deepGh.gistId, 'g999');

    const deepRelayQuery = mobile.parseScannedPairingUrl(
      'cork://pair?url=https%3A%2F%2Frelay.example.com&token=tok9'
    );
    assert.equal(deepRelayQuery.provider, 'relay');
    assert.equal(deepRelayQuery.relayUrl, 'https://relay.example.com');
    assert.equal(deepRelayQuery.token, 'tok9');

    const bareGh = mobile.parseScannedPairingUrl('#pair-gh=tok&gist=g1');
    assert.equal(bareGh.provider, 'github-gist');
    assert.equal(bareGh.gistId, 'g1');

    const bareRelay = mobile.parseScannedPairingUrl('#pair=tok&url=https%3A%2F%2Fr.example');
    assert.equal(bareRelay.provider, 'relay');
    assert.equal(bareRelay.relayUrl, 'https://r.example');

    assert.equal(mobile.parseScannedPairingUrl('https://example.com'), null);
    assert.equal(mobile.parseScannedPairingUrl('not a url'), null);
    assert.equal(mobile.parseScannedPairingUrl(''), null);

    const mobileHtml = fs.readFileSync(path.join(repoRoot, 'dist', 'mobile.html'), 'utf-8');
    const pagesHtml = fs.readFileSync(
      path.join(repoRoot, 'dist', 'mobile-pages', 'index.html'),
      'utf-8'
    );
    for (const html of [mobileHtml, pagesHtml]) {
      assert.ok(html.includes('Scan QR Code'));
      assert.ok(html.includes('__corkJsQrMod'));
      assert.ok(html.includes('parseScannedPairingUrl'));
    }
  });
});
