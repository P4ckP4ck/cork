import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
});
