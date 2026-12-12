import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getRuntime } from '@zorma/shared';
import { sha256 } from './crypto.ts';
import type { SealedSecret, SecretBox } from './secret-box.ts';

declare module '@zorma/shared' {
  interface ZormaRuntime {
    secretBox?: Promise<SecretBox>;
  }
}

export const MASTER_KEY_BYTES = 32;

/** Format version byte at the start of every ciphertext. */
const VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;

export type SecretBoxErrorCode =
  'unknown_key' | 'malformed' | 'decrypt_failed' | 'invalid_key' | 'missing_key';

/** Raised by the AES-GCM {@link SecretBox}. Messages never contain key material or plaintext. */
export class SecretBoxError extends Error {
  readonly code: SecretBoxErrorCode;
  constructor(code: SecretBoxErrorCode, message: string) {
    super(message);
    this.name = 'SecretBoxError';
    this.code = code;
  }
}

/**
 * Stable, non-secret identifier of a key (first 16 hex chars of a domain-separated SHA-256).
 * Stored next to each ciphertext so that a later key rotation knows which key to use.
 */
export function masterKeyId(key: Uint8Array): string {
  return `k1-${sha256(Buffer.concat([Buffer.from('zorma.secret-box.key-id\0'), key]))
    .subarray(0, 8)
    .toString('hex')}`;
}

export interface SecretBoxKeys {
  /** Key used for new ciphertexts. */
  current: Uint8Array;
  /** Older keys that may still be needed to open existing ciphertexts. */
  previous?: readonly Uint8Array[];
}

function aadBytes(aad: string): Buffer {
  if (aad.length === 0) throw new TypeError('SecretBox AAD must not be empty');
  // The version byte is bound too, so a ciphertext cannot be reinterpreted under another format.
  return Buffer.concat([Buffer.from([VERSION]), Buffer.from(aad, 'utf8')]);
}

/**
 * AES-256-GCM {@link SecretBox}. Layout of `ciphertext`: version (1) ‖ nonce (12) ‖ tag (16) ‖
 * encrypted data. Nonces are random (96 bits); at the volumes this product encrypts, the
 * collision bound for random GCM nonces is irrelevant.
 */
export function createSecretBox(keys: SecretBoxKeys): SecretBox & { readonly keyId: string } {
  const byId = new Map<string, Buffer>();
  for (const key of [keys.current, ...(keys.previous ?? [])]) {
    if (key.length !== MASTER_KEY_BYTES) {
      throw new SecretBoxError('invalid_key', `Master key must be ${MASTER_KEY_BYTES} bytes`);
    }
    byId.set(masterKeyId(key), Buffer.from(key));
  }
  const currentId = masterKeyId(keys.current);
  const currentKey = byId.get(currentId)!;

  return {
    keyId: currentId,
    async seal(plaintext, aad) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', currentKey, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(aadBytes(aad));
      const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const ciphertext = Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), body]);
      return { keyId: currentId, ciphertext };
    },
    async open(sealed: SealedSecret, aad) {
      const key = byId.get(sealed.keyId);
      if (!key) {
        throw new SecretBoxError(
          'unknown_key',
          `Ciphertext was sealed with key ${sealed.keyId}, which is not loaded (check MASTER_KEY_FILE)`,
        );
      }
      const data = sealed.ciphertext;
      if (data.length < HEADER_BYTES || data[0] !== VERSION) {
        throw new SecretBoxError('malformed', 'Ciphertext is truncated or has an unknown format');
      }
      const nonce = data.subarray(1, 1 + NONCE_BYTES);
      const tag = data.subarray(1 + NONCE_BYTES, HEADER_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(aadBytes(aad));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(data.subarray(HEADER_BYTES)), decipher.final()]);
      } catch {
        throw new SecretBoxError(
          'decrypt_failed',
          'Decryption failed: wrong master key, wrong AAD (ciphertext belongs to another row) or tampered data',
        );
      }
    },
  };
}

