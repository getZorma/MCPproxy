import {
  createMasterKeyFile,
  createSecretBox,
  readMasterKeyFile,
  SecretBoxError,
  totpSecretAad,
  type SecretBox,
} from '@zorma/auth';
import { instanceOauth, instances, userTotp, type Database } from '@zorma/db';
import { and, isNotNull, isNull } from 'drizzle-orm';
import { instanceSecretAad } from './instances/internal.ts';
import { instanceOauthAad } from './upstream-oauth/store.ts';

export type MasterKeyCheck =
  | { ok: true }
  | {
      ok: false;
      /** Non-secret id of the key the stored value was sealed with (`k1-…`). */
      storedKeyId: string;
      /** Where the value that could not be opened lives. */
      table: 'user_totp' | 'instances' | 'instance_oauth';
    };

/**
 * Checks that the loaded master key is the one the stored secrets were sealed with, by opening one
 * TOTP seed, one instance secret and one stored upstream OAuth authorization. Only a ciphertext sealed with a key that is not loaded counts
 * (`unknown_key`): a single damaged row must not stop the whole gateway, a wrong key file must,
 * before anyone signs in or anything new is sealed with it. An empty database passes.
 */
export async function checkMasterKey(db: Database, secretBox: SecretBox): Promise<MasterKeyCheck> {
  const [totp] = await db
    .select({
      userId: userTotp.userId,
      keyId: userTotp.secretKeyId,
      ciphertext: userTotp.secretCiphertext,
    })
    .from(userTotp)
    .limit(1);
  if (totp) {
    const failed = await unknownKey(
      secretBox,
      totp.keyId,
      totp.ciphertext,
      totpSecretAad(totp.userId),
    );
    if (failed) return { ok: false, storedKeyId: totp.keyId, table: 'user_totp' };
  }

  const [instance] = await db
    .select({
      id: instances.id,
      keyId: instances.secretsKeyId,
      ciphertext: instances.secretsCiphertext,
    })
    .from(instances)
    .where(and(isNull(instances.deletedAt), isNotNull(instances.secretsCiphertext)))
    .limit(1);
  if (instance?.keyId && instance.ciphertext) {
    const failed = await unknownKey(
      secretBox,
      instance.keyId,
      instance.ciphertext,
      instanceSecretAad(instance.id),
    );
    if (failed) return { ok: false, storedKeyId: instance.keyId, table: 'instances' };
  }

  const [oauth] = await db
    .select({
      id: instanceOauth.instanceId,
      keyId: instanceOauth.secretsKeyId,
      ciphertext: instanceOauth.secretsCiphertext,
    })
    .from(instanceOauth)
    .where(isNotNull(instanceOauth.secretsCiphertext))
    .limit(1);
  if (oauth?.keyId && oauth.ciphertext) {
    const failed = await unknownKey(
      secretBox,
      oauth.keyId,
      oauth.ciphertext,
      instanceOauthAad(oauth.id),
    );
    if (failed) return { ok: false, storedKeyId: oauth.keyId, table: 'instance_oauth' };
  }
  return { ok: true };
}

async function unknownKey(
  secretBox: SecretBox,
  keyId: string,
  ciphertext: Buffer,
  aad: string,
): Promise<boolean> {
  try {
    (await secretBox.open({ keyId, ciphertext }, aad)).fill(0);
    return false;
  } catch (error) {
    return error instanceof SecretBoxError && error.code === 'unknown_key';
  }
}

/**
 * Distinct ids of the keys that sealed something in this database (TOTP seeds, including
 * unconfirmed enrollments, instance secrets and upstream OAuth tokens). Empty means nothing sealed
 * is stored: only then is it safe to start with a new master key. Pending OAuth authorization
 * requests are left out on purpose: they live ten minutes, and losing one costs a new click, not
 * data.
 */
export async function sealedKeyIds(db: Database): Promise<string[]> {
  const totp = await db.selectDistinct({ keyId: userTotp.secretKeyId }).from(userTotp).limit(10);
  const secrets = await db
    .selectDistinct({ keyId: instances.secretsKeyId })
    .from(instances)
    .where(and(isNotNull(instances.secretsCiphertext), isNotNull(instances.secretsKeyId)))
    .limit(10);
  const oauth = await db
    .selectDistinct({ keyId: instanceOauth.secretsKeyId })
    .from(instanceOauth)
    .where(isNotNull(instanceOauth.secretsKeyId))
    .limit(10);
  const ids = new Set<string>();
  for (const row of [...totp, ...secrets, ...oauth]) if (row.keyId) ids.add(row.keyId);
  return [...ids].sort();
}

