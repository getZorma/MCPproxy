/** Ciphertext plus the id of the key that produced it (stored as `*_ciphertext` / `*_key_id`). */
export interface SealedSecret {
  keyId: string;
  ciphertext: Buffer;
}

/**
 * Authenticated encryption for upstream secrets and TOTP seeds (AES-256-GCM, key from
 * `MASTER_KEY_FILE`). The AAD binds a ciphertext to its row, e.g. `instance:<id>` or
 * `totp:<userId>`, so ciphertexts cannot be swapped between rows. `open` throws on any
 * authentication failure.
 */
export interface SecretBox {
  seal(plaintext: Uint8Array, aad: string): Promise<SealedSecret>;
  open(sealed: SealedSecret, aad: string): Promise<Buffer>;
}
