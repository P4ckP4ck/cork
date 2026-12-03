import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  decryptJsonPayload,
  encryptJsonPayload,
  generateEncryptionKey,
  isEncryptedEnvelope,
  normalizeEncryptionKey,
} from './crypto.js';
import {
  ensureProjectId,
  getCorkHomeDir,
  listProjectsWithStats,
  normalizeProjectPath,
} from './registry.js';
import {
  BoardStorage,
  normalizeBlastRadius,
  normalizeOptionalText,
  normalizePriority,
  normalizeStage,
  normalizeStringList,
  writeJsonAtomic,
} from './storage.js';
import {
  ActiveBoard,
  AddCategoryOpPayload,
  AddTaskOpPayload,
  CardType,
  CompleteTaskOpPayload,
  DeleteTaskOpPayload,
  ProjectSummary,
  ProjectSyncResult,
  ProjectSyncState,
  RelayProjectSnapshot,
  RelayStateResponse,
  SyncAllResult,
  SyncConfig,
  SyncOperation,
  SyncProvider,
  SyncStateStore,
  UpdateTaskOpPayload,
} from './types.js';

const execFileAsync = promisify(execFile);

const SYNC_TIMEOUT_MS = 10_000;
const MAX_APPLIED_OP_IDS = 500;
const MAX_TEMP_ID_MAP_ENTRIES = 200;

export const DEFAULT_GITHUB_PWA_URL = 'https://p4ckp4ck.github.io/cork';
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com';
const GIST_DESCRIPTION = 'cork-mobile-sync';
const GIST_SNAPSHOTS_FILE = 'cork-snapshots.json';
const GIST_OPS_FILE = 'cork-ops.json';
export const GIST_SNAPSHOTS_AAD = 'cork-e2e-v1:cork-snapshots.json';
export const GIST_OPS_AAD = 'cork-e2e-v1:cork-ops.json';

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

export function buildGitHubPairingUrl(
  pwaUrl: string,
  token: string,
  gistId: string,
  apiBaseUrl?: string,
  encryptionKey?: string
): string {
  const normalizedPwa = normalizeRelayUrl(pwaUrl || DEFAULT_GITHUB_PWA_URL);
  const parts = [
    `pair-gh=${encodeURIComponent(token.trim())}`,
    `gist=${encodeURIComponent(gistId.trim())}`,
  ];
  if (encryptionKey && encryptionKey.trim()) {
    parts.push(`ek=${encodeURIComponent(encryptionKey.trim())}`);
  }
  if (apiBaseUrl && apiBaseUrl.trim()) {
    parts.push(`api=${encodeURIComponent(normalizeRelayUrl(apiBaseUrl))}`);
  }
  return `${normalizedPwa}/#${parts.join('&')}`;
}

export function buildConfigPairingUrl(config: SyncConfig): string {
  if (config.provider === 'github-gist') {
    if (!config.gistId) {
      throw new Error('GitHub Gist sync config is missing gistId');
    }
    return buildGitHubPairingUrl(
      config.pwaUrl || DEFAULT_GITHUB_PWA_URL,
      config.token,
      config.gistId,
      config.apiBaseUrl,
      config.encryptionKey
    );
  }
  return buildPairingUrl(config.relayUrl, config.token);
}

