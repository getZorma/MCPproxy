import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';
import type { UpstreamTls } from '@zorma/connector-sdk';

/**
 * In-process, stateful fake of the Paperless-ngx REST API over HTTPS for tests. It checks the
 * `Authorization: Token` header, the `Accept: …; version=N` header (406 for versions the fake does
 * not support), the global model permissions of the token's user (403) and answers in the shapes
 * of API version 9 (Django REST framework errors, paginated lists, `X-Version` headers). Documents,
 * labels, notes and consumption tasks are kept in memory; uploads become tasks that finish after
 * `taskDurationMs`. Supports error injection. Never use it outside tests.
 */

export interface FakeDocument {
  id: number;
  title: string;
  content: string;
  correspondent: number | null;
  document_type: number | null;
  storage_path: number | null;
  tags: number[];
  created: string;
  added: string;
  modified: string;
  archive_serial_number: number | null;
  original_file_name: string;
  mime_type: string;
  page_count: number;
  owner: number | null;
  notes: { id: number; note: string; created: string; user: { id: number; username: string } }[];
  custom_fields: { field: number; value: unknown }[];
  /** SHA-256 of the uploaded file, to refuse duplicates. */
  checksum?: string;
}

export interface FakeLabel {
  id: number;
  name: string;
  matching_algorithm: number;
  match: string;
  color?: string;
  is_inbox_tag?: boolean;
  path?: string;
  data_type?: string;
  extra_data?: unknown;
  parent?: number | null;
}

export interface FakeTask {
  id: number;
  task_id: string;
  task_file_name: string;
  date_created: string;
  date_done: string | null;
  status: 'PENDING' | 'STARTED' | 'SUCCESS' | 'FAILURE';
  result: string | null;
  related_document: string | null;
  type: string;
  endsAt: number;
  effect?: () => void;
}

export interface FakeErrorRule {
  method?: string;
  /** Matched against the path including the leading `/api`, e.g. `/api/documents/1/`. */
  path?: string | RegExp;
  status: number;
  /** Body of the answer (default `{ detail: 'Injected error' }`). */
  body?: unknown;
  /** How many requests it applies to (default 1, `Infinity` for all). */
  times?: number;
  delayMs?: number;
}

export interface FakePaperlessOptions {
  version?: string;
  /** API versions the server accepts (default 9 and 10). */
  supportedApiVersions?: number[];
  username?: string;
  token?: string;
  /** Global permissions of the token's user (default {@link EDITOR_PERMISSIONS}). */
  permissions?: string[];
  superuser?: boolean;
  staff?: boolean;
  taskDurationMs?: number;
  certificates?: TestCertificates;
}

export const FAKE_API_TOKEN = '3f2a9c1d5b7e4a60918c2d4e6f8a0b1c2d3e4f50';

export const READER_PERMISSIONS = [
  'view_uisettings',
  'view_paperlesstask',
  'view_document',
  'view_tag',
  'view_correspondent',
  'view_documenttype',
  'view_storagepath',
  'view_customfield',
  'view_note',
];
export const EDITOR_PERMISSIONS = [
  ...READER_PERMISSIONS,
  'add_document',
  'change_document',
  'add_note',
  'add_tag',
  'add_correspondent',
  'add_documenttype',
  'add_storagepath',
];
export const ALL_PERMISSIONS = [
  ...EDITOR_PERMISSIONS,
  'delete_document',
  'delete_tag',
  'delete_correspondent',
  'delete_documenttype',
  'delete_storagepath',
];

class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(typeof body === 'string' ? body : JSON.stringify(body));
    this.status = status;
    this.body = body;
  }
}
const detail = (status: number, message: string) => new HttpError(status, { detail: message });

type LabelResource = 'tags' | 'correspondents' | 'document_types' | 'storage_paths';
const MODEL: Record<LabelResource, string> = {
  tags: 'tag',
  correspondents: 'correspondent',
  document_types: 'documenttype',
  storage_paths: 'storagepath',
};

const NOW = '2026-03-15T10:00:00Z';

