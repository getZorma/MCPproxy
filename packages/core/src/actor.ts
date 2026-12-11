import type { UserId, UserRole } from '@zorma/shared';

/** Who performs a service operation; recorded in `audit_admin_events`. */
export type Actor =
  | {
      kind: 'user';
      userId: UserId;
      username: string;
      role: UserRole;
      ip: string | null;
      requestId: string;
    }
  | {
      /** Jobs, migrations, first-run setup. */
      kind: 'system';
      username: string;
      requestId: string;
    };

export function systemActor(requestId: string, username = 'system'): Actor {
  return { kind: 'system', username, requestId };
}
