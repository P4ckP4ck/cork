import fs from 'node:fs';
import path from 'node:path';
import {
  ensureProjectId,
  getCorkHomeDir,
  listProjectsWithStats,
  normalizeProjectPath,
} from './registry.js';
import { BoardStorage, writeJsonAtomic } from './storage.js';
import {
  ActiveBoard,
  AddTaskOpPayload,
  CompleteTaskOpPayload,
  DeleteTaskOpPayload,
  Priority,
  ProjectSummary,
  ProjectSyncResult,
  ProjectSyncState,
  RelayProjectSnapshot,
  RelayStateResponse,
  SyncAllResult,
  SyncConfig,
  SyncOperation,
  SyncStateStore,
  UpdateTaskOpPayload,
} from './types.js';

const SYNC_TIMEOUT_MS = 10_000;
const MAX_APPLIED_OP_IDS = 500;
const MAX_TEMP_ID_MAP_ENTRIES = 200;

function getSyncConfigPath(): string {
  return path.join(getCorkHomeDir(), 'sync.json');
}

function getSyncStatePath(): string {
  return path.join(getCorkHomeDir(), 'sync-state.json');
}

export function normalizeRelayUrl(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Relay URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid relay URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Relay URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function buildPairingUrl(relayUrl: string, token: string): string {
  const normalized = normalizeRelayUrl(relayUrl);
  return `${normalized}/#pair=${encodeURIComponent(token.trim())}`;
}

export function readSyncConfig(): SyncConfig | null {
  const filePath = getSyncConfigPath();
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<SyncConfig>;
    if (typeof raw.relayUrl !== 'string' || typeof raw.token !== 'string') {
      return null;
    }
    const relayUrl = normalizeRelayUrl(raw.relayUrl);
    const token = raw.token.trim();
    if (!token) return null;
    return {
      version: 1,
      relayUrl,
      token,
      autoSync: raw.autoSync !== false,
    };
  } catch {
    return null;
  }
}

export function writeSyncConfig(config: SyncConfig): SyncConfig {
  const clean: SyncConfig = {
    version: 1,
    relayUrl: normalizeRelayUrl(config.relayUrl),
    token: config.token.trim(),
    autoSync: Boolean(config.autoSync),
  };
  if (!clean.token) {
    throw new Error('Sync token is required');
  }
  const filePath = getSyncConfigPath();
  writeJsonAtomic(filePath, clean);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }
  return clean;
}

export function clearSyncConfig(): boolean {
  const filePath = getSyncConfigPath();
  if (!fs.existsSync(filePath)) {
    return false;
  }
  fs.unlinkSync(filePath);
  return true;
}

export function readSyncState(): SyncStateStore {
  const filePath = getSyncStatePath();
  if (!fs.existsSync(filePath)) {
    return { version: 1, projects: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<SyncStateStore>;
    const projects: Record<string, ProjectSyncState> = {};
    if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
      for (const [key, entry] of Object.entries(raw.projects)) {
        if (!entry || typeof entry !== 'object') continue;
        const tempIdMap: Record<string, string> = {};
        if (entry.tempIdMap && typeof entry.tempIdMap === 'object') {
          for (const [tmp, real] of Object.entries(entry.tempIdMap)) {
            if (typeof tmp === 'string' && typeof real === 'string') {
              tempIdMap[tmp] = real;
            }
          }
        }
        projects[key] = {
          projectId: typeof entry.projectId === 'string' && entry.projectId ? entry.projectId : key,
          lastSyncedAt: typeof entry.lastSyncedAt === 'string' ? entry.lastSyncedAt : '',
          appliedOpIds: Array.isArray(entry.appliedOpIds)
            ? entry.appliedOpIds.filter((id): id is string => typeof id === 'string')
            : [],
          tempIdMap,
        };
      }
    }
    return { version: 1, projects };
  } catch {
    return { version: 1, projects: {} };
  }
}

export function writeSyncState(state: SyncStateStore): SyncStateStore {
  const filePath = getSyncStatePath();
  writeJsonAtomic(filePath, state);
  return state;
}

export class RelayRequestError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class RelayClient {
  public readonly relayUrl: string;
  private readonly token: string;