export interface LoadMasterKeyOptions {
  /** Receives warnings (new key generated, permissive file mode). Defaults to `console.warn`. */
  warn?: (message: string) => void;
  /**
   * Generate the file when it does not exist. Only for callers that have established that no
   * stored data was sealed with an earlier key (see `prepareMasterKey` in `@zorma/core`) and for
   * tests; everything else must treat a missing key file as an error.
   */
  createIfMissing?: boolean;
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/**
 * Reads and validates the 32-byte master key, or returns `null` when the file does not exist.
 * Never creates anything.
 */
export async function readMasterKeyFile(
  path: string,
  options: Pick<LoadMasterKeyOptions, 'warn'> = {},
): Promise<Buffer | null> {
  const warn = options.warn ?? ((m: string) => console.warn(m));
  let key: Buffer;
  try {
    key = await readFile(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null;
    throw error;
  }
  if (key.length !== MASTER_KEY_BYTES) {
    throw new SecretBoxError(
      'invalid_key',
      `Master key file ${path} must contain exactly ${MASTER_KEY_BYTES} raw bytes, found ${key.length}`,
    );
  }
  if (process.platform !== 'win32') {
    const { mode } = await stat(path);
    if ((mode & 0o077) !== 0) {
      warn(
        `Master key file ${path} is readable by group or others (mode ${(mode & 0o777).toString(8)}); run chmod 600.`,
      );
    }
  }
  return key;
}

/**
 * Reads the 32-byte master key. A missing file is an error (`missing_key`) unless
 * `createIfMissing` is set: then a new random key is written with mode 0600 (exclusive create, so
 * concurrent starts cannot overwrite each other) and a loud warning asks the operator to back it
 * up, because losing the key makes every stored upstream secret and TOTP seed unrecoverable.
 */
export async function loadMasterKey(
  path: string,
  options: LoadMasterKeyOptions = {},
): Promise<Buffer> {
  const existing = await readMasterKeyFile(path, options);
  if (existing) return existing;
  if (!options.createIfMissing) {
    throw new SecretBoxError('missing_key', `Master key file ${path} does not exist`);
  }
  return createMasterKeyFile(path, options);
}

/**
 * Writes a new random master key to `path` (exclusive create, mode 0600, parent directories
 * 0700) and warns loudly. When another process created the file first, its key is returned.
 */
export async function createMasterKeyFile(
  path: string,
  options: Pick<LoadMasterKeyOptions, 'warn'> = {},
): Promise<Buffer> {
  const warn = options.warn ?? ((m: string) => console.warn(m));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const key = randomBytes(MASTER_KEY_BYTES);
  let handle;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (error) {
    // Another process created it first: use theirs.
    if (isErrno(error, 'EEXIST')) return loadMasterKey(path, { warn });
    throw error;
  }
  try {
    await handle.writeFile(key);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(path, 0o600);
  const line = '!'.repeat(78);
  warn(
    [
      line,
      `A NEW MASTER KEY WAS GENERATED AT ${path} (key id ${masterKeyId(key)})`,
      'BACK THIS FILE UP NOW. It encrypts every upstream secret and TOTP seed.',
      'Without it, those secrets cannot be recovered and every user must re-enroll TOTP.',
      line,
    ].join('\n'),
  );
  return key;
}

/**
 * Process-wide {@link SecretBox} from `MASTER_KEY_FILE` (stored on the runtime object). A missing
 * file is an error here: the start-up sequence decides whether a new key may be generated
 * (`prepareMasterKey` in `@zorma/core`) and installs the result with {@link setSecretBox}.
 */
export function getSecretBox(env: NodeJS.ProcessEnv = process.env): Promise<SecretBox> {
  const runtime = getRuntime();
  if (!runtime.secretBox) {
    const path = env.MASTER_KEY_FILE;
    if (!path) return Promise.reject(new Error('MASTER_KEY_FILE is not set'));
    const pending = loadMasterKey(path).then((current) => createSecretBox({ current }));
    // Do not cache a failure: the operator may fix the file without restarting the process.
    pending.catch(() => {
      if (runtime.secretBox === pending) delete runtime.secretBox;
    });
    runtime.secretBox = pending;
  }
  return runtime.secretBox;
}

/** Installs the process-wide {@link SecretBox} (after the start-up check accepted the key). */
export function setSecretBox(box: SecretBox): void {
  getRuntime().secretBox = Promise.resolve(box);
}
