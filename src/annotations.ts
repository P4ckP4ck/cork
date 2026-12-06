import fs from 'node:fs';
import path from 'node:path';
import {
  inferMimeType,
  normalizeOptionalText,
  validateAttachmentName,
  writeJsonAtomic,
} from './fs-utils.js';
import {
  AnnotatedImage,
  AnnotationKind,
  AnnotationPruneResult,
  AnnotationSession,
  AnnotationSessionSummary,
  ImageAnnotation,
} from './types.js';

export const MAX_ANNOTATION_IMAGE_BYTES = 20 * 1024 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;

/**
 * Validate a session ID so it cannot escape the annotations directory.
 */
export function validateSessionId(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !SESSION_ID_RE.test(trimmed)
  ) {
    throw new Error('Invalid annotation session ID');
  }
  return trimmed;
}

/**
 * Validate an annotation image filename against path traversal.
 */
export function validateImageFilename(raw: string): string {
  return validateAttachmentName(raw);
}

/**
 * Extract pixel dimensions from PNG, JPEG, or WebP buffers without external dependencies.
 */
export function readImageDimensions(buf: Buffer): { width: number; height: number } {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { width: 0, height: 0 };
  }

  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : { width: 0, height: 0 };
  }

  // JPEG: SOI (FF D8) + SOF0/SOF1/SOF2 marker scan
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // RST/TEM
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        break;
      }
      offset += segLen;
    }
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return { width, height };
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { width, height };
    }
  }

  return { width: 0, height: 0 };
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Number(Math.max(0, Math.min(1, val)).toFixed(4));
}

function roundPx(val: number, max?: number): number {
  if (!Number.isFinite(val)) return 0;
  const rounded = Math.round(val);
  if (typeof max === 'number' && max > 0) {
    return Math.max(0, Math.min(max, rounded));
  }
  return Math.max(0, rounded);
}

function nextNumericId(existingIds: string[], prefix: string): string {
  let maxN = 0;
  const re = new RegExp(`^${prefix}(\\d+)$`);
  for (const id of existingIds) {
    const m = id.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxN) maxN = n;
    }
  }
  return `${prefix}${maxN + 1}`;
}

function formatSessionTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

function extFromMime(mime?: string): string {
  const lower = (mime || '').toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('gif')) return '.gif';
  return '.png';
}

/**
 * Per-project storage for image annotation sessions under `.cork/annotations/<sessionId>/`.
 */
export class AnnotationStorage {
  public readonly projectRoot: string;
  public readonly dirName: string;
  public readonly annotationsDir: string;

  constructor(projectRoot: string, dirName = '.cork') {
    this.projectRoot = path.resolve(projectRoot);
    this.dirName = dirName;
    this.annotationsDir = path.join(this.projectRoot, dirName, 'annotations');
  }

  private resolveSessionDir(sessionId: string): string {
    const cleanId = validateSessionId(sessionId);
    const root = path.resolve(this.annotationsDir);
    const dir = path.resolve(root, cleanId);
    if (!dir.startsWith(root + path.sep)) {
      throw new Error('Invalid annotation session path');
    }
    return dir;
  }

  private resolveSessionJsonPath(sessionId: string): string {
    return path.join(this.resolveSessionDir(sessionId), 'session.json');
  }

  public getSessionJsonRelPath(sessionId: string): string {
    const cleanId = validateSessionId(sessionId);
    return `${this.dirName}/annotations/${cleanId}/session.json`;
  }

  private saveSession(session: AnnotationSession): void {
    const jsonPath = this.resolveSessionJsonPath(session.id);
    writeJsonAtomic(jsonPath, session);
  }

  private normalizeSession(raw: unknown, fallbackId: string): AnnotationSession | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackId;
    const now = new Date().toISOString();
    const imagesRaw = Array.isArray(obj.images) ? obj.images : [];
    const images: AnnotatedImage[] = [];

