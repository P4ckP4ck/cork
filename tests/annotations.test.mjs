import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

let tempRoot = '';
let tempCorkHome = '';
let prevCorkHome;

let AnnotationStorage;
let readImageDimensions;
let validateSessionId;
let validateImageFilename;
let parseHotkey;
let readCaptureConfig;
let writeCaptureConfig;
let BoardStorage;
let startServer;

function createMinimalPng(width, height) {
  const buf = Buffer.alloc(32);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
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

describe('image annotator test suite', () => {
  before(async () => {
    tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cork-ann-test-'));
    tempCorkHome = path.join(tempRoot, 'cork-home');
    fs.mkdirSync(tempCorkHome, { recursive: true });

    prevCorkHome = process.env.CORK_HOME;
    process.env.CORK_HOME = tempCorkHome;

    const bundlePath = path.join(tempRoot, 'ann-bundle.mjs');
    const entryContents = [
      "export { AnnotationStorage, readImageDimensions, validateSessionId, validateImageFilename } from './src/annotations.ts';",
      "export { parseHotkey, readCaptureConfig, writeCaptureConfig } from './src/capture.ts';",
      "export { BoardStorage } from './src/storage.ts';",
      "export { startServer } from './src/server.ts';",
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
        __CORK_BUILD_ID__: JSON.stringify('test-build-ann'),
        __CORK_UI_HTML__: JSON.stringify('<html><body>test</body></html>'),
      },
    });

    const mod = await import(pathToFileURL(bundlePath).href);
    AnnotationStorage = mod.AnnotationStorage;
    readImageDimensions = mod.readImageDimensions;
    validateSessionId = mod.validateSessionId;
    validateImageFilename = mod.validateImageFilename;
    parseHotkey = mod.parseHotkey;
    readCaptureConfig = mod.readCaptureConfig;
    writeCaptureConfig = mod.writeCaptureConfig;
    BoardStorage = mod.BoardStorage;
    startServer = mod.startServer;
  });

  after(() => {
    if (prevCorkHome === undefined) {
      delete process.env.CORK_HOME;
    } else {
      process.env.CORK_HOME = prevCorkHome;
    }
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('validates session IDs, image filenames, and extracts PNG dimensions', () => {
    assert.equal(validateSessionId('session-1_ok'), 'session-1_ok');
    assert.throws(() => validateSessionId('../escape'));
    assert.throws(() => validateSessionId('.hidden'));
    assert.throws(() => validateSessionId('a/b'));

    assert.equal(validateImageFilename('shot 01.png'), 'shot-01.png');
    assert.throws(() => validateImageFilename('../secret.png'));
    assert.throws(() => validateImageFilename('C:\\shot.png'));

    const png = createMinimalPng(1920, 1080);
    assert.deepEqual(readImageDimensions(png), { width: 1920, height: 1080 });
    assert.deepEqual(readImageDimensions(Buffer.from('not-an-image')), { width: 0, height: 0 });
  });

  it('persists sessions, images, point annotations, and bounding boxes to session.json', () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'proj-storage-'));
    const store = new AnnotationStorage(projectDir);

    const s1 = store.createSession('Bug Hunt');
    assert.equal(s1.name, 'Bug Hunt');
    assert.equal(store.listSessions().length, 1);

    const png = createMinimalPng(1000, 500);
    const img = store.addImageBuffer(s1.id, png, { mime: 'image/png', source: 'test' });
    assert.equal(img.filename, 'img-001.png');
    assert.equal(img.width, 1000);
    assert.equal(img.height, 500);

    const pt = store.addAnnotation(s1.id, img.id, {
      kind: 'point',
      x: 250,
      y: 125,
      text: 'Button misaligned',
    });
    assert.equal(pt.kind, 'point');
    assert.equal(pt.x, 250);
    assert.equal(pt.y, 125);
    assert.equal(pt.nx, 0.25);
    assert.equal(pt.ny, 0.25);

    const box = store.addAnnotation(s1.id, img.id, {
      kind: 'box',
      x: 100,
      y: 50,
      w: 300,
      h: 200,
      text: 'Clipping panel',
    });
    assert.equal(box.kind, 'box');
    assert.equal(box.w, 300);
    assert.equal(box.h, 200);
    assert.equal(box.nw, 0.3);
    assert.equal(box.nh, 0.4);

    const updated = store.updateAnnotation(s1.id, img.id, pt.id, { text: 'Updated note' });
    assert.equal(updated.text, 'Updated note');

    const jsonDisk = JSON.parse(
      fs.readFileSync(path.join(projectDir, '.cork', 'annotations', s1.id, 'session.json'), 'utf-8')
    );
    assert.equal(jsonDisk.images.length, 1);
    assert.equal(jsonDisk.images[0].annotations.length, 2);
    assert.equal(jsonDisk.images[0].annotations[0].text, 'Updated note');
    assert.equal(jsonDisk.images[0].annotations[1].w, 300);

    assert.equal(store.deleteAnnotation(s1.id, img.id, pt.id), true);
    assert.equal(store.readSession(s1.id).images[0].annotations.length, 1);

    assert.equal(store.deleteImage(s1.id, img.id), true);
    assert.equal(store.readSession(s1.id).images.length, 0);

    assert.equal(store.renameSession(s1.id, 'Renamed Hunt').name, 'Renamed Hunt');
    assert.equal(store.deleteSession(s1.id), true);
    assert.equal(store.listSessions().length, 0);
  });

  it('parses hotkeys and persists capture config in CORK_HOME', () => {
    const f9 = parseHotkey('f9');
    assert.equal(f9.normalized, 'F9');
    assert.equal(f9.modifiers, 0);
    assert.equal(f9.vk, 0x78);

    const combo = parseHotkey('shift + ctrl + s');
    assert.equal(combo.normalized, 'Ctrl+Shift+S');
    assert.equal(combo.modifiers, 0x06);

    assert.equal(parseHotkey('Alt+F10').normalized, 'Alt+F10');
    assert.equal(parseHotkey('PrintScreen').normalized, 'PrintScreen');

    assert.throws(() => parseHotkey('a'));
    assert.throws(() => parseHotkey('Space'));
    assert.throws(() => parseHotkey('Ctrl'));
    assert.throws(() => parseHotkey('UnknownKey123'));

    assert.deepEqual(readCaptureConfig(), { hotkey: 'F9', target: 'screen' });
    const saved = writeCaptureConfig({ hotkey: 'ctrl+alt+p', target: 'window' });
    assert.deepEqual(saved, { hotkey: 'Ctrl+Alt+P', target: 'window' });
    assert.deepEqual(readCaptureConfig(), { hotkey: 'Ctrl+Alt+P', target: 'window' });
  });

  it('serves annotation HTTP API, task creation bridge, capture config, and traversal guards', async () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'proj-http-'));
    const storage = new BoardStorage(projectDir);
    storage.ensureInitialized();
    const server = await startServer(storage, { port: 0, shouldOpen: false });

    try {
      const baseUrl = server.url;

      // Create session
      const createRes = await requestJson(`${baseUrl}/api/annotations/sessions`, {
        method: 'POST',
        body: { name: 'Playtest 1' },
      });
      assert.equal(createRes.status, 201);
      const sessionId = createRes.data.id;
      assert.ok(createRes.data.jsonPath.endsWith('session.json'));

      // Upload image via JSON base64
      const pngB64 = createMinimalPng(800, 600).toString('base64');
      const uploadRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images`,
        {
          method: 'POST',
          body: {
            filename: 'playtest.png',
            content: `data:image/png;base64,${pngB64}`,
            source: 'test-upload',
          },
        }
      );
      assert.equal(uploadRes.status, 201);
      const imgId = uploadRes.data.image.id;
      assert.equal(uploadRes.data.image.width, 800);
      assert.equal(uploadRes.data.image.height, 600);

      // Fetch served image
      const imgFetch = await fetch(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/playtest.png`
      );
      assert.equal(imgFetch.status, 200);
      assert.equal(imgFetch.headers.get('content-type'), 'image/png');
      assert.equal(imgFetch.headers.get('x-content-type-options'), 'nosniff');

      // Add point + box annotations
      const ptRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imgId)}/annotations`,
        {
          method: 'POST',
          body: { kind: 'point', x: 400, y: 300, text: '' },
        }
      );
      assert.equal(ptRes.status, 201);
      assert.equal(ptRes.data.annotation.nx, 0.5);
      assert.equal(ptRes.data.annotation.ny, 0.5);

      // Update textblock
      const patchRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imgId)}/annotations/${encodeURIComponent(ptRes.data.annotation.id)}`,
        {
          method: 'PATCH',
          body: { text: 'Center hud overlaps tooltip' },
        }
      );
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.data.annotation.text, 'Center hud overlaps tooltip');

      const boxRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imgId)}/annotations`,
        {
          method: 'POST',
          body: { kind: 'box', x: 80, y: 60, w: 160, h: 120, text: 'Broken border' },
        }
      );
      assert.equal(boxRes.status, 201);
      assert.equal(boxRes.data.annotation.nw, 0.2);
      assert.equal(boxRes.data.annotation.nh, 0.2);

      // Create task bridge
      const taskRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/create-task`,
        {
          method: 'POST',
          body: { imageId: imgId },
        }
      );
      assert.equal(taskRes.status, 201);
      assert.equal(taskRes.data.task.stage, 'inbox');
      assert.ok(taskRes.data.task.attachments.some((a) => a.name === 'annotations.json'));
      assert.ok(taskRes.data.task.attachments.some((a) => a.name === 'playtest.png'));

      // Capture status & config
      const capStatus = await requestJson(`${baseUrl}/api/capture/status`);
      assert.equal(capStatus.status, 200);
      assert.equal(capStatus.data.armed, false);

      const badCap = await requestJson(`${baseUrl}/api/capture/config`, {
        method: 'PATCH',
        body: { hotkey: 'a' },
      });
      assert.equal(badCap.status, 400);

      const goodCap = await requestJson(`${baseUrl}/api/capture/config`, {
        method: 'PATCH',
        body: { hotkey: 'Ctrl+Shift+F9', target: 'screen' },
      });
      assert.equal(goodCap.status, 200);
      assert.equal(goodCap.data.config.hotkey, 'Ctrl+Shift+F9');

      // Traversal guard
      const travRes = await fetch(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/..%2f..%2fpackage.json`
      );
      assert.equal(travRes.status, 400);
    } finally {
      await server.close();
    }
  });

  it('preserves typing across autosave debounce, serialized flush, and SSE events in annotator UI', async () => {
    const uiScripts = [
      'src/ui/scripts/state.js',
      'src/ui/scripts/annotator.js',
    ]
      .map((rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8'))
      .join('\n');

    function createHarness(fetchHandler) {
      const elements = new Map();
      const doc = {
        activeElement: null,
        documentElement: null,
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => {
          if (!elements.has(id)) elements.set(id, makeEl(id));
          return elements.get(id);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
      };

      function makeEl(id) {
        const attrs = new Map();
        const classes = new Set();
        const el = {
          id,
          value: '',
          textContent: '',
          innerHTML: '',
          style: {},
          dataset: {},
          offsetWidth: 280,
          offsetHeight: 165,
          naturalWidth: 800,
          naturalHeight: 600,
          src: '',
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
          addEventListener: () => {},
          appendChild: (child) => child,
          removeChild: (child) => child,
          getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
          setAttribute: (k, v) => attrs.set(k, String(v)),
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
          focus: () => {
            doc.activeElement = el;
          },
          blur: () => {
            if (doc.activeElement === el) doc.activeElement = null;
          },
          setSelectionRange: () => {},
        };
        return el;
      }

      doc.documentElement = makeEl('html');
      const timers = new Map();
      let nextTimerId = 1;
      const fetchCalls = [];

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
        setTimeout: (fn, delay) => {
          const id = nextTimerId++;
          timers.set(id, { fn, delay });
          return id;
        },
        clearTimeout: (id) => {
          timers.delete(id);
        },
        window: {
          location: { pathname: '/', search: '' },
          matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        },
        localStorage: {
          getItem: () => null,
          setItem: () => {},
        },
        document: doc,
        navigator: {},
        showToast: () => {},
        renderBoard: () => {},
        renderSidebar: () => {},
        loadBoard: async () => {},
        loadProjects: async () => {},
        fetch: async (url, opts = {}) => {
          fetchCalls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
          const res = await fetchHandler(url, opts);
          return {
            ok: res.status >= 200 && res.status < 300,
            status: res.status,
            json: async () => res.body,
          };
        },
      });

      const wrapped = `${uiScripts}
;globalThis.__annExports = {
  get annotatorState() { return annotatorState; },
  set activeTab(v) { activeTab = v; },
  loadAnnotatorState,
  selectAnnotationAndOpenPopover,
  onAnnotationTextInput,
  flushPendingAnnotationTextSave,
  handleAnnotatorSseEvent,
};`;
      vm.runInContext(wrapped, context);

      return {
        exports: context.__annExports,
        getEl: doc.getElementById,
        doc,
        fetchCalls,
        runNextDebounceTimer: () => {
          const first = timers.entries().next();
          if (first.done) return false;
          const [id, entry] = first.value;
          timers.delete(id);
          entry.fn();
          return true;
        },
        timerCount: () => timers.size,
      };
    }

    const flushMicrotasks = () => new Promise((r) => setImmediate(r));

    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    // 1. Autosave + self-SSE echo while typing does not clobber live input
    {
      const patch1 = deferred();
      const patch2 = deferred();
      let patchCount = 0;
      const baseSession = {
        id: 'sess-1',
        name: 'Test Session',
        images: [
          {
            id: 'img-1',
            filename: 'shot-1.png',
            width: 800,
            height: 600,
            annotations: [
              { id: 'ann-1', kind: 'point', x: 100, y: 120, nx: 0.125, ny: 0.2, text: '' },
            ],
          },
        ],
      };

      const h = createHarness(async (url, opts) => {
        const method = opts.method || 'GET';
        if (method === 'GET' && url === '/api/annotations/sessions') {
          return { status: 200, body: { sessions: [{ id: 'sess-1', name: 'Test Session', imageCount: 1 }] } };
        }
        if (method === 'GET' && url === '/api/capture/status') {
          return { status: 200, body: { armed: false, config: { hotkey: 'F9', target: 'screen' } } };
        }
        if (method === 'GET' && url === '/api/annotations/sessions/sess-1') {
          return { status: 200, body: structuredClone(baseSession) };
        }
        if (method === 'PATCH' && url.endsWith('/annotations/ann-1')) {
          patchCount++;
          const body = JSON.parse(opts.body);
          if (patchCount === 1) return patch1.promise;
          return patch2.promise;
        }
        return { status: 404, body: {} };
      });

      h.exports.activeTab = 'annotator';
      await h.exports.loadAnnotatorState('sess-1');
      h.exports.selectAnnotationAndOpenPopover('ann-1');

      const textarea = h.getEl('ann-popover-text');
      const statusEl = h.getEl('ann-popover-status');
      assert.equal(h.doc.activeElement, textarea);

      textarea.value = 'hello ';
      h.exports.onAnnotationTextInput();
      assert.equal(statusEl.textContent, 'Saving...');

      assert.equal(h.runNextDebounceTimer(), true);
      await flushMicrotasks();
      assert.equal(patchCount, 1);
      assert.equal(h.fetchCalls.filter((c) => c.method === 'PATCH').at(-1).body.text, 'hello ');

      // Keep typing while PATCH #1 is in flight
      textarea.value = 'hello world';
      h.exports.onAnnotationTextInput();
      assert.equal(statusEl.textContent, 'Saving...');

      // Self-SSE echo arrives before PATCH #1 settles
      const getCallsBeforeSse = h.fetchCalls.filter(
        (c) => c.method === 'GET' && c.url.includes('/api/annotations/sessions/sess-1')
      ).length;
      h.exports.handleAnnotatorSseEvent({
        data: JSON.stringify({
          action: 'annotation-updated',
          sessionId: 'sess-1',
          imageId: 'img-1',
          annotation: { id: 'ann-1', kind: 'point', x: 100, y: 120, nx: 0.125, ny: 0.2, text: 'hello ', updatedAt: 't1' },
        }),
      });
      await flushMicrotasks();

      // Resolve PATCH #1 with stale session payload
      const staleSession = structuredClone(baseSession);
      staleSession.images[0].annotations[0].text = 'hello ';
      patch1.resolve({
        status: 200,
        body: {
          annotation: { id: 'ann-1', kind: 'point', x: 100, y: 120, text: 'hello ', updatedAt: 't1' },
          session: staleSession,
        },
      });
      await flushMicrotasks();

      assert.equal(textarea.value, 'hello world');
      assert.equal(statusEl.textContent, 'Saving...');
      assert.equal(h.exports.annotatorState.activeSession.images[0].annotations[0].text, 'hello world');
      const getCallsAfterSse = h.fetchCalls.filter(
        (c) => c.method === 'GET' && c.url.includes('/api/annotations/sessions/sess-1')
      ).length;
      assert.equal(getCallsAfterSse, getCallsBeforeSse);

      // Fire debounce #2 -> sends latest text and completes save
      assert.equal(h.runNextDebounceTimer(), true);
      await flushMicrotasks();
      assert.equal(patchCount, 2);
      assert.equal(h.fetchCalls.filter((c) => c.method === 'PATCH').at(-1).body.text, 'hello world');

      const finalSession = structuredClone(baseSession);
      finalSession.images[0].annotations[0].text = 'hello world';
      patch2.resolve({
        status: 200,
        body: {
          annotation: { id: 'ann-1', kind: 'point', x: 100, y: 120, text: 'hello world', updatedAt: 't2' },
          session: finalSession,
        },
      });
      await flushMicrotasks();

      assert.equal(textarea.value, 'hello world');
      assert.equal(statusEl.textContent, 'Saved');
    }

    // 2. Serialized flush waits for in-flight PATCH and sends latest text without overlap
    {
      const patch1 = deferred();
      const patch2 = deferred();
      const patchBodies = [];
      const baseSession = {
        id: 'sess-2',
        name: 'Flush Session',
        images: [
          {
            id: 'img-1',
            filename: 'shot-1.png',
            width: 800,
            height: 600,
            annotations: [{ id: 'ann-1', kind: 'point', x: 10, y: 20, text: '' }],
          },
        ],
      };

      const h = createHarness(async (url, opts) => {
        const method = opts.method || 'GET';
        if (method === 'GET' && url === '/api/annotations/sessions') {
          return { status: 200, body: { sessions: [{ id: 'sess-2', name: 'Flush Session', imageCount: 1 }] } };
        }
        if (method === 'GET' && url === '/api/capture/status') {
          return { status: 200, body: { armed: false, config: { hotkey: 'F9', target: 'screen' } } };
        }
        if (method === 'GET' && url === '/api/annotations/sessions/sess-2') {
          return { status: 200, body: structuredClone(baseSession) };
        }
        if (method === 'PATCH' && url.endsWith('/annotations/ann-1')) {
          patchBodies.push(JSON.parse(opts.body).text);
          return patchBodies.length === 1 ? patch1.promise : patch2.promise;
        }
        return { status: 404, body: {} };
      });

      h.exports.activeTab = 'annotator';
      await h.exports.loadAnnotatorState('sess-2');
      h.exports.selectAnnotationAndOpenPopover('ann-1');

      const textarea = h.getEl('ann-popover-text');
      textarea.value = 'first';
      h.exports.onAnnotationTextInput();
      assert.equal(h.runNextDebounceTimer(), true);
      await flushMicrotasks();
      assert.deepEqual(patchBodies, ['first']);

      textarea.value = 'first second';
      h.exports.onAnnotationTextInput();

      let flushed = false;
      const flushPromise = h.exports.flushPendingAnnotationTextSave().then(() => {
        flushed = true;
      });
      await flushMicrotasks();

      // Must not send overlapping PATCH #2 before PATCH #1 settles
      assert.deepEqual(patchBodies, ['first']);
      assert.equal(flushed, false);

      patch1.resolve({ status: 200, body: { annotation: { id: 'ann-1', text: 'first', updatedAt: 't1' } } });
      await flushMicrotasks();

      assert.deepEqual(patchBodies, ['first', 'first second']);
      assert.equal(flushed, false);

      patch2.resolve({ status: 200, body: { annotation: { id: 'ann-1', text: 'first second', updatedAt: 't2' } } });
      await flushPromise;
      assert.equal(flushed, true);
      assert.equal(h.getEl('ann-popover-status').textContent, 'Saved');
    }

    // 3. SSE image-added while typing preserves unsaved draft and active image
    {
      let sessionFetches = 0;
      const h = createHarness(async (url, opts) => {
        const method = opts.method || 'GET';
        if (method === 'GET' && url === '/api/annotations/sessions') {
          return { status: 200, body: { sessions: [{ id: 'sess-3', name: 'Capture Session', imageCount: 2 }] } };
        }
        if (method === 'GET' && url === '/api/capture/status') {
          return { status: 200, body: { armed: false, config: { hotkey: 'F9', target: 'screen' } } };
        }
        if (method === 'GET' && url === '/api/annotations/sessions/sess-3') {
          sessionFetches++;
          const images = [
            {
              id: 'img-1',
              filename: 'shot-1.png',
              width: 800,
              height: 600,
              annotations: [{ id: 'ann-1', kind: 'point', x: 50, y: 60, text: 'old' }],
            },
          ];
          if (sessionFetches > 1) {
            images.push({ id: 'img-2', filename: 'shot-2.png', width: 800, height: 600, annotations: [] });
          }
          return { status: 200, body: { id: 'sess-3', name: 'Capture Session', images } };
        }
        return { status: 200, body: {} };
      });

      h.exports.activeTab = 'annotator';
      await h.exports.loadAnnotatorState('sess-3');
      h.exports.selectAnnotationAndOpenPopover('ann-1');

      const textarea = h.getEl('ann-popover-text');
      textarea.value = 'unsaved typing';
      h.exports.onAnnotationTextInput();

      h.exports.handleAnnotatorSseEvent({
        data: JSON.stringify({
          action: 'image-added',
          sessionId: 'sess-3',
          image: { id: 'img-2', filename: 'shot-2.png' },
        }),
      });
      await flushMicrotasks();

      assert.equal(h.exports.annotatorState.activeImageId, 'img-1');
      assert.equal(textarea.value, 'unsaved typing');
      assert.equal(h.exports.annotatorState.activeSession.images[0].annotations[0].text, 'unsaved typing');
    }

    // 4. Remote annotation-updated when not editing updates cleanly without reloading session
    {
      const baseSession = {
        id: 'sess-4',
        name: 'Remote Session',
        images: [
          {
            id: 'img-1',
            filename: 'shot-1.png',
            width: 800,
            height: 600,
            annotations: [{ id: 'ann-1', kind: 'point', x: 50, y: 60, nx: 0.1, ny: 0.1, text: 'initial' }],
          },
        ],
      };

      const h = createHarness(async (url, opts) => {
        const method = opts.method || 'GET';
        if (method === 'GET' && url === '/api/annotations/sessions') {
          return { status: 200, body: { sessions: [{ id: 'sess-4', name: 'Remote Session', imageCount: 1 }] } };
        }
        if (method === 'GET' && url === '/api/capture/status') {
          return { status: 200, body: { armed: false, config: { hotkey: 'F9', target: 'screen' } } };
        }
        if (method === 'GET' && url === '/api/annotations/sessions/sess-4') {
          return { status: 200, body: structuredClone(baseSession) };
        }
        return { status: 404, body: {} };
      });

      h.exports.activeTab = 'annotator';
      await h.exports.loadAnnotatorState('sess-4');
      h.exports.selectAnnotationAndOpenPopover('ann-1');

      const textarea = h.getEl('ann-popover-text');
      textarea.blur();
      assert.equal(h.doc.activeElement, null);

      const sessionGetsBefore = h.fetchCalls.filter(
        (c) => c.method === 'GET' && c.url.includes('/api/annotations/sessions/sess-4')
      ).length;

      h.exports.handleAnnotatorSseEvent({
        data: JSON.stringify({
          action: 'annotation-updated',
          sessionId: 'sess-4',
          imageId: 'img-1',
          annotation: { id: 'ann-1', kind: 'point', x: 50, y: 60, nx: 0.1, ny: 0.1, text: 'remote edit', updatedAt: 't9' },
        }),
      });
      await flushMicrotasks();

      const sessionGetsAfter = h.fetchCalls.filter(
        (c) => c.method === 'GET' && c.url.includes('/api/annotations/sessions/sess-4')
      ).length;
      assert.equal(sessionGetsAfter, sessionGetsBefore);
      assert.equal(h.exports.annotatorState.activeSession.images[0].annotations[0].text, 'remote edit');
      assert.equal(textarea.value, 'remote edit');
    }
  });

  it('prunes completed annotations, images, and empty sessions via completeAnnotation, completeImage, and pruneByTaskIds', () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'proj-prune-'));
    const store = new AnnotationStorage(projectDir);
    const png = createMinimalPng(640, 480);

    // 1. completeAnnotation: keep image while second annotation remains, then prune image + empty session
    const s1 = store.createSession('Session 1');
    const img1 = store.addImageBuffer(s1.id, png, { filename: 'one.png', mime: 'image/png' });
    const a1 = store.addAnnotation(s1.id, img1.id, { kind: 'point', x: 10, y: 20, text: 'First' });
    const a2 = store.addAnnotation(s1.id, img1.id, { kind: 'point', x: 30, y: 40, text: 'Second' });

    const r1 = store.completeAnnotation(s1.id, img1.id, a1.id);
    assert.equal(r1.removedAnnotations, 1);
    assert.deepEqual(r1.removedImages, []);
    assert.deepEqual(r1.removedSessions, []);
    assert.equal(store.readSession(s1.id).images[0].annotations.length, 1);
    assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s1.id, 'one.png')), true);

    // With pruneEmpty: false, keeps empty image & session
    const sKeep = store.createSession('Keep Empty');
    const imgKeep = store.addImageBuffer(sKeep.id, png, { filename: 'keep.png', mime: 'image/png' });
    const aKeep = store.addAnnotation(sKeep.id, imgKeep.id, { kind: 'point', x: 5, y: 5, text: 'Keep' });
    const rKeep = store.completeAnnotation(sKeep.id, imgKeep.id, aKeep.id, { pruneEmpty: false });
    assert.equal(rKeep.removedAnnotations, 1);
    assert.deepEqual(rKeep.removedImages, []);
    assert.deepEqual(rKeep.removedSessions, []);
    assert.equal(store.readSession(sKeep.id).images.length, 1);

    // Removing last annotation in s1 prunes both one.png and session directory
    const r2 = store.completeAnnotation(s1.id, img1.id, a2.id);
    assert.equal(r2.removedAnnotations, 1);
    assert.deepEqual(r2.removedImages, [img1.id]);
    assert.deepEqual(r2.removedSessions, [s1.id]);
    assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s1.id)), false);

    // 2. completeImage: works by filename and prunes empty session
    const s2 = store.createSession('Session 2');
    const img2 = store.addImageBuffer(s2.id, png, { filename: 'shot.png', mime: 'image/png' });
    store.addAnnotation(s2.id, img2.id, { kind: 'box', x: 1, y: 2, w: 10, h: 10, text: 'Box' });
    const rImg = store.completeImage(s2.id, 'shot.png');
    assert.equal(rImg.removedAnnotations, 1);
    assert.deepEqual(rImg.removedImages, [img2.id]);
    assert.deepEqual(rImg.removedSessions, [s2.id]);
    assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s2.id)), false);

    // 3. pruneByTaskIds: preserves unlinked annotations on shared image, prunes 0-ann image via image.taskId, leaves unrelated empty sessions intact
    const sEmptyUnrelated = store.createSession('Unrelated Empty');
    const s3 = store.createSession('Mixed Session');
    const imgShared = store.addImageBuffer(s3.id, png, { filename: 'shared.png', mime: 'image/png' });
    const annLinked = store.addAnnotation(s3.id, imgShared.id, { kind: 'point', x: 10, y: 10, text: 'Linked' });
    store.updateAnnotation(s3.id, imgShared.id, annLinked.id, { taskId: 't-101' });
    store.addAnnotation(s3.id, imgShared.id, { kind: 'point', x: 20, y: 20, text: 'Unlinked' });
    store.setImageTaskId(s3.id, imgShared.id, 't-101');

    const imgZeroAnn = store.addImageBuffer(s3.id, png, { filename: 'zero.png', mime: 'image/png' });
    store.setImageTaskId(s3.id, imgZeroAnn.id, 't-101');

    const rPrune = store.pruneByTaskIds(['t-101']);
    assert.equal(rPrune.removedAnnotations, 1);
    assert.deepEqual(rPrune.removedImages, [`${s3.id}/${imgZeroAnn.id}`]);
    assert.deepEqual(rPrune.removedSessions, []);
    assert.deepEqual(rPrune.touchedSessions, [s3.id]);

    const s3After = store.readSession(s3.id);
    assert.equal(s3After.images.length, 1);
    assert.equal(s3After.images[0].id, imgShared.id);
    assert.equal(s3After.images[0].taskId, undefined);
    assert.equal(s3After.images[0].annotations.length, 1);
    assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s3.id, 'zero.png')), false);
    assert.ok(store.readSession(sEmptyUnrelated.id), 'Unrelated empty session must stay intact');
  });

  it('auto-prunes linked annotations and annotated-image attachments only when task is archived (not when moved to review) or deleted', async () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'proj-task-prune-'));
    const storage = new BoardStorage(projectDir);
    storage.ensureInitialized();
    const server = await startServer(storage, { port: 0, shouldOpen: false });
    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: projectDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    try {
      const baseUrl = server.url;
      const sRes = await requestJson(`${baseUrl}/api/annotations/sessions`, {
        method: 'POST',
        body: { name: 'Review Gate Session' },
      });
      const sessionId = sRes.data.id;
      const pngB64 = createMinimalPng(500, 400).toString('base64');
      const imgRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images`,
        {
          method: 'POST',
          body: { filename: 'bug.png', content: `data:image/png;base64,${pngB64}` },
        }
      );
      const imgId = imgRes.data.image.id;
      await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(imgId)}/annotations`,
        {
          method: 'POST',
          body: { kind: 'point', x: 100, y: 120, text: 'Misaligned label' },
        }
      );

      const taskRes = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(sessionId)}/create-task`,
        {
          method: 'POST',
          body: { imageId: imgId },
        }
      );
      assert.equal(taskRes.status, 201);
      const taskId = taskRes.data.task.id;
      assert.equal(taskRes.data.session.images[0].taskId, taskId);

      const pngAtt = taskRes.data.task.attachments.find((a) => a.name === 'bug.png');
      const jsonAtt = taskRes.data.task.attachments.find((a) => a.name === 'annotations.json');
      assert.ok(pngAtt);
      assert.ok(jsonAtt);
      assert.equal(fs.existsSync(path.join(projectDir, pngAtt.path)), true);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', sessionId, 'bug.png')), true);

      // Mark task needsReview=true; agent `cork done --by agent` moves to review and must NOT prune yet
      storage.updateTask(taskId, { needsReview: true, stage: 'ready' });
      const reviewRun = spawnSync(process.execPath, [cliPath, 'done', taskId, '--by', 'agent', '--notes', 'Fixed'], {
        cwd: projectDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });
      assert.equal(reviewRun.status, 0);
      assert.equal(storage.readBoard().tasks.find((t) => t.id === taskId).stage, 'review');
      assert.equal(fs.existsSync(path.join(projectDir, pngAtt.path)), true);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', sessionId, 'bug.png')), true);

      // Human sign-off & archive via HTTP API prunes session dir & annotated image attachment, keeps annotations.json
      const archRes = await requestJson(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}/archive`, {
        method: 'POST',
      });
      assert.equal(archRes.status, 200);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', sessionId)), false);
      assert.equal(fs.existsSync(path.join(projectDir, pngAtt.path)), false);
      assert.equal(fs.existsSync(path.join(projectDir, jsonAtt.path)), true);
      const archivedTask = storage.readArchive().archived.find((t) => t.id === taskId);
      assert.ok(archivedTask);
      assert.ok(archivedTask.attachments.some((a) => a.name === 'annotations.json'));
      assert.equal(archivedTask.attachments.some((a) => a.name === 'bug.png'), false);

      // Second task: deleting an active task also prunes its linked annotation session
      const s2Res = await requestJson(`${baseUrl}/api/annotations/sessions`, {
        method: 'POST',
        body: { name: 'Delete Test' },
      });
      const s2Id = s2Res.data.id;
      const img2Res = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(s2Id)}/images`,
        {
          method: 'POST',
          body: { filename: 'del.png', content: `data:image/png;base64,${pngB64}` },
        }
      );
      const t2Res = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(s2Id)}/create-task`,
        {
          method: 'POST',
          body: { imageId: img2Res.data.image.id },
        }
      );
      const t2Id = t2Res.data.task.id;
      const delPngAtt = t2Res.data.task.attachments.find((a) => a.name === 'del.png');
      assert.equal(fs.existsSync(path.join(projectDir, delPngAtt.path)), true);

      const delTaskRes = await requestJson(`${baseUrl}/api/tasks/${encodeURIComponent(t2Id)}`, {
        method: 'DELETE',
      });
      assert.equal(delTaskRes.status, 200);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s2Id)), false);
      assert.equal(fs.existsSync(path.join(projectDir, delPngAtt.path)), false);

      // Third task: CLI `cork done <taskId> --by agent` directly archives and prunes
      const s3Res = await requestJson(`${baseUrl}/api/annotations/sessions`, {
        method: 'POST',
        body: { name: 'CLI Done Test' },
      });
      const s3Id = s3Res.data.id;
      const img3Res = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(s3Id)}/images`,
        {
          method: 'POST',
          body: { filename: 'cli.png', content: `data:image/png;base64,${pngB64}` },
        }
      );
      const t3Res = await requestJson(
        `${baseUrl}/api/annotations/sessions/${encodeURIComponent(s3Id)}/create-task`,
        {
          method: 'POST',
          body: { imageId: img3Res.data.image.id },
        }
      );
      runCli(['done', t3Res.data.task.id, '--by', 'agent']);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', s3Id)), false);
    } finally {
      await server.close();
    }
  });

  it('supports cork annotations list and done CLI commands and broadcasts fs-changed SSE events', async () => {
    const projectDir = fs.mkdtempSync(path.join(tempRoot, 'proj-cli-sse-'));
    const storage = new BoardStorage(projectDir);
    storage.ensureInitialized();
    const annStore = new AnnotationStorage(projectDir);
    const png = createMinimalPng(320, 240);

    const session = annStore.createSession('CLI Watch');
    const img = annStore.addImageBuffer(session.id, png, { filename: 'ui.png', mime: 'image/png' });
    const a1 = annStore.addAnnotation(session.id, img.id, { kind: 'point', x: 10, y: 15, text: 'First fix' });
    const a2 = annStore.addAnnotation(session.id, img.id, { kind: 'box', x: 20, y: 25, w: 40, h: 30, text: 'Second fix' });

    const cliPath = path.join(repoRoot, 'dist', 'cli.js');
    const runCli = (args) =>
      execFileSync(process.execPath, [cliPath, ...args], {
        cwd: projectDir,
        env: { ...process.env, CORK_HOME: tempCorkHome },
        encoding: 'utf-8',
      });

    const listJson = JSON.parse(runCli(['annotations', 'list', '--json']));
    assert.equal(listJson.sessions.length, 1);
    assert.equal(listJson.sessions[0].images[0].annotations.length, 2);

    const server = await startServer(storage, { port: 0, shouldOpen: false });
    const ac = new AbortController();
    try {
      const sseRes = await fetch(`${server.url}/api/events`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const waitForAnnotationsFsChanged = async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const readPromise = reader.read();
          const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('SSE timeout waiting for annotations fs-changed')), 2500)
          );
          const { value, done } = await Promise.race([readPromise, timeoutPromise]);
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.includes('event: annotations') && buffer.includes('"fs-changed"')) {
            return true;
          }
        }
        return false;
      };

      // Prune first annotation via CLI (while SSE is listening)
      const done1 = JSON.parse(runCli(['annotations', 'done', session.id, img.id, a1.id]));
      assert.equal(done1.ok, true);
      assert.equal(done1.removedAnnotations, 1);
      assert.deepEqual(done1.removedImages, []);

      const gotEvent = await waitForAnnotationsFsChanged();
      assert.equal(gotEvent, true);

      // Prune second annotation via CLI -> removes image and session directory
      const done2 = JSON.parse(runCli(['annotations', 'done', session.id, img.id, a2.id]));
      assert.equal(done2.ok, true);
      assert.deepEqual(done2.removedImages, [img.id]);
      assert.deepEqual(done2.removedSessions, [session.id]);
      assert.equal(fs.existsSync(path.join(projectDir, '.cork', 'annotations', session.id)), false);
    } finally {
      ac.abort();
      await server.close();
    }
  });
});
