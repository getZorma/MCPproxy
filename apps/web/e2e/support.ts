import { createHmac } from 'node:crypto';

/** Port of the production server under test, plain http (`E2E_PORT`, default 3108). */
export const PORT = Number(process.env.E2E_PORT ?? 3108);
/** Port of the TLS front for the public origin (`E2E_TLS_PORT`, default `E2E_PORT` + 1). */
export const TLS_PORT = Number(process.env.E2E_TLS_PORT ?? PORT + 1);
/** Public host the app is configured with; browsers reach it through `e2e/tls-front.ts`. */
export const PUBLIC_HOST = `zorma.test:${TLS_PORT}`;
export const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
/** Where the server really listens; requests sent here carry the public Host explicitly. */
export const DIRECT = `http://127.0.0.1:${PORT}`;

/** Headers a correctly configured reverse proxy would send. */
export const proxied = (extra: Record<string, string> = {}): Record<string, string> => ({
  Host: PUBLIC_HOST,
  'X-Forwarded-For': '203.0.113.7',
  ...extra,
});

/**
 * The admin `e2e/prepare-db.ts` seeds, so the app is past first-run setup. Their authenticator
 * is enrolled with this fixed secret (test-only), so specs can confirm re-authentication or sign
 * in as them with real codes. It is the only administrator: the last-admin guard spec relies on it.
 */
export const E2E_ADMIN = {
  username: 'e2e-admin',
  password: 'e2e admin password 4711',
  totpSecret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
} as const;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text: string): Buffer {
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    acc = (acc << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return Buffer.from(out);
}

const STEP_MS = 30_000;

/**
 * A user's authenticator app. The server accepts every time step at most once and only steps up
 * to one ahead of the current one, so this hands out each step once and, when both usable steps
 * are spent, waits for the next window instead of producing a code the server would refuse.
 */
export class Authenticator {
  #key: Buffer;
  #last: number;

  /** `lastUsedStep`: the step the server last accepted for this user (`user_totp.last_used_step`). */
  constructor(secretBase32: string, lastUsedStep: number | null = null) {
    this.#key = base32Decode(secretBase32);
    this.#last = lastUsedStep ?? 0;
  }

  /** The next unused six-digit code. */
  async next(): Promise<string> {
    const step = Math.max(Math.floor(Date.now() / STEP_MS), this.#last + 1);
    // Usable once the server's current step is at least `step - 1`.
    const wait = (step - 1) * STEP_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait + 500));
    this.#last = step;
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const mac = createHmac('sha1', this.#key).update(counter).digest();
    const offset = mac[19]! & 0x0f;
    const binary =
      ((mac[offset]! & 0x7f) << 24) |
      (mac[offset + 1]! << 16) |
      (mac[offset + 2]! << 8) |
      mac[offset + 3]!;
    return String(binary % 1_000_000).padStart(6, '0');
  }
}