    for (const imgRaw of imagesRaw) {
      if (!imgRaw || typeof imgRaw !== 'object' || Array.isArray(imgRaw)) continue;
      const imgObj = imgRaw as Record<string, unknown>;
      const imgId = typeof imgObj.id === 'string' ? imgObj.id.trim() : '';
      const filename = typeof imgObj.filename === 'string' ? imgObj.filename.trim() : '';
      if (!imgId || !filename) continue;
      const width = typeof imgObj.width === 'number' && imgObj.width > 0 ? Math.round(imgObj.width) : 0;
      const height = typeof imgObj.height === 'number' && imgObj.height > 0 ? Math.round(imgObj.height) : 0;
      const relPath =
        typeof imgObj.path === 'string' && imgObj.path.trim()
          ? imgObj.path.replace(/\\/g, '/').trim()
          : `${this.dirName}/annotations/${id}/${filename}`;
      const annsRaw = Array.isArray(imgObj.annotations) ? imgObj.annotations : [];
      const annotations: ImageAnnotation[] = [];
      for (const annRaw of annsRaw) {
        if (!annRaw || typeof annRaw !== 'object' || Array.isArray(annRaw)) continue;
        const a = annRaw as Record<string, unknown>;
        const annId = typeof a.id === 'string' ? a.id.trim() : '';
        const kind: AnnotationKind = a.kind === 'box' ? 'box' : 'point';
        if (!annId || typeof a.x !== 'number' || typeof a.y !== 'number') continue;
        const ann: ImageAnnotation = {
          id: annId,
          kind,
          x: roundPx(a.x, width || undefined),
          y: roundPx(a.y, height || undefined),
          nx: typeof a.nx === 'number' ? clamp01(a.nx) : width > 0 ? clamp01(a.x / width) : 0,
          ny: typeof a.ny === 'number' ? clamp01(a.ny) : height > 0 ? clamp01(a.y / height) : 0,
          text: typeof a.text === 'string' ? a.text : '',
          ...(typeof a.taskId === 'string' && a.taskId.trim() ? { taskId: a.taskId.trim() } : {}),
          createdAt: typeof a.createdAt === 'string' ? a.createdAt : now,
          updatedAt: typeof a.updatedAt === 'string' ? a.updatedAt : now,
        };
        if (kind === 'box') {
          const w = typeof a.w === 'number' ? roundPx(a.w, width || undefined) : 0;
          const h = typeof a.h === 'number' ? roundPx(a.h, height || undefined) : 0;
          ann.w = w;
          ann.h = h;
          ann.nw = typeof a.nw === 'number' ? clamp01(a.nw) : width > 0 ? clamp01(w / width) : 0;
          ann.nh = typeof a.nh === 'number' ? clamp01(a.nh) : height > 0 ? clamp01(h / height) : 0;
        }
        annotations.push(ann);
      }

      images.push({
        id: imgId,
        filename,
        path: relPath,
        width,
        height,
        mime: typeof imgObj.mime === 'string' && imgObj.mime ? imgObj.mime : inferMimeType(filename),
        ...(typeof imgObj.source === 'string' && imgObj.source.trim()
          ? { source: imgObj.source.trim() }
          : {}),
        ...(typeof imgObj.taskId === 'string' && imgObj.taskId.trim()
          ? { taskId: imgObj.taskId.trim() }
          : {}),
        capturedAt: typeof imgObj.capturedAt === 'string' ? imgObj.capturedAt : now,
        annotations,
      });
    }

