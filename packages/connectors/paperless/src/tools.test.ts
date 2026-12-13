import { createTestToolContext } from '@zorma/connector-sdk/testing';
import type { ToolContext, ToolResult } from '@zorma/connector-sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PaperlessClient } from './client.ts';
import { paperlessConnector } from './index.ts';
import { RESULT_BUDGET } from './shape.ts';
import { safeFilename } from './tools/documents.ts';
import { ALL_PERMISSIONS, createFakeClient, startFakePaperless } from './testing.ts';
import type { FakePaperless, FakePaperlessOptions } from './testing.ts';

let fake: FakePaperless;
let client: PaperlessClient;

async function start(options: FakePaperlessOptions = {}) {
  await client?.close();
  await fake?.close();
  fake = await startFakePaperless(options);
  client = createFakeClient(fake);
}
beforeEach(() => start({ permissions: ALL_PERMISSIONS }));
afterEach(async () => {
  await client.close();
  await fake.close();
});

type Data = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Call {
  result: ToolResult;
  data: Data;
  isError: boolean;
}

async function call(
  name: string,
  args: Record<string, unknown> = {},
  overrides: Partial<Omit<ToolContext<PaperlessClient>, 'client'>> = {},
): Promise<Call> {
  const tool = paperlessConnector.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = tool.input.parse(args); // as the gateway does before calling the handler
  const result = await tool.handler(parsed, createTestToolContext(client, overrides));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  expect(text.length, `${name} result size`).toBeLessThanOrEqual(RESULT_BUDGET + 2_000);
  return { result, data: JSON.parse(text) as Data, isError: result.isError === true };
}
async function ok(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  return r.data;
}
async function fails(name: string, args: Record<string, unknown> = {}): Promise<Data> {
  const r = await call(name, args);
  expect(r.isError, JSON.stringify(r.data)).toBe(true);
  expect(r.result.structuredContent).toEqual(r.data);
  expect(Object.keys(r.data)).toEqual(expect.arrayContaining(['code', 'message', 'retryable']));
  return r.data;
}

