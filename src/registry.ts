import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { BoardStorage, writeJsonAtomic } from './storage.js';
import {
  ProjectRegistry,
  ProjectSummary,
  RegisteredProject,
  RunningServerInfo,
} from './types.js';

/**
 * Resolve global cork config directory dynamically at call time.
 */
export function getCorkHomeDir(): string {
  return process.env.CORK_HOME || path.join(os.homedir(), '.cork');
}

function getProjectsFilePath(): string {
  return path.join(getCorkHomeDir(), 'projects.json');
}

function getServerFilePath(): string {
  return path.join(getCorkHomeDir(), 'server.json');
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveRealPathIfPossible(resolved: string): string {
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) {
      try {
        return path.join(fs.realpathSync(parent), path.basename(resolved));
      } catch {
        // Fall back to resolved path when neither target nor parent exists
      }
    }
    return resolved;
  }
}

/**
 * Normalize a project path using path.resolve (and realpath on POSIX).
 */
export function normalizeProjectPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  if (process.platform === 'win32') {
    return resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  }
  return resolveRealPathIfPossible(resolved);
}

/**
 * Compare two project paths (case-insensitive on Windows).
 */
export function isSameProjectPath(a: string, b: string): boolean {
  const normA = normalizeProjectPath(a);
  const normB = normalizeProjectPath(b);
  if (process.platform === 'win32') {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

/**
 * Read the global project registry safely without modifying disk.
 */
export function readRegistry(): ProjectRegistry {
  const filePath = getProjectsFilePath();
  if (!fs.existsSync(filePath)) {
    return { version: 1, projects: [] };
  }

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<ProjectRegistry>;
    const projects: RegisteredProject[] = Array.isArray(raw.projects)
      ? raw.projects
          .filter(
            (p): p is RegisteredProject =>
              Boolean(p && typeof p.path === 'string' && p.path.trim())
          )
          .map((p) => {
            const normalized = normalizeProjectPath(p.path);
            const entry: RegisteredProject = {
              path: normalized,
              name:
                typeof p.name === 'string' && p.name.trim()
                  ? p.name.trim()
                  : path.basename(normalized) || normalized,
              lastOpenedAt:
                typeof p.lastOpenedAt === 'string' && p.lastOpenedAt
                  ? p.lastOpenedAt
                  : new Date(0).toISOString(),
            };
            if (typeof p.projectId === 'string' && p.projectId.trim()) {
              entry.projectId = p.projectId.trim();
            }
            return entry;
          })
      : [];
    return { version: 1, projects };
  } catch {
    return { version: 1, projects: [] };
  }
}

/**
 * Register an existing directory in projects.json (updates lastOpenedAt or inserts at front).
 */
export function registerProject(dirPath: string): RegisteredProject {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error('Project path is required');
  }

  const normalized = normalizeProjectPath(dirPath.trim());
  if (!isExistingDirectory(normalized)) {
    throw new Error(`Directory does not exist: ${normalized}`);
  }

  const registry = readRegistry();
  const existingIdx = registry.projects.findIndex((p) => isSameProjectPath(p.path, normalized));
  const existingProjectId =
    existingIdx !== -1 ? registry.projects[existingIdx].projectId : undefined;
  const entry: RegisteredProject = {
    path: normalized,
    name: path.basename(normalized) || normalized,
    lastOpenedAt: new Date().toISOString(),
    ...(existingProjectId ? { projectId: existingProjectId } : {}),
  };

  if (existingIdx !== -1) {
    registry.projects[existingIdx] = entry;
  } else {
    registry.projects.unshift(entry);
  }

  writeJsonAtomic(getProjectsFilePath(), registry);
  return entry;
}

/**
 * Remove a project from projects.json only (never deletes project files on disk).
 */
export function unregisterProject(dirPath: string): boolean {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    return false;
  }

  const normalized = normalizeProjectPath(dirPath.trim());
  const registry = readRegistry();
  const next = registry.projects.filter((p) => !isSameProjectPath(p.path, normalized));
  if (next.length === registry.projects.length) {
    return false;
  }

  registry.projects = next;
  writeJsonAtomic(getProjectsFilePath(), registry);
  return true;
}

/**
 * List all registered projects with disk existence, board presence, and open task counts.
 */
