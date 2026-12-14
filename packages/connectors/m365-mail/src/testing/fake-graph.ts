import { createHash, createPublicKey, randomUUID, verify, X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { UpstreamTls } from '@zorma/connector-sdk';
import { createTestCertificates } from '@zorma/connector-sdk/testing';
import type { TestCertificates } from '@zorma/connector-sdk/testing';

/**
 * In-process fake of the Microsoft Entra ID token endpoint and the part of Microsoft Graph the
 * connector uses, on one HTTPS server. Mailboxes, folders, messages and attachments live in
 * memory; Exchange RBAC is modelled as a set of roles per mailbox. Tests only.
 */

export const FAKE_TENANT = '11111111-2222-4333-8444-555555555555';
export const FAKE_CLIENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const FAKE_CLIENT_SECRET = 'fake~client~secret~0123456789';

export type FakeRole = 'Mail.Read' | 'Mail.ReadWrite' | 'Mail.Send';

export interface FakeAddress {
  emailAddress: { address: string; name?: string };
}

export interface FakeAttachment {
  '@odata.type': string;
  id: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  contentBytes?: string;
  item?: Record<string, unknown>;
}

export interface FakeMessage {
  id: string;
  changeKey: string;
  conversationId: string;
  internetMessageId: string;
  parentFolderId: string;
  subject: string;
  body: { contentType: 'text' | 'html'; content: string };
  from?: FakeAddress;
  sender?: FakeAddress;
  toRecipients: FakeAddress[];
  ccRecipients: FakeAddress[];
  bccRecipients: FakeAddress[];
  replyTo: FakeAddress[];
  receivedDateTime: string;
  sentDateTime: string;
  isRead: boolean;
  isDraft: boolean;
  importance: 'low' | 'normal' | 'high';
  categories: string[];
  flag: { flagStatus: string };
  attachments: FakeAttachment[];
  internetMessageHeaders?: { name: string; value: string }[];
}

export interface FakeFolder {
  id: string;
  displayName: string;
  parentFolderId: string;
  wellKnownName?: string;
}

export interface FakeMailbox {
  address: string;
  /** false: Graph answers 404 MailboxNotEnabledForRESTAPI. */
  exists: boolean;
  roles: Set<FakeRole>;
  folders: Map<string, FakeFolder>;
  messages: Map<string, FakeMessage>;
}

export interface SentMail {
  mailbox: string;
  kind: 'sendMail' | 'reply' | 'replyAll' | 'forward' | 'send';
  subject: string;
  to: string[];
  cc: string[];
  bcc: string[];
  body: string;
}

export interface FakeErrorRule {
  method?: string;
  /** Substring of the request path. */
  path: string;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  times?: number;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface FakeGraphOptions {
  /** Mailboxes and their Exchange roles. Default: support@ (all roles), boss@ (read). */
  mailboxes?: Record<string, FakeRole[] | 'missing'>;
  /** Roles placed in the token's `roles` claim (Entra application permissions). */
  tokenRoles?: string[];
  /** PEM of the certificate registered on the app (for the certificate credential). */
  clientCertificatePem?: string;
  certificates?: TestCertificates;
}

const NOW = '2026-12-10T09:00:00Z';
const WELL_KNOWN = [
  'inbox',
  'drafts',
  'sentitems',
  'deleteditems',
  'archive',
  'junkemail',
  'outbox',
];
const NAMES: Record<string, string> = {
  inbox: 'Inbox',
  drafts: 'Drafts',
  sentitems: 'Sent Items',
  deleteditems: 'Deleted Items',
  archive: 'Archive',
  junkemail: 'Junk Email',
  outbox: 'Outbox',
};

const addr = (address: string, name?: string): FakeAddress => ({
  emailAddress: name ? { address, name } : { address },
});

const b64url = (s: string) => Buffer.from(s).toString('base64url');

export class FakeGraph {
  readonly certificates: TestCertificates;
  readonly mailboxes = new Map<string, FakeMailbox>();
  readonly requests: RecordedRequest[] = [];
  readonly sent: SentMail[] = [];
  tokenRoles: string[];
  clientCertificatePem: string | undefined;
  /** Issued access tokens that are still accepted. */
  readonly validTokens = new Set<string>();
  tokenRequests = 0;
  #rules: FakeErrorRule[] = [];
  #server: Server;
  #url = '';
  #seq = 1000;

  constructor(options: FakeGraphOptions = {}) {
    this.certificates =
      options.certificates ?? createTestCertificates({ hosts: ['127.0.0.1', 'localhost'] });
    this.tokenRoles = options.tokenRoles ?? [];
    this.clientCertificatePem = options.clientCertificatePem;
    const boxes = options.mailboxes ?? {
      'support@contoso.com': ['Mail.Read', 'Mail.ReadWrite', 'Mail.Send'],
      'boss@contoso.com': ['Mail.Read'],
    };
    for (const [address, roles] of Object.entries(boxes)) {
      this.addMailbox(address, roles === 'missing' ? [] : roles, roles !== 'missing');
    }
    this.#server = createServer(
      { cert: this.certificates.leaf.certPem, key: this.certificates.leaf.keyPem },
      (req, res) => void this.#handle(req, res),
    );
  }

  get url(): string {
    return this.#url;
  }

  get endpoints() {
    return { authorityUrl: this.#url, graphUrl: this.#url };
  }

  tls(): UpstreamTls {
    return { mode: 'custom_ca', caPem: this.certificates.ca.certPem };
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

  /** Makes Graph refuse every token issued so far (as after a revocation). */
  revokeTokens(): void {
    this.validTokens.clear();
  }

  #id(prefix: string): string {
    return `${prefix}${(this.#seq++).toString(36)}AAMkAG-_x=`;
  }

  addMailbox(address: string, roles: FakeRole[], exists = true): FakeMailbox {
    const mb: FakeMailbox = {
      address,
      exists,
      roles: new Set(roles),
      folders: new Map(),
      messages: new Map(),
    };
    for (const wk of WELL_KNOWN) {
      const id = `F-${wk}-${address.split('@')[0]}`;
      mb.folders.set(id, {
        id,
        displayName: NAMES[wk]!,
        parentFolderId: 'root',
        wellKnownName: wk,
      });
    }
    this.mailboxes.set(address, mb);
    return mb;
  }

  folderId(mailbox: string, wellKnown: string): string {
    return `F-${wellKnown}-${mailbox.split('@')[0]}`;
  }

  addMessage(mailbox: string, seed: Partial<FakeMessage> & { subject: string }): FakeMessage {
    const mb = this.mailboxes.get(mailbox)!;
    const id = seed.id ?? this.#id('M');
    const m: FakeMessage = {
      id,
      changeKey: 'ck1',
      conversationId: seed.conversationId ?? `C-${id}`,
      internetMessageId: `<${id}@contoso.com>`,
      parentFolderId: this.folderId(mailbox, 'inbox'),
      body: { contentType: 'text', content: '' },
      from: addr('alice@fabrikam.com', 'Alice'),
      toRecipients: [addr(mailbox)],
      ccRecipients: [],
      bccRecipients: [],
      replyTo: [],
      receivedDateTime: NOW,
      sentDateTime: NOW,
      isRead: false,
      isDraft: false,
      importance: 'normal',
      categories: [],
      flag: { flagStatus: 'notFlagged' },
      attachments: [],
      ...seed,
    };
    mb.messages.set(id, m);
    return m;
  }

  addFileAttachment(
    mailbox: string,
    messageId: string,
    file: { name: string; contentType: string; data: Uint8Array },
  ): FakeAttachment {
    const m = this.mailboxes.get(mailbox)!.messages.get(messageId)!;
    const a: FakeAttachment = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: this.#id('A'),
      name: file.name,
      contentType: file.contentType,
      size: file.data.byteLength,
      isInline: false,
      contentBytes: Buffer.from(file.data).toString('base64'),
    };
    m.attachments.push(a);
    return a;
  }

  // --- HTTP ---------------------------------------------------------------------------------

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'https://fake');
    const path = decodeURIComponent(url.pathname);
    const method = req.method ?? 'GET';
    this.requests.push({ method, path, query: url.searchParams, headers: req.headers, body });

    const send = (status: number, data?: unknown, headers: Record<string, string> = {}) => {
      const text = data === undefined ? '' : JSON.stringify(data);
      res.writeHead(status, {
        ...(text ? { 'content-type': 'application/json' } : {}),
        ...headers,
      });
      res.end(text);
    };

    const rule = this.#rules.find(
      (r) => (!r.method || r.method === method) && path.includes(r.path) && (r.times ?? 1) > 0,
    );
    if (rule) {
      rule.times = (rule.times ?? 1) - 1;
      this.#rules = this.#rules.filter((r) => (r.times ?? 1) > 0);
      return send(
        rule.status,
        rule.body ?? { error: { code: 'Injected', message: 'injected' } },
        rule.headers,
      );
    }

    if (method === 'POST' && /^\/[^/]+\/oauth2\/v2\.0\/token$/.test(path)) {
      return this.#token(path.split('/')[1]!, body, send);
    }
    if (!path.startsWith('/v1.0/users/'))
      return send(404, { error: { code: 'BadRequest', message: 'unknown path' } });

    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!this.validTokens.has(token)) {
      return send(401, {
        error: { code: 'InvalidAuthenticationToken', message: 'Access token is invalid.' },
      });
    }
    let json: Record<string, unknown> = {};
    if (body) {
      try {
        json = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return send(400, { error: { code: 'BadRequest', message: 'invalid json' } });
      }
    }
    try {
      const segments = url.pathname.split('/').slice(3).map(decodeURIComponent);
      const out = this.#graph(method, segments, url.searchParams, json);
      return send(out.status, out.data);
    } catch (err) {
      if (err instanceof GraphFail)
        return send(err.status, { error: { code: err.code, message: err.message } });
      return send(500, { error: { code: 'InternalServerError', message: String(err) } });
    }
  }

  #token(tenant: string, body: string, send: (s: number, d?: unknown) => void): void {
    this.tokenRequests++;
    const form = new URLSearchParams(body);
    const fail = (code: string, text: string) =>
      send(401, { error: 'invalid_client', error_description: `${code}: ${text}` });
    if (tenant !== FAKE_TENANT) {
      return send(400, {
        error: 'invalid_request',
        error_description: `AADSTS90002: Tenant '${tenant}' not found.`,
      });
    }
    if (
      form.get('grant_type') !== 'client_credentials' ||
      form.get('scope') !== 'https://graph.microsoft.com/.default'
    ) {
      return send(400, {
        error: 'invalid_request',
        error_description: 'AADSTS900144: bad request',
      });
    }
    if (form.get('client_id') !== FAKE_CLIENT_ID)
      return fail('AADSTS700016', 'Application not found');
    const assertion = form.get('client_assertion');
    if (assertion) {
      if (!this.clientCertificatePem) return fail('AADSTS700027', 'No certificate registered');
      if (!this.#checkAssertion(assertion, `${this.#url}/${tenant}/oauth2/v2.0/token`)) {
        return fail('AADSTS700027', 'Client assertion failed signature validation.');
      }
    } else if (form.get('client_secret') !== FAKE_CLIENT_SECRET) {
      return fail('AADSTS7000215', 'Invalid client secret provided.');
    }
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = b64url(
      JSON.stringify({
        aud: 'https://graph.microsoft.com',
        roles: this.tokenRoles,
        jti: randomUUID(),
      }),
    );
    const token = `${header}.${payload}.${b64url('sig')}`;
    this.validTokens.add(token);
    send(200, { token_type: 'Bearer', expires_in: 3599, access_token: token });
  }

  #checkAssertion(jwt: string, audience: string): boolean {
    const [h, p, s] = jwt.split('.');
    if (!h || !p || !s) return false;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as Record<string, string>;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
    const cert = new X509Certificate(this.clientCertificatePem!);
    const thumb = createHash('sha256').update(cert.raw).digest('base64url');
    if (header.alg !== 'PS256' || header['x5t#S256'] !== thumb) return false;
    if (
      payload.aud !== audience ||
      payload.iss !== FAKE_CLIENT_ID ||
      payload.sub !== FAKE_CLIENT_ID
    )
      return false;
    const now = Date.now() / 1000;
    if (typeof payload.exp !== 'number' || payload.exp < now) return false;
    return verify(
      'sha256',
      Buffer.from(`${h}.${p}`),
      {
        key: createPublicKey(cert.publicKey.export({ type: 'spki', format: 'pem' })),
        padding: 6,
        saltLength: 32,
      },
      Buffer.from(s, 'base64url'),
    );
  }

  // --- Graph --------------------------------------------------------------------------------

  #graph(
    method: string,
    seg: string[],
    q: URLSearchParams,
    json: Record<string, unknown>,
  ): { status: number; data?: unknown } {
    const mb = this.mailboxes.get(seg[0]!.toLowerCase());
    if (!mb) throw new GraphFail(404, 'ResourceNotFound', `User not found`);
    if (!mb.exists)
      throw new GraphFail(
        404,
        'MailboxNotEnabledForRESTAPI',
        'The mailbox is either inactive, soft-deleted, or is hosted on-premise.',
      );
    const need = (role: FakeRole) => {
      const ok =
        role === 'Mail.Read'
          ? mb.roles.size > 0 && (mb.roles.has('Mail.Read') || mb.roles.has('Mail.ReadWrite'))
          : mb.roles.has(role);
      if (!ok)
        throw new GraphFail(
          403,
          'ErrorAccessDenied',
          'Access is denied. Check credentials and try again.',
        );
    };
    const [, a, b, c, d] = seg;
    const folder = (ref: string) => {
      const f = WELL_KNOWN.includes(ref)
        ? mb.folders.get(this.folderId(mb.address, ref))
        : mb.folders.get(ref);
      if (!f)
        throw new GraphFail(
          404,
          'ErrorItemNotFound',
          'The specified object was not found in the store.',
        );
      return f;
    };
    const message = (id: string) => {
      const m = mb.messages.get(id);
      if (!m)
        throw new GraphFail(
          404,
          'ErrorItemNotFound',
          'The specified object was not found in the store.',
        );
      return m;
    };

    if (a === 'mailFolders') {
      if (method === 'GET' && !b) {
        need('Mail.Read');
        return { status: 200, data: this.#folderPage(mb, 'root', q) };
      }
      if (method === 'GET' && b && !c) {
        need('Mail.Read');
        const f = folder(b);
        return { status: 200, data: this.#folderView(mb, f) };
      }
      if (method === 'GET' && b && c === 'childFolders') {
        need('Mail.Read');
        return { status: 200, data: this.#folderPage(mb, folder(b).id, q) };
      }
      if (method === 'GET' && b && c === 'messages') {
        need('Mail.Read');
        return { status: 200, data: this.#messagePage(mb, q, folder(b).id) };
      }
      if (method === 'POST' && (!b || c === 'childFolders')) {
        need('Mail.ReadWrite');
        const id = this.#id('F');
        const f = {
          id,
          displayName: String(json.displayName),
          parentFolderId: b ? folder(b).id : 'root',
        };
        mb.folders.set(id, f);
        return { status: 201, data: this.#folderView(mb, f) };
      }
    }
    if (a === 'sendMail' && method === 'POST') {
      need('Mail.Send');
      const msg = json.message as Record<string, unknown>;
      this.#recordSend(mb, 'sendMail', msg);
      return { status: 202 };
    }
    if (a === 'messages') {
      if (!b && method === 'GET') {
        need('Mail.Read');
        return { status: 200, data: this.#messagePage(mb, q) };
      }
      if (!b && method === 'POST') {
        need('Mail.ReadWrite');
        const m = this.addMessage(mb.address, {
          subject: String(json.subject ?? ''),
          body: (json.body as FakeMessage['body']) ?? { contentType: 'text', content: '' },
          toRecipients: (json.toRecipients as FakeAddress[]) ?? [],
          ccRecipients: (json.ccRecipients as FakeAddress[]) ?? [],
          bccRecipients: (json.bccRecipients as FakeAddress[]) ?? [],
          isDraft: true,
          isRead: true,
          from: addr(mb.address),
          parentFolderId: this.folderId(mb.address, 'drafts'),
        });
        return { status: 201, data: this.#messageView(m, q) };
      }
      const m = message(b!);
      if (!c) {
        if (method === 'GET') {
          need('Mail.Read');
          return { status: 200, data: this.#messageView(m, q) };
        }
        if (method === 'PATCH') {
          need('Mail.ReadWrite');
          Object.assign(m, json);
          m.changeKey = `ck${Number(m.changeKey.slice(2)) + 1}`;
          return { status: 200, data: this.#messageView(m, q) };
        }
      }
      if (method === 'POST' && c === 'move') {
        need('Mail.ReadWrite');
        m.parentFolderId = folder(String(json.destinationId)).id;
        return { status: 201, data: this.#messageView(m, new URLSearchParams()) };
      }
      if (method === 'POST' && c === 'permanentDelete') {
        need('Mail.ReadWrite');
        mb.messages.delete(m.id);
        return { status: 204 };
      }
      if (
        method === 'POST' &&
        (c === 'createReply' || c === 'createReplyAll' || c === 'createForward')
      ) {
        need('Mail.ReadWrite');
        const extra = (json.message as Record<string, unknown> | undefined) ?? {};
        const to =
          c === 'createForward'
            ? ((extra.toRecipients as FakeAddress[]) ?? [])
            : [
                m.replyTo[0] ?? m.from!,
                ...(c === 'createReplyAll'
                  ? m.toRecipients.filter((r) => r.emailAddress.address !== mb.address)
                  : []),
              ];
        const draft = this.addMessage(mb.address, {
          subject: `${c === 'createForward' ? 'FW' : 'RE'}: ${m.subject}`,
          body: {
            contentType: 'html',
            content: `<p>${String(json.comment ?? '')}</p><hr>${m.body.content}`,
          },
          toRecipients: to,
          ccRecipients: c === 'createReplyAll' ? m.ccRecipients : [],
          isDraft: true,
          conversationId: m.conversationId,
          from: addr(mb.address),
          parentFolderId: this.folderId(mb.address, 'drafts'),
        });
        return { status: 201, data: this.#messageView(draft, new URLSearchParams()) };
      }
      if (method === 'POST' && (c === 'reply' || c === 'replyAll' || c === 'forward')) {
        need('Mail.Send');
        const to =
          c === 'forward'
            ? (json.toRecipients as FakeAddress[])
            : [
                m.replyTo[0] ?? m.from!,
                ...(c === 'replyAll'
                  ? m.toRecipients.filter((r) => r.emailAddress.address !== mb.address)
                  : []),
              ];
        this.#recordSend(mb, c, {
          subject: `${c === 'forward' ? 'FW' : 'RE'}: ${m.subject}`,
          toRecipients: to,
          ccRecipients: c === 'replyAll' ? m.ccRecipients : [],
          body: { content: String(json.comment ?? '') },
        });
        return { status: 202 };
      }
      if (method === 'POST' && c === 'send') {
        need('Mail.Send');
        if (!m.isDraft) throw new GraphFail(400, 'ErrorInvalidOperation', 'Not a draft');
        this.#recordSend(mb, 'send', m as unknown as Record<string, unknown>);
        mb.messages.delete(m.id);
        return { status: 202 };
      }
      if (c === 'attachments') {
        if (!d && method === 'GET') {
          need('Mail.Read');
          return {
            status: 200,
            data: {
              value: m.attachments.map((x) => ({ ...x, contentBytes: undefined, item: undefined })),
            },
          };
        }
        if (!d && method === 'POST') {
          need('Mail.ReadWrite');
          const data = Buffer.from(String(json.contentBytes), 'base64');
          const att = this.addFileAttachment(mb.address, m.id, {
            name: String(json.name),
            contentType: String(json.contentType),
            data,
          });
          return { status: 201, data: { ...att, contentBytes: undefined } };
        }
        if (d && method === 'GET') {
          need('Mail.Read');
          const att = m.attachments.find((x) => x.id === d);
          if (!att) throw new GraphFail(404, 'ErrorItemNotFound', 'Attachment not found');
          if (q.get('$select')) {
            const { contentBytes: _c, item: _i, ...rest } = att;
            return { status: 200, data: rest };
          }
          const expandItem = q.get('$expand')?.includes('itemattachment/item');
          const { item, ...rest } = att;
          return { status: 200, data: expandItem ? { ...rest, item } : rest };
        }
      }
    }
    throw new GraphFail(400, 'BadRequest', `Unsupported: ${method} ${seg.join('/')}`);
  }

  #recordSend(mb: FakeMailbox, kind: SentMail['kind'], msg: Record<string, unknown>): void {
    const list = (k: string) =>
      ((msg[k] as FakeAddress[] | undefined) ?? []).map((r) => r.emailAddress.address);
    this.sent.push({
      mailbox: mb.address,
      kind,
      subject: String(msg.subject ?? ''),
      to: list('toRecipients'),
      cc: list('ccRecipients'),
      bcc: list('bccRecipients'),
      body: String((msg.body as { content?: string } | undefined)?.content ?? ''),
    });
  }

  #folderView(mb: FakeMailbox, f: { id: string; displayName: string; parentFolderId: string }) {
    const msgs = [...mb.messages.values()].filter((m) => m.parentFolderId === f.id);
    return {
      id: f.id,
      displayName: f.displayName,
      parentFolderId: f.parentFolderId,
      childFolderCount: [...mb.folders.values()].filter((x) => x.parentFolderId === f.id).length,
      totalItemCount: msgs.length,
      unreadItemCount: msgs.filter((m) => !m.isRead).length,
    };
  }

  #folderPage(mb: FakeMailbox, parent: string, q: URLSearchParams) {
    const all = [...mb.folders.values()]
      .filter((f) => f.parentFolderId === parent)
      .map((f) => this.#folderView(mb, f));
    return this.#page(all, q, `/v1.0/users/${mb.address}/mailFolders`);
  }

  #page<T>(all: T[], q: URLSearchParams, path: string) {
    const top = Number(q.get('$top') ?? 10);
    const skip = Number(q.get('$skip') ?? 0);
    const value = all.slice(skip, skip + top);
    const next =
      skip + top < all.length ? `${this.#url}${path}?$top=${top}&$skip=${skip + top}` : undefined;
    return { value, ...(next ? { '@odata.nextLink': next } : {}) };
  }

  #messagePage(mb: FakeMailbox, q: URLSearchParams, folderId?: string) {
    let all = [...mb.messages.values()].filter((m) => !folderId || m.parentFolderId === folderId);
    const search = q.get('$search');
    if (search) {
      const term = search.replace(/^"|"$/g, '').toLowerCase();
      all = all.filter((m) => `${m.subject} ${m.body.content}`.toLowerCase().includes(term));
    }
    const filter = q.get('$filter') ?? '';
    for (const clause of filter.split(' and ').filter(Boolean)) {
      let m: RegExpExecArray | null;
      if ((m = /^conversationId eq '(.+)'$/.exec(clause))) {
        const v = m[1]!.replace(/''/g, "'");
        all = all.filter((x) => x.conversationId === v);
      } else if ((m = /^isRead eq (true|false)$/.exec(clause))) {
        const v = m[1] === 'true';
        all = all.filter((x) => x.isRead === v);
      } else if ((m = /^from\/emailAddress\/address eq '(.+)'$/.exec(clause))) {
        const v = m[1]!;
        all = all.filter((x) => x.from?.emailAddress.address === v);
      } else if ((m = /^receivedDateTime (ge|lt) (\S+)$/.exec(clause))) {
        const [op, v] = [m[1], m[2]!];
        all = all.filter((x) => (op === 'ge' ? x.receivedDateTime >= v : x.receivedDateTime < v));
      } else if ((m = /^categories\/any\(c:c eq '(.+)'\)$/.exec(clause))) {
        const v = m[1]!;
        all = all.filter((x) => x.categories.includes(v));
      }
    }
    if (q.get('$orderby') === 'receivedDateTime desc') {
      all.sort((x, y) => y.receivedDateTime.localeCompare(x.receivedDateTime));
    }
    return this.#page(
      all.map((m) => this.#messageView(m, q)),
      q,
      `/v1.0/users/${mb.address}/messages`,
    );
  }

  #messageView(m: FakeMessage, q: URLSearchParams) {
    const select = q.get('$select')?.split(',');
    const { attachments, ...rest } = m;
    const base: Record<string, unknown> = {
      ...rest,
      hasAttachments: attachments.length > 0,
      bodyPreview: m.body.content.slice(0, 255),
      uniqueBody: m.body,
    };
    const view = select
      ? Object.fromEntries(Object.entries(base).filter(([k]) => k === 'id' || select.includes(k)))
      : base;
    if (q.get('$expand')?.startsWith('attachments')) {
      view.attachments = attachments.map(({ contentBytes: _c, item: _i, ...a }) => a);
    }
    return view;
  }
}

class GraphFail extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function startFakeGraph(options: FakeGraphOptions = {}): Promise<FakeGraph> {
  return new FakeGraph(options).listen();
}