export function defaultLongContent(): string {
  return Array.from(
    { length: 400 },
    (_, i) => `Clause ${i + 1}: the tenant pays the rent on the first working day of the month.`,
  ).join('\n');
}

export class FakePaperless {
  readonly certificates: TestCertificates;
  readonly version: string;
  readonly username: string;
  readonly token: string;
  readonly permissions: Set<string>;
  readonly superuser: boolean;
  readonly staff: boolean;
  supportedApiVersions: number[];
  taskDurationMs: number;
  readonly documents = new Map<number, FakeDocument>();
  readonly labels: Record<LabelResource | 'custom_fields', Map<number, FakeLabel>> = {
    tags: new Map(),
    correspondents: new Map(),
    document_types: new Map(),
    storage_paths: new Map(),
    custom_fields: new Map(),
  };
  readonly tasks = new Map<string, FakeTask>();
  /** Every request seen: method, path, query and (for JSON bodies) the body. Never credentials. */
  readonly requests: {
    method: string;
    path: string;
    query: Record<string, string>;
    body?: unknown;
  }[] = [];
  /** Uploads received: form fields and file. */
  readonly uploads: {
    fields: [string, string][];
    filename: string;
    contentType: string;
    data: Buffer;
  }[] = [];
  latencyMs = 0;
  #rules: FakeErrorRule[] = [];
  #server: Server;
  #url = '';
  #seq = { document: 100, note: 1, task: 1, label: 100 };

