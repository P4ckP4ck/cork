import crypto from 'node:crypto';

export const E2E_ENVELOPE_VERSION = 1 as const;
export const E2E_ALGORITHM = 'A256GCM' as const;

export interface EncryptedEnvelope {
  corkEncrypted: 1;
  alg: 'A256GCM';
  iv: string;
  ct: string;
}

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

function decodeBase64Flexible(raw: string, label: string): Buffer {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error(`${label} is required`);
  }
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64url');
    if (buf.toString('base64url') !== trimmed.replace(/=+$/, '')) {
      throw new Error(`Invalid ${label} encoding`);
    }
    return buf;
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'base64');
  }
  throw new Error(`Invalid ${label} format`);
}

function decodeKeyBytes(rawKey: string): Buffer {
  const buf = decodeBase64Flexible(rawKey, 'encryption key');
  if (buf.length !== AES_KEY_BYTES) {
    throw new Error(`Encryption key must be ${AES_KEY_BYTES} bytes (got ${buf.length})`);
  }
  return buf;
}

/**
 * Generate a fresh 256-bit AES-GCM key encoded as unpadded base64url (43 chars).
 */
export function generateEncryptionKey(): string {
  return crypto.randomBytes(AES_KEY_BYTES).toString('base64url');
}

/**
 * Validate and normalize an AES-256-GCM key to canonical unpadded base64url.
 */
export function normalizeEncryptionKey(raw: string): string {
  return decodeKeyBytes(raw).toString('base64url');
}

/**
 * Type guard matching valid v1 A256GCM encrypted JSON envelopes.
 */
export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    obj.corkEncrypted === E2E_ENVELOPE_VERSION &&
    obj.alg === E2E_ALGORITHM &&
    typeof obj.iv === 'string' &&
    obj.iv.length > 0 &&
    typeof obj.ct === 'string' &&
    obj.ct.length > 0
  );
}

/**
 * Encrypt any JSON-serializable payload with AES-256-GCM using a fresh 96-bit IV.
 * Output stores `ciphertext || authTag` in `ct` for Web Crypto SubtleCrypto compatibility.
 */
export function encryptJsonPayload(data: unknown, encryptionKey: string, aad?: string): string {
  const key = decodeKeyBytes(encryptionKey);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf-8');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  if (aad) {
    cipher.setAAD(Buffer.from(aad, 'utf-8'));
  }

  const enc1 = cipher.update(plaintext);
  const enc2 = cipher.final();
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([enc1, enc2, tag]);

  const envelope: EncryptedEnvelope = {
    corkEncrypted: E2E_ENVELOPE_VERSION,
    alg: E2E_ALGORITHM,
    iv: iv.toString('base64url'),
    ct: combined.toString('base64url'),
  };
  return JSON.stringify(envelope, null, 2);
}

/**
 * Decrypt a v1 A256GCM envelope produced by Node crypto or Web Crypto SubtleCrypto.
 */
export function decryptJsonPayload<T>(
  envelope: EncryptedEnvelope,
  encryptionKey: string,
  aad?: string
): T {
  if (!isEncryptedEnvelope(envelope)) {
    throw new Error('Invalid or unsupported encrypted payload envelope');
  }

  const key = decodeKeyBytes(encryptionKey);
  const iv = decodeBase64Flexible(envelope.iv, 'IV');
  if (iv.length !== GCM_IV_BYTES) {
    throw new Error(`Invalid AES-GCM IV length (${iv.length} bytes)`);
  }

  const combined = decodeBase64Flexible(envelope.ct, 'ciphertext');
  if (combined.length < GCM_TAG_BYTES) {
    throw new Error('Encrypted payload is truncated');
  }

  const ciphertext = combined.subarray(0, combined.length - GCM_TAG_BYTES);
  const authTag = combined.subarray(combined.length - GCM_TAG_BYTES);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  if (aad) {
    decipher.setAAD(Buffer.from(aad, 'utf-8'));
  }
  decipher.setAuthTag(authTag);

  const dec1 = decipher.update(ciphertext);
  const dec2 = decipher.final();
  const jsonText = Buffer.concat([dec1, dec2]).toString('utf-8');
  return JSON.parse(jsonText) as T;
}