    return {
      version: 1,
      id,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id,
      createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : now,
      updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : now,
      images,
    };
  }

  public listSessions(): AnnotationSessionSummary[] {
    if (!fs.existsSync(this.annotationsDir)) return [];
    const entries = fs.readdirSync(this.annotationsDir, { withFileTypes: true });
    const summaries: AnnotationSessionSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let session: AnnotationSession | null = null;
      try {
        session = this.readSession(entry.name);
      } catch {
        continue;
      }
      if (!session) continue;
      const annotationCount = session.images.reduce((acc, img) => acc + img.annotations.length, 0);
      summaries.push({
        id: session.id,
        name: session.name,
        path: this.getSessionJsonRelPath(session.id),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        imageCount: session.images.length,
        annotationCount,
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public createSession(name?: string): AnnotationSession {
    fs.mkdirSync(this.annotationsDir, { recursive: true });
    const now = new Date();
    const baseId = formatSessionTimestamp(now);
    let candidateId = baseId;
    let counter = 2;
    while (fs.existsSync(path.join(this.annotationsDir, candidateId))) {
      candidateId = `${baseId}-${counter}`;
      counter++;
    }

    const existingCount = this.listSessions().length;
    const cleanName = normalizeOptionalText(name) ?? `Session ${existingCount + 1}`;
    const iso = now.toISOString();
    const session: AnnotationSession = {
      version: 1,
      id: candidateId,
      name: cleanName,
      createdAt: iso,
      updatedAt: iso,
      images: [],
    };
    fs.mkdirSync(this.resolveSessionDir(candidateId), { recursive: true });
    this.saveSession(session);
    return session;
  }

  public readSession(sessionId: string): AnnotationSession | null {
    const jsonPath = this.resolveSessionJsonPath(sessionId);
    if (!fs.existsSync(jsonPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
      return this.normalizeSession(parsed, validateSessionId(sessionId));
    } catch {
      return null;
    }
  }

  public renameSession(sessionId: string, name: string): AnnotationSession | null {
    const session = this.readSession(sessionId);
    if (!session) return null;
    const cleanName = normalizeOptionalText(name);
    if (!cleanName) {
      throw new Error('Session name is required');
    }
    session.name = cleanName;
    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return session;
  }

  public deleteSession(sessionId: string): boolean {
    const dir = this.resolveSessionDir(sessionId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  public addImageBuffer(
    sessionId: string,
    buf: Buffer,
    options?: {
      filename?: string;
      mime?: string;
      width?: number;
      height?: number;
      source?: string;
    }
  ): AnnotatedImage {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new Error('Image buffer is empty');
    }
    if (buf.length > MAX_ANNOTATION_IMAGE_BYTES) {
      const err = new Error(
        `Annotation image exceeds maximum size of ${MAX_ANNOTATION_IMAGE_BYTES} bytes.`
      ) as Error & { code?: string };
      err.code = 'IMAGE_TOO_LARGE';
      throw err;
    }

    const session = this.readSession(sessionId);
    if (!session) {
      throw new Error(`Annotation session "${sessionId}" not found.`);
    }

    const sessionDir = this.resolveSessionDir(sessionId);
    const nextNum = session.images.length + 1;
    const defaultName = `img-${String(nextNum).padStart(3, '0')}${extFromMime(options?.mime)}`;
    const cleanRequested = options?.filename
      ? validateImageFilename(options.filename)
      : defaultName;

    const ext = path.posix.extname(cleanRequested) || extFromMime(options?.mime);
    const stem = ext ? cleanRequested.slice(0, -ext.length) : cleanRequested;
    let candidateFilename = cleanRequested.endsWith(ext) ? cleanRequested : `${stem}${ext}`;
    let counter = 2;
    while (
      session.images.some((img) => img.filename === candidateFilename) ||
      fs.existsSync(path.join(sessionDir, candidateFilename))
    ) {
      candidateFilename = `${stem}-${counter}${ext}`;
      counter++;
    }

    const destPath = path.resolve(sessionDir, candidateFilename);
    if (!destPath.startsWith(path.resolve(sessionDir) + path.sep)) {
      throw new Error('Invalid image path: escapes session directory');
    }

    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(destPath, buf);

    const parsedDims = readImageDimensions(buf);
    const width =
      typeof options?.width === 'number' && options.width > 0
        ? Math.round(options.width)
        : parsedDims.width;
    const height =
      typeof options?.height === 'number' && options.height > 0
        ? Math.round(options.height)
        : parsedDims.height;

    const now = new Date().toISOString();
    const image: AnnotatedImage = {
      id: nextNumericId(
        session.images.map((i) => i.id),
        'img-'
      ),
      filename: candidateFilename,
      path: `${this.dirName}/annotations/${session.id}/${candidateFilename}`,
      width,
      height,
      mime: normalizeOptionalText(options?.mime) ?? inferMimeType(candidateFilename),
      ...(normalizeOptionalText(options?.source)
        ? { source: normalizeOptionalText(options?.source) }
        : {}),
      capturedAt: now,
      annotations: [],
    };

    session.images.push(image);
    session.updatedAt = now;
    this.saveSession(session);
    return image;
  }

  public resolveImageFile(
    sessionId: string,
    filename: string
  ): { image: AnnotatedImage; fullPath: string } | null {
    const cleanFilename = validateImageFilename(filename);
    const session = this.readSession(sessionId);
    if (!session) return null;

    const image = session.images.find((i) => i.filename === cleanFilename);
    if (!image) return null;

    const sessionDir = path.resolve(this.resolveSessionDir(sessionId));
    const fullPath = path.resolve(sessionDir, image.filename);
    if (!fullPath.startsWith(sessionDir + path.sep)) {
      throw new Error('Invalid image path');
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return null;
    }

    return { image, fullPath };
  }

  private unlinkImageFile(sessionDir: string, filename: string): void {
    const resolvedDir = path.resolve(sessionDir);
    const fullPath = path.resolve(resolvedDir, filename);
    if (fullPath.startsWith(resolvedDir + path.sep) && fs.existsSync(fullPath)) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // ignore missing/locked file
      }
    }
  }

  public deleteImage(sessionId: string, imageId: string): boolean {
    const session = this.readSession(sessionId);
    if (!session) return false;
    const idx = session.images.findIndex((i) => i.id === imageId);
    if (idx === -1) return false;

    const [removed] = session.images.splice(idx, 1);
    this.unlinkImageFile(this.resolveSessionDir(sessionId), removed.filename);

    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return true;
  }

  public setImageTaskId(
    sessionId: string,
    imageId: string,
    taskId: string | null
  ): AnnotatedImage | null {
    const session = this.readSession(sessionId);
    if (!session) return null;
    const image = session.images.find((i) => i.id === imageId);
    if (!image) return null;

    if (taskId === null) {
      delete image.taskId;
    } else if (typeof taskId === 'string' && taskId.trim()) {
      image.taskId = taskId.trim();
    }

    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return image;
  }

  public addAnnotation(
    sessionId: string,
    imageId: string,
    input: {
      kind: AnnotationKind;
      x: number;
      y: number;
      w?: number;
      h?: number;
      nx?: number;
      ny?: number;
      nw?: number;
      nh?: number;
      text?: string;
    }
  ): ImageAnnotation | null {
    const session = this.readSession(sessionId);
    if (!session) return null;
    const image = session.images.find((i) => i.id === imageId);
    if (!image) return null;

    const kind: AnnotationKind = input.kind === 'box' ? 'box' : 'point';
    const x = roundPx(input.x, image.width || undefined);
    const y = roundPx(input.y, image.height || undefined);
    const nx =
      typeof input.nx === 'number'
        ? clamp01(input.nx)
        : image.width > 0
          ? clamp01(x / image.width)
          : 0;
    const ny =
      typeof input.ny === 'number'
        ? clamp01(input.ny)
        : image.height > 0
          ? clamp01(y / image.height)
          : 0;

    const now = new Date().toISOString();
    const annotation: ImageAnnotation = {
      id: nextNumericId(
        image.annotations.map((a) => a.id),
        'ann-'
      ),
      kind,
      x,
      y,
      nx,
      ny,
      text: typeof input.text === 'string' ? input.text : '',
      createdAt: now,
      updatedAt: now,
    };

    if (kind === 'box') {
      const w = roundPx(input.w ?? 0, image.width ? image.width - x : undefined);
      const h = roundPx(input.h ?? 0, image.height ? image.height - y : undefined);
      annotation.w = Math.max(1, w);
      annotation.h = Math.max(1, h);
      annotation.nw =
        typeof input.nw === 'number'
          ? clamp01(input.nw)
          : image.width > 0
            ? clamp01(annotation.w / image.width)
            : 0;
      annotation.nh =
        typeof input.nh === 'number'
          ? clamp01(input.nh)
          : image.height > 0
            ? clamp01(annotation.h / image.height)
            : 0;
    }

    image.annotations.push(annotation);
    session.updatedAt = now;
    this.saveSession(session);
    return annotation;
  }

  public updateAnnotation(
    sessionId: string,
    imageId: string,
    annotationId: string,
    patch: {
      text?: string;
      x?: number;
      y?: number;
      w?: number;
      h?: number;
      nx?: number;
      ny?: number;
      nw?: number;
      nh?: number;
      taskId?: string | null;
    }
  ): ImageAnnotation | null {
    const session = this.readSession(sessionId);
    if (!session) return null;
    const image = session.images.find((i) => i.id === imageId);
    if (!image) return null;
    const annotation = image.annotations.find((a) => a.id === annotationId);
    if (!annotation) return null;

    if (typeof patch.text === 'string') {
      annotation.text = patch.text;
    }
    if (typeof patch.x === 'number' && Number.isFinite(patch.x)) {
      annotation.x = roundPx(patch.x, image.width || undefined);
      annotation.nx =
        typeof patch.nx === 'number'
          ? clamp01(patch.nx)
          : image.width > 0
            ? clamp01(annotation.x / image.width)
            : annotation.nx;
    }
    if (typeof patch.y === 'number' && Number.isFinite(patch.y)) {
      annotation.y = roundPx(patch.y, image.height || undefined);
      annotation.ny =
        typeof patch.ny === 'number'
          ? clamp01(patch.ny)
          : image.height > 0
            ? clamp01(annotation.y / image.height)
            : annotation.ny;
    }
    if (annotation.kind === 'box') {
      if (typeof patch.w === 'number' && Number.isFinite(patch.w)) {
        annotation.w = Math.max(1, roundPx(patch.w, image.width ? image.width - annotation.x : undefined));
        annotation.nw =
          typeof patch.nw === 'number'
            ? clamp01(patch.nw)
            : image.width > 0
              ? clamp01(annotation.w / image.width)
              : annotation.nw;
      }
      if (typeof patch.h === 'number' && Number.isFinite(patch.h)) {
        annotation.h = Math.max(1, roundPx(patch.h, image.height ? image.height - annotation.y : undefined));
        annotation.nh =
          typeof patch.nh === 'number'
            ? clamp01(patch.nh)
            : image.height > 0
              ? clamp01(annotation.h / image.height)
              : annotation.nh;
      }
    }
    if (patch.taskId === null) {
      delete annotation.taskId;
    } else if (typeof patch.taskId === 'string' && patch.taskId.trim()) {
      annotation.taskId = patch.taskId.trim();
    }

    const now = new Date().toISOString();
    annotation.updatedAt = now;
    session.updatedAt = now;
    this.saveSession(session);
    return annotation;
  }

  public deleteAnnotation(sessionId: string, imageId: string, annotationId: string): boolean {
    const session = this.readSession(sessionId);
    if (!session) return false;
    const image = session.images.find((i) => i.id === imageId);
    if (!image) return false;
    const before = image.annotations.length;
    image.annotations = image.annotations.filter((a) => a.id !== annotationId);
    if (image.annotations.length === before) return false;

    session.updatedAt = new Date().toISOString();
    this.saveSession(session);
    return true;
  }

  /**
   * Mark a single annotation completed by removing it and pruning now-empty image/session artifacts.
   */
  public completeAnnotation(
    sessionId: string,
    imageId: string,
    annotationId: string,
    options?: { pruneEmpty?: boolean }
  ): AnnotationPruneResult | null {
    const pruneEmpty = options?.pruneEmpty ?? true;
    const session = this.readSession(sessionId);
    if (!session) return null;
    const imgIdx = session.images.findIndex((i) => i.id === imageId || i.filename === imageId);
    if (imgIdx === -1) return null;
    const image = session.images[imgIdx];
    const annIdx = image.annotations.findIndex((a) => a.id === annotationId);
    if (annIdx === -1) return null;

    image.annotations.splice(annIdx, 1);

    const result: AnnotationPruneResult = {
      removedAnnotations: 1,
      removedImages: [],
      removedSessions: [],
      touchedSessions: [],
    };

    const sessionDir = this.resolveSessionDir(session.id);
    if (pruneEmpty && image.annotations.length === 0) {
      session.images.splice(imgIdx, 1);
      this.unlinkImageFile(sessionDir, image.filename);
      result.removedImages.push(image.id);
    }

    if (pruneEmpty && session.images.length === 0) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      result.removedSessions.push(session.id);
    } else {
      session.updatedAt = new Date().toISOString();
      this.saveSession(session);
      result.touchedSessions.push(session.id);
    }

    return result;
  }

  /**
   * Mark an annotated image completed by removing it from disk and pruning an empty session.
   */
  public completeImage(
    sessionId: string,
    imageIdOrFilename: string,
    options?: { pruneEmptySession?: boolean }
  ): AnnotationPruneResult | null {
    const pruneEmptySession = options?.pruneEmptySession ?? true;
    const session = this.readSession(sessionId);
    if (!session) return null;
    const imgIdx = session.images.findIndex(
      (i) => i.id === imageIdOrFilename || i.filename === imageIdOrFilename
    );
    if (imgIdx === -1) return null;

    const [removed] = session.images.splice(imgIdx, 1);
    const sessionDir = this.resolveSessionDir(session.id);
    this.unlinkImageFile(sessionDir, removed.filename);

    const result: AnnotationPruneResult = {
      removedAnnotations: removed.annotations.length,
      removedImages: [removed.id],
      removedSessions: [],
      touchedSessions: [],
    };

    if (pruneEmptySession && session.images.length === 0) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      result.removedSessions.push(session.id);
    } else {
      session.updatedAt = new Date().toISOString();
      this.saveSession(session);
      result.touchedSessions.push(session.id);
    }

    return result;
  }

  /**
   * Prune annotations and images linked to completed/deleted task IDs across all sessions.
   */
  public pruneByTaskIds(taskIds: string[]): AnnotationPruneResult {
    const result: AnnotationPruneResult = {
      removedAnnotations: 0,
      removedImages: [],
      removedSessions: [],
      touchedSessions: [],
    };
    const idSet = new Set(taskIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean));
    if (idSet.size === 0 || !fs.existsSync(this.annotationsDir)) {
      return result;
    }

    const entries = fs.readdirSync(this.annotationsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let session: AnnotationSession | null = null;
      try {
        session = this.readSession(entry.name);
      } catch {
        continue;
      }
      if (!session) continue;

      let sessionChanged = false;
      const sessionDir = this.resolveSessionDir(session.id);
      const remainingImages: AnnotatedImage[] = [];

      for (const img of session.images) {
        const beforeCount = img.annotations.length;
        img.annotations = img.annotations.filter((ann) => !(ann.taskId && idSet.has(ann.taskId)));
        const removedHere = beforeCount - img.annotations.length;
        const imageMatchedTask = Boolean(img.taskId && idSet.has(img.taskId));

        if (removedHere > 0 || imageMatchedTask) {
          sessionChanged = true;
          result.removedAnnotations += removedHere;
          if (img.annotations.length === 0) {
            this.unlinkImageFile(sessionDir, img.filename);
            result.removedImages.push(`${session.id}/${img.id}`);
            continue;
          }
          if (imageMatchedTask) {
            delete img.taskId;
          }
        }
        remainingImages.push(img);
      }

      if (!sessionChanged) continue;

      if (remainingImages.length === 0) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        result.removedSessions.push(session.id);
      } else {
        session.images = remainingImages;
        session.updatedAt = new Date().toISOString();
        this.saveSession(session);
        result.touchedSessions.push(session.id);
      }
    }

    return result;
  }
}
