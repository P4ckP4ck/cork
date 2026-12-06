import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getAgentInstructionStatus,
  injectAgentInstructions,
} from './agent-instructions.js';
import {
  AnnotationStorage,
  MAX_ANNOTATION_IMAGE_BYTES,
  validateSessionId,
} from './annotations.js';
import { CORK_BUILD_ID, CORK_VERSION } from './build-info.js';
import {
  GlobalCaptureManager,
  captureNativeScreenshot,
  normalizeCaptureTarget,
  readCaptureConfig,
  writeCaptureConfig,
} from './capture.js';
import { renderQrSvg } from './qr.js';
import {
  clearServerInfo,
  isSameProjectPath,
  listProjectsWithStats,
  normalizeProjectPath,
  readRegistry,
  registerProject,
  unregisterProject,
  writeServerInfo,
} from './registry.js';
import { RunningRelayHandle, serveMobilePwaAsset, startRelayServer } from './relay.js';
import { BoardStorage, MAX_ATTACHMENT_BYTES, QUESTIONS_CATEGORY_ID, normalizeBlastRadius, normalizeOptionalText, normalizePriority, normalizeStage, normalizeStringList, TASK_STAGES, validateAttachmentName } from './storage.js';
import {
  DEFAULT_GITHUB_PWA_URL,
  RelayRequestError,
  buildConfigPairingUrl,
  buildPairingUrl,
  clearSyncConfig,
  detectSyncEnvironment,
  enableGitHubEncryption,
  getSyncStatus,
  normalizeRelayUrl,
  parseSyncSetupInput,
  readSyncConfig,
  setupGitHubSync,
  setupSync,
  syncAllProjects,
  syncProject,
  writeSyncConfig,
} from './sync.js';
import { AnnotationKind, CardType, CaptureTargetMode, SyncConfig, TaskStage } from './types.js';

declare const __CORK_UI_HTML__: string | undefined;

const __dirname = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));

export interface StartServerOptions {
  port?: number;
  shouldOpen?: boolean;
  registerAsSharedServer?: boolean;
  defaultProject?: string;
}

export interface RunningServerHandle {
  port: number;
  url: string;
  close: () => Promise<void>;
}

interface ProjectContext {
  projectPath: string;
  storage: BoardStorage;
  annotations: AnnotationStorage;
  sseClients: Set<http.ServerResponse>;
  watcher: fs.FSWatcher | null;
  watchTimer: NodeJS.Timeout | null;
  annotationsWatcher: fs.FSWatcher | null;
  annotationsWatchTimer: NodeJS.Timeout | null;
  suppressAnnotationsWatchUntil: number;
  syncTimer: NodeJS.Timeout | null;
  syncInFlight: boolean;
  suppressSyncUntil: number;
}

class BadRequestError extends Error {}
class PayloadTooLargeError extends Error {}

const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = MAX_ATTACHMENT_BYTES + 512 * 1024;
const MAX_ANNOTATION_UPLOAD_BYTES = MAX_ANNOTATION_IMAGE_BYTES + 512 * 1024;

function readRawBody(req: http.IncomingMessage, maxBytes = MAX_UPLOAD_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new PayloadTooLargeError(`Request body exceeds ${maxBytes} bytes limit`));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readBody(
  req: http.IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES
): Promise<Record<string, unknown>> {
  const buf = await readRawBody(req, maxBytes);
  const raw = buf.toString('utf-8');
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError('Invalid JSON request body');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseMultipartFormData(
  buf: Buffer,
  contentType: string
): {
  fields: Record<string, string>;
  file?: { filename: string; contentType?: string; data: Buffer };
} {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new BadRequestError('Missing multipart boundary');
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1');
  const fields: Record<string, string> = {};
  let file: { filename: string; contentType?: string; data: Buffer } | undefined;

  let pos = buf.indexOf(boundaryBuf);
  if (pos === -1) {
    throw new BadRequestError('Invalid multipart payload');
  }

  while (pos !== -1) {
    pos += boundaryBuf.length;
    if (buf[pos] === 0x2d && buf[pos + 1] === 0x2d) break; // -- closing boundary
    if (buf[pos] === 0x0d && buf[pos + 1] === 0x0a) pos += 2;
    else if (buf[pos] === 0x0a) pos += 1;

    const nextBoundary = buf.indexOf(boundaryBuf, pos);
    if (nextBoundary === -1) break;

    let partEnd = nextBoundary;
    if (buf[partEnd - 2] === 0x0d && buf[partEnd - 1] === 0x0a) partEnd -= 2;
    else if (buf[partEnd - 1] === 0x0a) partEnd -= 1;

    let headerEnd = buf.indexOf(Buffer.from('\r\n\r\n'), pos);
    let sepLen = 4;
    if (headerEnd === -1 || headerEnd >= partEnd) {
      headerEnd = buf.indexOf(Buffer.from('\n\n'), pos);
      sepLen = 2;
    }
    if (headerEnd === -1 || headerEnd >= partEnd) {
      pos = nextBoundary;
      continue;
    }

    const headerText = buf.slice(pos, headerEnd).toString('utf-8');
    const bodyBuf = buf.slice(headerEnd + sepLen, partEnd);
    const dispMatch = headerText.match(/content-disposition:\s*[^\r\n]*\bname="([^"]+)"/i);
    const fieldName = dispMatch?.[1];
    const filenameMatch = headerText.match(/content-disposition:\s*[^\r\n]*\bfilename="([^"]*)"/i);
    const partTypeMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);

    if (filenameMatch) {
      file = {
        filename: filenameMatch[1],
        contentType: partTypeMatch?.[1]?.trim(),
        data: bodyBuf,
      };
    } else if (fieldName) {
      fields[fieldName] = bodyBuf.toString('utf-8');
    }

    pos = nextBoundary;
  }

  return { fields, file };
}

interface ParsedAttachmentInput {
  kind: 'snapshot' | 'buffer';
  name: string;
  data: unknown;
  mime?: string;
  summary?: string;
}

