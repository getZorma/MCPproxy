import type { MailboxRight } from './config.ts';

/** Exchange Online application role (RBAC for Applications) a tool needs. */
export type ExchangeRole = 'Mail.Read' | 'Mail.ReadWrite' | 'Mail.Send';

/**
 * Mailbox right (instance config) each tool needs, filled in by `m365Tool` when a tool is
 * declared, so the tool definition is the single source.
 */
export const TOOL_RIGHTS = new Map<string, MailboxRight | null>();

/** Exchange role per mailbox right. */
export function roleFor(right: MailboxRight | null): ExchangeRole {
  if (right === 'send') return 'Mail.Send';
  if (right === 'modify' || right === 'delete') return 'Mail.ReadWrite';
  return 'Mail.Read';
}

/** Entra application permissions that reach every mailbox in the tenant. */
export const TENANT_WIDE_MAIL_ROLES = [
  'Mail.Read',
  'Mail.ReadBasic',
  'Mail.ReadBasic.All',
  'Mail.ReadWrite',
  'Mail.Send',
];
