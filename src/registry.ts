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

/**
 * Normalize a project path using path.resolve.
 */
export function normalizeProjectPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  if (process.platform === 'win32') {
    return resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  }
  return resolved;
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
            return {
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
  const entry: RegisteredProject = {
    path: normalized,
    name: path.basename(normalized) || normalized,
    lastOpenedAt: new Date().toISOString(),
  };

  const existingIdx = registry.projects.findIndex((p) => isSameProjectPath(p.path, normalized));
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
    };
  });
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
            const data = JSON.parse(body) as { ok?: unknown; service?: unknown };
            if (data.ok === true && data.service === 'cork') {
              return finish(info);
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