  constructor(relayUrl: string, token: string) {
    this.relayUrl = normalizeRelayUrl(relayUrl);
    this.token = token.trim();
    if (!this.token) {
      throw new Error('Relay token is required');
    }
  }

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${this.relayUrl}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const msg =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Relay responded with HTTP ${res.status}`;
      throw new RelayRequestError(msg, res.status);
    }

    return parsed as T;
  }

  public async fetchState(): Promise<RelayStateResponse> {
    return this.request<RelayStateResponse>('GET', '/api/state');
  }

  public async pushSnapshot(snapshot: RelayProjectSnapshot): Promise<void> {
    await this.request('PUT', `/api/snapshots/${encodeURIComponent(snapshot.projectId)}`, snapshot);
  }

  public async deleteSnapshot(projectId: string): Promise<void> {
    await this.request('DELETE', `/api/snapshots/${encodeURIComponent(projectId)}`);
  }

  public async pushOps(ops: SyncOperation[]): Promise<void> {
    await this.request('POST', '/api/ops', { ops });
  }

  public async ackOps(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    await this.request('POST', '/api/ops/ack', { opIds });
  }

  public async retractOp(opId: string): Promise<boolean> {
    try {
      await this.request('DELETE', `/api/ops/${encodeURIComponent(opId)}`);
      return true;
    } catch (err) {
      if (err instanceof RelayRequestError && err.status === 404) {
        return false;
      }
      throw err;
    }
  }
}

function resolveCategoryInput(
  board: ActiveBoard,
  categoryId?: string,
  categoryName?: string
): string | undefined {
  if (categoryId) {
    const byId = board.categories.find(
      (c) => c.id.toLowerCase() === categoryId.trim().toLowerCase()
    );
    if (byId) return byId.id;
  }
  if (categoryName) {
    const byName = board.categories.find(
      (c) => c.name.toLowerCase() === categoryName.trim().toLowerCase()
    );
    if (byName) return byName.id;
  }
  return categoryId || categoryName;
}

function normalizePriority(value: unknown): Priority | undefined {
  if (value === 'low' || value === 'normal' || value === 'high') {
    return value;
  }
  return undefined;
}

function rememberAppliedOp(state: ProjectSyncState, opId: string): void {
  if (!state.appliedOpIds.includes(opId)) {
    state.appliedOpIds.push(opId);
    if (state.appliedOpIds.length > MAX_APPLIED_OP_IDS) {
      state.appliedOpIds = state.appliedOpIds.slice(-MAX_APPLIED_OP_IDS);
    }
  }
}

function rememberTempIdMapping(state: ProjectSyncState, tempId: string, realId: string): void {
  state.tempIdMap[tempId] = realId;
  const entries = Object.entries(state.tempIdMap);
  if (entries.length > MAX_TEMP_ID_MAP_ENTRIES) {
    state.tempIdMap = Object.fromEntries(entries.slice(-MAX_TEMP_ID_MAP_ENTRIES));
  }
}

export interface ApplyOpsOutcome {
  appliedCount: number;
  skippedCount: number;
  ackIds: string[];
  warnings: string[];
}

/**
 * Deterministically apply pending mobile operations to local BoardStorage.
 * Updates `state` in place (appliedOpIds and tempIdMap).
 */
export function applyOperationsLocally(
  storage: BoardStorage,
  ops: SyncOperation[],
  state: ProjectSyncState
): ApplyOpsOutcome {
  const sorted = [...ops].sort((a, b) => {
    const timeCmp = String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    if (timeCmp !== 0) return timeCmp;
    return String(a.opId || '').localeCompare(String(b.opId || ''));
  });

  const appliedSet = new Set(state.appliedOpIds);
  const ackIds: string[] = [];
  const warnings: string[] = [];
  let appliedCount = 0;
  let skippedCount = 0;

  for (const op of sorted) {
    if (!op || typeof op.opId !== 'string' || !op.opId) continue;

    if (appliedSet.has(op.opId)) {
      ackIds.push(op.opId);
      continue;
    }

    switch (op.type) {
      case 'ADD_TASK': {
        const payload = (op.payload || {}) as AddTaskOpPayload;
        const title = typeof payload.title === 'string' ? payload.title.trim() : '';
        if (!title) {
          skippedCount++;
          warnings.push(`Skipped ADD_TASK (${op.opId}): empty title.`);
          break;
        }
        const board = storage.readBoard();
        const category = resolveCategoryInput(board, payload.categoryId, payload.categoryName);
        const task = storage.addTask({
          title,
          category,
          priority: normalizePriority(payload.priority) || 'normal',
          description: typeof payload.description === 'string' ? payload.description : '',
          createdBy: 'human',
        });
        if (typeof payload.tempId === 'string' && payload.tempId) {
          rememberTempIdMapping(state, payload.tempId, task.id);
        }
        appliedCount++;
        break;
      }

      case 'UPDATE_TASK': {
        const payload = (op.payload || {}) as UpdateTaskOpPayload;
        const targetId =
          typeof payload.taskId === 'string'
            ? state.tempIdMap[payload.taskId] ?? payload.taskId
            : '';
        if (!targetId) {
          skippedCount++;
          warnings.push(`Skipped UPDATE_TASK (${op.opId}): missing taskId.`);
          break;
        }
        const board = storage.readBoard();
        const hasCategoryUpdate =
          payload.categoryId !== undefined || payload.categoryName !== undefined;
        const category = hasCategoryUpdate
          ? resolveCategoryInput(board, payload.categoryId, payload.categoryName)
          : undefined;
        const updated = storage.updateTask(targetId, {
          title: typeof payload.title === 'string' ? payload.title : undefined,
          description: typeof payload.description === 'string' ? payload.description : undefined,
          priority: normalizePriority(payload.priority),
          category,
          done: typeof payload.done === 'boolean' ? payload.done : undefined,
        });
        if (!updated) {
          skippedCount++;
          warnings.push(
            `Skipped UPDATE_TASK (${op.opId}): task ${targetId} not found in active backlog.`
          );
          break;
        }
        appliedCount++;
        break;
      }

      case 'COMPLETE_TASK': {
        const payload = (op.payload || {}) as CompleteTaskOpPayload;
        const targetId =
          typeof payload.taskId === 'string'
            ? state.tempIdMap[payload.taskId] ?? payload.taskId
            : '';
        if (!targetId) {
          skippedCount++;
          warnings.push(`Skipped COMPLETE_TASK (${op.opId}): missing taskId.`);
          break;
        }
        const updated = storage.updateTask(targetId, { done: true });
        if (!updated) {
          skippedCount++;
          warnings.push(
            `Skipped COMPLETE_TASK (${op.opId}): task ${targetId} not found in active backlog.`
          );
          break;
        }
        if (!payload.keep) {
          storage.archiveDoneTasks('human', targetId);
        }
        appliedCount++;
        break;
      }

      case 'DELETE_TASK': {
        const payload = (op.payload || {}) as DeleteTaskOpPayload;
        const targetId =
          typeof payload.taskId === 'string'
            ? state.tempIdMap[payload.taskId] ?? payload.taskId
            : '';
        if (!targetId) {
          skippedCount++;
          warnings.push(`Skipped DELETE_TASK (${op.opId}): missing taskId.`);
          break;
        }
        const ok = storage.deleteTask(targetId);
        if (!ok) {
          skippedCount++;
          warnings.push(`Skipped DELETE_TASK (${op.opId}): task ${targetId} not found.`);
          break;
        }
        appliedCount++;
        break;
      }

      default: {
        skippedCount++;
        warnings.push(`Skipped unknown operation type "${String((op as SyncOperation).type)}" (${op.opId}).`);
      }
    }

    appliedSet.add(op.opId);
    rememberAppliedOp(state, op.opId);
    ackIds.push(op.opId);
  }

  return { appliedCount, skippedCount, ackIds, warnings };
}

export interface SyncProjectOptions {
  pushOnly?: boolean;
  pullOnly?: boolean;
  prefetchedState?: RelayStateResponse;
  config?: SyncConfig;
}

export async function syncProject(
  projectPath: string,
  options: SyncProjectOptions = {}
): Promise<ProjectSyncResult> {
  const config = options.config ?? readSyncConfig();
  if (!config) {
    throw new Error(
      'Sync is not configured. Run "cork sync setup --url <relay-url> --token <token>" first.'
    );
  }

  const normalizedPath = normalizeProjectPath(projectPath);
  const { project, projectId } = ensureProjectId(normalizedPath);
  const storage = new BoardStorage(project.path);
  storage.ensureInitialized();

  const client = new RelayClient(config.relayUrl, config.token);
  const syncState = readSyncState();
  const projState: ProjectSyncState = syncState.projects[projectId] ?? {
    projectId,
    lastSyncedAt: '',
    appliedOpIds: [],
    tempIdMap: {},
  };

  let appliedCount = 0;
  let skippedCount = 0;
  let ackedCount = 0;
  let pushed = false;
  let warnings: string[] = [];

  if (!options.pushOnly) {
    const relayState = options.prefetchedState ?? (await client.fetchState());
    const projectOps = (relayState.pendingOps || []).filter((op) => op.projectId === projectId);
    if (projectOps.length > 0) {
      const outcome = applyOperationsLocally(storage, projectOps, projState);
      appliedCount = outcome.appliedCount;
      skippedCount = outcome.skippedCount;
      warnings = outcome.warnings;

      // Persist applied opIds & tempIdMap BEFORE ACKing on relay for crash-safe idempotency
      projState.lastSyncedAt = new Date().toISOString();
      syncState.projects[projectId] = projState;
      writeSyncState(syncState);

      if (outcome.ackIds.length > 0) {
        await client.ackOps(outcome.ackIds);
        ackedCount = outcome.ackIds.length;
      }
    }
  }

  if (!options.pullOnly) {
    const board = storage.readBoard();
    await client.pushSnapshot({
      projectId,
      projectName: project.name,
      syncedAt: new Date().toISOString(),
      board,
    });
    pushed = true;
  }

  projState.lastSyncedAt = new Date().toISOString();
  syncState.projects[projectId] = projState;
  writeSyncState(syncState);

  return {
    projectId,
    projectPath: project.path,
    projectName: project.name,
    appliedCount,
    skippedCount,
    ackedCount,
    pushed,
    warnings,
  };
}

export async function syncAllProjects(
  options: Omit<SyncProjectOptions, 'prefetchedState'> = {}
): Promise<SyncAllResult> {
  const config = options.config ?? readSyncConfig();
  if (!config) {
    throw new Error(
      'Sync is not configured. Run "cork sync setup --url <relay-url> --token <token>" first.'
    );
  }

  const client = new RelayClient(config.relayUrl, config.token);
  const prefetchedState = options.pushOnly ? undefined : await client.fetchState();

  const projects = listProjectsWithStats();
  const synced: ProjectSyncResult[] = [];
  const skippedMissing: string[] = [];
  const errors: Array<{ projectPath: string; error: string }> = [];

  for (const p of projects) {
    if (!p.exists) {
      skippedMissing.push(p.path);
      continue;
    }
    if (!p.hasBoard) {
      continue;
    }
    try {
      const result = await syncProject(p.path, {
        ...options,
        prefetchedState,
        config,
      });
      synced.push(result);
    } catch (err) {
      errors.push({
        projectPath: p.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { synced, skippedMissing, errors };
}

export async function setupSync(
  relayUrl: string,
  token: string,
  autoSync = true
): Promise<{
  config: SyncConfig;
  state: RelayStateResponse;
  pairingUrl: string;
}> {
  const normalizedUrl = normalizeRelayUrl(relayUrl);
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    throw new Error('Sync token is required');
  }

  const client = new RelayClient(normalizedUrl, trimmedToken);
  const state = await client.fetchState();
  const config = writeSyncConfig({
    version: 1,
    relayUrl: normalizedUrl,
    token: trimmedToken,
    autoSync,
  });

  return {
    config,
    state,
    pairingUrl: buildPairingUrl(config.relayUrl, config.token),
  };
}

export interface SyncStatusReport {
  configured: boolean;
  config: {
    relayUrl: string;
    autoSync: boolean;
  } | null;
  relayReachable: boolean;
  relayError?: string;
  remoteProjectCount: number;
  pendingOpsTotal: number;
  projects: Array<
    ProjectSummary & {
      lastSyncedAt: string | null;
      pendingOpsCount: number;
    }
  >;
}

export async function getSyncStatus(): Promise<SyncStatusReport> {
  const config = readSyncConfig();
  const syncState = readSyncState();
  const localProjects = listProjectsWithStats();

  let relayReachable = false;
  let relayError: string | undefined;
  let remoteProjectCount = 0;
  let pendingOpsTotal = 0;
  const pendingByProject = new Map<string, number>();

  if (config) {
    try {
      const client = new RelayClient(config.relayUrl, config.token);
      const state = await client.fetchState();
      relayReachable = true;
      remoteProjectCount = Array.isArray(state.projects) ? state.projects.length : 0;
      const ops = Array.isArray(state.pendingOps) ? state.pendingOps : [];
      pendingOpsTotal = ops.length;
      for (const op of ops) {
        pendingByProject.set(op.projectId, (pendingByProject.get(op.projectId) ?? 0) + 1);
      }
    } catch (err) {
      relayError = err instanceof Error ? err.message : String(err);
    }
  }

  const projects = localProjects.map((p) => {
    const pState = p.projectId ? syncState.projects[p.projectId] : undefined;
    return {
      ...p,
      lastSyncedAt: pState?.lastSyncedAt || null,
      pendingOpsCount: p.projectId ? (pendingByProject.get(p.projectId) ?? 0) : 0,
    };
  });

  return {
    configured: Boolean(config),
    config: config
      ? {
          relayUrl: config.relayUrl,
          autoSync: config.autoSync,
        }
      : null,
    relayReachable,
    ...(relayError ? { relayError } : {}),
    remoteProjectCount,
    pendingOpsTotal,
    projects,
  };
}