export function listProjectsWithStats(): ProjectSummary[] {
  const registry = readRegistry();
  return registry.projects.map((p) => {
    const exists = isExistingDirectory(p.path);
    const hasBoard =
      exists &&
      (fs.existsSync(path.join(p.path, '.cork', 'backlog.jsonc')) ||
        fs.existsSync(path.join(p.path, '.cork', 'board.json')) ||
        fs.existsSync(path.join(p.path, '.cboard', 'backlog.jsonc')) ||
        fs.existsSync(path.join(p.path, '.cboard', 'board.json')));

    let openCount = 0;
    let unansweredQuestionCount = 0;
    if (hasBoard) {
      try {
        const board = new BoardStorage(p.path).readBoard();
        openCount = board.tasks.filter((t) => !t.done).length;
        unansweredQuestionCount = board.tasks.filter(
          (t) => !t.done && t.type === 'question' && !(t.answer || '').trim()
        ).length;
      } catch {
        openCount = 0;
        unansweredQuestionCount = 0;
      }
    }

    return {
      path: p.path,
      name: p.name,
      lastOpenedAt: p.lastOpenedAt,
      exists,
      hasBoard,
      openCount,
      unansweredQuestionCount,
      ...(p.projectId ? { projectId: p.projectId } : {}),
    };
  });
}

function slugifyIdPart(raw: string, maxLen = 120): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '');
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).replace(/[^a-z0-9]+$/, '') || cleaned.slice(0, maxLen);
}

function readGitOriginUrl(projectPath: string): string | null {
  try {
    const dotGitPath = path.join(projectPath, '.git');
    if (!fs.existsSync(dotGitPath)) return null;

    let gitConfigPath: string | null = null;
    const stat = fs.statSync(dotGitPath);
    if (stat.isDirectory()) {
      gitConfigPath = path.join(dotGitPath, 'config');
    } else if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf-8');
      const match = content.match(/^gitdir:\s*(.+)$/im);
      if (match && match[1]) {
        const gitDir = path.resolve(projectPath, match[1].trim());
        gitConfigPath = path.join(gitDir, 'config');
      }
    }

    if (!gitConfigPath || !fs.existsSync(gitConfigPath)) return null;
    const configText = fs.readFileSync(gitConfigPath, 'utf-8');
    const lines = configText.split(/\r?\n/);
    let inOriginSection = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      if (trimmed.startsWith('[')) {
        inOriginSection = /^\[remote\s+"origin"\]$/i.test(trimmed);
        continue;
      }
      if (inOriginSection) {
        const urlMatch = trimmed.match(/^url\s*=\s*(.+)$/i);
        if (urlMatch && urlMatch[1]) {
          return urlMatch[1].trim();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeGitRemoteSlug(remoteUrl: string): string {
  let repoPath = '';
  const trimmed = remoteUrl.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      repoPath = new URL(trimmed).pathname;
    } catch {
      repoPath = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, '');
    }
  } else {
    const scpMatch = trimmed.match(/^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/);
    repoPath = scpMatch ? scpMatch[1] : trimmed;
  }

  repoPath = repoPath.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '');
  return slugifyIdPart(repoPath, 120);
}

/**
 * Derive a deterministic, URL-safe projectId from git origin remote or path fallback.
 */
export function deriveProjectId(projectPath: string, existingIds?: Iterable<string>): string {
  const normalized = normalizeProjectPath(projectPath);
  const hashInput = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const pathDigest = crypto.createHash('sha256').update(hashInput).digest('hex');

  const originUrl = readGitOriginUrl(normalized);
  let baseSlug = originUrl ? normalizeGitRemoteSlug(originUrl) : '';

  if (!baseSlug) {
    const basePart = slugifyIdPart(path.basename(normalized) || 'project', 64) || 'project';
    baseSlug = `${basePart}-${pathDigest.slice(0, 6)}`;
  }

  const taken = new Set(Array.from(existingIds ?? [], (id) => id.trim().toLowerCase()).filter(Boolean));
  if (!taken.has(baseSlug.toLowerCase())) {
    return baseSlug;
  }

  const shortSuffix = pathDigest.slice(0, 4);
  const candidate = `${baseSlug.slice(0, 122).replace(/[^a-z0-9]+$/, '') || baseSlug.slice(0, 122)}-${shortSuffix}`;
  if (!taken.has(candidate.toLowerCase())) {
    return candidate;
  }

  let counter = 2;
  while (true) {
    const extra = crypto.createHash('sha256').update(`${hashInput}:${counter}`).digest('hex').slice(0, 4);
    const nextCandidate = `${baseSlug.slice(0, 122).replace(/[^a-z0-9]+$/, '') || baseSlug.slice(0, 122)}-${extra}`;
    if (!taken.has(nextCandidate.toLowerCase())) {
      return nextCandidate;
    }
    counter++;
  }
}

/**
 * Ensure the project is registered and assigned a persistent projectId in projects.json.
 */
