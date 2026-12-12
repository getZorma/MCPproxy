import { SecretBoxError, totpSecretAad, type SecretBox } from '@zorma/auth';
import { instances, userTotp, type Database } from '@zorma/db';
import { and, isNotNull, isNull } from 'drizzle-orm';
import { instanceSecretAad } from './instances/internal.ts';

export type MasterKeyCheck =
  | { ok: true }
  | {
      ok: false;
      /** Non-secret id of the key the stored value was sealed with (`k1-…`). */
      storedKeyId: string;
      /** Where the value that could not be opened lives. */
      table: 'user_totp' | 'instances';
    };

/**
 * Checks that the loaded master key is the one the stored secrets were sealed with, by opening one
 * TOTP seed and one instance secret. Only a ciphertext sealed with a key that is not loaded counts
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
