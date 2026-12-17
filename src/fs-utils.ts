import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve the directory containing the current module safely.
 * Falls back gracefully when realpathSync fails (e.g. Bun standalone executables using virtual /$bunfs paths).
 */
export function resolveModuleDir(metaUrl: string): string {
  try {
    const filePath = fileURLToPath(metaUrl);
    try {
      return path.dirname(fs.realpathSync(filePath));
    } catch {
      return path.dirname(filePath);
    }
  } catch {
    return process.execPath ? path.dirname(process.execPath) : process.cwd();
  }
}

export function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function cleanAttachmentBasename(base: string): string {
  const replaced = base.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-+/g, '-');
  const stripped = replaced.replace(/^[-.]+/, '').replace(/-+$/, '');
  if (!stripped) return 'attachment.bin';
  if (stripped.length <= 100) return stripped;
  const ext = path.posix.extname(stripped);
  if (ext && ext.length < 24) {
    const stem = stripped.slice(0, 100 - ext.length).replace(/[-.]+$/, '') || 'attachment';
    return stem + ext;
  }
  return stripped.slice(0, 100);
}

export function validateAttachmentName(rawName: string): string {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    /^[a-zA-Z]:/.test(trimmed)
  ) {
    throw new Error('Invalid attachment filename: path traversal is not allowed');
  }
  return cleanAttachmentBasename(trimmed);
}

export function sanitizeAttachmentName(rawName: string): string {
  const normalized = typeof rawName === 'string' ? rawName.replace(/\\/g, '/').trim() : '';
  const base = path.posix.basename(normalized);
  return cleanAttachmentBasename(base);
}

export function inferMimeType(filename: string): string {
  const ext = path.posix.extname(filename.toLowerCase());
  switch (ext) {
    case '.json':
      return 'application/json';
    case '.txt':
    case '.log':
      return 'text/plain; charset=utf-8';
    case '.md':
      return 'text/markdown; charset=utf-8';
    case '.csv':
      return 'text/csv; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Atomically write JSON (with optional leading header) via temp file and rename with retry.
 */
export function writeJsonAtomic(targetPath: string, data: unknown, header = ''): void {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const rand = Math.random().toString(36).slice(2, 6);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  fs.writeFileSync(tmpPath, header + JSON.stringify(data, null, 2) + '\n', 'utf-8');

  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }
}