export function ensureProjectId(dirPath: string): { project: RegisteredProject; projectId: string } {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error('Project path is required');
  }
  const normalized = normalizeProjectPath(dirPath.trim());
  if (!isExistingDirectory(normalized)) {
    throw new Error(`Directory does not exist: ${normalized}`);
  }

  const registry = readRegistry();
  const existingIdx = registry.projects.findIndex((p) => isSameProjectPath(p.path, normalized));
  if (existingIdx !== -1 && registry.projects[existingIdx].projectId) {
    const existing = registry.projects[existingIdx];
    return { project: existing, projectId: existing.projectId! };
  }

  const otherIds = registry.projects
    .filter((_, idx) => idx !== existingIdx)
    .map((p) => p.projectId)
    .filter((id): id is string => Boolean(id));

  const projectId = deriveProjectId(normalized, otherIds);
  const entry: RegisteredProject =
    existingIdx !== -1
      ? { ...registry.projects[existingIdx], projectId }
      : {
          path: normalized,
          name: path.basename(normalized) || normalized,
          lastOpenedAt: new Date().toISOString(),
          projectId,
        };

  if (existingIdx !== -1) {
    registry.projects[existingIdx] = entry;
  } else {
    registry.projects.unshift(entry);
  }

  writeJsonAtomic(getProjectsFilePath(), registry);
  return { project: entry, projectId };
}

/**
 * Read active shared server info from server.json, or null if absent/invalid.
 */
export function readServerInfo(): RunningServerInfo | null {
  const filePath = getServerFilePath();
  if (!fs.existsSync(filePath)) {
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<RunningServerInfo>;
    if (
      typeof raw.pid === 'number' &&
      Number.isFinite(raw.pid) &&
      raw.pid > 0 &&
      typeof raw.port === 'number' &&
      Number.isFinite(raw.port) &&
      raw.port > 0 &&
      typeof raw.url === 'string' &&
      raw.url.trim().length > 0 &&
      typeof raw.startedAt === 'string'
    ) {
      return {
        pid: raw.pid,
        port: raw.port,
        url: raw.url,
        startedAt: raw.startedAt,
        ...(typeof raw.version === 'string' && raw.version.trim()
          ? { version: raw.version.trim() }
          : {}),
        ...(typeof raw.buildId === 'string' && raw.buildId.trim()
          ? { buildId: raw.buildId.trim() }
          : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist running shared server metadata atomically to server.json.
 */
export function writeServerInfo(info: RunningServerInfo): void {
  writeJsonAtomic(getServerFilePath(), info);
}

/**
 * Remove server.json if present (and matching expectedPid when supplied).
 */
export function clearServerInfo(expectedPid?: number): void {
  const filePath = getServerFilePath();
  if (!fs.existsSync(filePath)) {
    return;
  }

  if (expectedPid !== undefined) {
    const current = readServerInfo();
    if (current && current.pid !== expectedPid) {
      return;
    }
  }

  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Probe the running shared server via /api/health; clears stale server.json if unreachable.
 */
export function probeRunningServer(timeoutMs = 600): Promise<RunningServerInfo | null> {
  const info = readServerInfo();
  if (!info) {
    return Promise.resolve(null);
  }

  let healthUrl: URL;
  try {
    healthUrl = new URL('/api/health', info.url);
  } catch {
    clearServerInfo(info.pid);
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RunningServerInfo | null) => {
      if (settled) return;
      settled = true;
      if (!result) {
        clearServerInfo(info.pid);
      }
      resolve(result);
    };

    const req = http.get(
      healthUrl,
      { agent: false, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return finish(null);
          }
          try {
            const data = JSON.parse(body) as {
              ok?: unknown;
              service?: unknown;
              pid?: unknown;
              version?: unknown;
              buildId?: unknown;
            };
            if (data.ok === true && data.service === 'cork') {
              const livePid =
                typeof data.pid === 'number' && Number.isInteger(data.pid) && data.pid > 0
                  ? data.pid
                  : info.pid;
              const liveVersion =
                typeof data.version === 'string' && data.version.trim()
                  ? data.version.trim()
                  : info.version;
              const liveBuildId =
                typeof data.buildId === 'string' && data.buildId.trim()
                  ? data.buildId.trim()
                  : info.buildId;
              return finish({
                ...info,
                pid: livePid,
                ...(liveVersion ? { version: liveVersion } : {}),
                ...(liveBuildId ? { buildId: liveBuildId } : {}),
              });
            }
          } catch {
            // invalid JSON
          }
          finish(null);
        });
        res.on('error', () => finish(null));
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => {
      finish(null);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Terminate a previously started shared cork server process and clear server.json.
 */
export async function stopRunningServer(
  info: RunningServerInfo,
  timeoutMs = 2000
): Promise<boolean> {
  if (!Number.isInteger(info.pid) || info.pid <= 0 || info.pid === process.pid) {
    return false;
  }

  try {
    process.kill(info.pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') {
      clearServerInfo(info.pid);
      return true;
    }
    return false;
  }

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() <= deadline) {
    await sleep(50);
    try {
      process.kill(info.pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') {
        await sleep(50);
        clearServerInfo(info.pid);
        return true;
      }
      return false;
    }
  }

  return false;
}
