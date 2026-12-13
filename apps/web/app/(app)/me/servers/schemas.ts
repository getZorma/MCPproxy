import { z } from 'zod';
import { probeNewSchema } from '@/app/(app)/servers/schemas';
import { ownSlugPrefixSchema } from '@/lib/ui/own-servers';

/**
 * Input shapes of the actions on the signed-in user's own servers. Everything but creating has
 * the same shape as the admin actions (re-exported here); a server is addressed by its id and the
 * service answers `not_found` for anything the user does not own.
 */
export {
  enabledSchema,
  idSchema,
  maxRiskSchema,
  probeNewSchema,
  renameSchema,
  rotateSchema,
  setTlsSchema,
  toolSchema,
  toolsByRiskSchema,
  updateConfigSchema,
} from '@/app/(app)/servers/schemas';

/** The slug is an optional readable prefix; the service always appends a random suffix. */
export const createOwnSchema = probeNewSchema.extend({
  slug: ownSlugPrefixSchema,
  displayName: z.string().trim().min(1, 'Name is required').max(255),
});
