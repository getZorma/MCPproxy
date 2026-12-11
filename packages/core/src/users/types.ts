import type { UserId, UserKind, UserRole, UserStatus } from '@zorma/shared';

/** What the dashboard sees of a user. Never contains the password hash. */
export interface UserDto {
  id: UserId;
  username: string;
  email: string | null;
  kind: UserKind;
  role: UserRole;
  status: UserStatus;
  groupNames: string[];
  /** Tokens that are neither revoked nor expired. */
  tokenCount: number;
  totpEnrolled: boolean;
  /** False until an invite was accepted (always false for service accounts). */
  passwordSet: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/** The plaintext token exists only in this return value; the database keeps its SHA-256. */
export interface InviteLink {
  token: string;
  expiresAt: Date;
}

export interface CreateUserInput {
  username: string;
  email?: string | null;
  role: UserRole;
  kind: UserKind;
}

export interface CreateUserOutput {
  user: UserDto;
  /** Present for human users only. */
  invite: InviteLink | null;
}