export type MasterKeyPreparation =
  | { ok: true; secretBox: SecretBox & { readonly keyId: string }; generated: boolean }
  | {
      ok: false;
      /**
       * `missing`: the file does not exist but the database holds data sealed with
       * `expectedKeyIds`. `missing_not_allowed`: the file does not exist, the database holds
       * nothing sealed, and the caller may not create keys (the container). `wrong_key`: the file
       * holds key `loadedKeyId`, the data was sealed with `expectedKeyIds`.
       */
      reason: 'missing' | 'missing_not_allowed' | 'wrong_key';
      path: string;
      expectedKeyIds: string[];
      loadedKeyId?: string;
    };

export interface PrepareMasterKeyOptions {
  /** Whether this start path may generate a key on a fresh install (not the container). */
  allowGenerate: boolean;
  warn?: (message: string) => void;
}

/**
 * The one rule for the master key at start-up, shared by every start path (`pnpm dev`,
 * `pnpm start`, the container's migrate step and server):
 *
 * - the file exists → it must open the stored secrets (`wrong_key` otherwise);
 * - the file is missing and the database holds no sealed data at all → a new key is generated
 *   (only where `allowGenerate` is set) — a truly fresh install;
 * - the file is missing and sealed data exists → refuse (`missing`), and write nothing: a new key
 *   would make every stored upstream secret and TOTP seed unreadable for good.
 *
 * Needs a migrated database.
 */
export async function prepareMasterKey(
  db: Database,
  path: string,
  options: PrepareMasterKeyOptions,
): Promise<MasterKeyPreparation> {
  let key = await readMasterKeyFile(path, options);
  let generated = false;
  if (!key) {
    const expectedKeyIds = await sealedKeyIds(db);
    if (expectedKeyIds.length > 0) return { ok: false, reason: 'missing', path, expectedKeyIds };
    if (!options.allowGenerate) {
      return { ok: false, reason: 'missing_not_allowed', path, expectedKeyIds };
    }
    key = await createMasterKeyFile(path, options);
    generated = true;
  }
  const secretBox = createSecretBox({ current: key });
  key.fill(0);
  const check = await checkMasterKey(db, secretBox);
  if (!check.ok) {
    return {
      ok: false,
      reason: 'wrong_key',
      path,
      expectedKeyIds: [check.storedKeyId],
      loadedKeyId: secretBox.keyId,
    };
  }
  return { ok: true, secretBox, generated };
}

/** Operator-facing explanation of a refused master key (no key material, only ids and paths). */
export function describeMasterKeyRefusal(
  failure: Extract<MasterKeyPreparation, { ok: false }>,
): string {
  const expected = failure.expectedKeyIds.join(', ');
  switch (failure.reason) {
    case 'missing':
      return [
        `Start-up refused: the master key file ${failure.path} (MASTER_KEY_FILE) does not exist,`,
        `but the database holds secrets and TOTP seeds encrypted with key ${expected}.`,
        `Put the original key file (key id ${expected}) back at ${failure.path} from your key backup and start again.`,
        'No new key was generated: it could not open the stored data. Nothing was changed.',
      ].join('\n');
    case 'missing_not_allowed':
      return [
        `Start-up refused: the master key file ${failure.path} (MASTER_KEY_FILE) does not exist.`,
        'The database holds no encrypted data yet, so this is a fresh install: create the key first',
        `(32 random bytes, e.g. head -c 32 /dev/urandom > ${failure.path}; chmod 0400), see docs/deployment.md.`,
      ].join('\n');
    case 'wrong_key':
      return [
        `Start-up refused: MASTER_KEY_FILE (${failure.path}) holds key ${failure.loadedKeyId ?? 'unknown'},`,
        `but the stored secrets were encrypted with key ${expected}; the loaded key cannot open them.`,
        `Put the original key file (key id ${expected}) at ${failure.path} from your key backup and start again. Nothing was changed.`,
      ].join('\n');
  }
}
