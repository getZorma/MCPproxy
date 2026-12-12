import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSecretBox,
  loadMasterKey,
  masterKeyId,
  MASTER_KEY_BYTES,
  readMasterKeyFile,
  SecretBoxError,
} from './secret-box-aes.ts';

const key = (fill: number) => Buffer.alloc(MASTER_KEY_BYTES, fill);

describe('createSecretBox', () => {
  it('round-trips with the same AAD and uses a fresh nonce each time', async () => {
    const box = createSecretBox({ current: key(1) });
    const a = await box.seal(Buffer.from('s3cret'), 'instance:abc');
    const b = await box.seal(Buffer.from('s3cret'), 'instance:abc');
    expect(a.keyId).toBe(masterKeyId(key(1)));
    expect(a.ciphertext.equals(b.ciphertext)).toBe(false);
    expect((await box.open(a, 'instance:abc')).toString()).toBe('s3cret');
  });

  it('rejects a different AAD', async () => {
    const box = createSecretBox({ current: key(1) });
    const sealed = await box.seal(Buffer.from('x'), 'totp:user-a');
    await expect(box.open(sealed, 'totp:user-b')).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('rejects a wrong key with the same key id and an unknown key id', async () => {
    const sealed = await createSecretBox({ current: key(1) }).seal(Buffer.from('x'), 'a');
    const other = createSecretBox({ current: key(2) });
    await expect(other.open(sealed, 'a')).rejects.toMatchObject({ code: 'unknown_key' });
    await expect(other.open({ ...sealed, keyId: other.keyId }, 'a')).rejects.toMatchObject({
      code: 'decrypt_failed',
    });
  });

  it('rejects tampered and truncated ciphertexts', async () => {
    const box = createSecretBox({ current: key(1) });
    const sealed = await box.seal(Buffer.from('hello'), 'a');
    const tampered = Buffer.from(sealed.ciphertext);
    tampered[tampered.length - 1]! ^= 1;
    await expect(box.open({ ...sealed, ciphertext: tampered }, 'a')).rejects.toBeInstanceOf(
      SecretBoxError,
    );
    await expect(
      box.open({ ...sealed, ciphertext: sealed.ciphertext.subarray(0, 10) }, 'a'),
    ).rejects.toMatchObject({ code: 'malformed' });
  });

  it('opens ciphertexts of previous keys after rotation', async () => {
    const sealed = await createSecretBox({ current: key(1) }).seal(Buffer.from('old'), 'a');
    const rotated = createSecretBox({ current: key(2), previous: [key(1)] });
    expect((await rotated.open(sealed, 'a')).toString()).toBe('old');
    expect((await rotated.seal(Buffer.from('new'), 'a')).keyId).toBe(masterKeyId(key(2)));
  });

  it('validates key length and AAD', async () => {
    expect(() => createSecretBox({ current: Buffer.alloc(16) })).toThrow(SecretBoxError);
    await expect(createSecretBox({ current: key(1) }).seal(Buffer.from('x'), '')).rejects.toThrow(
      TypeError,
    );
  });
});

describe('loadMasterKey', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'zorma-key-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('generates a 0600 key file with a loud warning when missing', async () => {
    const warnings: string[] = [];
    const path = join(dir, 'nested', 'master.key');
    const first = await loadMasterKey(path, {
      warn: (m) => warnings.push(m),
      createIfMissing: true,
    });
    expect(first).toHaveLength(MASTER_KEY_BYTES);
    expect(warnings.join('\n')).toMatch(/BACK THIS FILE UP/);
    expect(warnings.join('\n')).toContain(masterKeyId(first));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await readFile(path)).equals(first)).toBe(true);

    const again = await loadMasterKey(path, { warn: (m) => warnings.push(m) });
    expect(again.equals(first)).toBe(true);
    expect(warnings).toHaveLength(1);
  });

  it('refuses a missing file unless asked to create one, and writes nothing', async () => {
    const path = join(dir, 'absent', 'master.key');
    await expect(loadMasterKey(path, { warn: () => {} })).rejects.toMatchObject({
      code: 'missing_key',
    });
    expect(await readMasterKeyFile(path)).toBeNull();
    await expect(stat(join(dir, 'absent'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a key file of the wrong size', async () => {
    const path = join(dir, 'bad.key');
    await writeFile(path, 'too short', { mode: 0o600 });
    await expect(loadMasterKey(path, { warn: () => {} })).rejects.toMatchObject({
      code: 'invalid_key',
    });
  });

  it('warns about permissive file modes', async () => {
    const path = join(dir, 'open.key');
    await writeFile(path, key(3), { mode: 0o644 });
    const warnings: string[] = [];
    await loadMasterKey(path, { warn: (m) => warnings.push(m) });
    expect(warnings.join('\n')).toMatch(/chmod 600/);
  });
});