describe('paperless_document_search', () => {
  it('lists newest first with names resolved and no content', async () => {
    const d = await ok('paperless_document_search');
    expect(d.total).toBe(3);
    expect(d.items.map((i: Data) => i.id)).toEqual([1, 2, 3]);
    expect(d.items[0]).toMatchObject({
      id: 1,
      title: 'Invoice ACME March',
      created: '2026-03-01',
      correspondent: { id: 1, name: 'ACME GmbH' },
      document_type: { id: 1, name: 'Invoice' },
      tags: [{ id: 2, name: 'invoice' }],
    });
    expect(JSON.stringify(d)).not.toContain('Clause 1:');
    expect(d.items[0]).not.toHaveProperty('content');
  });

  it('full-text search returns the matching snippet without markup', async () => {
    const d = await ok('paperless_document_search', { query: 'acme' });
    expect(d.items.map((i: Data) => i.id)).toEqual([1]);
    expect(d.items[0].match).toMatch(/\*\*ACME\*\*/);
    expect(d.items[0].match).not.toContain('<span');
  });

  it('combines filters with AND', async () => {
    expect(
      (await ok('paperless_document_search', { tag_ids: [2], in_inbox: false })).items.map(
        (i: Data) => i.id,
      ),
    ).toEqual([1]);
    expect(
      (await ok('paperless_document_search', { exclude_tag_ids: [2] })).items.map(
        (i: Data) => i.id,
      ),
    ).toEqual([3]);
    expect((await ok('paperless_document_search', { correspondent_id: 2 })).total).toBe(1);
    expect(
      (
        await ok('paperless_document_search', {
          created_after: '2026-02-01',
          created_before: '2026-02-28',
        })
      ).items.map((i: Data) => i.id),
    ).toEqual([2]);
    expect(
      (await ok('paperless_document_search', { title_contains: 'miet' })).items.map(
        (i: Data) => i.id,
      ),
    ).toEqual([3]);
  });

  it('pages through results', async () => {
    const p1 = await ok('paperless_document_search', { page_size: 2, ordering: 'created' });
    expect(p1).toMatchObject({ count: 2, total: 3, page: 1, next_page: 2 });
    const p2 = await ok('paperless_document_search', {
      page_size: 2,
      page: 2,
      ordering: 'created',
    });
    expect(p2.count).toBe(1);
    expect(p2).not.toHaveProperty('next_page');
  });

  it('refuses query together with more_like_id', async () => {
    const e = await fails('paperless_document_search', { query: 'x', more_like_id: 1 });
    expect(e.code).toBe('invalid_argument');
  });

  it('finds similar documents', async () => {
    const d = await ok('paperless_document_search', { more_like_id: 1 });
    expect(d.items.map((i: Data) => i.id)).toEqual([2]);
  });

  it('rejects bad input before any request', () => {
    const tool = paperlessConnector.tools.find((t) => t.name === 'paperless_document_search')!;
    for (const bad of [
      { created_after: '2026-13-40' },
      { created_after: 'yesterday' },
      { tag_ids: [0] },
      { page_size: 500 },
      { ordering: 'content' },
      { tag_ids: ['1,2'] },
    ]) {
      expect(tool.input.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('keeps big pages inside the size budget', async () => {
    for (let i = 0; i < 100; i++) {
      fake.addDocument({ title: `Bulk ${i} ${'long title '.repeat(10)}`, tags: [2, 3] });
    }
    const d = await ok('paperless_document_search', { page_size: 100 });
    expect(d.count).toBeGreaterThan(0);
    if (d.truncated) {
      expect(d.hint).toContain('page_size');
      expect(d).not.toHaveProperty('next_page');
    }
  });

  it('returns a permission error without view_document', async () => {
    await start({ permissions: ['view_tag'] });
    expect((await fails('paperless_document_search')).code).toBe('permission_denied');
  });
});

describe('paperless_document_get', () => {
  it('returns metadata, custom fields with names and notes', async () => {
    const d = await ok('paperless_document_get', { id: 1 });
    expect(d).toMatchObject({
      id: 1,
      correspondent: { id: 1, name: 'ACME GmbH' },
      custom_fields: [{ id: 1, name: 'Amount', value: 'EUR1190.00' }],
      content_length: fake.documents.get(1)!.content.length,
      content_offset: 0,
    });
    expect(d.content).toContain('Invoice number 2026-031');
    expect(d).not.toHaveProperty('content_next_offset');
    const withNote = await ok('paperless_document_get', { id: 3, include_content: false });
    expect(withNote.notes).toHaveLength(1);
    expect(withNote).not.toHaveProperty('content');
  });

  it('reads long text in chunks that join up to the original', async () => {
    const full = fake.documents.get(3)!.content;
    let text = '';
    let offset: number | undefined = 0;
    let calls = 0;
    while (offset !== undefined) {
      const d: Data = await ok('paperless_document_get', {
        id: 3,
        content_offset: offset,
        content_max_chars: 20_000,
      });
      text += d.content;
      offset = d.content_next_offset;
      calls++;
    }
    expect(calls).toBeGreaterThan(1);
    expect(text).toBe(full);
  });

  it('answers not_found for an unknown id', async () => {
    expect((await fails('paperless_document_get', { id: 999 })).code).toBe('not_found');
  });
});

describe('paperless_document_suggestions', () => {
  it('returns suggestions with names', async () => {
    const d = await ok('paperless_document_suggestions', { id: 1 });
    expect(d.correspondents).toEqual([{ id: 1, name: 'ACME GmbH' }]);
    expect(d.tags).toEqual([{ id: 2, name: 'invoice' }]);
    expect(d.dates).toEqual(['2026-03-01']);
  });

  it('needs only view access', async () => {
    await start({ permissions: ['view_document', 'view_tag', 'view_correspondent'] });
    const d = await ok('paperless_document_suggestions', { id: 1 });
    expect(d.document_id).toBe(1);
  });
});

describe('paperless_metadata_list', () => {
  it('lists each kind', async () => {
    const tags = await ok('paperless_metadata_list', { kind: 'tags' });
    expect(tags.items.map((t: Data) => t.name)).toEqual(['inbox', 'invoice', 'tax']);
    expect(tags.items[0]).toMatchObject({ is_inbox_tag: true, color: '#ff0000' });
    expect(tags.items[1].document_count).toBe(2);
    const corr = await ok('paperless_metadata_list', { kind: 'correspondents' });
    expect(corr.items[1]).toMatchObject({
      name: 'Stadtwerke Musterstadt',
      matching: 'literal',
      match: 'Stadtwerke',
    });
    expect(
      (await ok('paperless_metadata_list', { kind: 'storage_paths' })).items[0].path,
    ).toContain('created_year');
    const fields = await ok('paperless_metadata_list', { kind: 'custom_fields' });
    expect(fields.items.find((f: Data) => f.name === 'Status').data_type).toBe('select');
  });

  it('filters by name', async () => {
    const d = await ok('paperless_metadata_list', { kind: 'tags', name_contains: 'INV' });
    expect(d.items.map((t: Data) => t.name)).toEqual(['invoice']);
  });
});

describe('paperless_statistics and paperless_task_list', () => {
  it('shows statistics', async () => {
    expect(await ok('paperless_statistics')).toMatchObject({
      documents_total: 3,
      documents_inbox: 1,
      tag_count: 3,
    });
  });

  it('lists tasks and filters them', async () => {
    const up = await ok('paperless_document_upload', {
      filename: 'a.txt',
      content_base64: Buffer.from('hello').toString('base64'),
      wait_seconds: 0,
    });
    const list = await ok('paperless_task_list', { task_id: up.task_id });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ task_id: up.task_id, file_name: 'a.txt' });
    expect((await ok('paperless_task_list', { status: 'FAILURE' })).items).toEqual([]);
  });
});

describe('paperless_document_update', () => {
  it('changes scalar fields and returns the previous values', async () => {
    const d = await ok('paperless_document_update', {
      id: 2,
      title: 'Strom 2025',
      correspondent_id: null,
      document_type_id: 2,
      created: '2026-01-31',
      archive_serial_number: 77,
    });
    expect(d.changed.sort()).toEqual([
      'archive_serial_number',
      'correspondent',
      'created',
      'document_type',
      'title',
    ]);
    expect(d.previous).toMatchObject({
      title: 'Stromrechnung 2026',
      correspondent: 2,
      document_type: 1,
      archive_serial_number: null,
    });
    expect(d.document).toMatchObject({
      title: 'Strom 2025',
      created: '2026-01-31',
      document_type: { id: 2, name: 'Contract' },
    });
    expect(d.document).not.toHaveProperty('correspondent');
    expect(fake.documents.get(2)).toMatchObject({ correspondent: null, archive_serial_number: 77 });
  });

  it('adds and removes single tags, keeping the others', async () => {
    const d = await ok('paperless_document_update', {
      id: 2,
      add_tag_ids: [3],
      remove_tag_ids: [1],
    });
    expect(d.document.tags.map((t: Data) => t.id)).toEqual([2, 3]);
    expect(fake.documents.get(2)!.tags).toEqual([2, 3]);
  });

  it('replaces tags with tag_ids', async () => {
    await ok('paperless_document_update', { id: 2, tag_ids: [3] });
    expect(fake.documents.get(2)!.tags).toEqual([3]);
    await ok('paperless_document_update', { id: 2, tag_ids: [] });
    expect(fake.documents.get(2)!.tags).toEqual([]);
  });

  it('merges custom fields instead of replacing them', async () => {
    const d = await ok('paperless_document_update', {
      id: 1,
      set_custom_fields: [{ field_id: 2, value: '2026-04-15' }],
    });
    expect(fake.documents.get(1)!.custom_fields).toEqual([
      { field: 1, value: 'EUR1190.00' },
      { field: 2, value: '2026-04-15' },
    ]);
    expect(d.document.custom_fields.map((f: Data) => f.name)).toEqual(['Amount', 'Due date']);
    await ok('paperless_document_update', { id: 1, remove_custom_field_ids: [1] });
    expect(fake.documents.get(1)!.custom_fields).toEqual([{ field: 2, value: '2026-04-15' }]);
  });

  it('sends only what changed', async () => {
    await ok('paperless_document_update', { id: 1, title: 'x' });
    const patch = fake.requests.find((r) => r.method === 'PATCH')!;
    expect(patch.body).toEqual({ title: 'x' });
  });

  it('refuses empty changes and conflicting tag arguments', async () => {
    expect((await fails('paperless_document_update', { id: 1 })).code).toBe('invalid_argument');
    expect(
      (await fails('paperless_document_update', { id: 1, tag_ids: [2], add_tag_ids: [3] })).code,
    ).toBe('invalid_argument');
    expect(fake.writes).toEqual([]);
  });

  it('surfaces upstream validation errors', async () => {
    const e = await fails('paperless_document_update', { id: 1, tag_ids: [42] });
    expect(e.code).toBe('invalid_argument');
    expect(e.message).toContain('tags');
    const dup = fake.documents.get(2)!;
    dup.archive_serial_number = 5;
    expect(
      (await fails('paperless_document_update', { id: 1, archive_serial_number: 5 })).code,
    ).toBe('conflict');
  });

  it('is denied without change permission', async () => {
    await start({ permissions: ['view_document'] });
    expect((await fails('paperless_document_update', { id: 1, title: 'x' })).code).toBe(
      'permission_denied',
    );
  });
});

describe('paperless_document_note_add', () => {
  it('adds a note and keeps the old ones', async () => {
    const d = await ok('paperless_document_note_add', { id: 3, note: 'Checked on 2026-03-15.' });
    // The server answers the POST with the notes from before the new one; the tool must re-read.
    expect(d).toMatchObject({ document_id: 3, notes_total: 2 });
    expect(d.note_id).toBeGreaterThan(0);
    expect(fake.documents.get(3)!.notes.map((n) => n.note)).toEqual([
      'Signed copy is in the safe.',
      'Checked on 2026-03-15.',
    ]);
  });

  it('still succeeds when the user may not view notes', async () => {
    await start({ permissions: ['view_document', 'change_document', 'add_note'] });
    const d = await ok('paperless_document_note_add', { id: 3, note: 'No view_note here.' });
    expect(d.document_id).toBe(3);
    expect(fake.documents.get(3)!.notes.map((n) => n.note)).toContain('No view_note here.');
  });

  it('refuses a blank note at the schema level', () => {
    const tool = paperlessConnector.tools.find((t) => t.name === 'paperless_document_note_add')!;
    expect(tool.input.safeParse({ id: 1, note: '' }).success).toBe(false);
  });
});

describe('paperless_document_upload', () => {
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n'),
    Buffer.from([0, 255, 13, 10, 200]),
    Buffer.from('\n%%EOF'),
  ]);

  it('uploads binary content with metadata and returns the new document id', async () => {
    const r = await ok('paperless_document_upload', {
      filename: 'folder/scan 2026.pdf',
      content_base64: pdf.toString('base64'),
      title: 'Scan',
      created: '2026-03-02',
      correspondent_id: 1,
      document_type_id: 1,
      tag_ids: [2, 3, 2],
      archive_serial_number: 12,
    });
    expect(r).toMatchObject({ status: 'SUCCESS', filename: 'scan 2026.pdf', bytes: pdf.length });
    expect(r.document_id).toBeGreaterThan(3);
    const up = fake.uploads[0]!;
    expect(up.data.equals(pdf)).toBe(true);
    expect(up.contentType).toBe('application/pdf');
    expect(up.fields).toEqual([
      ['title', 'Scan'],
      ['created', '2026-03-02'],
      ['correspondent', '1'],
      ['document_type', '1'],
      ['tags', '2'],
      ['tags', '3'],
      ['archive_serial_number', '12'],
    ]);
    expect(fake.documents.get(r.document_id)).toMatchObject({
      title: 'Scan',
      correspondent: 1,
      tags: [2, 3],
    });
  });

  it('returns the task id when it should not wait or time runs out', async () => {
    fake.taskDurationMs = 5_000;
    const r = await ok('paperless_document_upload', {
      filename: 'a.pdf',
      content_base64: pdf.toString('base64'),
      wait_seconds: 0,
    });
    expect(r).toMatchObject({ status: 'STARTED' });
    expect(r.task_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.message).toContain('paperless_task_list');
  });

  it('reports a duplicate as a conflict', async () => {
    const first = await ok('paperless_document_upload', {
      filename: 'a.pdf',
      content_base64: pdf.toString('base64'),
    });
    expect(first.status).toBe('SUCCESS');
    fake.documents.get(first.document_id)!.checksum = (await import('node:crypto'))
      .createHash('sha256')
      .update(pdf)
      .digest('hex');
    const e = await fails('paperless_document_upload', {
      filename: 'b.pdf',
      content_base64: pdf.toString('base64'),
    });
    expect(e.code).toBe('conflict');
    expect(e.message).toContain('duplicate');
  });

  it('validates file name and content', async () => {
    expect(
      (
        await fails('paperless_document_upload', {
          filename: 'noextension',
          content_base64: pdf.toString('base64'),
        })
      ).code,
    ).toBe('invalid_argument');
    expect(
      (
        await fails('paperless_document_upload', {
          filename: '../.pdf',
          content_base64: pdf.toString('base64'),
        })
      ).code,
    ).toBe('invalid_argument');
    expect(
      (
        await fails('paperless_document_upload', {
          filename: 'a.pdf',
          content_base64: 'not base64!!',
        })
      ).code,
    ).toBe('invalid_argument');
    expect(fake.uploads).toEqual([]);
  });

  it('refuses files above 10 MB at the schema level', () => {
    const tool = paperlessConnector.tools.find((t) => t.name === 'paperless_document_upload')!;
    const big = Buffer.alloc(11 * 1024 * 1024).toString('base64');
    expect(tool.input.safeParse({ filename: 'a.pdf', content_base64: big }).success).toBe(false);
  });

  it('is denied without add_document', async () => {
    await start({ permissions: ['view_document'] });
    expect(
      (
        await fails('paperless_document_upload', {
          filename: 'a.pdf',
          content_base64: pdf.toString('base64'),
        })
      ).code,
    ).toBe('permission_denied');
  });

  it('sanitises file names', () => {
    expect(safeFilename('a/b\\c.pdf')).toBe('c.pdf');
    expect(safeFilename('we"ird\r\n.pdf')).toBe('weird.pdf');
    expect(safeFilename('.pdf')).toBeUndefined();
    expect(safeFilename('noext')).toBeUndefined();
    expect(safeFilename('a.waytoolongextension')).toBeUndefined();
  });
});