export function parseSyncSetupInput(raw: string): {
  provider?: SyncProvider;
  relayUrl?: string;
  token?: string;
  gistId?: string;
  apiBaseUrl?: string;
  encryptionKey?: string;
} {
  const text = String(raw || '').trim();
  if (!text) return {};

  // Check if it looks like a pairing URL or fragment (#pair=... or #pair-gh=...)
  if (text.includes('#pair-gh=')) {
    const hashIdx = text.indexOf('#');
    const baseUrl = hashIdx > 0 ? text.slice(0, hashIdx) : '';
    const params = new URLSearchParams(text.slice(hashIdx + 1));
    const token = params.get('pair-gh')?.trim() || undefined;
    const gistId = params.get('gist')?.trim() || undefined;
    const apiBaseUrl = params.get('api')?.trim() || undefined;
    const encryptionKey = (params.get('ek') || params.get('key'))?.trim() || undefined;
    return {
      provider: 'github-gist',
      token,
      gistId,
      apiBaseUrl,
      encryptionKey,
      ...(baseUrl ? { relayUrl: baseUrl } : {}),
    };
  }

  if (text.includes('#pair=')) {
    const hashIdx = text.indexOf('#');
    const baseUrl = hashIdx > 0 ? text.slice(0, hashIdx).replace(/\/+$/, '') : '';
    const params = new URLSearchParams(text.slice(hashIdx + 1));
    const token = params.get('pair')?.trim() || undefined;
    const urlParam = params.get('url')?.trim() || undefined;
    return {
      provider: 'relay',
      relayUrl: urlParam || baseUrl || undefined,
      token,
    };
  }

  // Check if it looks like a CLI command: cork sync setup ...
  if (/\bsync\s+setup\b/i.test(text) || /--(url|token|github|gist|key)\b/i.test(text)) {
    const urlMatch = text.match(/(?:--url|-u)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    const tokenMatch = text.match(/(?:--token|-t)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    const gistMatch = text.match(/(?:--gist|-g)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    const keyMatch = text.match(/(?:--key|-k)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
    const isGithub = /(?:^|\s)--github(?:\s|$)/i.test(text);
    const relayUrl = (urlMatch?.[1] || urlMatch?.[2] || urlMatch?.[3])?.trim();
    const token = (tokenMatch?.[1] || tokenMatch?.[2] || tokenMatch?.[3])?.trim();
    const gistId = (gistMatch?.[1] || gistMatch?.[2] || gistMatch?.[3])?.trim();
    const encryptionKey = (keyMatch?.[1] || keyMatch?.[2] || keyMatch?.[3])?.trim();
    return {
      provider: isGithub || gistId ? 'github-gist' : relayUrl ? 'relay' : undefined,
      relayUrl,
      token,
      gistId,
      encryptionKey,
    };
  }

  // Plain URL
  if (/^https?:\/\//i.test(text)) {
    return { provider: 'relay', relayUrl: text.replace(/\/+$/, '') };
  }

  return {};
}

export function readSyncConfig(): SyncConfig | null {
  const filePath = getSyncConfigPath();
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<SyncConfig>;
    if (typeof raw.token !== 'string' || !raw.token.trim()) {
      return null;
    }
    const token = raw.token.trim();
    const provider: SyncProvider = raw.provider === 'github-gist' ? 'github-gist' : 'relay';

    if (provider === 'github-gist') {
      const gistId = typeof raw.gistId === 'string' ? raw.gistId.trim() : '';
      if (!gistId) return null;
      const relayUrl =
        typeof raw.relayUrl === 'string' && raw.relayUrl.trim()
          ? normalizeRelayUrl(raw.relayUrl)
          : `https://gist.github.com/${gistId}`;
      const pwaUrl =
        typeof raw.pwaUrl === 'string' && raw.pwaUrl.trim()
          ? normalizeRelayUrl(raw.pwaUrl)
          : DEFAULT_GITHUB_PWA_URL;
      const apiBaseUrl =
        typeof raw.apiBaseUrl === 'string' && raw.apiBaseUrl.trim()
          ? normalizeRelayUrl(raw.apiBaseUrl)
          : undefined;
      const githubUser =
        typeof raw.githubUser === 'string' && raw.githubUser.trim()
          ? raw.githubUser.trim()
          : undefined;
      let encryptionKey: string | undefined;
      if (typeof raw.encryptionKey === 'string' && raw.encryptionKey.trim()) {
        try {
          encryptionKey = normalizeEncryptionKey(raw.encryptionKey);
        } catch {
          return null;
        }
      }
      return {
        version: 1,
        provider: 'github-gist',
        relayUrl,
        token,
        autoSync: raw.autoSync !== false,
        gistId,
        ...(githubUser ? { githubUser } : {}),
        pwaUrl,
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        ...(encryptionKey ? { encryptionKey } : {}),
      };
    }

    if (typeof raw.relayUrl !== 'string') {
      return null;
    }
    const relayUrl = normalizeRelayUrl(raw.relayUrl);
    return {
      version: 1,
      provider: 'relay',
      relayUrl,
      token,
      autoSync: raw.autoSync !== false,
    };
  } catch {
    return null;
  }
}

export function writeSyncConfig(config: SyncConfig): SyncConfig {
  const provider: SyncProvider = config.provider === 'github-gist' ? 'github-gist' : 'relay';
  const token = config.token.trim();
  if (!token) {
    throw new Error('Sync token is required');
  }

  let clean: SyncConfig;
  if (provider === 'github-gist') {
    const gistId = typeof config.gistId === 'string' ? config.gistId.trim() : '';
    if (!gistId) {
      throw new Error('GitHub Gist ID is required');
    }
    const relayUrl =
      typeof config.relayUrl === 'string' && config.relayUrl.trim()
        ? normalizeRelayUrl(config.relayUrl)
        : `https://gist.github.com/${gistId}`;
    const pwaUrl =
      typeof config.pwaUrl === 'string' && config.pwaUrl.trim()
        ? normalizeRelayUrl(config.pwaUrl)
        : DEFAULT_GITHUB_PWA_URL;
    const apiBaseUrl =
      typeof config.apiBaseUrl === 'string' && config.apiBaseUrl.trim()
        ? normalizeRelayUrl(config.apiBaseUrl)
        : undefined;
    const githubUser =
      typeof config.githubUser === 'string' && config.githubUser.trim()
        ? config.githubUser.trim()
        : undefined;
    const encryptionKey =
      typeof config.encryptionKey === 'string' && config.encryptionKey.trim()
        ? normalizeEncryptionKey(config.encryptionKey)
        : undefined;

    clean = {
      version: 1,
      provider: 'github-gist',
      relayUrl,
      token,
      autoSync: Boolean(config.autoSync),
      gistId,
      ...(githubUser ? { githubUser } : {}),
      pwaUrl,
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(encryptionKey ? { encryptionKey } : {}),
    };
  } else {
    clean = {
      version: 1,
      provider: 'relay',
      relayUrl: normalizeRelayUrl(config.relayUrl),
      token,
      autoSync: Boolean(config.autoSync),
    };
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

export interface SyncBackendClient {
  fetchState(): Promise<RelayStateResponse>;
  pushSnapshot(snapshot: RelayProjectSnapshot): Promise<void>;
  pushSnapshots?(snapshots: RelayProjectSnapshot[]): Promise<void>;
  deleteSnapshot(projectId: string): Promise<void>;
  pushOps(ops: SyncOperation[]): Promise<void>;
  ackOps(opIds: string[]): Promise<void>;
  retractOp(opId: string): Promise<boolean>;
}

export class RelayClient implements SyncBackendClient {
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
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as { error: unknown }).error === 'string'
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

interface GitHubGistFile {
  filename?: string;
  content?: string;
  truncated?: boolean;
  raw_url?: string;
}

interface GitHubGistResponse {
  id: string;
  html_url?: string;
  description?: string | null;
  public?: boolean;
  files?: Record<string, GitHubGistFile | null>;
}

interface GistSnapshotsDoc {
  version: 1;
  projects: Record<string, RelayProjectSnapshot>;
}

interface GistOpsDoc {
  version: 1;
  pendingOps: SyncOperation[];
}

function normalizeSnapshotsParsed(parsed: unknown): GistSnapshotsDoc {
  const doc = (parsed && typeof parsed === 'object' ? parsed : {}) as Partial<GistSnapshotsDoc>;
  const projects: Record<string, RelayProjectSnapshot> = {};
  if (doc.projects && typeof doc.projects === 'object' && !Array.isArray(doc.projects)) {
    for (const [id, snap] of Object.entries(doc.projects)) {
      if (snap && typeof snap === 'object' && snap.board) {
        projects[id] = snap;
      }
    }
  }
  return { version: 1, projects };
}

function normalizeOpsParsed(parsed: unknown): GistOpsDoc {
  const doc = (parsed && typeof parsed === 'object' ? parsed : {}) as Partial<GistOpsDoc>;
  const pendingOps = Array.isArray(doc.pendingOps)
    ? doc.pendingOps.filter((op) => Boolean(op && typeof op.opId === 'string'))
    : [];
  return { version: 1, pendingOps };
}

function inspectGistFileRaw(raw: string | null): {
  kind: 'missing' | 'encrypted' | 'plaintext';
  parsed: unknown;
} {
  if (!raw || !raw.trim()) {
    return { kind: 'missing', parsed: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'missing', parsed: null };
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'corkEncrypted' in parsed) {
    return { kind: 'encrypted', parsed };
  }
  return { kind: 'plaintext', parsed };
}

export class GitHubGistClient implements SyncBackendClient {
  public readonly gistId: string;
  public readonly apiBaseUrl: string;
  public readonly encrypted: boolean;
  private readonly token: string;
  private readonly encryptionKey?: string;

  constructor(token: string, gistId: string, apiBaseUrl?: string, encryptionKey?: string) {
    this.token = token.trim();
    this.gistId = gistId.trim();
    if (!this.token) {
      throw new Error('GitHub token is required');
    }
    if (!this.gistId) {
      throw new Error('GitHub Gist ID is required');
    }
    this.apiBaseUrl = normalizeRelayUrl(
      apiBaseUrl || process.env.CORK_GITHUB_API_URL || DEFAULT_GITHUB_API_URL
    );
    this.encryptionKey =
      typeof encryptionKey === 'string' && encryptionKey.trim()
        ? normalizeEncryptionKey(encryptionKey)
        : undefined;
    this.encrypted = Boolean(this.encryptionKey);
  }

  private decodeDoc(raw: string | null, aad: string): unknown {
    const inspected = inspectGistFileRaw(raw);
    if (inspected.kind === 'missing') {
      return null;
    }
    if (inspected.kind === 'encrypted') {
      if (!isEncryptedEnvelope(inspected.parsed)) {
        throw new RelayRequestError('Unsupported encrypted GitHub Gist format.', 400);
      }
      if (!this.encryptionKey) {
        throw new RelayRequestError(
          'This GitHub Gist is end-to-end encrypted. Provide the encryption key (--key) or paste the full pairing link.',
          400
        );
      }
      try {
        return decryptJsonPayload(inspected.parsed, this.encryptionKey, aad);
      } catch {
        throw new RelayRequestError(
          'Failed to decrypt GitHub Gist data (encryption key mismatch or corrupted payload).',
          400
        );
      }
    }
    return inspected.parsed;
  }

  private encodeDoc(doc: unknown, aad: string): string {
    if (this.encryptionKey) {
      return encryptJsonPayload(doc, this.encryptionKey, aad);
    }
    return JSON.stringify(doc, null, 2);
  }

  private headers(hasBody = false): Record<string, string> {
    const h: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cork-cli',
    };
    if (hasBody) {
      h['Content-Type'] = 'application/json';
    }
    return h;
  }

  private async apiRequest<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.apiBaseUrl}${route}`, {
      method,
      headers: this.headers(body !== undefined),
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
      const ghMsg =
        parsed &&
        typeof parsed === 'object' &&
        'message' in parsed &&
        typeof (parsed as { message: unknown }).message === 'string'
          ? (parsed as { message: string }).message
          : `GitHub API responded with HTTP ${res.status}`;
      const hint =
        res.status === 401
          ? 'GitHub token is invalid or expired.'
          : res.status === 404
            ? `GitHub Gist "${this.gistId}" not found (verify Gist ID and token "gist" scope).`
            : ghMsg;
      throw new RelayRequestError(hint, res.status);
    }

    return parsed as T;
  }

  private async getGist(): Promise<GitHubGistResponse> {
    return this.apiRequest<GitHubGistResponse>('GET', `/gists/${encodeURIComponent(this.gistId)}`);
  }

  private async patchFiles(files: Record<string, { content: string }>): Promise<void> {
    await this.apiRequest('PATCH', `/gists/${encodeURIComponent(this.gistId)}`, { files });
  }

  private async readFileContent(file: GitHubGistFile | null | undefined): Promise<string | null> {
    if (!file) return null;
    if (file.truncated && typeof file.raw_url === 'string' && file.raw_url) {
      const res = await fetch(file.raw_url, {
        headers: this.headers(false),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new RelayRequestError(`Failed to read truncated Gist file (HTTP ${res.status})`, res.status);
      }
      return await res.text();
    }
    return typeof file.content === 'string' ? file.content : null;
  }

  public async fetchState(): Promise<RelayStateResponse> {
    const gist = await this.getGist();
    const files = gist.files || {};
    const [snapsRaw, opsRaw] = await Promise.all([
      this.readFileContent(files[GIST_SNAPSHOTS_FILE]),
      this.readFileContent(files[GIST_OPS_FILE]),
    ]);
    const snapsDoc = normalizeSnapshotsParsed(this.decodeDoc(snapsRaw, GIST_SNAPSHOTS_AAD));
    const opsDoc = normalizeOpsParsed(this.decodeDoc(opsRaw, GIST_OPS_AAD));
    return {
      projects: Object.values(snapsDoc.projects),
      pendingOps: opsDoc.pendingOps,
      serverTime: new Date().toISOString(),
    };
  }

  public async pushSnapshot(snapshot: RelayProjectSnapshot): Promise<void> {
    await this.pushSnapshots([snapshot]);
  }

  public async pushSnapshots(snapshots: RelayProjectSnapshot[]): Promise<void> {
    if (snapshots.length === 0) return;
    const gist = await this.getGist();
    const snapsRaw = await this.readFileContent(gist.files?.[GIST_SNAPSHOTS_FILE]);
    const snapsDoc = normalizeSnapshotsParsed(this.decodeDoc(snapsRaw, GIST_SNAPSHOTS_AAD));
    for (const snap of snapshots) {
      snapsDoc.projects[snap.projectId] = snap;
    }
    await this.patchFiles({
      [GIST_SNAPSHOTS_FILE]: { content: this.encodeDoc(snapsDoc, GIST_SNAPSHOTS_AAD) },
    });
  }

  public async deleteSnapshot(projectId: string): Promise<void> {
    const gist = await this.getGist();
    const files = gist.files || {};
    const [snapsRaw, opsRaw] = await Promise.all([
      this.readFileContent(files[GIST_SNAPSHOTS_FILE]),
      this.readFileContent(files[GIST_OPS_FILE]),
    ]);
    const snapsDoc = normalizeSnapshotsParsed(this.decodeDoc(snapsRaw, GIST_SNAPSHOTS_AAD));
    const opsDoc = normalizeOpsParsed(this.decodeDoc(opsRaw, GIST_OPS_AAD));
    const patch: Record<string, { content: string }> = {};
    if (snapsDoc.projects[projectId]) {
      delete snapsDoc.projects[projectId];
      patch[GIST_SNAPSHOTS_FILE] = { content: this.encodeDoc(snapsDoc, GIST_SNAPSHOTS_AAD) };
    }
    const nextOps = opsDoc.pendingOps.filter((op) => op.projectId !== projectId);
    if (nextOps.length !== opsDoc.pendingOps.length) {
      opsDoc.pendingOps = nextOps;
      patch[GIST_OPS_FILE] = { content: this.encodeDoc(opsDoc, GIST_OPS_AAD) };
    }
    if (Object.keys(patch).length > 0) {
      await this.patchFiles(patch);
    }
  }

  public async pushOps(ops: SyncOperation[]): Promise<void> {
    if (ops.length === 0) return;
    const gist = await this.getGist();
    const opsRaw = await this.readFileContent(gist.files?.[GIST_OPS_FILE]);
    const opsDoc = normalizeOpsParsed(this.decodeDoc(opsRaw, GIST_OPS_AAD));
    const seen = new Set(opsDoc.pendingOps.map((o) => o.opId));
    let added = 0;
    for (const op of ops) {
      if (!op || !op.opId || seen.has(op.opId)) continue;
      seen.add(op.opId);
      opsDoc.pendingOps.push(op);
      added++;
    }
    if (added > 0) {
      await this.patchFiles({
        [GIST_OPS_FILE]: { content: this.encodeDoc(opsDoc, GIST_OPS_AAD) },
      });
    }
  }

  public async ackOps(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    const ackSet = new Set(opIds);
    const gist = await this.getGist();
    const opsRaw = await this.readFileContent(gist.files?.[GIST_OPS_FILE]);
    const opsDoc = normalizeOpsParsed(this.decodeDoc(opsRaw, GIST_OPS_AAD));
    const nextOps = opsDoc.pendingOps.filter((o) => !ackSet.has(o.opId));
    if (nextOps.length === opsDoc.pendingOps.length) return;
    opsDoc.pendingOps = nextOps;
    await this.patchFiles({
      [GIST_OPS_FILE]: { content: this.encodeDoc(opsDoc, GIST_OPS_AAD) },
    });
  }

  public async retractOp(opId: string): Promise<boolean> {
    const gist = await this.getGist();
    const opsRaw = await this.readFileContent(gist.files?.[GIST_OPS_FILE]);
    const opsDoc = normalizeOpsParsed(this.decodeDoc(opsRaw, GIST_OPS_AAD));
    const nextOps = opsDoc.pendingOps.filter((o) => o.opId !== opId);
    if (nextOps.length === opsDoc.pendingOps.length) {
      return false;
    }
    opsDoc.pendingOps = nextOps;
    await this.patchFiles({
      [GIST_OPS_FILE]: { content: this.encodeDoc(opsDoc, GIST_OPS_AAD) },
    });
    return true;
  }
}

export function createSyncClient(config: SyncConfig): SyncBackendClient {
  if (config.provider === 'github-gist') {
    if (!config.gistId) {
      throw new Error('GitHub Gist ID is missing from sync configuration');
    }
    return new GitHubGistClient(
      config.token,
      config.gistId,
      config.apiBaseUrl,
      config.encryptionKey
    );
  }
  return new RelayClient(config.relayUrl, config.token);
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
      case 'ADD_CATEGORY': {
        const payload = (op.payload || {}) as AddCategoryOpPayload;
        const name = typeof payload.name === 'string' ? payload.name.trim() : '';
        if (!name) {
          skippedCount++;
          warnings.push(`Skipped ADD_CATEGORY (${op.opId}): empty name.`);
          break;
        }
        const board = storage.readBoard();
        const existing = board.categories.find(
          (c) => c.name.trim().toLowerCase() === name.toLowerCase()
        );
        const cat = existing ?? storage.addCategory(name);
        if (typeof payload.tempId === 'string' && payload.tempId) {
          rememberTempIdMapping(state, payload.tempId, cat.id);
        }
        appliedCount++;
        break;
      }

      case 'ADD_TASK': {
        const payload = (op.payload || {}) as AddTaskOpPayload;
        const title = typeof payload.title === 'string' ? payload.title.trim() : '';
        if (!title) {
          skippedCount++;
          warnings.push(`Skipped ADD_TASK (${op.opId}): empty title.`);
          break;
        }
        const board = storage.readBoard();
        const type: CardType = payload.type === 'question' ? 'question' : 'task';
        const mappedCategoryId =
          typeof payload.categoryId === 'string'
            ? state.tempIdMap[payload.categoryId] ?? payload.categoryId
            : undefined;
        const hasCategory = mappedCategoryId !== undefined || payload.categoryName !== undefined;
        const category = hasCategory
          ? resolveCategoryInput(board, mappedCategoryId, payload.categoryName)
          : undefined;
        const task = storage.addTask({
          title,
          type,
          category,
          priority: normalizePriority(payload.priority) || 'normal',
          stage: normalizeStage(payload.stage),
          needsReview: payload.needsReview === true ? true : undefined,
          description: typeof payload.description === 'string' ? payload.description : '',
          answer: typeof payload.answer === 'string' ? payload.answer : undefined,
          relatedTaskId: typeof payload.relatedTaskId === 'string' ? payload.relatedTaskId : undefined,
          files: normalizeStringList(payload.files),
          acceptance: normalizeStringList(payload.acceptance),
          blastRadius: normalizeBlastRadius(payload.blastRadius),
          verifyHint: normalizeOptionalText(payload.verifyHint),
          reviewNotes: normalizeOptionalText(payload.reviewNotes),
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
        const mappedCategoryId =
          typeof payload.categoryId === 'string'
            ? state.tempIdMap[payload.categoryId] ?? payload.categoryId
            : undefined;
        const hasCategoryUpdate =
          mappedCategoryId !== undefined || payload.categoryName !== undefined;
        const category = hasCategoryUpdate
          ? resolveCategoryInput(board, mappedCategoryId, payload.categoryName)
          : undefined;
        const type: CardType | undefined =
          payload.type === 'question' || payload.type === 'task' ? payload.type : undefined;
        const relatedTaskId =
          typeof payload.relatedTaskId === 'string' || payload.relatedTaskId === null
            ? payload.relatedTaskId
            : undefined;
        const updated = storage.updateTask(targetId, {
          title: typeof payload.title === 'string' ? payload.title : undefined,
          description: typeof payload.description === 'string' ? payload.description : undefined,
          priority: normalizePriority(payload.priority),
          stage: normalizeStage(payload.stage),
          needsReview: typeof payload.needsReview === 'boolean' ? payload.needsReview : undefined,
          category,
          done: typeof payload.done === 'boolean' ? payload.done : undefined,
          type,
          answer: typeof payload.answer === 'string' ? payload.answer : undefined,
          relatedTaskId,
          files:
            payload.files === null
              ? null
              : Array.isArray(payload.files)
                ? (normalizeStringList(payload.files) ?? null)
                : undefined,
          acceptance:
            payload.acceptance === null
              ? null
              : Array.isArray(payload.acceptance)
                ? (normalizeStringList(payload.acceptance) ?? null)
                : undefined,
          blastRadius:
            payload.blastRadius === null
              ? null
              : payload.blastRadius && typeof payload.blastRadius === 'object'
                ? (normalizeBlastRadius(payload.blastRadius) ?? null)
                : undefined,
          verifyHint:
            payload.verifyHint === null
              ? null
              : typeof payload.verifyHint === 'string'
                ? payload.verifyHint
                : undefined,
          reviewNotes:
            payload.reviewNotes === null
              ? null
              : typeof payload.reviewNotes === 'string'
                ? payload.reviewNotes
                : undefined,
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
  deferSnapshotPush?: boolean;
  client?: SyncBackendClient;
}

interface InternalSyncProjectOutcome {
  result: ProjectSyncResult;
  snapshotToPush?: RelayProjectSnapshot;
}

async function syncProjectInternal(
  projectPath: string,
  options: SyncProjectOptions = {}
): Promise<InternalSyncProjectOutcome> {
  const config = options.config ?? readSyncConfig();
  if (!config) {
    throw new Error(
      'Sync is not configured. Run "cork sync wizard" or "cork sync setup" first.'
    );
  }

  const normalizedPath = normalizeProjectPath(projectPath);
  const { project, projectId } = ensureProjectId(normalizedPath);
  const storage = new BoardStorage(project.path);
  storage.ensureInitialized();

  const client = options.client ?? createSyncClient(config);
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

  let snapshotToPush: RelayProjectSnapshot | undefined;
  if (!options.pullOnly) {
    const board = storage.readBoard();
    const snapshot: RelayProjectSnapshot = {
      projectId,
      projectName: project.name,
      syncedAt: new Date().toISOString(),
      board,
    };
    if (options.deferSnapshotPush && typeof client.pushSnapshots === 'function') {
      snapshotToPush = snapshot;
    } else {
      await client.pushSnapshot(snapshot);
      pushed = true;
    }
  }

  projState.lastSyncedAt = new Date().toISOString();
  syncState.projects[projectId] = projState;
  writeSyncState(syncState);

  return {
    result: {
      projectId,
      projectPath: project.path,
      projectName: project.name,
      appliedCount,
      skippedCount,
      ackedCount,
      pushed,
      warnings,
    },
    snapshotToPush,
  };
}

export async function syncProject(
  projectPath: string,
  options: SyncProjectOptions = {}
): Promise<ProjectSyncResult> {
  const outcome = await syncProjectInternal(projectPath, options);
  return outcome.result;
}

export async function syncAllProjects(
  options: Omit<SyncProjectOptions, 'prefetchedState' | 'deferSnapshotPush' | 'client'> = {}
): Promise<SyncAllResult> {
  const config = options.config ?? readSyncConfig();
  if (!config) {
    throw new Error(
      'Sync is not configured. Run "cork sync wizard" or "cork sync setup" first.'
    );
  }

  const client = createSyncClient(config);
  const prefetchedState = options.pushOnly ? undefined : await client.fetchState();
  const canBatchSnapshots = !options.pullOnly && typeof client.pushSnapshots === 'function';

  const projects = listProjectsWithStats();
  const synced: ProjectSyncResult[] = [];
  const skippedMissing: string[] = [];
  const errors: Array<{ projectPath: string; error: string }> = [];
  const snapshotsToPush: RelayProjectSnapshot[] = [];

  for (const p of projects) {
    if (!p.exists) {
      skippedMissing.push(p.path);
      continue;
    }
    if (!p.hasBoard) {
      continue;
    }
    try {
      const outcome = await syncProjectInternal(p.path, {
        ...options,
        prefetchedState,
        config,
        client,
        deferSnapshotPush: canBatchSnapshots,
      });
      synced.push(outcome.result);
      if (outcome.snapshotToPush) {
        snapshotsToPush.push(outcome.snapshotToPush);
      }
    } catch (err) {
      errors.push({
        projectPath: p.path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (canBatchSnapshots && snapshotsToPush.length > 0 && client.pushSnapshots) {
    await client.pushSnapshots(snapshotsToPush);
    const pushedIds = new Set(snapshotsToPush.map((s) => s.projectId));
    for (const item of synced) {
      if (pushedIds.has(item.projectId)) {
        item.pushed = true;
      }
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
    provider: 'relay',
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

export async function setupGitHubSync(
  token: string,
  options: {
    gistId?: string;
    encryptionKey?: string;
    pwaUrl?: string;
    autoSync?: boolean;
    apiBaseUrl?: string;
  } = {}
): Promise<{
  config: SyncConfig;
  state: RelayStateResponse;
  pairingUrl: string;
  gistUrl: string;
  reusedExisting: boolean;
  encrypted: boolean;
}> {
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    throw new Error('GitHub token is required');
  }

  const explicitApiBase = options.apiBaseUrl?.trim()
    ? normalizeRelayUrl(options.apiBaseUrl)
    : undefined;
  const apiBase = explicitApiBase ||
    normalizeRelayUrl(process.env.CORK_GITHUB_API_URL || DEFAULT_GITHUB_API_URL);
  const pwaUrl = options.pwaUrl?.trim()
    ? normalizeRelayUrl(options.pwaUrl)
    : DEFAULT_GITHUB_PWA_URL;
  const explicitKey =
    typeof options.encryptionKey === 'string' && options.encryptionKey.trim()
      ? normalizeEncryptionKey(options.encryptionKey)
      : undefined;

  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${trimmedToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'cork-cli',
  };

  // 1. Validate token & check gist scope if reported
  const userRes = await fetch(`${apiBase}/user`, {
    headers: baseHeaders,
    signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
  });
  const userText = await userRes.text();
  let userJson: { login?: string; message?: string } = {};
  try {
    userJson = userText ? (JSON.parse(userText) as { login?: string; message?: string }) : {};
  } catch {
    userJson = {};
  }
  if (!userRes.ok) {
    const msg =
      userRes.status === 401
        ? 'GitHub token is invalid or expired.'
        : userJson.message || `GitHub authentication failed (HTTP ${userRes.status})`;
    throw new RelayRequestError(msg, userRes.status);
  }

  const scopesHeader = userRes.headers.get('x-oauth-scopes');
  if (scopesHeader !== null && scopesHeader.trim() !== '') {
    const scopes = scopesHeader
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!scopes.includes('gist')) {
      throw new RelayRequestError(
        `GitHub token is missing the "gist" scope (found: ${scopes.join(', ') || 'none'}). Create a token with the "gist" permission.`,
        403
      );
    }
  }

  const githubUser = typeof userJson.login === 'string' ? userJson.login.trim() : undefined;
  const existingLocal = readSyncConfig();
  let gist: GitHubGistResponse | null = null;
  let reusedExisting = false;
  let encryptionKey = explicitKey || '';

  const readSetupGistFileRaw = async (file: GitHubGistFile | null | undefined): Promise<string | null> => {
    if (!file) return null;
    if (file.truncated && typeof file.raw_url === 'string' && file.raw_url) {
      const res = await fetch(file.raw_url, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new RelayRequestError(`Failed to read Gist file (HTTP ${res.status})`, res.status);
      }
      return await res.text();
    }
    return typeof file.content === 'string' ? file.content : null;
  };

  const ensureEncryptedGistFiles = async (target: GitHubGistResponse): Promise<string> => {
    const files = target.files || {};
    const [snapsRaw, opsRaw] = await Promise.all([
      readSetupGistFileRaw(files[GIST_SNAPSHOTS_FILE]),
      readSetupGistFileRaw(files[GIST_OPS_FILE]),
    ]);
    const snapsInfo = inspectGistFileRaw(snapsRaw);
    const opsInfo = inspectGistFileRaw(opsRaw);
    const hasEncryptedFile = snapsInfo.kind === 'encrypted' || opsInfo.kind === 'encrypted';

    const localKeyForGist =
      existingLocal?.provider === 'github-gist' &&
      existingLocal.gistId === target.id &&
      existingLocal.encryptionKey
        ? existingLocal.encryptionKey
        : undefined;

    let resolvedKey = explicitKey || localKeyForGist || '';
    if (!resolvedKey) {
      if (hasEncryptedFile) {
        throw new RelayRequestError(
          'Existing sync Gist is end-to-end encrypted. Paste the full pairing URL (#pair-gh=...&ek=...) or provide the encryption key (--key) from your first device.',
          400
        );
      }
      resolvedKey = generateEncryptionKey();
    }

    if (snapsInfo.kind === 'encrypted') {
      if (!isEncryptedEnvelope(snapsInfo.parsed)) {
        throw new RelayRequestError('Unsupported encrypted GitHub Gist snapshots format.', 400);
      }
      try {
        decryptJsonPayload(snapsInfo.parsed, resolvedKey, GIST_SNAPSHOTS_AAD);
      } catch {
        throw new RelayRequestError(
          'Encryption key does not match the existing encrypted GitHub Gist.',
          400
        );
      }
    }
    if (opsInfo.kind === 'encrypted') {
      if (!isEncryptedEnvelope(opsInfo.parsed)) {
        throw new RelayRequestError('Unsupported encrypted GitHub Gist ops format.', 400);
      }
      try {
        decryptJsonPayload(opsInfo.parsed, resolvedKey, GIST_OPS_AAD);
      } catch {
        throw new RelayRequestError(
          'Encryption key does not match the existing encrypted GitHub Gist.',
          400
        );
      }
    }

    const patch: Record<string, { content: string }> = {};
    if (snapsInfo.kind !== 'encrypted') {
      const snapsDoc =
        snapsInfo.kind === 'plaintext'
          ? normalizeSnapshotsParsed(snapsInfo.parsed)
          : { version: 1, projects: {} };
      patch[GIST_SNAPSHOTS_FILE] = {
        content: encryptJsonPayload(snapsDoc, resolvedKey, GIST_SNAPSHOTS_AAD),
      };
    }
    if (opsInfo.kind !== 'encrypted') {
      const opsDoc =
        opsInfo.kind === 'plaintext'
          ? normalizeOpsParsed(opsInfo.parsed)
          : { version: 1, pendingOps: [] };
      patch[GIST_OPS_FILE] = {
        content: encryptJsonPayload(opsDoc, resolvedKey, GIST_OPS_AAD),
      };
    }

    if (Object.keys(patch).length > 0) {
      const patchRes = await fetch(`${apiBase}/gists/${encodeURIComponent(target.id)}`, {
        method: 'PATCH',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: patch }),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!patchRes.ok) {
        throw new RelayRequestError(
          `Could not initialize encrypted cork sync files inside Gist ${target.id} (HTTP ${patchRes.status}). Make sure your token has Gists read/write permission.`,
          patchRes.status
        );
      }
    }
    return resolvedKey;
  };

  if (options.gistId && options.gistId.trim()) {
    const explicitId = options.gistId.trim();
    const gRes = await fetch(`${apiBase}/gists/${encodeURIComponent(explicitId)}`, {
      headers: baseHeaders,
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });
    if (!gRes.ok) {
      throw new RelayRequestError(
        gRes.status === 404
          ? `Gist "${explicitId}" was not found or token lacks gist access.`
          : `Failed to access Gist "${explicitId}" (HTTP ${gRes.status}).`,
        gRes.status
      );
    }
    gist = (await gRes.json()) as GitHubGistResponse;
    reusedExisting = true;
    encryptionKey = await ensureEncryptedGistFiles(gist);
  } else {
    const listRes = await fetch(`${apiBase}/gists?per_page=100`, {
      headers: baseHeaders,
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
    });
    if (!listRes.ok) {
      throw new RelayRequestError(
        `Failed to list GitHub Gists (HTTP ${listRes.status}). Ensure your token has the "gist" permission.`,
        listRes.status
      );
    }
    const list = (await listRes.json()) as GitHubGistResponse[];
    const match = Array.isArray(list)
      ? list.find(
          (g) =>
            g &&
            (g.description === GIST_DESCRIPTION ||
              Boolean(g.files && g.files[GIST_SNAPSHOTS_FILE] && g.files[GIST_OPS_FILE]))
        )
      : undefined;

    if (match) {
      const fullRes = await fetch(`${apiBase}/gists/${encodeURIComponent(match.id)}`, {
        headers: baseHeaders,
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!fullRes.ok) {
        throw new RelayRequestError(
          `Failed to load GitHub Gist "${match.id}" (HTTP ${fullRes.status}).`,
          fullRes.status
        );
      }
      gist = (await fullRes.json()) as GitHubGistResponse;
      reusedExisting = true;
      encryptionKey = await ensureEncryptedGistFiles(gist);
    } else {
      encryptionKey = explicitKey || generateEncryptionKey();
      const createRes = await fetch(`${apiBase}/gists`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: GIST_DESCRIPTION,
          public: false,
          files: {
            [GIST_SNAPSHOTS_FILE]: {
              content: encryptJsonPayload(
                { version: 1, projects: {} },
                encryptionKey,
                GIST_SNAPSHOTS_AAD
              ),
            },
            [GIST_OPS_FILE]: {
              content: encryptJsonPayload(
                { version: 1, pendingOps: [] },
                encryptionKey,
                GIST_OPS_AAD
              ),
            },
          },
        }),
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (!createRes.ok) {
        const errBody = await createRes.text().catch(() => '');
        throw new RelayRequestError(
          `Failed to create secret GitHub Gist (HTTP ${createRes.status}). Check that your token has Gists read/write permission.${errBody ? ` ${errBody}` : ''}`,
          createRes.status
        );
      }
      gist = (await createRes.json()) as GitHubGistResponse;
      reusedExisting = false;
    }
  }

  const gistUrl = gist.html_url || `https://gist.github.com/${gist.id}`;
  const client = new GitHubGistClient(trimmedToken, gist.id, explicitApiBase, encryptionKey);
  const state = await client.fetchState();

  const config = writeSyncConfig({
    version: 1,
    provider: 'github-gist',
    relayUrl: gistUrl,
    token: trimmedToken,
    autoSync: options.autoSync ?? true,
    gistId: gist.id,
    githubUser,
    pwaUrl,
    encryptionKey,
    ...(explicitApiBase ? { apiBaseUrl: explicitApiBase } : {}),
  });

  return {
    config,
    state,
    pairingUrl: buildConfigPairingUrl(config),
    gistUrl,
    reusedExisting,
    encrypted: true,
  };
}

export async function enableGitHubEncryption(): Promise<{
  config: SyncConfig;
  alreadyEncrypted: boolean;
  pairingUrl: string;
}> {
  const cfg = readSyncConfig();
  if (!cfg || cfg.provider !== 'github-gist' || !cfg.gistId) {
    throw new RelayRequestError('GitHub Gist sync is not configured.', 400);
  }
  if (cfg.encryptionKey) {
    return {
      config: cfg,
      alreadyEncrypted: true,
      pairingUrl: buildConfigPairingUrl(cfg),
    };
  }
  const res = await setupGitHubSync(cfg.token, {
    gistId: cfg.gistId,
    pwaUrl: cfg.pwaUrl,
    autoSync: cfg.autoSync,
    apiBaseUrl: cfg.apiBaseUrl,
  });
  return {
    config: res.config,
    alreadyEncrypted: false,
    pairingUrl: res.pairingUrl,
  };
}

export interface SyncStatusReport {
  configured: boolean;
  config: {
    provider: SyncProvider;
    relayUrl: string;
    autoSync: boolean;
    gistId?: string;
    githubUser?: string;
    pwaUrl?: string;
    gistUrl?: string;
    encrypted?: boolean;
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
      const client = createSyncClient(config);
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

  const provider: SyncProvider = config?.provider === 'github-gist' ? 'github-gist' : 'relay';
  return {
    configured: Boolean(config),
    config: config
      ? {
          provider,
          relayUrl: config.relayUrl,
          autoSync: config.autoSync,
          ...(config.gistId ? { gistId: config.gistId } : {}),
          ...(config.githubUser ? { githubUser: config.githubUser } : {}),
          ...(config.pwaUrl ? { pwaUrl: config.pwaUrl } : {}),
          ...(provider === 'github-gist' ? { encrypted: Boolean(config.encryptionKey) } : {}),
          ...(provider === 'github-gist' && config.gistId
            ? { gistUrl: config.relayUrl || `https://gist.github.com/${config.gistId}` }
            : {}),
        }
      : null,
    relayReachable,
    ...(relayError ? { relayError } : {}),
    remoteProjectCount,
    pendingOpsTotal,
    projects,
  };
}

export interface SyncEnvironmentInfo {
  tailscale: {
    installed: boolean;
    running: boolean;
    dnsName?: string;
    httpsUrl?: string;
  };
  wrangler: {
    installed: boolean;
    version?: string;
  };
  docker: {
    installed: boolean;
  };
  localRelay: {
    running: boolean;
    port: number;
  };
  defaultPwaUrl: string;
  pwaReachable: boolean;
  suggestedToken: string;
  links: {
    githubTokenUrl: string;
    githubFineGrainedUrl: string;
    githubPagesSettingsUrl: string;
    tailscaleDownloadUrl: string;
    tailscaleDnsUrl: string;
    tailscaleAndroidUrl: string;
    tailscaleIosUrl: string;
    cloudflareSignupUrl: string;
    cloudflareDocsUrl: string;
    androidReleasesUrl: string;
  };
}

async function runCliCheck(cmd: string, args: string[], timeout = 2500): Promise<string | null> {
  try {
    const command = process.platform === 'win32' ? 'cmd.exe' : cmd;
    const finalArgs = process.platform === 'win32' ? ['/d', '/c', cmd, ...args] : args;
    const { stdout } = await execFileAsync(command, finalArgs, {
      timeout,
      windowsHide: true,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function detectSyncEnvironment(): Promise<SyncEnvironmentInfo> {
  const [tailscaleRaw, wranglerRaw, dockerRaw, localRelayOk, pwaOk] = await Promise.all([
    runCliCheck('tailscale', ['status', '--json']),
    runCliCheck('wrangler', ['--version']),
    runCliCheck('docker', ['--version']),
    (async () => {
      try {
        const res = await fetch('http://127.0.0.1:4180/api/health', {
          signal: AbortSignal.timeout(800),
        });
        if (!res.ok) return false;
        const data = (await res.json()) as { ok?: unknown; service?: unknown };
        return data?.ok === true && data?.service === 'cork-relay';
      } catch {
        return false;
      }
    })(),
    (async () => {
      if (process.env.CORK_OFFLINE_DETECT === '1') return false;
      try {
        const res = await fetch(DEFAULT_GITHUB_PWA_URL, {
          method: 'HEAD',
          signal: AbortSignal.timeout(1200),
        });
        return res.ok;
      } catch {
        return false;
      }
    })(),
  ]);

  let tailscale: SyncEnvironmentInfo['tailscale'] = { installed: false, running: false };
  if (tailscaleRaw !== null) {
    tailscale = { installed: true, running: false };
    try {
      const parsed = JSON.parse(tailscaleRaw) as {
        BackendState?: string;
        Self?: { DNSName?: string };
      };
      const running = parsed?.BackendState === 'Running';
      const dnsRaw = typeof parsed?.Self?.DNSName === 'string' ? parsed.Self.DNSName : '';
      const dnsName = dnsRaw.replace(/\.+$/, '').trim();
      tailscale = {
        installed: true,
        running,
        ...(dnsName ? { dnsName, httpsUrl: `https://${dnsName}` } : {}),
      };
    } catch {
      // installed, but could not parse JSON
    }
  }

  return {
    tailscale,
    wrangler: {
      installed: Boolean(wranglerRaw),
      ...(wranglerRaw ? { version: wranglerRaw.split(/\r?\n/)[0].trim() } : {}),
    },
    docker: {
      installed: Boolean(dockerRaw),
    },
    localRelay: {
      running: localRelayOk,
      port: 4180,
    },
    defaultPwaUrl: DEFAULT_GITHUB_PWA_URL,
    pwaReachable: pwaOk,
    suggestedToken: crypto.randomBytes(24).toString('base64url'),
    links: {
      githubTokenUrl:
        'https://github.com/settings/tokens/new?scopes=gist&description=cork-mobile-sync',
      githubFineGrainedUrl: 'https://github.com/settings/personal-access-tokens/new',
      githubPagesSettingsUrl: 'https://github.com/P4ckP4ck/cork/settings/pages',
      tailscaleDownloadUrl: 'https://tailscale.com/download',
      tailscaleDnsUrl: 'https://login.tailscale.com/admin/dns',
      tailscaleAndroidUrl: 'https://play.google.com/store/apps/details?id=com.tailscale.ipn',
      tailscaleIosUrl: 'https://apps.apple.com/app/tailscale/id1470499037',
      cloudflareSignupUrl: 'https://dash.cloudflare.com/sign-up',
      cloudflareDocsUrl: 'https://developers.cloudflare.com/workers/wrangler/install-and-update/',
      androidReleasesUrl: 'https://github.com/P4ckP4ck/cork/releases',
    },
  };
}
