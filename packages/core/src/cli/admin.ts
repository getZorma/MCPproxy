/**
 * Operator commands that run on the host, next to the database (`docker compose exec app node
 * /app/admin.mjs …` in the image, `pnpm admin-recover …` in development). Whoever can run them
 * already has the database credentials and the master key: the same trust level as the first-run
 * setup code, which is why they act as the `system` actor without a password.
 *
 * Output goes to the operator's terminal only. The recovery link is a credential: it is printed
 * once to stdout, never written to the server log, and stored only as a SHA-256.
 */
import { revokeAllSessionsForUser } from '@zorma/auth';
import type { Database } from '@zorma/db';
import { newId } from '@zorma/shared';
import { systemActor } from '../actor.ts';
import { DbAuditSink } from '../audit-log/db-audit-sink.ts';
import type { PasswordHasher, SessionRevoker } from '../users/ports.ts';
import { createUserService } from '../users/service.ts';

export interface AdminCommandIo {
  db: Database;
  /** `PUBLIC_BASE_URL`, for the printed link. */
  publicBaseUrl: string;
  out: (text: string) => void;
  err: (text: string) => void;
  now?: () => Date;
}

const USAGE = [
  'Usage: admin-recover <username> [--revoke-tokens]',
  '',
  '  Recovers an administrator who lost the password and/or the authenticator: resets the',
  '  authenticator and recovery codes, ends every dashboard session of the account and prints a',
  '  one-time link (valid 30 minutes) to set a new password; the authenticator is enrolled again',
  '  at the next sign-in. Personal access tokens stay valid unless --revoke-tokens is given.',
].join('\n');

/** The recovery command does not hash anything; the user service still needs the port. */
const unusedHasher: PasswordHasher = {
  hash: () => Promise.reject(new Error('password hashing is not available in operator commands')),
  checkPolicy: () => ({ ok: false, error: 'not available in operator commands' }),
};

const sessionRevoker: SessionRevoker = {
  async revokeAllForUser(tx, userId) {
    // A drizzle transaction is structurally a `Database`; the revocation joins it.
    await revokeAllSessionsForUser(tx as unknown as Database, userId);
  },
};

/** Runs one operator command; returns the process exit code. */
export async function runAdminCommand(
  args: readonly string[],
  io: AdminCommandIo,
): Promise<number> {
  const [command, ...rest] = args;
  if (command !== 'admin-recover') {
    io.err(USAGE);
    return 2;
  }
  const flags = rest.filter((a) => a.startsWith('--'));
  const positional = rest.filter((a) => !a.startsWith('--'));
  const unknownFlags = flags.filter((f) => f !== '--revoke-tokens');
  if (positional.length !== 1 || unknownFlags.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const username = positional[0]!;
  const revokeTokens = flags.includes('--revoke-tokens');

  const users = createUserService({
    db: io.db,
    audit: new DbAuditSink(io.db),
    hasher: unusedHasher,
    sessions: sessionRevoker,
    ...(io.now && { now: io.now }),
  });
  const result = await users.recoverAdmin(
    systemActor(`cli-${newId()}`, 'operator (admin-recover)'),
    username,
    { revokeTokens },
  );
  if (!result.ok) {
    io.err(
      [
        `Refused: ${result.error.message}.`,
        'The command only recovers active administrator accounts (not users, service accounts or',
        'disabled accounts). Nothing was changed.',
      ].join('\n'),
    );
    return 1;
  }

  const { invite, revokedTokens } = result.value;
  const link = `${io.publicBaseUrl.replace(/\/+$/, '')}/invite/${invite.token}`;
  io.out(
    [
      `Administrator "${result.value.username}" is being recovered:`,
      '  - the authenticator and the recovery codes were reset,',
      '  - every dashboard session of the account was ended,',
      revokeTokens
        ? `  - ${revokedTokens} personal access token(s) were revoked,`
        : '  - personal access tokens stay valid (use --revoke-tokens if they may be compromised),',
      '  - the event was written to the audit log.',
      '',
      'Open this one-time link in a browser that can reach the dashboard (it is valid until',
      `${invite.expiresAt.toISOString()} and works once):`,
      '',
      `    ${link}`,
      '',
      'Set a new password there, sign in, and enroll the authenticator again; store the new',
      'recovery codes offline. The link is a credential: do not paste it into tickets or chats.',
      'Run the command again for a new link (the previous one stops working).',
    ].join('\n'),
  );
  return 0;
}
