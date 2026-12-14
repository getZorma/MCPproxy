import { connectorTools, connectorTypes } from '@zorma/db';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@zorma/db/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFakeConnector } from '../testing.ts';
import { syncConnectorCatalogue } from './catalogue.ts';

describe.skipIf(!hasTestDatabase())('syncConnectorCatalogue', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await createTestDatabase();
  });
  afterAll(async () => {
    await t.drop();
  });

  const tools = () =>
    t.db
      .select()
      .from(connectorTools)
      .where(eq(connectorTools.connectorTypeId, 'sync'))
      .orderBy(asc(connectorTools.name));

  it('upserts types and tools, soft-removes vanished tools and revives returning ones', async () => {
    const { connector } = createFakeConnector('sync');
    const result = await syncConnectorCatalogue(t.db, [connector]);
    expect(result).toEqual({ types: 1, toolsUpserted: 4, toolsRemoved: 0 });

    const [type] = await t.db.select().from(connectorTypes).where(eq(connectorTypes.id, 'sync'));
    expect(type).toMatchObject({ displayName: 'Fake system', version: '1.0.0', enabled: true });
    expect((await tools()).map((r) => [r.name, r.risk, r.removedAt])).toEqual([
      ['fake_delete', 'destructive', null],
      ['fake_list', 'read', null],
      ['fake_purge', 'destructive', null],
      ['fake_restart', 'write', null],
    ]);

    // Idempotent; admin's enabled flag survives; metadata changes are picked up.
    await t.db.update(connectorTypes).set({ enabled: false }).where(eq(connectorTypes.id, 'sync'));
    const [first, ...rest] = connector.tools;
    const v2 = {
      ...connector,
      version: '2.0.0',
      tools: [{ ...first!, title: 'Renamed', risk: 'write' as const }, ...rest.slice(0, 1)],
    };
    const second = await syncConnectorCatalogue(t.db, [v2]);
    expect(second.toolsRemoved).toBe(2);
    const [type2] = await t.db.select().from(connectorTypes).where(eq(connectorTypes.id, 'sync'));
    expect(type2).toMatchObject({ version: '2.0.0', enabled: false });
    const rows = await tools();
    expect(rows).toHaveLength(4); // never deleted
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName.fake_list).toMatchObject({ title: 'Renamed', risk: 'write', removedAt: null });
    expect(byName.fake_restart!.removedAt).toBeNull();
    expect(byName.fake_delete!.removedAt).toBeInstanceOf(Date);
    expect(byName.fake_purge!.removedAt).toBeInstanceOf(Date);

    // Removal is stable across syncs, and a returning tool is revived.
    const removedAt = byName.fake_delete!.removedAt;
    await syncConnectorCatalogue(t.db, [v2]);
    expect((await tools()).find((r) => r.name === 'fake_delete')!.removedAt).toEqual(removedAt);
    await syncConnectorCatalogue(t.db, [connector]);
    expect((await tools()).every((r) => r.removedAt === null)).toBe(true);
  });

  it('syncs a passthrough connector without tools, and the compiled-in set', async () => {
    const { connector } = createFakeConnector('notools');
    await syncConnectorCatalogue(t.db, [connector]);
    // A connector that loses every tool (or never had any) keeps its type row, tools removed.
    const result = await syncConnectorCatalogue(t.db, [{ ...connector, tools: [] }]);
    expect(result).toEqual({ types: 1, toolsUpserted: 0, toolsRemoved: 4 });
    await syncConnectorCatalogue(t.db);
    const [remote] = await t.db
      .select()
      .from(connectorTypes)
      .where(eq(connectorTypes.id, 'remote-mcp'));
    expect(remote).toMatchObject({ displayName: 'Remote MCP server', enabled: true });
    const remoteTools = await t.db
      .select()
      .from(connectorTools)
      .where(eq(connectorTools.connectorTypeId, 'remote-mcp'));
    expect(remoteTools).toEqual([]);
  });

  it('marks the tools of connector types that are no longer compiled in as removed', async () => {
    const { connector } = createFakeConnector('gone');
    await syncConnectorCatalogue(t.db, [connector]);
    await syncConnectorCatalogue(t.db, []);
    const rows = await t.db
      .select()
      .from(connectorTools)
      .where(eq(connectorTools.connectorTypeId, 'gone'));
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.removedAt !== null)).toBe(true);
    const types = await t.db.select().from(connectorTypes).where(eq(connectorTypes.id, 'gone'));
    expect(types).toHaveLength(1);
  });
});
