import { boolean, mysqlTable, primaryKey, varchar } from 'drizzle-orm/mysql-core';
import { asciiVarchar, datetime3, riskEnum } from './columns.ts';

/** Compiled-in connector types, synced from code at startup. */
export const connectorTypes = mysqlTable('connector_types', {
  id: asciiVarchar('id', { length: 64 }).primaryKey(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  version: asciiVarchar('version', { length: 32 }).notNull(),
  enabled: boolean('enabled').notNull().default(true),
});

/** Tools of each connector type, synced from code. Removed tools are kept with `removed_at`. */
export const connectorTools = mysqlTable(
  'connector_tools',
  {
    connectorTypeId: asciiVarchar('connector_type_id', { length: 64 })
      .notNull()
      .references(() => connectorTypes.id),
    name: asciiVarchar('name', { length: 128 }).notNull(),
    title: varchar('title', { length: 255 }).notNull(),
    risk: riskEnum('risk').notNull(),
    removedAt: datetime3('removed_at'),
  },
  (t) => [primaryKey({ columns: [t.connectorTypeId, t.name] })],
);
