import { riskSchema } from '@zorma/shared';
import { z } from 'zod';
import { RESERVED_SLUGS } from '@/lib/ui/slug';

/** Input shapes of the server actions. Kept apart because a `'use server'` file exports functions only. */
export const idSchema = z.object({ id: z.uuid() });

export const tlsSchema = z.object({
  mode: z.enum(['system', 'custom_ca', 'pinned', 'insecure']),
  caPem: z.string().max(70_000).optional(),
  fingerprintSha256: z.string().max(200).optional(),
});

export const valuesSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

export const probeNewSchema = z.object({
  connectorType: z.string().min(1).max(64),
  config: valuesSchema,
  secrets: valuesSchema,
  tls: tlsSchema,
});

export const createSchema = probeNewSchema.extend({
  slug: z
    .string()
    .min(3)
    .max(48)
    .refine((slug) => !RESERVED_SLUGS.includes(slug), 'This slug is reserved'),
  displayName: z.string().trim().min(1, 'Name is required').max(255),
});

export const renameSchema = idSchema.extend({ displayName: z.string().trim().min(1).max(255) });

export const updateConfigSchema = idSchema.extend({
  config: valuesSchema,
  secrets: valuesSchema.optional(),
});

export const rotateSchema = idSchema.extend({ secrets: valuesSchema });

export const setTlsSchema = idSchema.extend({ tls: tlsSchema });

export const enabledSchema = idSchema.extend({ enabled: z.boolean() });

export const maxRiskSchema = idSchema.extend({ maxRisk: riskSchema });

export const toolSchema = idSchema.extend({
  tool: z.string().min(1).max(128),
  enabled: z.boolean(),
});

export const toolsByRiskSchema = idSchema.extend({
  risks: z.array(riskSchema).min(1),
  enabled: z.boolean(),
});