describe('paperless_documents_bulk_update', () => {
  it('adds a tag to several documents', async () => {
    const r = await ok('paperless_documents_bulk_update', {
      document_ids: [1, 3, 3],
      operation: 'add_tag',
      target_id: 2,
    });
    expect(r).toMatchObject({ documents: 2, operation: 'add_tag' });
    expect(fake.documents.get(3)!.tags).toContain(2);
    expect(fake.requests.at(-1)!.body).toEqual({
      documents: [1, 3],
      method: 'add_tag',
      parameters: { tag: 2 },
    });
  });

  it('clears a correspondent with null but refuses null for tags', async () => {
    await ok('paperless_documents_bulk_update', {
      document_ids: [1],
      operation: 'set_correspondent',
      target_id: null,
    });
    expect(fake.documents.get(1)!.correspondent).toBeNull();
    expect(
      (
        await fails('paperless_documents_bulk_update', {
          document_ids: [1],
          operation: 'add_tag',
          target_id: null,
        })
      ).code,
    ).toBe('invalid_argument');
  });

  it('changes nothing when a document does not exist', async () => {
    const e = await fails('paperless_documents_bulk_update', {
      document_ids: [1, 999],
      operation: 'add_tag',
      target_id: 3,
    });
    expect(e.code).toBe('invalid_argument');
    expect(fake.documents.get(1)!.tags).not.toContain(3);
  });

  it('caps the number of documents', () => {
    const tool = paperlessConnector.tools.find(
      (t) => t.name === 'paperless_documents_bulk_update',
    )!;
    const ids = Array.from({ length: 101 }, (_, i) => i + 1);
    expect(
      tool.input.safeParse({ document_ids: ids, operation: 'add_tag', target_id: 1 }).success,
    ).toBe(false);
  });
});

