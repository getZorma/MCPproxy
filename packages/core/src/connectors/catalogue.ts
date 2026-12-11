import { connectorTools, connectorTypes, type Database } from '@zorma/db';
import { normalizeRisk } from '@zorma/shared';
import { and, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { compiledInConnectors } from './registry.ts';
import type { AnyConnectorDefinition } from '@zorma/connector-sdk';

export interface CatalogueSyncResult {
  types: number;
  toolsUpserted: number;
  toolsRemoved: number;
}

/**
 * Brings `connector_types` and `connector_tools` in line with the compiled-in connectors. Call it
 * at boot. Rows are never deleted: tools that disappeared from code get `removed_at`, and come
 * back (`removed_at = NULL`) if they reappear. The admin's `enabled` flag on a type is kept.
 */
export async function syncConnectorCatalogue(
  db: Database,
  connectors: readonly AnyConnectorDefinition[] = compiledInConnectors,
): Promise<CatalogueSyncResult> {
  return db.transaction(async (tx) => {
    const result: CatalogueSyncResult = {
      types: connectors.length,
      toolsUpserted: 0,
      toolsRemoved: 0,
    };

    for (const def of connectors) {
      await tx
        .insert(connectorTypes)
        .values({ id: def.type, displayName: def.displayName, version: def.version })
        .onDuplicateKeyUpdate({
          set: { displayName: def.displayName, version: def.version },
        });

      const toolRows = def.tools.map((tool) => ({
        connectorTypeId: def.type,
        name: tool.name,
        title: tool.title,
        risk: normalizeRisk(tool.risk),
        removedAt: null,
      }));
      if (toolRows.length > 0) {
        await tx
          .insert(connectorTools)
          .values(toolRows)
          .onDuplicateKeyUpdate({
            set: {
              title: sql`VALUES(${connectorTools.title})`,
              risk: sql`VALUES(${connectorTools.risk})`,
              removedAt: sql`NULL`,
            },
          });
        result.toolsUpserted += toolRows.length;
      }

      const names = def.tools.map((t) => t.name);
      const [res] = await tx
        .update(connectorTools)
        .set({ removedAt: sql`CURRENT_TIMESTAMP(3)` })
        .where(
          and(
            inArray(connectorTools.connectorTypeId, [def.type]),
            isNull(connectorTools.removedAt),
            names.length > 0 ? notInArray(connectorTools.name, names) : undefined,
          ),
        );
      result.toolsRemoved += res.affectedRows;
    }

    // Connector types that are no longer compiled in: their tools are gone as well.
    const types = connectors.map((c) => c.type);
    const [gone] = await tx
      .update(connectorTools)
      .set({ removedAt: sql`CURRENT_TIMESTAMP(3)` })
      .where(
        and(
          isNull(connectorTools.removedAt),
          types.length > 0 ? notInArray(connectorTools.connectorTypeId, types) : undefined,
        ),
      );
    result.toolsRemoved += gone.affectedRows;
    return result;
  });
}
