import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCorkHomeDir } from './registry.js';
import { renderQrTerminal } from './qr.js';
import { writeJsonAtomic } from './storage.js';
import { buildPairingUrl, normalizeRelayUrl } from './sync.js';
import { RelayProjectSnapshot, SyncOperation, SyncOpType } from './types.js';

declare const __CORK_MOBILE_HTML__: string | undefined;
declare const __CORK_MOBILE_SW__: string | undefined;
declare const __CORK_MOBILE_ICON_192__: string | undefined;
declare const __CORK_MOBILE_ICON_512__: string | undefined;

const __dirname = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PROJECT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VALID_OP_TYPES = new Set<SyncOpType>([
  'ADD_TASK',
  'UPDATE_TASK',
  'COMPLETE_TASK',
  'DELETE_TASK',
  'ADD_CATEGORY',
]);

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#5e6ad2"/>
  <rect x="6" y="7" width="5.5" height="18" rx="1.8" fill="#fff"/>
  <rect x="13.25" y="7" width="5.5" height="12.5" rx="1.8" fill="#fff" opacity="0.88"/>
  <rect x="20.5" y="7" width="5.5" height="15.5" rx="1.8" fill="#fff" opacity="0.76"/>
</svg>
`;

export const MANIFEST_JSON = JSON.stringify(
  {
    name: 'cork',
    short_name: 'cork',
    description: 'Local-first Kanban board & agent backlog mobile companion',
    start_url: './',
    scope: './',
    display: 'standalone',
    background_color: '#f6f7f9',
    theme_color: '#5e6ad2',
    icons: [
      { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      { src: './icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ],
  },
  null,
  2
);

interface RelayStateFile {
  version: 1;
  projects: Record<string, RelayProjectSnapshot>;
  pendingOps: SyncOperation[];
}

interface RelayConfigFile {
  version: 1;
  token: string;
}

export interface RelayServerOptions {
  port?: number;
  host?: string;
  dataDir?: string;
  token?: string;
  publicUrl?: string;
  quiet?: boolean;
}

export interface RunningRelayHandle {
  port: number;
  host: string;
  url: string;
  publicUrl: string;
  token: string;
  dataDir: string;
  close: () => Promise<void>;
}

class RelayHttpError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function loadTextAsset(filename: string, embedded: string | undefined): string {
  if (typeof embedded === 'string' && embedded.length > 0) {
    return embedded;
  }
  const sameDirPath = path.join(__dirname, filename);
  if (fs.existsSync(sameDirPath)) {
    return fs.readFileSync(sameDirPath, 'utf-8');
  }
  const distFallback = path.resolve(__dirname, '../dist', filename);
  if (fs.existsSync(distFallback)) {
    return fs.readFileSync(distFallback, 'utf-8');
  }
  return '';
}

function loadBinaryAsset(filename: string, embeddedBase64: string | undefined): Buffer | null {
  if (typeof embeddedBase64 === 'string' && embeddedBase64.length > 0) {
    return Buffer.from(embeddedBase64, 'base64');
  }
  const sameDirPath = path.join(__dirname, filename);
  if (fs.existsSync(sameDirPath)) {
    return fs.readFileSync(sameDirPath);
  }
  const distFallback = path.resolve(__dirname, '../dist', filename);
  if (fs.existsSync(distFallback)) {
    return fs.readFileSync(distFallback);
  }
  return null;
}

/**
 * Serve static Mobile PWA assets for a normalized sub-path ('/', '/manifest.json', etc.).
 * Returns true if the request was handled.
 */
export function serveMobilePwaAsset(assetPath: string, res: http.ServerResponse): boolean {
  if (assetPath === '/' || assetPath === '/index.html') {
    const html = loadTextAsset(
      'mobile.html',
      typeof __CORK_MOBILE_HTML__ !== 'undefined' ? __CORK_MOBILE_HTML__ : undefined
    );
    if (!html) {
      sendJson(res, 500, { error: 'Mobile PWA bundle is unavailable' }, false);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(html);
    return true;
  }

  if (assetPath === '/manifest.json') {
    res.writeHead(200, {
      'Content-Type': 'application/manifest+json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(MANIFEST_JSON);
    return true;
  }

  if (assetPath === '/sw.js') {
    const sw = loadTextAsset(
      'mobile-sw.js',
      typeof __CORK_MOBILE_SW__ !== 'undefined' ? __CORK_MOBILE_SW__ : undefined
    );
    if (!sw) {
      sendJson(res, 500, { error: 'Service worker bundle is unavailable' }, false);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    res.end(sw);
    return true;
  }

  if (assetPath === '/icon.svg') {
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(ICON_SVG);
    return true;
  }

  if (assetPath === '/icon-192.png') {
    const png = loadBinaryAsset(
      'icon-192.png',
      typeof __CORK_MOBILE_ICON_192__ !== 'undefined' ? __CORK_MOBILE_ICON_192__ : undefined
    );
    if (!png) {
      sendJson(res, 404, { error: 'Icon unavailable' }, false);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(png);
    return true;
  }

  if (assetPath === '/icon-512.png') {
    const png = loadBinaryAsset(
      'icon-512.png',
      typeof __CORK_MOBILE_ICON_512__ !== 'undefined' ? __CORK_MOBILE_ICON_512__ : undefined
    );
    if (!png) {
      sendJson(res, 404, { error: 'Icon unavailable' }, false);
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(png);
    return true;
  }

  return false;
}

export class RelayStorage {
  public readonly dataDir: string;
  private readonly statePath: string;
  private readonly configPath: string;

  constructor(dataDir: string = path.join(getCorkHomeDir(), 'relay')) {
    this.dataDir = path.resolve(dataDir);
    this.statePath = path.join(this.dataDir, 'relay-state.json');
    this.configPath = path.join(this.dataDir, 'relay-config.json');
  }

  public ensureToken(explicitToken?: string): string {
    if (typeof explicitToken === 'string' && explicitToken.trim()) {
      return explicitToken.trim();
    }
    if (fs.existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<RelayConfigFile>;
        if (typeof parsed.token === 'string' && parsed.token.trim()) {
          return parsed.token.trim();
        }
      } catch {
        // regenerate if corrupted
      }
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const cfg: RelayConfigFile = { version: 1, token };
    writeJsonAtomic(this.configPath, cfg);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(this.configPath, 0o600);
      } catch {
        // ignore chmod errors
      }
    }
    return token;
  }

  public readState(): RelayStateFile {
    if (!fs.existsSync(this.statePath)) {
      return { version: 1, projects: {}, pendingOps: [] };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf-8')) as Partial<RelayStateFile>;
      const projects: Record<string, RelayProjectSnapshot> = {};
      if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
        for (const [id, snap] of Object.entries(raw.projects)) {
          if (snap && typeof snap === 'object' && snap.board) {
            projects[id] = snap;
          }
        }
      }
      const pendingOps = Array.isArray(raw.pendingOps)
        ? raw.pendingOps.filter((op) => Boolean(op && typeof op.opId === 'string'))
        : [];
      return { version: 1, projects, pendingOps };
    } catch {
      return { version: 1, projects: {}, pendingOps: [] };
    }
  }

  private saveState(state: RelayStateFile): void {
    writeJsonAtomic(this.statePath, state);
  }

  public getPublicState() {
    const state = this.readState();
    return {
      projects: Object.values(state.projects),
      pendingOps: state.pendingOps,
      serverTime: new Date().toISOString(),
    };
  }

  public upsertSnapshot(snapshot: RelayProjectSnapshot): void {
    const state = this.readState();
    state.projects[snapshot.projectId] = snapshot;
    this.saveState(state);
  }

  public deleteSnapshot(projectId: string): boolean {
    const state = this.readState();
    const existed = Boolean(state.projects[projectId]);
    delete state.projects[projectId];
    const beforeOps = state.pendingOps.length;
    state.pendingOps = state.pendingOps.filter((op) => op.projectId !== projectId);
    if (existed || state.pendingOps.length !== beforeOps) {
      this.saveState(state);
    }
    return existed;
  }

  public appendOps(ops: SyncOperation[]): { accepted: number; totalPending: number } {
    const state = this.readState();
    const seen = new Set(state.pendingOps.map((o) => o.opId));
    let accepted = 0;
    for (const op of ops) {
      if (seen.has(op.opId)) continue;
      seen.add(op.opId);
      state.pendingOps.push(op);
      accepted++;
    }
    if (accepted > 0) {
      this.saveState(state);
    }
    return { accepted, totalPending: state.pendingOps.length };
  }

  public retractOp(opId: string): boolean {
    const state = this.readState();
    const before = state.pendingOps.length;
    state.pendingOps = state.pendingOps.filter((o) => o.opId !== opId);
    if (state.pendingOps.length === before) {
      return false;
    }
    this.saveState(state);
    return true;
  }

  public ackOps(opIds: string[]): number {
    if (opIds.length === 0) return 0;
    const ackSet = new Set(opIds);
    const state = this.readState();
    const before = state.pendingOps.length;
    state.pendingOps = state.pendingOps.filter((o) => !ackSet.has(o.opId));
    const ackedCount = before - state.pendingOps.length;
    if (ackedCount > 0) {
      this.saveState(state);
    }
    return ackedCount;
  }
}

function isAuthorizedRequest(req: http.IncomingMessage, expectedToken: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return false;
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) return false;
  const provided = match[1].trim();
  if (!provided) return false;

  const expectedDigest = crypto.createHash('sha256').update(expectedToken).digest();
  const providedDigest = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        fail(new RelayHttpError(413, 'Request payload exceeds 2 MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        settled = true;
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail(new RelayHttpError(400, 'Request body must be a JSON object'));
        }
        settled = true;
        resolve(parsed as Record<string, unknown>);
      } catch {
        fail(new RelayHttpError(400, 'Invalid JSON request body'));
      }
    });

    req.on('error', (err) => fail(err));
  });
}

function setCorsHeaders(res: http.ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res: http.ServerResponse, status: number, data: unknown, withCors = true): void {
  if (withCors) setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function validateOperation(raw: unknown): SyncOperation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RelayHttpError(400, 'Operation must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const opId = typeof obj.opId === 'string' ? obj.opId.trim() : '';
  if (!opId || opId.length > 128) {
    throw new RelayHttpError(400, 'Valid opId is required');
  }
  const projectId = typeof obj.projectId === 'string' ? obj.projectId.trim() : '';
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new RelayHttpError(400, 'Valid projectId is required');
  }
  const type = obj.type as SyncOpType;
  if (!VALID_OP_TYPES.has(type)) {
    throw new RelayHttpError(400, `Invalid operation type: ${String(obj.type)}`);
  }
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt.trim()
      ? obj.createdAt.trim()
      : new Date().toISOString();
  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    throw new RelayHttpError(400, 'Operation payload must be an object');
  }
  return {
    opId,
    projectId,
    type,
    createdAt,
    payload: obj.payload as SyncOperation['payload'],
  };
}

export async function startRelayServer(
  options: RelayServerOptions = {}
): Promise<RunningRelayHandle> {
  const host = options.host || '127.0.0.1';
  const preferredPort = options.port ?? 4180;
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : path.join(getCorkHomeDir(), 'relay');

  const storage = new RelayStorage(dataDir);
  const token = storage.ensureToken(options.token);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    try {
      if (pathname.startsWith('/api/')) {
        setCorsHeaders(res);
        if (method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        if (method === 'GET' && pathname === '/api/health') {
          return sendJson(res, 200, {
            ok: true,
            service: 'cork-relay',
            version: 1,
          });
        }

        if (!isAuthorizedRequest(req, token)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }

        if (method === 'GET' && pathname === '/api/state') {
          return sendJson(res, 200, storage.getPublicState());
        }

        if (pathname.startsWith('/api/snapshots/')) {
          const projectId = decodeURIComponent(pathname.slice('/api/snapshots/'.length));
          if (!PROJECT_ID_RE.test(projectId) || projectId.includes('/')) {
            return sendJson(res, 400, { error: 'Invalid projectId' });
          }

          if (method === 'PUT') {
            const body = await readJsonBody(req);
            const board = body.board as Record<string, unknown> | undefined;
            if (
              !board ||
              typeof board !== 'object' ||
              Array.isArray(board) ||
              !Array.isArray(board.categories) ||
              !Array.isArray(board.tasks)
            ) {
              return sendJson(res, 400, {
                error: 'Snapshot must include board with categories and tasks arrays',
              });
            }
            const snapshot: RelayProjectSnapshot = {
              projectId,
              projectName:
                typeof body.projectName === 'string' && body.projectName.trim()
                  ? body.projectName.trim()
                  : projectId,
              syncedAt:
                typeof body.syncedAt === 'string' && body.syncedAt.trim()
                  ? body.syncedAt.trim()
                  : new Date().toISOString(),
              board: body.board as RelayProjectSnapshot['board'],
            };
            storage.upsertSnapshot(snapshot);
            return sendJson(res, 200, { ok: true, projectId });
          }

          if (method === 'DELETE') {
            storage.deleteSnapshot(projectId);
            return sendJson(res, 200, { ok: true, projectId });
          }
        }

        if (method === 'POST' && pathname === '/api/ops') {
          const body = await readJsonBody(req);
          const rawList = Array.isArray(body.ops) ? body.ops : [body];
          const validated = rawList.map(validateOperation);
          const result = storage.appendOps(validated);
          return sendJson(res, 201, {
            ok: true,
            accepted: result.accepted,
            totalPending: result.totalPending,
          });
        }

        if (method === 'POST' && pathname === '/api/ops/ack') {
          const body = await readJsonBody(req);
          if (!Array.isArray(body.opIds) || !body.opIds.every((id) => typeof id === 'string')) {
            return sendJson(res, 400, { error: 'opIds must be an array of strings' });
          }
          const ackedCount = storage.ackOps(body.opIds);
          return sendJson(res, 200, { ok: true, ackedCount });
        }

        if (method === 'DELETE' && pathname.startsWith('/api/ops/')) {
          const opId = decodeURIComponent(pathname.slice('/api/ops/'.length));
          if (!opId || opId.includes('/')) {
            return sendJson(res, 400, { error: 'Invalid opId' });
          }
          const removed = storage.retractOp(opId);
          return removed
            ? sendJson(res, 200, { ok: true, opId })
            : sendJson(res, 404, { error: 'Operation not found' });
        }

        return sendJson(res, 404, { error: 'API route not found' });
      }

      // Static PWA assets (public, zero user data)
      if (method === 'GET' && serveMobilePwaAsset(pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: 'Not found' }, false);
    } catch (err) {
      if (err instanceof RelayHttpError) {
        return sendJson(res, err.status, { error: err.message });
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const activePort = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : preferredPort);
    };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(preferredPort, host);
  });

  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const localUrl = `http://${displayHost}:${activePort}`;
  const publicUrl = options.publicUrl ? normalizeRelayUrl(options.publicUrl) : localUrl;

  let closingPromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeAllConnections?.();
      server.close((err) => {
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    return closingPromise;
  };

  if (!options.quiet) {
    const pairingUrl = buildPairingUrl(publicUrl, token);
    console.log(`\n  cork relay listening on ${host}:${activePort}`);
    console.log(`  Public URL:  ${publicUrl}`);
    console.log(`  Data dir:    ${dataDir}`);
    console.log(`  Token:       ${token}`);
    console.log(`\n  Connect your computer:`);
    console.log(`    cork sync setup --url ${publicUrl} --token ${token}`);
    console.log(`\n  Open on your phone (1-tap pairing):`);
    console.log(`    ${pairingUrl}`);
    console.log('');
    console.log(renderQrTerminal(pairingUrl));
    if (host === '127.0.0.1' && !options.publicUrl) {
      console.log(`\n  Tailscale HTTPS tip:`);
      console.log(`    tailscale serve --bg ${activePort}`);
    }
    console.log('');
  }

  return {
    port: activePort,
    host,
    url: localUrl,
    publicUrl,
    token,
    dataDir,
    close,
  };
}