describe('paperless_metadata_create', () => {
  it('creates labels without automatic matching', async () => {
    const t = await ok('paperless_metadata_create', {
      kind: 'tags',
      name: 'warranty',
      color: '#112233',
    });
    expect(t).toMatchObject({ created: true, kind: 'tags', name: 'warranty', color: '#112233' });
    expect(fake.labels.tags.get(t.id)!.matching_algorithm).toBe(0);
    const c = await ok('paperless_metadata_create', { kind: 'correspondents', name: 'New Corp' });
    expect(c.id).toBeGreaterThan(0);
    const s = await ok('paperless_metadata_create', {
      kind: 'storage_paths',
      name: 'By year',
      path: '{{ created_year }}/{{ title }}',
    });
    expect(s.path).toBe('{{ created_year }}/{{ title }}');
  });

  it('reports a duplicate name as a conflict', async () => {
    expect((await fails('paperless_metadata_create', { kind: 'tags', name: 'Invoice' })).code).toBe(
      'conflict',
    );
  });

  it('checks argument combinations', async () => {
    expect(
      (await fails('paperless_metadata_create', { kind: 'storage_paths', name: 'x' })).code,
    ).toBe('invalid_argument');
    expect(
      (
        await fails('paperless_metadata_create', {
          kind: 'correspondents',
          name: 'x',
          color: '#112233',
        })
      ).code,
    ).toBe('invalid_argument');
    expect(
      (await fails('paperless_metadata_create', { kind: 'tags', name: 'x', path: 'p' })).code,
    ).toBe('invalid_argument');
    expect(fake.writes).toEqual([]);
  });

  it('is denied without the add permission', async () => {
    await start({ permissions: ['view_tag'] });
    expect((await fails('paperless_metadata_create', { kind: 'tags', name: 'x' })).code).toBe(
      'permission_denied',
    );
  });
});

