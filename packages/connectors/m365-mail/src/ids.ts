import { z } from 'zod';

/**
 * Validators for every value that ends up in a Graph URL or request body. Graph ids are opaque
 * strings (base64-like, may contain `/`, `+`, `=` and `-`); they are length- and charset-checked
 * here and always `encodeURIComponent`-ed by the client, so no value can change a path.
 */

export const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A DNS name with at least two labels, e.g. `contoso.onmicrosoft.com`. */
export const DOMAIN_RE =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
/** Deliberately conservative address syntax (no quoted local parts, no IP literals). */
export const ADDRESS_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9.-]{3,253}$/i;
const GRAPH_ID_RE = /^[A-Za-z0-9+/=_-]{1,512}$/;

export function isGuid(value: string): boolean {
  return GUID_RE.test(value);
}

export function isDomain(value: string): boolean {
  return DOMAIN_RE.test(value);
}

/** Lower-cased address if it is acceptable, otherwise `undefined`. */
export function normalizeAddress(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (!ADDRESS_RE.test(v)) return undefined;
  const domain = v.slice(v.indexOf('@') + 1);
  return isDomain(domain) ? v : undefined;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

export function isGraphId(value: unknown): value is string {
  return typeof value === 'string' && GRAPH_ID_RE.test(value);
}

export const graphIdSchema = z
  .string()
  .regex(GRAPH_ID_RE, 'Not a valid Microsoft Graph id')
  .describe('Opaque Microsoft Graph id as returned by another tool of this server.');

export const messageIdSchema = graphIdSchema.describe(
  'Message id (the `id` from m365_mail_message_search, m365_mail_thread_get or m365_mail_message_get).',
);

/** Well-known folder names Graph accepts in place of a folder id. */
export const WELL_KNOWN_FOLDERS = [
  'inbox',
  'drafts',
  'sentitems',
  'deleteditems',
  'archive',
  'junkemail',
  'outbox',
] as const;

export const folderRefSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (v) => (WELL_KNOWN_FOLDERS as readonly string[]).includes(v) || isGraphId(v),
    `Use a folder id from m365_mail_folder_list or one of: ${WELL_KNOWN_FOLDERS.join(', ')}`,
  )
  .describe(
    `Folder id from m365_mail_folder_list, or a well-known name: ${WELL_KNOWN_FOLDERS.join(', ')}.`,
  );

/** ISO 8601 date (`YYYY-MM-DD`) or date-time with zone (`…T…Z` / `…+01:00`). */
export const dateTimeSchema = z
  .string()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2}))?$/,
    'Expected YYYY-MM-DD or an ISO 8601 date-time with zone, e.g. 2026-12-01T08:00:00Z',
  )
  .refine((s) => !Number.isNaN(new Date(s.length === 10 ? `${s}T00:00:00Z` : s).getTime()), {
    message: 'Not a valid date',
  });

/** UTC ISO timestamp for a `$filter` comparison. */
export function toGraphDateTime(value: string): string {
  const d = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  return d.toISOString();
}

export const addressSchema = z
  .string()
  .max(320)
  .transform((v, ctx) => {
    const n = normalizeAddress(v);
    if (!n) {
      ctx.addIssue({
        code: 'custom',
        message: `"${v.slice(0, 80)}" is not a valid e-mail address`,
      });
      return z.NEVER;
    }
    return n;
  });

export const recipientSchema = z.union([
  addressSchema,
  z.object({
    address: addressSchema,
    name: z.string().max(200).optional(),
  }),
]);
export type RecipientInput = z.infer<typeof recipientSchema>;

export interface Recipient {
  address: string;
  name?: string;
}

export function toRecipient(r: RecipientInput): Recipient {
  if (typeof r === 'string') return { address: r };
  const name = r.name?.replace(/[\r\n\t]+/g, ' ').trim();
  return name ? { address: r.address, name } : { address: r.address };
}