  constructor(options: FakePaperlessOptions = {}) {
    this.certificates =
      options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
    this.version = options.version ?? '2.20.1';
    this.username = options.username ?? 'mcp-gateway';
    this.token = options.token ?? FAKE_API_TOKEN;
    this.permissions = new Set(options.permissions ?? EDITOR_PERMISSIONS);
    this.superuser = options.superuser ?? false;
    this.staff = options.staff ?? false;
    this.supportedApiVersions = options.supportedApiVersions ?? [9, 10];
    this.taskDurationMs = options.taskDurationMs ?? 30;
    this.#seed();
    this.#server = createServer(
      { cert: this.certificates.leaf.certPem, key: this.certificates.leaf.keyPem },
      (req, res) => void this.#handle(req, res),
    );
  }

  #seed() {
    const label = (id: number, name: string, extra: Partial<FakeLabel> = {}): FakeLabel => ({
      id,
      name,
      matching_algorithm: 6,
      match: '',
      ...extra,
    });
    for (const t of [
      label(1, 'inbox', { is_inbox_tag: true, color: '#ff0000' }),
      label(2, 'invoice', { color: '#1e90ff' }),
      label(3, 'tax', { color: '#00aa00' }),
    ])
      this.labels.tags.set(t.id, t);
    for (const c of [
      label(1, 'ACME GmbH'),
      label(2, 'Stadtwerke Musterstadt', { matching_algorithm: 3, match: 'Stadtwerke' }),
    ])
      this.labels.correspondents.set(c.id, c);
    for (const t of [label(1, 'Invoice'), label(2, 'Contract')])
      this.labels.document_types.set(t.id, t);
    this.labels.storage_paths.set(
      1,
      label(1, 'Default', { path: '{{ created_year }}/{{ title }}' }),
    );
    this.labels.custom_fields.set(1, label(1, 'Amount', { data_type: 'monetary' }));
    this.labels.custom_fields.set(2, label(2, 'Due date', { data_type: 'date' }));
    this.labels.custom_fields.set(
      3,
      label(3, 'Status', {
        data_type: 'select',
        extra_data: {
          select_options: [
            { id: 'a1', label: 'open' },
            { id: 'b2', label: 'paid' },
          ],
        },
      }),
    );
    this.#seq.label = 100;

    this.addDocument({
      id: 1,
      title: 'Invoice ACME March',
      content: 'Invoice number 2026-031 from ACME GmbH. Total amount 1190.00 EUR including VAT.',
      correspondent: 1,
      document_type: 1,
      tags: [2],
      created: '2026-03-01',
      custom_fields: [{ field: 1, value: 'EUR1190.00' }],
    });
    this.addDocument({
      id: 2,
      title: 'Stromrechnung 2026',
      content: 'Jahresabrechnung Strom 2025. Zahlbar bis 15.04.2026. Stadtwerke Musterstadt.',
      correspondent: 2,
      document_type: 1,
      tags: [1, 2],
      created: '2026-02-10',
    });
    this.addDocument({
      id: 3,
      title: 'Mietvertrag Hauptstrasse',
      content: defaultLongContent(),
      document_type: 2,
      tags: [3],
      created: '2024-09-01',
      notes: [
        {
          id: this.#seq.note++,
          note: 'Signed copy is in the safe.',
          created: NOW,
          user: { id: 1, username: 'admin' },
        },
      ],
    });
  }

  addDocument(seed: Partial<FakeDocument> & { title: string }): FakeDocument {
    const id = seed.id ?? this.#seq.document++;
    const doc: FakeDocument = {
      content: '',
      correspondent: null,
      document_type: null,
      storage_path: null,
      tags: [],
      created: '2026-01-01',
      added: NOW,
      modified: NOW,
      archive_serial_number: null,
      original_file_name: `${seed.title.toLowerCase().replace(/\W+/g, '-')}.pdf`,
      mime_type: 'application/pdf',
      page_count: 1,
      owner: 1,
      notes: [],
      custom_fields: [],
      ...seed,
      id,
    };
    this.documents.set(id, doc);
    return doc;
  }

  /** `https://127.0.0.1:<port>` */
  get url(): string {
    return this.#url;
  }

  get caPem(): string {
    return this.certificates.ca.certPem;
  }

  get fingerprintSha256(): string {
    return this.certificates.leaf.fingerprintSha256;
  }

  /** `UpstreamTls` that trusts this server in the given mode. */
  tls(mode: UpstreamTls['mode'] = 'custom_ca'): UpstreamTls {
    if (mode === 'custom_ca') return { mode, caPem: this.caPem };
    if (mode === 'pinned') return { mode, fingerprintSha256: this.fingerprintSha256 };
    return { mode };
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.#url = `https://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  injectError(rule: FakeErrorRule): void {
    this.#rules.push({ times: 1, ...rule });
  }

  clearInjections(): void {
    this.#rules = [];
  }

  /** Requests that changed something (everything but GET). */
  get writes() {
    return this.requests.filter((r) => r.method !== 'GET');
  }

  #tick() {
    const t = Date.now();
    for (const task of this.tasks.values()) {
      if (task.status !== 'SUCCESS' && task.status !== 'FAILURE' && t >= task.endsAt) {
        task.effect?.();
        task.date_done = NOW;
      }
    }
  }

  #need(...codenames: string[]) {
    if (this.superuser) return;
    if (!codenames.every((c) => this.permissions.has(c))) {
      throw detail(403, 'You do not have permission to perform this action.');
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://fake');
    const method = req.method ?? 'GET';
    const query = Object.fromEntries(url.searchParams);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const contentType = String(req.headers['content-type'] ?? '');
    let body: unknown;
    if (contentType.startsWith('application/json') && raw.length > 0) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        // handled below as a 400
      }
    }
    this.requests.push({
      method,
      path: url.pathname,
      query,
      ...(body !== undefined ? { body } : {}),
    });

    const send = (status: number, payload: unknown) => {
      const text = payload === undefined ? '' : JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json',
        'x-api-version': '9',
        'x-version': this.version,
      });
      res.end(text);
    };

    try {
      if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
      const auth = req.headers.authorization;
      if (auth !== `Token ${this.token}`) throw detail(401, 'Invalid token.');
      const accept = String(req.headers.accept ?? '');
      const wanted = /version=(\d+)/.exec(accept);
      if (wanted && !this.supportedApiVersions.includes(Number(wanted[1]))) {
        throw detail(406, 'Invalid version in "Accept" header.');
      }
      for (const [i, rule] of this.#rules.entries()) {
        if (rule.method && rule.method !== method) continue;
        if (typeof rule.path === 'string' && rule.path !== url.pathname) continue;
        if (rule.path instanceof RegExp && !rule.path.test(url.pathname)) continue;
        if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
        if (rule.times !== undefined && --rule.times <= 0) this.#rules.splice(i, 1);
        throw new HttpError(rule.status, rule.body ?? { detail: 'Injected error' });
      }
      this.#tick();
      const result = this.#route(method, url.pathname, query, body, raw, contentType);
      send(result.status, result.body);
    } catch (err) {
      if (err instanceof HttpError) send(err.status, err.body);
      else {
        send(500, { detail: 'Fake server bug' });
        console.error('fake paperless', err);
      }
    }
  }

  #page<T>(items: T[], query: Record<string, string>, url: string) {
    const size = Math.max(1, Number(query.page_size ?? 25));
    const page = Math.max(1, Number(query.page ?? 1));
    if ((page - 1) * size >= items.length && page > 1) throw detail(404, 'Invalid page.');
    const results = items.slice((page - 1) * size, page * size);
    return {
      count: items.length,
      next: page * size < items.length ? `https://fake${url}?page=${page + 1}` : null,
      previous: page > 1 ? `https://fake${url}?page=${page - 1}` : null,
      results,
    };
  }

  #labelOut(kind: LabelResource | 'custom_fields', l: FakeLabel) {
    const count =
      kind === 'tags'
        ? [...this.documents.values()].filter((d) => d.tags.includes(l.id)).length
        : kind === 'custom_fields'
          ? [...this.documents.values()].filter((d) =>
              d.custom_fields.some((f) => f.field === l.id),
            ).length
          : [...this.documents.values()].filter(
              (d) =>
                d[
                  kind === 'correspondents'
                    ? 'correspondent'
                    : kind === 'document_types'
                      ? 'document_type'
                      : 'storage_path'
                ] === l.id,
            ).length;
    return {
      ...l,
      slug: l.name.toLowerCase().replace(/\W+/g, '-'),
      document_count: count,
      owner: 1,
    };
  }

  #docOut(d: FakeDocument, query: Record<string, string> = {}) {
    const { checksum: _c, ...rest } = d;
    const content =
      query.truncate_content === 'true' && d.content.length > 100
        ? `${d.content.slice(0, 100)}…`
        : d.content;
    return { ...rest, content, user_can_change: true, created_date: d.created };
  }

  #doc(id: number): FakeDocument {
    const d = this.documents.get(id);
    if (!d) throw detail(404, 'No Document matches the given query.');
    return d;
  }

  #route(
    method: string,
    path: string,
    query: Record<string, string>,
    body: unknown,
    raw: Buffer,
    contentType: string,
  ): { status: number; body: unknown } {
    const ok = (b: unknown) => ({ status: 200, body: b });
    let m: RegExpExecArray | null;

    if (path === '/api/ui_settings/' && method === 'GET') {
      this.#need('view_uisettings');
      return ok({
        user: {
          id: 2,
          username: this.username,
          is_staff: this.staff || this.superuser,
          is_superuser: this.superuser,
          groups: [],
        },
        settings: {},
        permissions: this.superuser
          ? ALL_PERMISSIONS
          : [...this.permissions].map((p) => `documents.${p}`),
      });
    }
    if (path === '/api/statistics/' && method === 'GET') {
      const docs = [...this.documents.values()];
      return ok({
        documents_total: docs.length,
        documents_inbox: docs.filter((d) => d.tags.includes(1)).length,
        inbox_tag: 1,
        inbox_tags: [1],
        document_file_type_counts: [{ mime_type: 'application/pdf', mime_type_count: docs.length }],
        character_count: docs.reduce((n, d) => n + d.content.length, 0),
        tag_count: this.labels.tags.size,
        correspondent_count: this.labels.correspondents.size,
        document_type_count: this.labels.document_types.size,
        storage_path_count: this.labels.storage_paths.size,
        current_asn: 0,
      });
    }
    if (path === '/api/tasks/' && method === 'GET') {
      this.#need('view_paperlesstask');
      let list = [...this.tasks.values()];
      if (query.task_id) list = list.filter((t) => t.task_id === query.task_id);
      if (query.status) list = list.filter((t) => t.status === query.status);
      return ok(list.map(({ endsAt: _e, effect: _f, ...t }) => t));
    }

    if (path === '/api/documents/' && method === 'GET') {
      this.#need('view_document');
      return ok(this.#page(this.#searchDocuments(query), query, path));
    }
    if (path === '/api/documents/post_document/' && method === 'POST') {
      this.#need('add_document');
      return this.#upload(raw, contentType);
    }
    if (path === '/api/documents/bulk_edit/' && method === 'POST') {
      this.#need('view_document', 'change_document');
      return this.#bulkEdit(body);
    }
    if ((m = /^\/api\/documents\/(\d+)\/$/.exec(path))) {
      const id = Number(m[1]);
      if (method === 'GET') {
        this.#need('view_document');
        return ok(this.#docOut(this.#doc(id), query));
      }
      if (method === 'PATCH') {
        this.#need('view_document', 'change_document');
        return ok(this.#docOut(this.#patch(this.#doc(id), body)));
      }
      if (method === 'DELETE') {
        this.#need('delete_document');
        this.#doc(id);
        this.documents.delete(id);
        return { status: 204, body: undefined };
      }
    }
    if ((m = /^\/api\/documents\/(\d+)\/notes\/$/.exec(path))) {
      const d = this.#doc(Number(m[1]));
      if (method === 'GET') {
        this.#need('view_note');
        return ok(d.notes);
      }
      if (method === 'POST') {
        this.#need('change_document', 'add_note');
        const note = (body as { note?: unknown } | undefined)?.note;
        if (typeof note !== 'string' || !note.trim()) {
          throw new HttpError(400, { note: ['This field is required.'] });
        }
        // Like the real server, answer with the notes as they were before this one was added.
        const before = [...d.notes];
        d.notes.push({
          id: this.#seq.note++,
          note,
          created: NOW,
          user: { id: 2, username: this.username },
        });
        return ok(before);
      }
    }
    if ((m = /^\/api\/documents\/(\d+)\/suggestions\/$/.exec(path)) && method === 'GET') {
      this.#need('view_document');
      this.#doc(Number(m[1]));
      return ok({
        correspondents: [1],
        tags: [2],
        document_types: [1],
        storage_paths: [],
        dates: ['2026-03-01'],
      });
    }

    if (
      (m =
        /^\/api\/(tags|correspondents|document_types|storage_paths|custom_fields)\/(?:(\d+)\/)?$/.exec(
          path,
        ))
    ) {
      const kind = m[1] as LabelResource | 'custom_fields';
      const store = this.labels[kind];
      const model = kind === 'custom_fields' ? 'customfield' : MODEL[kind as LabelResource];
      if (m[2] === undefined) {
        if (method === 'GET') {
          this.#need(`view_${model}`);
          let list = [...store.values()];
          if (query.id__in) {
            const ids = new Set(query.id__in.split(',').map(Number));
            list = list.filter((l) => ids.has(l.id));
          }
          if (query.name__icontains) {
            list = list.filter((l) =>
              l.name.toLowerCase().includes(query.name__icontains!.toLowerCase()),
            );
          }
          list.sort((a, b) => a.name.localeCompare(b.name));
          return ok(
            this.#page(
              list.map((l) => this.#labelOut(kind, l)),
              query,
              path,
            ),
          );
        }
        if (method === 'POST' && kind !== 'custom_fields') {
          this.#need(`add_${model}`);
          const b = (body ?? {}) as Record<string, unknown>;
          if (typeof b.name !== 'string' || !b.name) {
            throw new HttpError(400, { name: ['This field is required.'] });
          }
          if (
            [...store.values()].some(
              (l) => l.name.toLowerCase() === b.name!.toString().toLowerCase(),
            )
          ) {
            throw new HttpError(400, {
              non_field_errors: ['Object violates owner / name unique constraint'],
            });
          }
          if (kind === 'storage_paths' && typeof b.path !== 'string') {
            throw new HttpError(400, { path: ['This field is required.'] });
          }
          const created: FakeLabel = {
            id: this.#seq.label++,
            name: b.name,
            matching_algorithm: Number(b.matching_algorithm ?? 6),
            match: '',
            ...(kind === 'tags'
              ? { color: typeof b.color === 'string' ? b.color : '#a6cee3' }
              : {}),
            ...(kind === 'storage_paths' ? { path: String(b.path) } : {}),
          };
          store.set(created.id, created);
          return { status: 201, body: this.#labelOut(kind, created) };
        }
      } else {
        const id = Number(m[2]);
        const label = store.get(id);
        if (method === 'GET') {
          this.#need(`view_${model}`);
          if (!label) throw detail(404, 'No object matches the given query.');
          return ok(this.#labelOut(kind, label));
        }
        if (method === 'DELETE' && kind !== 'custom_fields') {
          this.#need(`delete_${model}`);
          if (!label) throw detail(404, 'No object matches the given query.');
          store.delete(id);
          for (const d of this.documents.values()) {
            d.tags = d.tags.filter((t) => kind !== 'tags' || t !== id);
            if (kind === 'correspondents' && d.correspondent === id) d.correspondent = null;
            if (kind === 'document_types' && d.document_type === id) d.document_type = null;
            if (kind === 'storage_paths' && d.storage_path === id) d.storage_path = null;
          }
          return { status: 204, body: undefined };
        }
      }
    }
    throw detail(404, 'Not found.');
  }

  #searchDocuments(query: Record<string, string>): unknown[] {
    let docs = [...this.documents.values()];
    const ids = (s: string) => s.split(',').map(Number);
    if (query.title__icontains)
      docs = docs.filter((d) =>
        d.title.toLowerCase().includes(query.title__icontains!.toLowerCase()),
      );
    if (query.content__icontains)
      docs = docs.filter((d) =>
        d.content.toLowerCase().includes(query.content__icontains!.toLowerCase()),
      );
    if (query.correspondent__id)
      docs = docs.filter((d) => d.correspondent === Number(query.correspondent__id));
    if (query.document_type__id)
      docs = docs.filter((d) => d.document_type === Number(query.document_type__id));
    if (query.storage_path__id)
      docs = docs.filter((d) => d.storage_path === Number(query.storage_path__id));
    if (query.tags__id__all)
      docs = docs.filter((d) => ids(query.tags__id__all!).every((t) => d.tags.includes(t)));
    if (query.tags__id__none)
      docs = docs.filter((d) => !ids(query.tags__id__none!).some((t) => d.tags.includes(t)));
    if (query.is_in_inbox)
      docs = docs.filter((d) => d.tags.includes(1) === (query.is_in_inbox === 'true'));
    if (query.created__date__gte) docs = docs.filter((d) => d.created >= query.created__date__gte!);
    if (query.created__date__lte) docs = docs.filter((d) => d.created <= query.created__date__lte!);
    if (query.added__date__gte)
      docs = docs.filter((d) => d.added.slice(0, 10) >= query.added__date__gte!);
    if (query.added__date__lte)
      docs = docs.filter((d) => d.added.slice(0, 10) <= query.added__date__lte!);
    if (query.more_like_id) {
      const base = this.#doc(Number(query.more_like_id));
      docs = docs.filter((d) => d.id !== base.id && d.tags.some((t) => base.tags.includes(t)));
    }
    const hits = new Map<number, string>();
    if (query.query) {
      const terms = query.query.toLowerCase().split(/\s+/).filter(Boolean);
      docs = docs.filter((d) => {
        const hay =
          `${d.title}\n${d.content}\n${d.notes.map((n) => n.note).join('\n')}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return false;
        const at = Math.max(0, hay.indexOf(terms[0]!));
        const snippet = `${d.title}\n${d.content}`.slice(Math.max(0, at - 20), at + 60);
        hits.set(
          d.id,
          snippet.replace(
            new RegExp(terms[0]!.replace(/\W/g, '\\$&'), 'i'),
            (x) => `<span class="match">${x}</span>`,
          ),
        );
        return true;
      });
    }
    const ordering = query.ordering;
    if (ordering) {
      const key = ordering.replace(/^-/, '') as keyof FakeDocument;
      docs.sort((a, b) => String(a[key] ?? '').localeCompare(String(b[key] ?? '')));
      if (ordering.startsWith('-')) docs.reverse();
    }
    return docs.map((d) => this.#searchHit(d, query, hits.get(d.id)));
  }

  #searchHit(d: FakeDocument, query: Record<string, string>, highlights?: string) {
    return {
      ...this.#docOut(d, query),
      ...(highlights ? { __search_hit__: { score: 1, highlights, rank: 0 } } : {}),
    };
  }

  #patch(d: FakeDocument, body: unknown): FakeDocument {
    const b = (body ?? {}) as Record<string, unknown>;
    if ('title' in b) {
      if (typeof b.title !== 'string' || b.title.length > 128) {
        throw new HttpError(400, { title: ['Ensure this field has no more than 128 characters.'] });
      }
      d.title = b.title;
    }
    if ('created' in b) {
      if (typeof b.created !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.created)) {
        throw new HttpError(400, {
          created: ['Date has wrong format. Use one of these formats instead: YYYY-MM-DD.'],
        });
      }
      d.created = b.created;
    }
    const ref = (
      key: 'correspondent' | 'document_type' | 'storage_path',
      store: Map<number, FakeLabel>,
    ) => {
      if (!(key in b)) return;
      const v = b[key];
      if (v !== null && !store.has(Number(v))) {
        throw new HttpError(400, { [key]: [`Invalid pk "${String(v)}" - object does not exist.`] });
      }
      d[key] = v === null ? null : Number(v);
    };
    ref('correspondent', this.labels.correspondents);
    ref('document_type', this.labels.document_types);
    ref('storage_path', this.labels.storage_paths);
    if ('archive_serial_number' in b) {
      const asn = b.archive_serial_number === null ? null : Number(b.archive_serial_number);
      if (
        asn !== null &&
        [...this.documents.values()].some((x) => x.id !== d.id && x.archive_serial_number === asn)
      ) {
        throw new HttpError(400, {
          archive_serial_number: ['Document with this Archive Serial Number already exists.'],
        });
      }
      d.archive_serial_number = asn;
    }
    if ('tags' in b) {
      const tags = (b.tags as unknown[]).map(Number);
      const bad = tags.find((t) => !this.labels.tags.has(t));
      if (bad !== undefined)
        throw new HttpError(400, { tags: [`Invalid pk "${bad}" - object does not exist.`] });
      d.tags = tags;
    }
    if ('custom_fields' in b) {
      const list = b.custom_fields as { field: number; value: unknown }[];
      const bad = list.find((f) => !this.labels.custom_fields.has(f.field));
      if (bad)
        throw new HttpError(400, {
          custom_fields: [`Invalid pk "${bad.field}" - object does not exist.`],
        });
      d.custom_fields = list;
    }
    d.modified = new Date(Date.parse(d.modified) + 1000).toISOString();
    return d;
  }

  #bulkEdit(body: unknown): { status: number; body: unknown } {
    const b = (body ?? {}) as {
      documents?: number[];
      method?: string;
      parameters?: Record<string, number | null>;
    };
    const docs = (b.documents ?? []).map((id) => this.documents.get(id));
    if (docs.length === 0 || docs.some((d) => !d)) {
      throw new HttpError(400, {
        documents: ["Some documents in documents don't exist or were specified twice."],
      });
    }
    const p = b.parameters ?? {};
    for (const d of docs as FakeDocument[]) {
      switch (b.method) {
        case 'add_tag':
          if (!this.labels.tags.has(Number(p.tag)))
            throw new HttpError(400, ['Tag does not exist']);
          if (!d.tags.includes(Number(p.tag))) d.tags.push(Number(p.tag));
          break;
        case 'remove_tag':
          d.tags = d.tags.filter((t) => t !== Number(p.tag));
          break;
        case 'set_correspondent':
          d.correspondent = p.correspondent ?? null;
          break;
        case 'set_document_type':
          d.document_type = p.document_type ?? null;
          break;
        case 'set_storage_path':
          d.storage_path = p.storage_path ?? null;
          break;
        default:
          throw new HttpError(400, ['Unsupported method']);
      }
    }
    return { status: 200, body: { result: 'OK' } };
  }

  #upload(raw: Buffer, contentType: string): { status: number; body: unknown } {
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
    if (!boundary) throw new HttpError(400, { document: ['No file was submitted.'] });
    const fields: [string, string][] = [];
    let file: { filename: string; contentType: string; data: Buffer } | undefined;
    const delimiter = Buffer.from(`--${boundary}`);
    let pos = raw.indexOf(delimiter);
    while (pos !== -1) {
      const start = pos + delimiter.length;
      if (raw.subarray(start, start + 2).toString() === '--') break;
      const next = raw.indexOf(delimiter, start);
      if (next === -1) break;
      const part = raw.subarray(start + 2, next - 2); // strip CRLF around the part
      const split = part.indexOf('\r\n\r\n');
      const head = part.subarray(0, split).toString('utf8');
      const data = part.subarray(split + 4);
      const name = /name="([^"]*)"/.exec(head)?.[1] ?? '';
      const filename = /filename="([^"]*)"/.exec(head)?.[1];
      if (filename !== undefined) {
        file = {
          filename,
          contentType: /Content-Type: (.+)/i.exec(head)?.[1]?.trim() ?? '',
          data: Buffer.from(data),
        };
      } else fields.push([name, data.toString('utf8')]);
      pos = next;
    }
    if (!file || file.data.length === 0)
      throw new HttpError(400, { document: ['No file was submitted.'] });
    this.uploads.push({ fields, ...file });
    const field = (n: string) => fields.find(([k]) => k === n)?.[1];
    const checksum = createHash('sha256').update(file.data).digest('hex');
    const taskId = randomUUID();
    const task: FakeTask = {
      id: this.#seq.task++,
      task_id: taskId,
      task_file_name: file.filename,
      date_created: new Date().toISOString(),
      date_done: null,
      status: 'STARTED',
      result: null,
      related_document: null,
      type: 'file',
      endsAt: Date.now() + this.taskDurationMs,
    };
    const dup = [...this.documents.values()].find((d) => d.checksum === checksum);
    task.effect = () => {
      if (dup) {
        task.status = 'FAILURE';
        task.result = `${file.filename}: Not consuming ${file.filename}: It is a duplicate of ${dup.title} (#${dup.id}).`;
        return;
      }
      const doc = this.addDocument({
        title: field('title') ?? file.filename.replace(/\.[^.]+$/, ''),
        content: file.data.toString('utf8').slice(0, 5_000),
        created: field('created') ?? '2026-03-15',
        correspondent: field('correspondent') ? Number(field('correspondent')) : null,
        document_type: field('document_type') ? Number(field('document_type')) : null,
        storage_path: field('storage_path') ? Number(field('storage_path')) : null,
        tags: fields.filter(([k]) => k === 'tags').map(([, v]) => Number(v)),
        archive_serial_number: field('archive_serial_number')
          ? Number(field('archive_serial_number'))
          : null,
        original_file_name: file.filename,
        checksum,
      });
      task.status = 'SUCCESS';
      task.related_document = String(doc.id);
      task.result = `Success. New document id ${doc.id} created`;
    };
    this.tasks.set(taskId, task);
    return { status: 200, body: taskId };
  }
}

/** Starts a fake Paperless-ngx server on an ephemeral port on 127.0.0.1. Call `close()` when done. */
export async function startFakePaperless(
  options: FakePaperlessOptions = {},
): Promise<FakePaperless> {
  return new FakePaperless(options).listen();
}