describe('destructive tools', () => {
  it('paperless_document_delete previews first and deletes only with the token', async () => {
    const preview = await ok('paperless_document_delete', { id: 2 });
    expect(preview).toMatchObject({
      confirmation_required: true,
      preview: {
        id: 2,
        title: 'Stromrechnung 2026',
        correspondent: { name: 'Stadtwerke Musterstadt' },
      },
    });
    expect(fake.documents.has(2)).toBe(true);
    expect(fake.writes).toEqual([]);

    const done = await ok('paperless_document_delete', {
      id: 2,
      confirmation_token: preview.confirmation_token,
    });
    expect(done).toMatchObject({ id: 2, deleted: true });
    expect(fake.documents.has(2)).toBe(false);
  });

  it('refuses a token for another document, a reused token and a changed document', async () => {
    const preview = await ok('paperless_document_delete', { id: 2 });
    const other = await fails('paperless_document_delete', {
      id: 1,
      confirmation_token: preview.confirmation_token,
    });
    expect(other.code).toBe('confirmation_invalid');

    const changed = await ok('paperless_document_delete', { id: 1 });
    await ok('paperless_document_update', { id: 1, title: 'changed meanwhile' });
    expect(
      (
        await fails('paperless_document_delete', {
          id: 1,
          confirmation_token: changed.confirmation_token,
        })
      ).code,
    ).toBe('confirmation_invalid');
    expect(fake.documents.has(1)).toBe(true);

    const fresh = await ok('paperless_document_delete', { id: 2 });
    await ok('paperless_document_delete', { id: 2, confirmation_token: fresh.confirmation_token });
    expect(
      (
        await fails('paperless_document_delete', {
          id: 2,
          confirmation_token: fresh.confirmation_token,
        })
      ).code,
    ).toBe('not_found');
  });

  it('paperless_document_delete is denied without delete_document, before any change', async () => {
    await start({ permissions: ['view_document', 'change_document'] });
    const preview = await ok('paperless_document_delete', { id: 2 });
    expect(
      (
        await fails('paperless_document_delete', {
          id: 2,
          confirmation_token: preview.confirmation_token,
        })
      ).code,
    ).toBe('permission_denied');
    expect(fake.documents.has(2)).toBe(true);
  });

  it('paperless_metadata_delete shows how many documents are affected', async () => {
    const preview = await ok('paperless_metadata_delete', { kind: 'tags', id: 2 });
    expect(preview.preview).toMatchObject({ name: 'invoice', document_count: 2 });
    expect(preview.preview.effect).toContain('2 document(s)');
    expect(fake.labels.tags.has(2)).toBe(true);
    await ok('paperless_metadata_delete', {
      kind: 'tags',
      id: 2,
      confirmation_token: preview.confirmation_token,
    });
    expect(fake.labels.tags.has(2)).toBe(false);
    expect(fake.documents.get(1)!.tags).toEqual([]);
  });

  it('paperless_metadata_delete token does not work for another kind with the same id', async () => {
    const preview = await ok('paperless_metadata_delete', { kind: 'tags', id: 1 });
    const e = await fails('paperless_metadata_delete', {
      kind: 'correspondents',
      id: 1,
      confirmation_token: preview.confirmation_token,
    });
    expect(e.code).toBe('confirmation_invalid');
    expect(fake.labels.correspondents.has(1)).toBe(true);
  });
});

describe('failure handling', () => {
  it('classifies upstream outages as retryable unavailable', async () => {
    fake.injectError({ path: '/api/statistics/', status: 503 });
    const e = await fails('paperless_statistics');
    expect(e).toMatchObject({ code: 'unavailable', retryable: true });
  });

  it('classifies a revoked token as unauthenticated', async () => {
    fake.injectError({ path: '/api/statistics/', status: 401 });
    expect((await fails('paperless_statistics')).code).toBe('unauthenticated');
  });

  it('reports a timeout', async () => {
    const slow = createFakeClient(fake, { timeoutMs: 100 });
    fake.latencyMs = 500;
    const tool = paperlessConnector.tools.find((t) => t.name === 'paperless_statistics')!;
    const result = await tool.handler({}, createTestToolContext(slow));
    await slow.close();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'timeout', retryable: true });
  });
});