function parseAttachmentInputsFromBody(body: Record<string, unknown>): ParsedAttachmentInput[] {
  const inputs: ParsedAttachmentInput[] = [];
  if (body.snapshot !== undefined) {
    const rawName = typeof body.snapshotName === 'string' && body.snapshotName.trim()
      ? body.snapshotName.trim()
      : 'context.json';
    const name = validateAttachmentName(rawName);
    const jsonSize = Buffer.byteLength(JSON.stringify(body.snapshot, null, 2) + '\n', 'utf-8');
    if (jsonSize > MAX_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeError(`Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    inputs.push({
      kind: 'snapshot',
      name,
      data: body.snapshot,
      summary: typeof body.snapshotSummary === 'string' ? body.snapshotSummary : undefined,
    });
  }

  const rawList: unknown[] = [];
  if (body.attachment && typeof body.attachment === 'object') rawList.push(body.attachment);
  if (Array.isArray(body.attachments)) rawList.push(...body.attachments);

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestError('Invalid attachment entry');
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== 'string' || !obj.name.trim()) {
      throw new BadRequestError('Attachment name is required');
    }
    const name = validateAttachmentName(obj.name);
    if (typeof obj.content !== 'string') {
      throw new BadRequestError('Attachment content must be a string');
    }
    const encoding = obj.encoding === 'base64' ? 'base64' : 'utf8';
    const dataBuf = Buffer.from(obj.content, encoding);
    if (dataBuf.length > MAX_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeError(`Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`);
    }
    inputs.push({
      kind: 'buffer',
      name,
      data: dataBuf,
      mime: typeof obj.mime === 'string' ? obj.mime : undefined,
      summary: typeof obj.summary === 'string' ? obj.summary : undefined,
    });
  }

  return inputs;
}

function parseStageField(raw: unknown): TaskStage | undefined {
  if (raw === undefined) return undefined;
  const stage = normalizeStage(raw);
  if (!stage) {
    throw new BadRequestError(`Invalid stage "${String(raw)}". Valid stages: ${TASK_STAGES.join(', ')}`);
  }
  return stage;
}

function isUnsafeAttachmentSegment(rawSegment: string): boolean {
  if (!rawSegment) return true;
  if (
    rawSegment.includes('..') ||
    rawSegment.includes('/') ||
    rawSegment.includes('\\') ||
    /%2f|%5c|%2e/i.test(rawSegment)
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(rawSegment);
    return (
      !decoded ||
      decoded.includes('\0') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('..') ||
      decoded.startsWith('.') ||
      /^[a-zA-Z]:/.test(decoded)
    );
  } catch {
    return true;
  }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

export function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function projectKey(dirPath: string): string {
  const norm = normalizeProjectPath(dirPath);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function parseSubmittedProjectPath(raw: string): string {
  const trimmed = raw.trim();
  const direct = normalizeProjectPath(trimmed);
  if (isExistingDirectory(direct)) {
    return direct;
  }
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const unquoted = trimmed.slice(1, -1).trim();
    if (unquoted) {
      return normalizeProjectPath(unquoted);
    }
  }
  return direct;
}

function isBoardStorage(value: unknown): value is BoardStorage {
  return (
    value instanceof BoardStorage ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as BoardStorage).dirPath === 'string' &&
      typeof (value as BoardStorage).readBoard === 'function' &&
      typeof (value as BoardStorage).ensureInitialized === 'function')
  );
}

function resolveStartParams(
  storageOrOptions?: BoardStorage | StartServerOptions,
  portOrOptions: number | StartServerOptions = 4173,
  shouldOpen = true
): {
  defaultProjectPath: string;
  initialStorage: BoardStorage;
  preferredPort: number;
  openOnStart: boolean;
  registerAsSharedServer: boolean;
} {
  let providedStorage: BoardStorage | undefined;
  let opts: StartServerOptions = {};

  if (isBoardStorage(storageOrOptions)) {
    providedStorage = storageOrOptions;
    if (typeof portOrOptions === 'object' && portOrOptions !== null) {
      opts = portOrOptions;
    } else {
      opts = { port: portOrOptions, shouldOpen };
    }
  } else if (storageOrOptions && typeof storageOrOptions === 'object') {
    opts = storageOrOptions;
  } else if (typeof portOrOptions === 'object' && portOrOptions !== null) {
    opts = portOrOptions;
  }

  const defaultProjectPath = opts.defaultProject
    ? normalizeProjectPath(opts.defaultProject)
    : providedStorage
      ? normalizeProjectPath(path.dirname(providedStorage.dirPath))
      : normalizeProjectPath(process.cwd());

  const initialStorage =
    providedStorage &&
    isSameProjectPath(path.dirname(providedStorage.dirPath), defaultProjectPath)
      ? providedStorage
      : new BoardStorage(defaultProjectPath);

  return {
    defaultProjectPath,
    initialStorage,
    preferredPort: opts.port ?? 4173,
    openOnStart: opts.shouldOpen ?? true,
    registerAsSharedServer: Boolean(opts.registerAsSharedServer),
  };
}

export async function startServer(
  options?: StartServerOptions
): Promise<RunningServerHandle>;
export async function startServer(
  storage: BoardStorage,
  options?: StartServerOptions
): Promise<RunningServerHandle>;
export async function startServer(
  storage: BoardStorage,
  preferredPort?: number,
  shouldOpen?: boolean
): Promise<RunningServerHandle>;
export async function startServer(
  storageOrOptions?: BoardStorage | StartServerOptions,
  portOrOptions: number | StartServerOptions = 4173,
  shouldOpen = true
): Promise<RunningServerHandle> {
  const {
    defaultProjectPath,
    initialStorage,
    preferredPort,
    openOnStart,
    registerAsSharedServer,
  } = resolveStartParams(storageOrOptions, portOrOptions, shouldOpen);

  const uiHtmlPath = path.join(__dirname, 'ui.html');
  const projectContexts = new Map<string, ProjectContext>();
  let shuttingDown = false;
  let embeddedRelay: RunningRelayHandle | null = null;
  const captureManager = new GlobalCaptureManager();

  const redactSyncConfig = (cfg: SyncConfig) => ({
    provider: cfg.provider === 'github-gist' ? 'github-gist' : 'relay',
    relayUrl: cfg.relayUrl,
    autoSync: cfg.autoSync,
    ...(cfg.gistId ? { gistId: cfg.gistId } : {}),
    ...(cfg.githubUser ? { githubUser: cfg.githubUser } : {}),
    ...(cfg.pwaUrl ? { pwaUrl: cfg.pwaUrl } : {}),
    ...(cfg.provider === 'github-gist' ? { encrypted: Boolean(cfg.encryptionKey) } : {}),
  });

  const checkPwaReachable = async (targetUrl: string): Promise<boolean> => {
    if (process.env.CORK_OFFLINE_DETECT === '1') return false;
    try {
      const r = await fetch(targetUrl, {
        method: 'HEAD',
        signal: AbortSignal.timeout(1200),
      });
      return r.ok;
    } catch {
      return false;
    }
  };

  const buildPairingPayload = async (cfg: SyncConfig) => {
    const provider = cfg.provider === 'github-gist' ? 'github-gist' : 'relay';
    const pairingUrl = buildConfigPairingUrl(cfg);
    const qrSvg = renderQrSvg(pairingUrl);
    let previewUrl: string;
    if (provider === 'github-gist') {
      const parts = [
        `pair-gh=${encodeURIComponent(cfg.token)}`,
        `gist=${encodeURIComponent(cfg.gistId || '')}`,
      ];
      if (cfg.encryptionKey) {
        parts.push(`ek=${encodeURIComponent(cfg.encryptionKey)}`);
      }
      if (cfg.apiBaseUrl) {
        parts.push(`api=${encodeURIComponent(cfg.apiBaseUrl)}`);
      }
      previewUrl = `/mobile/#${parts.join('&')}`;
    } else {
      previewUrl = `/mobile/#pair=${encodeURIComponent(cfg.token)}&url=${encodeURIComponent(cfg.relayUrl)}`;
    }
    const pwaUrl = cfg.pwaUrl || DEFAULT_GITHUB_PWA_URL;
    const pwaReachable = provider === 'github-gist' ? await checkPwaReachable(pwaUrl) : true;

    return {
      provider,
      encrypted: provider === 'github-gist' ? Boolean(cfg.encryptionKey) : false,
      pairingUrl,
      previewUrl,
      qrSvg,
      pwaUrl,
      pwaReachable,
      ...(provider === 'github-gist' && cfg.gistId
        ? { gistId: cfg.gistId, gistUrl: cfg.relayUrl || `https://gist.github.com/${cfg.gistId}` }
        : { relayUrl: cfg.relayUrl }),
    };
  };

  const broadcast = (ctx: ProjectContext, event: string, payload: unknown) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of ctx.sseClients) {
      try {
        client.write(msg);
      } catch {
        ctx.sseClients.delete(client);
      }
    }
  };

  const runContextSync = async (ctx: ProjectContext) => {
    if (shuttingDown || ctx.syncInFlight) return;
    const cfg = readSyncConfig();
    if (!cfg || !cfg.autoSync) return;

    ctx.syncInFlight = true;
    ctx.suppressSyncUntil = Date.now() + 2000;
    try {
      const result = await syncProject(ctx.projectPath, { config: cfg });
      ctx.suppressSyncUntil = Date.now() + 2000;
      if (result.appliedCount > 0) {
        broadcast(ctx, 'sync', { file: ctx.storage.backlogFilename, ts: Date.now() });
      }
    } catch {
      // Non-fatal in background watcher sync
    } finally {
      ctx.syncInFlight = false;
    }
  };

  const closeContext = (key: string) => {
    const ctx = projectContexts.get(key);
    if (!ctx) return;

    if (ctx.watchTimer) {
      clearTimeout(ctx.watchTimer);
      ctx.watchTimer = null;
    }
    if (ctx.annotationsWatchTimer) {
      clearTimeout(ctx.annotationsWatchTimer);
      ctx.annotationsWatchTimer = null;
    }
    if (ctx.syncTimer) {
      clearTimeout(ctx.syncTimer);
      ctx.syncTimer = null;
    }
    if (ctx.watcher) {
      try {
        ctx.watcher.close();
      } catch {
        // ignore watcher close errors
      }
      ctx.watcher = null;
    }
    if (ctx.annotationsWatcher) {
      try {
        ctx.annotationsWatcher.close();
      } catch {
        // ignore watcher close errors
      }
      ctx.annotationsWatcher = null;
    }
    for (const client of ctx.sseClients) {
      try {
        client.end();
      } catch {
        // ignore client close errors
      }
    }
    ctx.sseClients.clear();
    projectContexts.delete(key);
  };

  const scheduleAnnotationsFsBroadcast = (ctx: ProjectContext, rawFilename?: string | Buffer | null) => {
    const norm = rawFilename ? String(rawFilename).replace(/\\/g, '/') : '';
    if (norm.endsWith('.tmp')) return;
    if (Date.now() < ctx.suppressAnnotationsWatchUntil) return;
    const parts = norm.split('/').filter(Boolean);
    const sessionId = parts.length >= 1 && parts[0] !== 'session.json' ? parts[0] : undefined;
    if (ctx.annotationsWatchTimer) clearTimeout(ctx.annotationsWatchTimer);
    ctx.annotationsWatchTimer = setTimeout(() => {
      ctx.annotationsWatchTimer = null;
      broadcast(ctx, 'annotations', {
        action: 'fs-changed',
        ...(sessionId ? { sessionId } : {}),
        ts: Date.now(),
      });
    }, 120);
  };

  const ensureAnnotationsWatcher = (ctx: ProjectContext) => {
    if (ctx.annotationsWatcher || !fs.existsSync(ctx.annotations.annotationsDir)) return;
    const onWatchEvent = (_eventType: string, filename: string | Buffer | null) => {
      scheduleAnnotationsFsBroadcast(ctx, filename);
    };
    try {
      const watcher = fs.watch(ctx.annotations.annotationsDir, { recursive: true }, onWatchEvent);
      watcher.on('error', () => {
        // Guard against unhandled error if annotations dir is removed externally
      });
      ctx.annotationsWatcher = watcher;
    } catch {
      try {
        const watcher = fs.watch(ctx.annotations.annotationsDir, onWatchEvent);
        watcher.on('error', () => {});
        ctx.annotationsWatcher = watcher;
      } catch {
        ctx.annotationsWatcher = null;
      }
    }
  };

  const getOrCreateContext = (projectPath: string, prebuiltStorage?: BoardStorage): ProjectContext => {
    const normalized = normalizeProjectPath(projectPath);
    const key = projectKey(normalized);
    const existing = projectContexts.get(key);
    if (existing) return existing;

    const storage = prebuiltStorage ?? new BoardStorage(normalized);
    storage.ensureInitialized();
    const annotations = new AnnotationStorage(normalized, storage.dirName);

    const ctx: ProjectContext = {
      projectPath: normalized,
      storage,
      annotations,
      sseClients: new Set<http.ServerResponse>(),
      watcher: null,
      watchTimer: null,
      annotationsWatcher: null,
      annotationsWatchTimer: null,
      suppressAnnotationsWatchUntil: 0,
      syncTimer: null,
      syncInFlight: false,
      suppressSyncUntil: 0,
    };

    try {
      const watcher = fs.watch(storage.dirPath, (_eventType, filename) => {
        if (!filename || filename.endsWith('.tmp')) return;
        const normFilename = String(filename).replace(/\\/g, '/');
        if (normFilename === 'annotations' || normFilename.startsWith('annotations/')) {
          ensureAnnotationsWatcher(ctx);
          const sub = normFilename.startsWith('annotations/')
            ? normFilename.slice('annotations/'.length)
            : '';
          scheduleAnnotationsFsBroadcast(ctx, sub);
          return;
        }
        if (ctx.watchTimer) clearTimeout(ctx.watchTimer);
        ctx.watchTimer = setTimeout(() => {
          broadcast(ctx, 'sync', { file: filename, ts: Date.now() });
        }, 80);

        const cfg = readSyncConfig();
        if (cfg?.autoSync && !shuttingDown && Date.now() >= ctx.suppressSyncUntil) {
          if (ctx.syncTimer) clearTimeout(ctx.syncTimer);
          ctx.syncTimer = setTimeout(() => {
            ctx.syncTimer = null;
            void runContextSync(ctx);
          }, 1500);
        }
      });
      watcher.on('error', () => {
        // Guard against unhandled error if watched dir is deleted externally
      });
      ctx.watcher = watcher;
    } catch {
      ctx.watcher = null;
    }

    ensureAnnotationsWatcher(ctx);
    projectContexts.set(key, ctx);
    return ctx;
  };

  const resolveAuthorizedProject = (
    reqUrl: URL
  ): { projectPath: string } | { errorStatus: number; errorMessage: string } => {
    const rawParam = reqUrl.searchParams.get('project');
    const requested =
      rawParam && rawParam.trim()
        ? normalizeProjectPath(rawParam.trim())
        : defaultProjectPath;

    const isDefault = isSameProjectPath(requested, defaultProjectPath);
    const registeredMatch = readRegistry().projects.find((p) =>
      isSameProjectPath(p.path, requested)
    );

    if (!isDefault && !registeredMatch) {
      return { errorStatus: 404, errorMessage: 'Project is not registered' };
    }

    const canonicalPath = registeredMatch ? registeredMatch.path : defaultProjectPath;

    if (!isExistingDirectory(canonicalPath)) {
      return { errorStatus: 404, errorMessage: 'Project directory does not exist' };
    }

    return { projectPath: canonicalPath };
  };

  const defaultCtx = getOrCreateContext(defaultProjectPath, initialStorage);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    const getProjectCtxOrRespond = (): ProjectContext | null => {
      const resolved = resolveAuthorizedProject(reqUrl);
      if ('errorStatus' in resolved) {
        sendJson(res, resolved.errorStatus, { error: resolved.errorMessage });
        return null;
      }
      return getOrCreateContext(resolved.projectPath);
    };

    try {
      // Frontend HTML
      if (method === 'GET' && pathname === '/') {
        const embeddedHtml =
          typeof __CORK_UI_HTML__ === 'string' && __CORK_UI_HTML__ ? __CORK_UI_HTML__ : '';
        const html = embeddedHtml || (fs.existsSync(uiHtmlPath) ? fs.readFileSync(uiHtmlPath, 'utf-8') : '');
        if (!html) {
          return sendJson(res, 500, { error: 'UI HTML bundle is unavailable' });
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      // Local Mobile PWA Preview
      if (method === 'GET' && pathname === '/mobile') {
        res.writeHead(302, { Location: '/mobile/' });
        res.end();
        return;
      }

      if (method === 'GET' && pathname.startsWith('/mobile/')) {
        const subPath = pathname.slice('/mobile'.length) || '/';
        if (serveMobilePwaAsset(subPath, res)) {
          return;
        }
      }

      // Health probe
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'cork',
          pid: process.pid,
          version: CORK_VERSION,
          buildId: CORK_BUILD_ID,
          defaultProject: defaultProjectPath,
        });
      }

      // Global project registry routes
      if (method === 'GET' && pathname === '/api/projects') {
        return sendJson(res, 200, {
          defaultProject: defaultProjectPath,
          projects: listProjectsWithStats(),
        });
      }

      if (method === 'POST' && pathname === '/api/projects') {
        const body = await readBody(req);
        if (typeof body.path !== 'string' || !body.path.trim()) {
          return sendJson(res, 400, { error: 'Project path is required' });
        }
        const normalized = parseSubmittedProjectPath(body.path);
        if (!isExistingDirectory(normalized)) {
          return sendJson(res, 400, { error: `Directory does not exist: ${normalized}` });
        }
        const project = registerProject(normalized);
        new BoardStorage(project.path).ensureInitialized();
        return sendJson(res, 201, {
          project,
          projects: listProjectsWithStats(),
        });
      }

      if (method === 'DELETE' && pathname === '/api/projects') {
        const body = await readBody(req);
        const rawPath =
          typeof body.path === 'string' ? body.path : reqUrl.searchParams.get('path');
        if (!rawPath || !rawPath.trim()) {
          return sendJson(res, 400, { error: 'Project path is required' });
        }
        const normalized = normalizeProjectPath(rawPath.trim());
        unregisterProject(normalized);
        if (!isSameProjectPath(normalized, defaultProjectPath)) {
          closeContext(projectKey(normalized));
        }
        return sendJson(res, 200, {
          ok: true,
          projects: listProjectsWithStats(),
        });
      }

      // SSE live stream (per project)
      if (method === 'GET' && pathname === '/api/events') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: {"ok":true}\n\n`);
        ctx.sseClients.add(res);
        req.on('close', () => ctx.sseClients.delete(res));
        return;
      }

      // Read active backlog
      if (method === 'GET' && pathname === '/api/board') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const board = ctx.storage.readBoard();
        return sendJson(res, 200, {
          projectName: path.basename(ctx.projectPath) || ctx.projectPath,
          projectPath: ctx.projectPath,
          syncConfigured: Boolean(readSyncConfig()),
          files: {
            dir: ctx.storage.dirName,
            backlog: ctx.storage.backlogFilename,
            archive: ctx.storage.archiveFilename,
          },
          board,
        });
      }

      // Read archive (lazy loaded)
      if (method === 'GET' && (pathname === '/api/archive' || pathname === '/api/history')) {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        return sendJson(res, 200, ctx.storage.readArchive());
      }

      // Sync status, wizard setup, pairing QR, and manual trigger
      if (method === 'GET' && pathname === '/api/sync/status') {
        const status = await getSyncStatus();
        return sendJson(res, 200, status);
      }

      if (method === 'GET' && pathname === '/api/sync/environment') {
        return sendJson(res, 200, await detectSyncEnvironment());
      }

      if (method === 'GET' && pathname === '/api/sync/pairing') {
        const cfg = readSyncConfig();
        if (!cfg) {
          return sendJson(res, 200, { configured: false });
        }
        return sendJson(res, 200, {
          configured: true,
          ...(await buildPairingPayload(cfg)),
        });
      }

      if (method === 'POST' && pathname === '/api/sync/setup') {
        const body = await readBody(req);
        const rawParsed =
          typeof body.rawInput === 'string' && body.rawInput.trim()
            ? parseSyncSetupInput(body.rawInput)
            : {};
        const provider =
          body.provider === 'github-gist' || body.provider === 'relay'
            ? body.provider
            : rawParsed.provider || (body.gistId || rawParsed.gistId ? 'github-gist' : 'relay');
        const autoSync = body.autoSync !== false;

        try {
          let savedConfig: SyncConfig;
          let reusedExisting: boolean | undefined;

          if (provider === 'github-gist') {
            const token =
              (typeof body.token === 'string' ? body.token.trim() : '') ||
              rawParsed.token ||
              '';
            if (!token) {
              return sendJson(res, 400, { error: 'GitHub token is required.' });
            }
            const gistId =
              (typeof body.gistId === 'string' ? body.gistId.trim() : '') ||
              rawParsed.gistId ||
              undefined;
            const encryptionKey =
              (typeof body.encryptionKey === 'string' ? body.encryptionKey.trim() : '') ||
              rawParsed.encryptionKey ||
              undefined;
            const pwaUrl =
              typeof body.pwaUrl === 'string' && body.pwaUrl.trim()
                ? body.pwaUrl.trim()
                : undefined;
            const apiBaseUrl =
              (typeof body.apiBaseUrl === 'string' && body.apiBaseUrl.trim()
                ? body.apiBaseUrl.trim()
                : undefined) || rawParsed.apiBaseUrl;

            const resSetup = await setupGitHubSync(token, {
              gistId,
              encryptionKey,
              pwaUrl,
              autoSync,
              apiBaseUrl,
            });
            savedConfig = resSetup.config;
            reusedExisting = resSetup.reusedExisting;
          } else {
            const relayUrl =
              (typeof body.relayUrl === 'string' ? body.relayUrl.trim() : '') ||
              rawParsed.relayUrl ||
              '';
            const token =
              (typeof body.token === 'string' ? body.token.trim() : '') ||
              rawParsed.token ||
              '';
            if (!relayUrl || !token) {
              return sendJson(res, 400, { error: 'Both relayUrl and token are required.' });
            }
            const resSetup = await setupSync(relayUrl, token, autoSync);
            savedConfig = resSetup.config;
          }

          let initialSync: {
            syncedCount: number;
            appliedCount: number;
            errors: Array<{ projectPath: string; error: string }>;
          } = { syncedCount: 0, appliedCount: 0, errors: [] };
          try {
            for (const openCtx of projectContexts.values()) {
              openCtx.suppressSyncUntil = Date.now() + 2000;
            }
            const allRes = await syncAllProjects({ config: savedConfig });
            let appliedTotal = 0;
            for (const item of allRes.synced) {
              appliedTotal += item.appliedCount;
              const matchCtx = projectContexts.get(projectKey(item.projectPath));
              if (matchCtx) {
                matchCtx.suppressSyncUntil = Date.now() + 2000;
                if (item.appliedCount > 0) {
                  broadcast(matchCtx, 'sync', {
                    file: matchCtx.storage.backlogFilename,
                    ts: Date.now(),
                  });
                }
              }
            }
            initialSync = {
              syncedCount: allRes.synced.length,
              appliedCount: appliedTotal,
              errors: allRes.errors,
            };
          } catch (syncErr) {
            initialSync = {
              syncedCount: 0,
              appliedCount: 0,
              errors: [
                {
                  projectPath: defaultCtx.projectPath,
                  error: syncErr instanceof Error ? syncErr.message : String(syncErr),
                },
              ],
            };
          }

          return sendJson(res, 200, {
            ok: true,
            config: redactSyncConfig(savedConfig),
            ...(reusedExisting !== undefined ? { reusedExisting } : {}),
            ...(await buildPairingPayload(savedConfig)),
            initialSync,
          });
        } catch (err) {
          if (err instanceof RelayRequestError) {
            return sendJson(res, err.status, { error: err.message });
          }
          const msg = err instanceof Error ? err.message : String(err);
          return sendJson(res, 400, { error: msg });
        }
      }

      if (method === 'PATCH' && pathname === '/api/sync/config') {
        const existing = readSyncConfig();
        if (!existing) {
          return sendJson(res, 400, { error: 'Sync is not configured.' });
        }
        const body = await readBody(req);
        const nextCfg: SyncConfig = { ...existing };
        if (typeof body.autoSync === 'boolean') {
          nextCfg.autoSync = body.autoSync;
        }
        if (typeof body.pwaUrl === 'string' && body.pwaUrl.trim()) {
          try {
            nextCfg.pwaUrl = normalizeRelayUrl(body.pwaUrl);
          } catch (err) {
            return sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Invalid PWA URL',
            });
          }
        }
        const saved = writeSyncConfig(nextCfg);
        return sendJson(res, 200, {
          ok: true,
          status: await getSyncStatus(),
          pairing: await buildPairingPayload(saved),
        });
      }

      if (method === 'DELETE' && pathname === '/api/sync/config') {
        const removed = clearSyncConfig();
        return sendJson(res, 200, { ok: true, removed });
      }

      if (method === 'POST' && pathname === '/api/sync/encrypt') {
        try {
          const encRes = await enableGitHubEncryption();
          const pairing = await buildPairingPayload(encRes.config);
          return sendJson(res, 200, {
            ok: true,
            alreadyEncrypted: encRes.alreadyEncrypted,
            config: redactSyncConfig(encRes.config),
            ...pairing,
          });
        } catch (err) {
          if (err instanceof RelayRequestError) {
            return sendJson(res, err.status, { error: err.message });
          }
          const msg = err instanceof Error ? err.message : String(err);
          return sendJson(res, 400, { error: msg });
        }
      }

      if (method === 'POST' && pathname === '/api/sync/relay/start') {
        const body = await readBody(req);
        const publicUrl =
          typeof body.publicUrl === 'string' && body.publicUrl.trim()
            ? body.publicUrl.trim()
            : undefined;
        const token =
          typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
        const port =
          typeof body.port === 'number' &&
          Number.isInteger(body.port) &&
          body.port >= 0 &&
          body.port <= 65535
            ? body.port
            : 4180;

        if (embeddedRelay) {
          const effectivePublic = publicUrl ? normalizeRelayUrl(publicUrl) : embeddedRelay.publicUrl;
          const pairingUrl = buildPairingUrl(effectivePublic, embeddedRelay.token);
          return sendJson(res, 200, {
            ok: true,
            alreadyRunning: true,
            port: embeddedRelay.port,
            url: embeddedRelay.url,
            publicUrl: effectivePublic,
            token: embeddedRelay.token,
            pairingUrl,
            qrSvg: renderQrSvg(pairingUrl),
          });
        }

        try {
          const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
            signal: AbortSignal.timeout(600),
          });
          if (healthRes.ok) {
            const healthData = (await healthRes.json()) as { ok?: unknown; service?: unknown };
            if (healthData?.ok === true && healthData?.service === 'cork-relay') {
              const effectivePublic = publicUrl
                ? normalizeRelayUrl(publicUrl)
                : `http://127.0.0.1:${port}`;
              return sendJson(res, 200, {
                ok: true,
                alreadyRunning: true,
                external: true,
                port,
                url: `http://127.0.0.1:${port}`,
                publicUrl: effectivePublic,
              });
            }
          }
        } catch {
          // Port not running cork-relay yet
        }

        embeddedRelay = await startRelayServer({
          port,
          host: '127.0.0.1',
          publicUrl,
          token,
          quiet: true,
        });
        const pairingUrl = buildPairingUrl(embeddedRelay.publicUrl, embeddedRelay.token);
        return sendJson(res, 200, {
          ok: true,
          alreadyRunning: false,
          port: embeddedRelay.port,
          url: embeddedRelay.url,
          publicUrl: embeddedRelay.publicUrl,
          token: embeddedRelay.token,
          pairingUrl,
          qrSvg: renderQrSvg(pairingUrl),
        });
      }

      if (method === 'POST' && pathname === '/api/sync') {
        const cfg = readSyncConfig();
        if (!cfg) {
          return sendJson(res, 400, {
            error: 'Sync is not configured. Run "cork sync setup --url <url> --token <token>" first.',
          });
        }
        const body = await readBody(req);
        const pushOnly = Boolean(body.pushOnly);
        const pullOnly = Boolean(body.pullOnly);

        if (body.all === true) {
          for (const openCtx of projectContexts.values()) {
            openCtx.suppressSyncUntil = Date.now() + 2000;
          }
          const result = await syncAllProjects({ pushOnly, pullOnly, config: cfg });
          for (const item of result.synced) {
            const matchCtx = projectContexts.get(projectKey(item.projectPath));
            if (matchCtx) {
              matchCtx.suppressSyncUntil = Date.now() + 2000;
              if (item.appliedCount > 0) {
                broadcast(matchCtx, 'sync', {
                  file: matchCtx.storage.backlogFilename,
                  ts: Date.now(),
                });
              }
            }
          }
          return sendJson(res, 200, result);
        }

        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        ctx.suppressSyncUntil = Date.now() + 2000;
        const result = await syncProject(ctx.projectPath, {
          pushOnly,
          pullOnly,
          config: cfg,
        });
        ctx.suppressSyncUntil = Date.now() + 2000;
        if (result.appliedCount > 0) {
          broadcast(ctx, 'sync', { file: ctx.storage.backlogFilename, ts: Date.now() });
        }
        return sendJson(res, 200, result);
      }

      // Agent instructions inspection & injection
      if (method === 'GET' && pathname === '/api/agent-instructions') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        return sendJson(res, 200, getAgentInstructionStatus(ctx.projectPath));
      }

      if (method === 'POST' && pathname === '/api/agent-instructions') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        if (
          !Array.isArray(body.files) ||
          body.files.length === 0 ||
          !body.files.every((f) => typeof f === 'string')
        ) {
          return sendJson(res, 400, { error: 'files must be a non-empty array of file paths' });
        }
        const updateExisting = Boolean(body.updateExisting);
        const results = body.files.map((file) =>
          injectAgentInstructions(ctx.projectPath, file, { updateExisting })
        );
        return sendJson(res, 200, {
          results,
          targets: getAgentInstructionStatus(ctx.projectPath).targets,
        });
      }

      // Categories CRUD (match /reorder BEFORE /:id)
      if (method === 'POST' && pathname === '/api/categories') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        if (typeof body.name !== 'string' || !body.name.trim()) {
          return sendJson(res, 400, { error: 'Name is required' });
        }
        const cat = ctx.storage.addCategory(body.name);
        return sendJson(res, 201, cat);
      }

      if (method === 'PATCH' && pathname === '/api/categories/reorder') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        if (
          !Array.isArray(body.orderedIds) ||
          !body.orderedIds.every((id) => typeof id === 'string')
        ) {
          return sendJson(res, 400, { error: 'orderedIds must be an array of strings' });
        }
        const categories = ctx.storage.reorderCategories(body.orderedIds);
        return sendJson(res, 200, { categories });
      }

      if (pathname.startsWith('/api/categories/')) {
        const catId = decodeURIComponent(pathname.slice('/api/categories/'.length));
        if (catId && !catId.includes('/')) {
          if (method === 'PATCH') {
            const ctx = getProjectCtxOrRespond();
            if (!ctx) return;
            const body = await readBody(req);
            if (typeof body.name !== 'string' || !body.name.trim()) {
              return sendJson(res, 400, { error: 'Name is required' });
            }
            const updated = ctx.storage.updateCategory(catId, body.name);
            return updated
              ? sendJson(res, 200, updated)
              : sendJson(res, 404, { error: 'Category not found' });
          }
          if (method === 'DELETE') {
            const ctx = getProjectCtxOrRespond();
            if (!ctx) return;
            const ok = ctx.storage.deleteCategory(catId);
            return ok
              ? sendJson(res, 200, { ok: true })
              : sendJson(res, 400, { error: 'Could not delete category' });
          }
        }
      }

      // Tasks CRUD
      if (method === 'POST' && pathname === '/api/tasks') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        if (typeof body.title !== 'string' || !body.title.trim()) {
          return sendJson(res, 400, { error: 'Title is required' });
        }
        const stage = parseStageField(body.stage);
        let attachmentInputs: ParsedAttachmentInput[] = [];
        try {
          attachmentInputs = parseAttachmentInputsFromBody(body);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            return sendJson(res, 413, { error: err.message });
          }
          return sendJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        let task = ctx.storage.addTask({
          title: body.title,
          type: body.type === 'question' ? 'question' : 'task',
          category:
            typeof body.categoryId === 'string'
              ? body.categoryId
              : typeof body.category === 'string'
                ? body.category
                : undefined,
          priority: normalizePriority(body.priority) ?? 'normal',
          stage,
          needsReview: body.needsReview === true ? true : undefined,
          description: typeof body.description === 'string' ? body.description : '',
          answer: typeof body.answer === 'string' ? body.answer : undefined,
          relatedTaskId: typeof body.relatedTaskId === 'string' ? body.relatedTaskId : undefined,
          files: normalizeStringList(body.files),
          acceptance: normalizeStringList(body.acceptance),
          blastRadius: normalizeBlastRadius(body.blastRadius),
          verifyHint: normalizeOptionalText(body.verifyHint),
          reviewNotes: normalizeOptionalText(body.reviewNotes),
          createdBy: body.createdBy === 'agent' ? 'agent' : 'human',
          done: typeof body.done === 'boolean' ? body.done : false,
        });

        for (const item of attachmentInputs) {
          if (item.kind === 'snapshot') {
            ctx.storage.attachJsonSnapshot(task.id, item.data, {
              name: item.name,
              summary: item.summary,
            });
          } else {
            ctx.storage.attachBuffer(task.id, item.data as Buffer, item.name, {
              mime: item.mime,
              summary: item.summary,
              alreadySanitized: true,
            });
          }
        }
        if (attachmentInputs.length > 0) {
          task = ctx.storage.readBoard().tasks.find((t) => t.id === task.id) ?? task;
        }
        return sendJson(res, 201, task);
      }

      // Archive all completed tasks
      if (method === 'POST' && pathname === '/api/tasks/archive') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
        const archived = ctx.storage.archiveDoneTasks('human');
        if (archived.length > 0) {
          broadcast(ctx, 'annotations', { action: 'fs-changed', ts: Date.now() });
        }
        return sendJson(res, 200, {
          archivedCount: archived.length,
          archivedIds: archived.map((t) => t.id),
        });
      }

      // Raw URL path traversal guard for attachment routes before URL normalization hides `..`
      const rawReqPath = (req.url || '').split('?')[0];
      if (rawReqPath.startsWith('/api/tasks/') && rawReqPath.includes('/attachments/')) {
        const rawSeg = rawReqPath.slice(rawReqPath.indexOf('/attachments/') + '/attachments/'.length);
        if (isUnsafeAttachmentSegment(rawSeg)) {
          return sendJson(res, 400, { error: 'Invalid attachment filename' });
        }
      }

      // Single task (Attachments, Archive, Reopen, Update, Delete)
      if (pathname.startsWith('/api/tasks/')) {
        const rest = pathname.slice('/api/tasks/'.length);

        const attachMatch = rest.match(/^([^/]+)\/attachments(?:\/(.+))?$/);
        if (attachMatch) {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const taskId = decodeURIComponent(attachMatch[1]);
          const rawNameSeg = attachMatch[2];

          if (method === 'POST' && !rawNameSeg) {
            const exists = ctx.storage.readBoard().tasks.some((t) => t.id === taskId);
            if (!exists) {
              return sendJson(res, 404, { error: 'Task not found' });
            }

            const contentType = String(req.headers['content-type'] || '');
            const lowerCt = contentType.toLowerCase();
            let attachment;

            try {
              if (lowerCt.includes('multipart/form-data')) {
                const rawBuf = await readRawBody(req, MAX_UPLOAD_BODY_BYTES);
                const parsed = parseMultipartFormData(rawBuf, contentType);
                if (!parsed.file) {
                  return sendJson(res, 400, { error: 'Missing file field in multipart upload' });
                }
                const targetName = validateAttachmentName(
                  parsed.fields.name?.trim() || parsed.file.filename
                );
                if (parsed.file.data.length > MAX_ATTACHMENT_BYTES) {
                  return sendJson(res, 413, {
                    error: `Attachment "${targetName}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
                  });
                }
                attachment = ctx.storage.attachBuffer(taskId, parsed.file.data, targetName, {
                  mime: parsed.file.contentType,
                  summary: parsed.fields.summary,
                  alreadySanitized: true,
                });
              } else if (lowerCt.includes('application/json') || !lowerCt) {
                const body = await readBody(req, MAX_UPLOAD_BODY_BYTES);
                if (body.snapshot !== undefined) {
                  const name = validateAttachmentName(
                    typeof body.name === 'string' && body.name.trim()
                      ? body.name
                      : 'context.json'
                  );
                  const jsonLen = Buffer.byteLength(
                    JSON.stringify(body.snapshot, null, 2) + '\n',
                    'utf-8'
                  );
                  if (jsonLen > MAX_ATTACHMENT_BYTES) {
                    return sendJson(res, 413, {
                      error: `Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
                    });
                  }
                  attachment = ctx.storage.attachJsonSnapshot(taskId, body.snapshot, {
                    name,
                    summary: typeof body.summary === 'string' ? body.summary : undefined,
                  });
                } else {
                  if (typeof body.name !== 'string' || !body.name.trim()) {
                    return sendJson(res, 400, {
                      error: 'Provide either "snapshot" or "name" + "content".',
                    });
                  }
                  if (typeof body.content !== 'string') {
                    return sendJson(res, 400, { error: 'Attachment "content" must be a string' });
                  }
                  const name = validateAttachmentName(body.name);
                  const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
                  const dataBuf = Buffer.from(body.content, encoding);
                  if (dataBuf.length > MAX_ATTACHMENT_BYTES) {
                    return sendJson(res, 413, {
                      error: `Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
                    });
                  }
                  attachment = ctx.storage.attachBuffer(taskId, dataBuf, name, {
                    mime: typeof body.mime === 'string' ? body.mime : undefined,
                    summary: typeof body.summary === 'string' ? body.summary : undefined,
                    alreadySanitized: true,
                  });
                }
              } else {
                const rawBuf = await readRawBody(req, MAX_ATTACHMENT_BYTES);
                const rawName = reqUrl.searchParams.get('name') || 'attachment.bin';
                const name = validateAttachmentName(rawName);
                attachment = ctx.storage.attachBuffer(taskId, rawBuf, name, {
                  mime: contentType.split(';')[0]?.trim() || undefined,
                  summary: reqUrl.searchParams.get('summary') || undefined,
                  alreadySanitized: true,
                });
              }
            } catch (err) {
              if (err instanceof PayloadTooLargeError) {
                return sendJson(res, 413, { error: err.message });
              }
              if ((err as { code?: string }).code === 'ATTACHMENT_TOO_LARGE') {
                return sendJson(res, 413, { error: (err as Error).message });
              }
              return sendJson(res, 400, {
                error: err instanceof Error ? err.message : String(err),
              });
            }

            const updatedTask = ctx.storage.readBoard().tasks.find((t) => t.id === taskId);
            return sendJson(res, 201, { attachment, task: updatedTask });
          }

          if (method === 'GET' && rawNameSeg) {
            if (isUnsafeAttachmentSegment(rawNameSeg)) {
              return sendJson(res, 400, { error: 'Invalid attachment filename' });
            }
            const name = decodeURIComponent(rawNameSeg);
            let resolved;
            try {
              resolved = ctx.storage.resolveAttachmentFile(taskId, name);
            } catch (err) {
              return sendJson(res, 400, {
                error: err instanceof Error ? err.message : 'Invalid attachment filename',
              });
            }
            if (!resolved) {
              return sendJson(res, 404, { error: 'Attachment not found' });
            }
            const content = fs.readFileSync(resolved.fullPath);
            const rawMime = resolved.attachment.mime || 'application/octet-stream';
            const safeMime =
              rawMime.includes('html') || rawMime.includes('svg')
                ? 'text/plain; charset=utf-8'
                : rawMime;
            res.writeHead(200, {
              'Content-Type': safeMime,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(content);
            return;
          }
        }

        if (rest.endsWith('/reopen') && method === 'POST') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const taskId = decodeURIComponent(rest.replace(/\/reopen$/, ''));
          const restored = ctx.storage.reopenTask(taskId);
          return restored
            ? sendJson(res, 200, restored)
            : sendJson(res, 404, { error: 'Task not found' });
        }

        if (rest.endsWith('/archive') && method === 'POST') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const taskId = decodeURIComponent(rest.replace(/\/archive$/, ''));
          ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
          const archived = ctx.storage.archiveDoneTasks('human', taskId);
          if (archived.length > 0) {
            broadcast(ctx, 'annotations', { action: 'fs-changed', ts: Date.now() });
          }
          return archived.length > 0
            ? sendJson(res, 200, archived[0])
            : sendJson(res, 404, { error: 'Task not found' });
        }

        const taskId = decodeURIComponent(rest);
        if (taskId && !rest.includes('/')) {
          if (method === 'PATCH') {
            const ctx = getProjectCtxOrRespond();
            if (!ctx) return;
            const body = await readBody(req);
            const stage = parseStageField(body.stage);
            const updated = ctx.storage.updateTask(taskId, {
              title: typeof body.title === 'string' ? body.title : undefined,
              description: typeof body.description === 'string' ? body.description : undefined,
              priority: normalizePriority(body.priority),
              stage,
              needsReview: typeof body.needsReview === 'boolean' ? body.needsReview : undefined,
              category: typeof body.categoryId === 'string' ? body.categoryId : undefined,
              done: typeof body.done === 'boolean' ? body.done : undefined,
              type:
                body.type === 'question' || body.type === 'task'
                  ? (body.type as CardType)
                  : undefined,
              answer: typeof body.answer === 'string' ? body.answer : undefined,
              relatedTaskId:
                typeof body.relatedTaskId === 'string' || body.relatedTaskId === null
                  ? body.relatedTaskId
                  : undefined,
              files:
                body.files === null
                  ? null
                  : Array.isArray(body.files)
                    ? (normalizeStringList(body.files) ?? null)
                    : undefined,
              acceptance:
                body.acceptance === null
                  ? null
                  : Array.isArray(body.acceptance)
                    ? (normalizeStringList(body.acceptance) ?? null)
                    : undefined,
              blastRadius:
                body.blastRadius === null
                  ? null
                  : body.blastRadius && typeof body.blastRadius === 'object'
                    ? (normalizeBlastRadius(body.blastRadius) ?? null)
                    : undefined,
              verifyHint:
                body.verifyHint === null
                  ? null
                  : typeof body.verifyHint === 'string'
                    ? body.verifyHint
                    : undefined,
              reviewNotes:
                body.reviewNotes === null
                  ? null
                  : typeof body.reviewNotes === 'string'
                    ? body.reviewNotes
                    : undefined,
              targetIndex: typeof body.targetIndex === 'number' ? body.targetIndex : undefined,
              beforeTaskId:
                typeof body.beforeTaskId === 'string' || body.beforeTaskId === null
                  ? body.beforeTaskId
                  : undefined,
            });
            return updated
              ? sendJson(res, 200, updated)
              : sendJson(res, 404, { error: 'Task not found' });
          }

          if (method === 'DELETE') {
            const ctx = getProjectCtxOrRespond();
            if (!ctx) return;
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const ok = ctx.storage.deleteTask(taskId);
            if (ok) {
              broadcast(ctx, 'annotations', { action: 'fs-changed', ts: Date.now() });
            }
            return ok
              ? sendJson(res, 200, { ok: true })
              : sendJson(res, 404, { error: 'Task not found' });
          }
        }
      }

      // Image annotation sessions & capture routes
      if (rawReqPath.startsWith('/api/annotations/sessions/')) {
        const rawRest = rawReqPath.slice('/api/annotations/sessions/'.length);
        const rawParts = rawRest.split('/');
        if (rawParts.some((seg) => seg && isUnsafeAttachmentSegment(seg))) {
          return sendJson(res, 400, { error: 'Invalid annotation path segment' });
        }
      }

      if (method === 'GET' && pathname === '/api/annotations/sessions') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        return sendJson(res, 200, { sessions: ctx.annotations.listSessions() });
      }

      if (method === 'POST' && pathname === '/api/annotations/sessions') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        const name = typeof body.name === 'string' ? body.name : undefined;
        ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
        const session = ctx.annotations.createSession(name);
        ensureAnnotationsWatcher(ctx);
        broadcast(ctx, 'annotations', {
          action: 'session-created',
          sessionId: session.id,
          ts: Date.now(),
        });
        return sendJson(res, 201, {
          ...session,
          jsonPath: ctx.annotations.getSessionJsonRelPath(session.id),
        });
      }

      if (pathname.startsWith('/api/annotations/sessions/')) {
        const rest = pathname.slice('/api/annotations/sessions/'.length);
        const parts = rest.split('/').map((s) => decodeURIComponent(s));
        let sessionId = '';
        try {
          sessionId = validateSessionId(parts[0] || '');
        } catch (err) {
          return sendJson(res, 400, {
            error: err instanceof Error ? err.message : 'Invalid session ID',
          });
        }

        if (parts.length === 1) {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;

          if (method === 'GET') {
            const session = ctx.annotations.readSession(sessionId);
            if (!session) return sendJson(res, 404, { error: 'Annotation session not found' });
            return sendJson(res, 200, {
              ...session,
              jsonPath: ctx.annotations.getSessionJsonRelPath(session.id),
            });
          }

          if (method === 'PATCH') {
            const body = await readBody(req);
            if (typeof body.name !== 'string' || !body.name.trim()) {
              return sendJson(res, 400, { error: 'Session name is required' });
            }
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const updated = ctx.annotations.renameSession(sessionId, body.name);
            if (!updated) return sendJson(res, 404, { error: 'Annotation session not found' });
            broadcast(ctx, 'annotations', {
              action: 'session-updated',
              sessionId,
              ts: Date.now(),
            });
            return sendJson(res, 200, {
              ...updated,
              jsonPath: ctx.annotations.getSessionJsonRelPath(updated.id),
            });
          }

          if (method === 'DELETE') {
            const capStatus = captureManager.getStatus();
            if (
              capStatus.armed &&
              capStatus.sessionId === sessionId &&
              capStatus.projectPath &&
              isSameProjectPath(capStatus.projectPath, ctx.projectPath)
            ) {
              captureManager.stop();
            }
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const ok = ctx.annotations.deleteSession(sessionId);
            if (!ok) return sendJson(res, 404, { error: 'Annotation session not found' });
            broadcast(ctx, 'annotations', {
              action: 'session-deleted',
              sessionId,
              ts: Date.now(),
            });
            return sendJson(res, 200, { ok: true });
          }
        }

        if (parts.length === 2 && parts[1] === 'create-task' && method === 'POST') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const session = ctx.annotations.readSession(sessionId);
          if (!session) return sendJson(res, 404, { error: 'Annotation session not found' });

          const body = await readBody(req);
          const requestedImageId =
            typeof body.imageId === 'string' && body.imageId.trim() ? body.imageId.trim() : null;
          const targetImages = requestedImageId
            ? session.images.filter((img) => img.id === requestedImageId)
            : session.images;
          if (requestedImageId && targetImages.length === 0) {
            return sendJson(res, 404, { error: 'Image not found in session' });
          }

          const board = ctx.storage.readBoard();
          const nonQuestionsCat =
            board.categories.find((c) => c.id !== QUESTIONS_CATEGORY_ID) ?? board.categories[0];
          const category =
            typeof body.categoryId === 'string' && body.categoryId.trim()
              ? body.categoryId.trim()
              : nonQuestionsCat?.id;
          const priority = normalizePriority(body.priority) ?? 'normal';

          const defaultTitle =
            targetImages.length === 1
              ? `Annotated screenshot: ${targetImages[0].filename}`
              : `Annotation session: ${session.name}`;
          const title =
            typeof body.title === 'string' && body.title.trim() ? body.title.trim() : defaultTitle;

          const lines: string[] = [
            `Source session: ${session.name} (${ctx.annotations.getSessionJsonRelPath(session.id)})`,
          ];
          const oversizeFiles: string[] = [];
          for (const img of targetImages) {
            lines.push(`- Image ${img.filename} (${img.width}x${img.height}) at ${img.path}`);
            for (let idx = 0; idx < img.annotations.length; idx++) {
              const ann = img.annotations[idx];
              const coordStr =
                ann.kind === 'box'
                  ? `box (${ann.x},${ann.y} ${ann.w}x${ann.h})`
                  : `point (${ann.x},${ann.y})`;
              const note = ann.text?.trim() ? ann.text.trim() : '(no note)';
              lines.push(`  ${idx + 1}. [${coordStr}] ${note}`);
            }
          }

          let task = ctx.storage.addTask({
            title,
            category,
            priority,
            stage: 'inbox',
            description: lines.join('\n'),
            createdBy: 'human',
          });

          const snapshotPayload = {
            sessionId: session.id,
            sessionName: session.name,
            sessionJsonPath: ctx.annotations.getSessionJsonRelPath(session.id),
            images: targetImages,
          };
          ctx.storage.attachJsonSnapshot(task.id, snapshotPayload, {
            name: 'annotations.json',
            summary: `${targetImages.length} image(s) from ${session.name}`,
          });

          for (const img of targetImages) {
            const resolved = ctx.annotations.resolveImageFile(session.id, img.filename);
            if (!resolved) continue;
            const buf = fs.readFileSync(resolved.fullPath);
            if (buf.length <= MAX_ATTACHMENT_BYTES) {
              ctx.storage.attachBuffer(task.id, buf, img.filename, {
                mime: img.mime,
                summary: `${img.width}x${img.height} annotated image`,
                alreadySanitized: true,
              });
            } else {
              oversizeFiles.push(img.path);
            }
          }

          if (oversizeFiles.length > 0) {
            ctx.storage.updateTask(task.id, {
              description: `${lines.join('\n')}\n\nNote: Large image(s) kept at: ${oversizeFiles.join(', ')}`,
            });
          }

          ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
          for (const img of targetImages) {
            ctx.annotations.setImageTaskId(session.id, img.id, task.id);
            for (const ann of img.annotations) {
              ctx.annotations.updateAnnotation(session.id, img.id, ann.id, { taskId: task.id });
            }
          }

          task = ctx.storage.readBoard().tasks.find((t) => t.id === task.id) ?? task;
          const updatedSession = ctx.annotations.readSession(session.id) ?? session;
          broadcast(ctx, 'annotations', {
            action: 'task-created',
            sessionId: session.id,
            taskId: task.id,
            ts: Date.now(),
          });
          return sendJson(res, 201, { task, session: updatedSession });
        }

        if (parts.length === 2 && parts[1] === 'images' && method === 'POST') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          if (!ctx.annotations.readSession(sessionId)) {
            return sendJson(res, 404, { error: 'Annotation session not found' });
          }

          const contentType = String(req.headers['content-type'] || '');
          const lowerCt = contentType.toLowerCase();
          let imgBuf: Buffer;
          let filename: string | undefined;
          let mime: string | undefined;
          let width: number | undefined;
          let height: number | undefined;
          let source: string | undefined;

          try {
            if (lowerCt.includes('multipart/form-data')) {
              const rawBuf = await readRawBody(req, MAX_ANNOTATION_UPLOAD_BYTES);
              const parsed = parseMultipartFormData(rawBuf, contentType);
              if (!parsed.file) {
                return sendJson(res, 400, { error: 'Missing file field in multipart upload' });
              }
              imgBuf = parsed.file.data;
              filename = parsed.fields.filename?.trim() || parsed.file.filename || undefined;
              mime = parsed.file.contentType;
              source = parsed.fields.source?.trim() || 'upload';
            } else if (lowerCt.includes('application/json') || !lowerCt) {
              const body = await readBody(req, MAX_ANNOTATION_UPLOAD_BYTES);
              if (typeof body.content !== 'string' || !body.content.trim()) {
                return sendJson(res, 400, { error: 'Image "content" (base64 or data URL) is required' });
              }
              let base64 = body.content.trim();
              let dataUrlMime: string | undefined;
              const dataUrlMatch = base64.match(/^data:([^;]+);base64,(.+)$/s);
              if (dataUrlMatch) {
                dataUrlMime = dataUrlMatch[1];
                base64 = dataUrlMatch[2];
              }
              imgBuf = Buffer.from(base64, 'base64');
              filename = typeof body.filename === 'string' && body.filename.trim() ? body.filename : undefined;
              mime = typeof body.mime === 'string' && body.mime.trim() ? body.mime : dataUrlMime;
              width = typeof body.width === 'number' ? body.width : undefined;
              height = typeof body.height === 'number' ? body.height : undefined;
              source = typeof body.source === 'string' ? body.source : 'upload';
            } else {
              imgBuf = await readRawBody(req, MAX_ANNOTATION_IMAGE_BYTES);
              filename = reqUrl.searchParams.get('filename') || undefined;
              mime = contentType.split(';')[0]?.trim() || undefined;
              source = reqUrl.searchParams.get('source') || 'upload';
            }
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              return sendJson(res, 413, { error: err.message });
            }
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }

          let image;
          try {
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            image = ctx.annotations.addImageBuffer(sessionId, imgBuf, {
              filename,
              mime,
              width,
              height,
              source,
            });
          } catch (err) {
            if ((err as { code?: string }).code === 'IMAGE_TOO_LARGE') {
              return sendJson(res, 413, { error: (err as Error).message });
            }
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }

          const updatedSession = ctx.annotations.readSession(sessionId);
          broadcast(ctx, 'annotations', {
            action: 'image-added',
            sessionId,
            image,
            ts: Date.now(),
          });
          return sendJson(res, 201, { image, session: updatedSession });
        }

        if (parts.length === 3 && parts[1] === 'images') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const targetSeg = parts[2];

          if (method === 'GET') {
            let resolved;
            try {
              resolved = ctx.annotations.resolveImageFile(sessionId, targetSeg);
            } catch (err) {
              return sendJson(res, 400, {
                error: err instanceof Error ? err.message : 'Invalid image filename',
              });
            }
            if (!resolved) {
              return sendJson(res, 404, { error: 'Annotation image not found' });
            }
            const content = fs.readFileSync(resolved.fullPath);
            const rawMime = resolved.image.mime || 'image/png';
            const safeMime =
              rawMime.includes('html') || rawMime.includes('svg')
                ? 'text/plain; charset=utf-8'
                : rawMime;
            res.writeHead(200, {
              'Content-Type': safeMime,
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(content);
            return;
          }

          if (method === 'DELETE') {
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const ok = ctx.annotations.deleteImage(sessionId, targetSeg);
            if (!ok) return sendJson(res, 404, { error: 'Annotation image not found' });
            const updatedSession = ctx.annotations.readSession(sessionId);
            broadcast(ctx, 'annotations', {
              action: 'image-deleted',
              sessionId,
              imageId: targetSeg,
              ts: Date.now(),
            });
            return sendJson(res, 200, { ok: true, session: updatedSession });
          }
        }

        if (parts.length === 4 && parts[1] === 'images' && parts[3] === 'annotations' && method === 'POST') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const imageId = parts[2];
          const body = await readBody(req);
          const kind: AnnotationKind = body.kind === 'box' ? 'box' : body.kind === 'point' ? 'point' : (null as unknown as AnnotationKind);
          if (!kind) {
            return sendJson(res, 400, { error: 'Annotation "kind" must be "point" or "box"' });
          }
          if (typeof body.x !== 'number' || typeof body.y !== 'number') {
            return sendJson(res, 400, { error: 'Numeric x and y coordinates are required' });
          }
          if (kind === 'box' && (typeof body.w !== 'number' || typeof body.h !== 'number' || body.w <= 0 || body.h <= 0)) {
            return sendJson(res, 400, { error: 'Box annotations require positive numeric w and h' });
          }

          ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
          const annotation = ctx.annotations.addAnnotation(sessionId, imageId, {
            kind,
            x: body.x,
            y: body.y,
            w: typeof body.w === 'number' ? body.w : undefined,
            h: typeof body.h === 'number' ? body.h : undefined,
            nx: typeof body.nx === 'number' ? body.nx : undefined,
            ny: typeof body.ny === 'number' ? body.ny : undefined,
            nw: typeof body.nw === 'number' ? body.nw : undefined,
            nh: typeof body.nh === 'number' ? body.nh : undefined,
            text: typeof body.text === 'string' ? body.text : '',
          });
          if (!annotation) {
            return sendJson(res, 404, { error: 'Annotation session or image not found' });
          }
          const session = ctx.annotations.readSession(sessionId);
          const image = session?.images.find((i) => i.id === imageId) ?? null;
          broadcast(ctx, 'annotations', {
            action: 'annotation-added',
            sessionId,
            imageId,
            annotation,
            ts: Date.now(),
          });
          return sendJson(res, 201, { annotation, image, session });
        }

        if (parts.length === 5 && parts[1] === 'images' && parts[3] === 'annotations') {
          const ctx = getProjectCtxOrRespond();
          if (!ctx) return;
          const imageId = parts[2];
          const annId = parts[4];

          if (method === 'PATCH') {
            const body = await readBody(req);
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const updated = ctx.annotations.updateAnnotation(sessionId, imageId, annId, {
              text: typeof body.text === 'string' ? body.text : undefined,
              x: typeof body.x === 'number' ? body.x : undefined,
              y: typeof body.y === 'number' ? body.y : undefined,
              w: typeof body.w === 'number' ? body.w : undefined,
              h: typeof body.h === 'number' ? body.h : undefined,
              nx: typeof body.nx === 'number' ? body.nx : undefined,
              ny: typeof body.ny === 'number' ? body.ny : undefined,
              nw: typeof body.nw === 'number' ? body.nw : undefined,
              nh: typeof body.nh === 'number' ? body.nh : undefined,
              taskId:
                typeof body.taskId === 'string' || body.taskId === null ? body.taskId : undefined,
            });
            if (!updated) return sendJson(res, 404, { error: 'Annotation not found' });
            const session = ctx.annotations.readSession(sessionId);
            const image = session?.images.find((i) => i.id === imageId) ?? null;
            broadcast(ctx, 'annotations', {
              action: 'annotation-updated',
              sessionId,
              imageId,
              annotation: updated,
              ts: Date.now(),
            });
            return sendJson(res, 200, { annotation: updated, image, session });
          }

          if (method === 'DELETE') {
            ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
            const ok = ctx.annotations.deleteAnnotation(sessionId, imageId, annId);
            if (!ok) return sendJson(res, 404, { error: 'Annotation not found' });
            const session = ctx.annotations.readSession(sessionId);
            const image = session?.images.find((i) => i.id === imageId) ?? null;
            broadcast(ctx, 'annotations', {
              action: 'annotation-deleted',
              sessionId,
              imageId,
              annotationId: annId,
              ts: Date.now(),
            });
            return sendJson(res, 200, { ok: true, image, session });
          }
        }
      }

      if (method === 'GET' && pathname === '/api/capture/status') {
        captureManager.syncConfigFromDisk();
        return sendJson(res, 200, captureManager.getStatus());
      }

      if (method === 'PATCH' && pathname === '/api/capture/config') {
        const body = await readBody(req);
        try {
          const prevStatus = captureManager.getStatus();
          const savedCfg = writeCaptureConfig({
            hotkey: typeof body.hotkey === 'string' ? body.hotkey : undefined,
            target:
              body.target === 'screen' || body.target === 'window'
                ? (body.target as CaptureTargetMode)
                : undefined,
          });
          if (prevStatus.armed && prevStatus.projectPath && prevStatus.sessionId) {
            const targetCtx = getOrCreateContext(prevStatus.projectPath);
            const targetSessionId = prevStatus.sessionId;
            await captureManager.start({
              projectPath: targetCtx.projectPath,
              sessionId: targetSessionId,
              config: savedCfg,
              onCapture: async (buf, source) => {
                targetCtx.suppressAnnotationsWatchUntil = Date.now() + 250;
                const image = targetCtx.annotations.addImageBuffer(targetSessionId, buf, {
                  mime: 'image/png',
                  source,
                });
                broadcast(targetCtx, 'annotations', {
                  action: 'image-added',
                  sessionId: targetSessionId,
                  image,
                  ts: Date.now(),
                });
              },
              onError: (msg) => {
                broadcast(targetCtx, 'annotations', {
                  action: 'capture-error',
                  error: msg,
                  ts: Date.now(),
                });
              },
            });
          } else {
            captureManager.syncConfigFromDisk();
          }
          return sendJson(res, 200, captureManager.getStatus());
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode || 400;
          return sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (method === 'POST' && pathname === '/api/capture/start') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        try {
          const nextCfg = writeCaptureConfig({
            hotkey: typeof body.hotkey === 'string' ? body.hotkey : undefined,
            target:
              body.target === 'screen' || body.target === 'window'
                ? (body.target as CaptureTargetMode)
                : undefined,
          });

          let sessionId =
            typeof body.sessionId === 'string' && body.sessionId.trim()
              ? validateSessionId(body.sessionId)
              : null;
          if (sessionId) {
            if (!ctx.annotations.readSession(sessionId)) {
              return sendJson(res, 404, { error: 'Annotation session not found' });
            }
          } else {
            const existing = ctx.annotations.listSessions();
            sessionId = existing.length > 0 ? existing[0].id : ctx.annotations.createSession().id;
          }

          const targetSessionId = sessionId;
          const status = await captureManager.start({
            projectPath: ctx.projectPath,
            sessionId: targetSessionId,
            config: nextCfg,
            onCapture: async (buf, source) => {
              ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
              const image = ctx.annotations.addImageBuffer(targetSessionId, buf, {
                mime: 'image/png',
                source,
              });
              broadcast(ctx, 'annotations', {
                action: 'image-added',
                sessionId: targetSessionId,
                image,
                ts: Date.now(),
              });
            },
            onError: (msg) => {
              broadcast(ctx, 'annotations', {
                action: 'capture-error',
                error: msg,
                ts: Date.now(),
              });
            },
          });
          broadcast(ctx, 'annotations', {
            action: 'capture-status',
            status,
            ts: Date.now(),
          });
          return sendJson(res, 200, status);
        } catch (err) {
          const status = (err as { statusCode?: number }).statusCode || 400;
          return sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (method === 'POST' && pathname === '/api/capture/stop') {
        const status = captureManager.stop();
        for (const openCtx of projectContexts.values()) {
          broadcast(openCtx, 'annotations', {
            action: 'capture-status',
            status,
            ts: Date.now(),
          });
        }
        return sendJson(res, 200, status);
      }

      if (method === 'POST' && pathname === '/api/capture/snap') {
        const ctx = getProjectCtxOrRespond();
        if (!ctx) return;
        const body = await readBody(req);
        let sessionId =
          typeof body.sessionId === 'string' && body.sessionId.trim()
            ? validateSessionId(body.sessionId)
            : null;
        if (sessionId) {
          if (!ctx.annotations.readSession(sessionId)) {
            return sendJson(res, 404, { error: 'Annotation session not found' });
          }
        } else {
          const existing = ctx.annotations.listSessions();
          sessionId = existing.length > 0 ? existing[0].id : ctx.annotations.createSession().id;
        }

        const cfg = readCaptureConfig();
        const target =
          body.target === 'screen' || body.target === 'window'
            ? normalizeCaptureTarget(body.target)
            : cfg.target;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-snap-'));
        const tmpFile = path.join(tmpDir, 'snap.png');
        try {
          const dims = await captureNativeScreenshot(tmpFile, target);
          const buf = fs.readFileSync(tmpFile);
          ctx.suppressAnnotationsWatchUntil = Date.now() + 250;
          const image = ctx.annotations.addImageBuffer(sessionId, buf, {
            mime: 'image/png',
            width: dims.width,
            height: dims.height,
            source: `snap:${target}`,
          });
          const session = ctx.annotations.readSession(sessionId);
          broadcast(ctx, 'annotations', {
            action: 'image-added',
            sessionId,
            image,
            ts: Date.now(),
          });
          return sendJson(res, 201, { image, session });
        } catch (err) {
          return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        } finally {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // ignore cleanup errors
          }
        }
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return sendJson(res, 413, { error: err.message });
      }
      if (err instanceof BadRequestError) {
        return sendJson(res, 400, { error: err.message });
      }
      sendJson(res, 500, { error: String(err) });
    }
  });

  let closingPromise: Promise<void> | null = null;
  let onSignal: (() => void) | null = null;

  const cleanupAllContexts = () => {
    captureManager.stop();
    for (const key of [...projectContexts.keys()]) {
      closeContext(key);
    }
  };

  server.on('close', () => {
    cleanupAllContexts();
    if (registerAsSharedServer) {
      try {
        clearServerInfo(process.pid);
      } catch {
        // ignore cleanup errors
      }
    }
  });

  const close = (): Promise<void> => {
    shuttingDown = true;
    if (closingPromise) return closingPromise;
    closingPromise = new Promise<void>((resolve, reject) => {
      if (onSignal) {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
        onSignal = null;
      }

      cleanupAllContexts();
      if (registerAsSharedServer) {
        try {
          clearServerInfo(process.pid);
        } catch {
          // ignore cleanup errors
        }
      }

      const relayToClose = embeddedRelay;
      embeddedRelay = null;
      const closeRelayPromise = relayToClose ? relayToClose.close().catch(() => {}) : Promise.resolve();

      void closeRelayPromise.then(() => {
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
    });
    return closingPromise;
  };

  // Find a free port starting at preferredPort (port 0 binds an ephemeral port)
  const listenOnFreePort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE' && port !== 0) {
          resolve(listenOnFreePort(port + 1));
        } else {
          reject(err);
        }
      };
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        const addr = server.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve(boundPort);
      });
    });

  const activePort = await listenOnFreePort(preferredPort);
  const url = `http://127.0.0.1:${activePort}`;

  if (registerAsSharedServer) {
    writeServerInfo({
      pid: process.pid,
      port: activePort,
      url,
      startedAt: new Date().toISOString(),
      version: CORK_VERSION,
      buildId: CORK_BUILD_ID,
    });
    onSignal = () => {
      clearServerInfo(process.pid);
      void close().finally(() => process.exit(0));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  console.log(`\n  cork running for: ${defaultProjectPath}`);
  console.log(`  UI:      ${url}`);
  console.log(`  Backlog: ${defaultCtx.storage.dirName}/${defaultCtx.storage.backlogFilename}`);
  console.log(`  Archive: ${defaultCtx.storage.dirName}/${defaultCtx.storage.archiveFilename}\n`);

  if (openOnStart) openBrowser(url);

  const initialSyncCfg = readSyncConfig();
  if (initialSyncCfg?.autoSync) {
    void (async () => {
      try {
        for (const openCtx of projectContexts.values()) {
          openCtx.suppressSyncUntil = Date.now() + 2000;
        }
        const allRes = await syncAllProjects({ config: initialSyncCfg });
        let totalApplied = 0;
        for (const item of allRes.synced) {
          totalApplied += item.appliedCount;
          const openCtx = projectContexts.get(projectKey(item.projectPath));
          if (openCtx) {
            openCtx.suppressSyncUntil = Date.now() + 2000;
            if (item.appliedCount > 0) {
              broadcast(openCtx, 'sync', {
                file: openCtx.storage.backlogFilename,
                ts: Date.now(),
              });
            }
          }
        }
        if (
          !shuttingDown &&
          !allRes.synced.some((s) => isSameProjectPath(s.projectPath, defaultCtx.projectPath))
        ) {
          defaultCtx.suppressSyncUntil = Date.now() + 2000;
          const defRes = await syncProject(defaultCtx.projectPath, { config: initialSyncCfg });
          defaultCtx.suppressSyncUntil = Date.now() + 2000;
          totalApplied += defRes.appliedCount;
          if (defRes.appliedCount > 0) {
            broadcast(defaultCtx, 'sync', {
              file: defaultCtx.storage.backlogFilename,
              ts: Date.now(),
            });
          }
        }
        if (totalApplied > 0) {
          console.log(`  Sync:    applied ${totalApplied} mobile update(s) from relay`);
        }
      } catch (err) {
        console.warn(
          `  Sync:    startup sync skipped (${err instanceof Error ? err.message : String(err)})`
        );
      }
    })();
  }

  return {
    port: activePort,
    url,
    close,
  };
}
