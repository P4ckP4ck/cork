import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const binaryArg = process.argv[2];
if (!binaryArg) {
  console.error('Usage: node scripts/smoke-binary.mjs <binaryPath>');
  process.exit(1);
}

const binaryPath = path.resolve(binaryArg);
if (!fs.existsSync(binaryPath)) {
  console.error(`Error: Standalone binary not found: ${binaryPath}`);
  process.exit(1);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-smoke-'));
const corkHome = path.join(tmpRoot, 'cork-home');
const projectDir = path.join(tmpRoot, 'project');
fs.mkdirSync(corkHome, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });

const env = {
  ...process.env,
  CORK_HOME: corkHome,
  CORK_OFFLINE_DETECT: '1',
};

function runBinary(args) {
  return execFileSync(binaryPath, args, {
    cwd: projectDir,
    env,
    encoding: 'utf-8',
    timeout: 15_000,
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      resolve();
    };

    child.once('exit', finish);
    child.once('close', finish);

    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }

    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 2000);

    const giveUpTimer = setTimeout(finish, 5000);
  });
}

async function startAndWaitForUrl() {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, ['serve', '--port', '0', '--no-open', '--standalone'], {
      cwd: projectDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanupFailure = async (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      await stopChild(child);
      reject(err);
    };

    const timeout = setTimeout(() => {
      void cleanupFailure(
        new Error(
          `Timed out waiting for cork server URL.\nstdout:\n${stdout}\nstderr:\n${stderr}`
        )
      );
    }, 15_000);

    const checkOutput = () => {
      const match = stdout.match(/UI:\s+(http:\/\/127\.0\.0\.1:\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolve({ child, url: match[1] });
      }
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf-8');
      checkOutput();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      void cleanupFailure(err);
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        void cleanupFailure(
          new Error(
            `cork serve exited prematurely (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`
          )
        );
      }
    });
  });
}

let serverChild = null;
try {
  // 1. --help check
  const helpOut = runBinary(['--help']);
  assert.ok(helpOut.includes('Usage:'), 'Expected --help output to contain "Usage:"');
  assert.ok(helpOut.includes('cork [serve]'), 'Expected --help output to contain "cork [serve]"');

  // 2. add task check
  const addOut = runBinary(['add', 'Standalone smoke task', '-c', 'Backlog', '-p', 'high']);
  const addedTask = JSON.parse(addOut.trim());
  assert.equal(addedTask.title, 'Standalone smoke task');

  // 3. list --json check
  const listOut = runBinary(['list', '--json']);
  const listData = JSON.parse(listOut.trim());
  assert.ok(Array.isArray(listData.tasks), 'Expected list --json to return tasks array');
  assert.ok(
    listData.tasks.some((t) => t.title === 'Standalone smoke task'),
    'Expected added task to appear in list --json'
  );

  // 4. serve + HTTP asset checks
  const started = await startAndWaitForUrl();
  serverChild = started.child;
  const baseUrl = started.url;

  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200, 'Expected GET /api/health to return 200');
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'cork');

  const uiRes = await fetch(`${baseUrl}/`);
  assert.equal(uiRes.status, 200, 'Expected GET / to return 200');
  const uiHtml = await uiRes.text();
  assert.ok(uiHtml.includes('<title>'), 'Expected GET / HTML to contain <title>');
  assert.ok(uiHtml.toLowerCase().includes('cork'), 'Expected GET / HTML to contain cork');

  const mobileRes = await fetch(`${baseUrl}/mobile/`);
  assert.equal(mobileRes.status, 200, 'Expected GET /mobile/ to return 200');
  const mobileHtml = await mobileRes.text();
  assert.ok(
    mobileHtml.toLowerCase().includes('<!doctype html>'),
    'Expected GET /mobile/ HTML to contain <!doctype html>'
  );

  const swRes = await fetch(`${baseUrl}/mobile/sw.js`);
  assert.equal(swRes.status, 200, 'Expected GET /mobile/sw.js to return 200');
  const swText = await swRes.text();
  assert.ok(swText.trim().length > 0, 'Expected GET /mobile/sw.js to be non-empty');

  const iconRes = await fetch(`${baseUrl}/mobile/icon-192.png`);
  assert.equal(iconRes.status, 200, 'Expected GET /mobile/icon-192.png to return 200');
  const iconBytes = new Uint8Array(await iconRes.arrayBuffer());
  assert.ok(iconBytes.length >= 4, 'Expected PNG icon to be at least 4 bytes');
  assert.deepEqual(
    Array.from(iconBytes.slice(0, 4)),
    [0x89, 0x50, 0x4e, 0x47],
    'Expected /mobile/icon-192.png to start with PNG magic bytes'
  );

  console.log(`Smoke test passed for ${binaryPath} (${baseUrl})`);
} finally {
  await stopChild(serverChild);
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    // Ignore transient cleanup locks on Windows
  }
}
