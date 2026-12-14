# Design: Microsoft 365 Mail connector (`m365-mail`)

Status: **implemented** (`packages/connectors/m365-mail`), with the deviations listed under [Implementation notes](#implementation-notes). The user and admin guide is [m365-mail.md](m365-mail.md).

Related: [Architecture](architecture.md) · [Paperless-ngx connector](paperless.md) · [Proxmox connector](proxmox.md) · [Security](security.md)

## Goal

A tools connector that lets MCP clients **read, search, file and send e-mail** in Exchange Online mailboxes of a Microsoft 365 tenant, through Microsoft Graph. **User mailboxes and shared mailboxes** are both first-class targets. The gateway keeps doing what it does for every tools connector: per-tool grants, risk levels, tool switches, token caps, audit.

Non-goals for v1: calendar, contacts, Teams, on-premises Exchange (EWS), IMAP/SMTP, mailbox rules, large attachments (upload sessions), push notifications (Graph subscriptions).

## Decisions at a glance

| Topic | Decision |
|---|---|
| Kind | Tools connector (not passthrough), so every tool has a risk level and can be granted on its own. |
| Package | `packages/connectors/m365-mail`, `@zorma/connector-m365-mail`, type `m365-mail`, display name "Microsoft 365 Mail". Layout follows `paperless`. |
| API | Microsoft Graph `v1.0` only (`https://graph.microsoft.com/v1.0`). No beta endpoints. |
| Auth (v1) | **App-only** (OAuth 2 client credentials) with an Entra ID app registration: **certificate** (recommended) or client secret. |
| Mailbox scope | Two layers: **Exchange Online RBAC for Applications** limits the app to the chosen mailboxes in the tenant, and the instance config carries an **allow-list of mailboxes with rights per mailbox** (`modify`, `send`, `delete`) that the connector enforces itself. |
| Audit | New optional SDK hook `redactForAudit` on `ToolDefinition`; this connector uses it to keep mail bodies and attachment contents out of the audit log. |
| Attachments | Text is extracted from PDF and DOCX (besides plain text formats), in a resource-limited worker. |
| Clouds | Microsoft 365 global cloud only. National clouds (US Government, China) are out of scope. |
| Shared mailboxes | Addressed exactly like user mailboxes (`/users/{address}`). Mail sent "from" a shared mailbox is sent by calling `sendMail` on the shared mailbox itself, so it goes out as the shared mailbox and lands in *its* Sent Items. |
| Sending | `destructive`, two-step confirmation (preview + token), optional recipient-domain allow-list. |
| Auth (later) | Delegated (per-user sign-in) as a phase 2 option for user-owned instances; needs the upstream-OAuth layer generalised beyond `remote-mcp`. |

## Why app-only first

| | App-only (client credentials) | Delegated (user signs in) |
|---|---|---|
| Shared mailboxes | `/users/{shared}/…` directly; no licence, no FullAccess/SendAs on a person needed | needs FullAccess (read) and SendAs/SendOnBehalf (send) for the signed-in user, plus `Mail.Read.Shared` / `Mail.Send.Shared` |
| Fits the gateway | One credential per instance, like every other connector; grants decide who may use it | Every user would need their own instance or token store; refresh tokens per user |
| Infrastructure | Token request is a single `POST`; can live entirely in the connector | `packages/core/src/upstream-oauth` is built around MCP discovery and dynamic client registration for `remote-mcp`; Entra needs a fixed client id/secret and fixed endpoints |
| Risk | Powerful credential: must be scoped (see below) | Limited to what the user can do |

App-only covers the main use case ("the support team's assistant works on `support@` and `invoices@`") with what the gateway already has. Delegated access is listed under [Phase 2](#phase-2-delegated-access).

## Tenant setup (what the admin does in Microsoft 365)

1. **App registration** in Entra ID (single tenant). Upload a certificate (or create a client secret). Note *tenant id* and *application (client) id*.
2. **Do not grant `Mail.*` application permissions in Entra ID.** An Entra application permission such as `Mail.Read` applies to *every* mailbox in the tenant, and Exchange RBAC cannot narrow it down (the two are additive). The probe warns when it sees them (see [Connection test](#connection-test)).
3. **Exchange Online RBAC for Applications** (PowerShell, `ExchangeOnlineManagement`):

   ```powershell
   # Service principal of the app registration in Exchange
   New-ServicePrincipal -AppId <client-id> -ObjectId <enterprise-app-object-id> -DisplayName "Zorma Mail"

   # Scope: members of a mail-enabled security group (or a CustomAttribute filter)
   New-ManagementScope -Name "Zorma Mail mailboxes" `
     -RecipientRestrictionFilter "MemberOfGroup -eq '<distinguished name of the group>'"

   # Rights, each limited to the scope
   New-ManagementRoleAssignment -App <client-id> -Role "Application Mail.Read"      -CustomResourceScope "Zorma Mail mailboxes"
   New-ManagementRoleAssignment -App <client-id> -Role "Application Mail.ReadWrite" -CustomResourceScope "Zorma Mail mailboxes"
   New-ManagementRoleAssignment -App <client-id> -Role "Application Mail.Send"      -CustomResourceScope "Zorma Mail mailboxes"

   # Check
   Test-ServicePrincipalAuthorization -Identity <client-id> -Resource support@contoso.com
   ```

   Leave out `Mail.ReadWrite` / `Mail.Send` for a read-only setup. Shared mailboxes are put into the group like any other mailbox. (Application Access Policies are the older mechanism and are being replaced by RBAC for Applications; the guide should only describe RBAC.)
4. In the dashboard: create a server of type **Microsoft 365 Mail**, enter tenant, client id, credential and the mailbox list, run the connection test.

## Instance configuration

### `configSchema` (non-secret)

| Field | Type | Notes |
|---|---|---|
| `tenantId` | GUID or verified domain (`contoso.onmicrosoft.com`) | Used in the token URL; validated strictly, never a free URL. |
| `clientId` | GUID | |
| `authMethod` | `certificate` \| `client_secret` | |
| `mailboxes` | array (1–50) of `{ address, label?, rights }` | `address`: primary SMTP address (lower-cased, de-duplicated). `label`: shown to the model, e.g. "Support (shared)". `rights`: subset of `modify`, `send`, `delete`; reading is always allowed. See [Rights per mailbox](#rights-per-mailbox). |
| `allowedRecipientDomains` | string[] (optional) | If set, every `to`/`cc`/`bcc` of a send/reply/forward/draft-send must be in one of these domains (exact domain or subdomain). Empty = no restriction. |
| `maxRecipients` | int, default 20, max 100 | Per message, all recipient fields together. |

There is no `baseUrl`: both hosts are fixed (`login.microsoftonline.com`, `graph.microsoft.com`). The instance services skip their base-URL checks for connectors without that key (`packages/core/src/instances/internal.ts`), and the address guard still applies to every connection, so user-owned instances work unchanged (both hosts are public).

### `secretSchema`

| Field | When | Notes |
|---|---|---|
| `certificatePem` + `privateKeyPem` | `authMethod = certificate` | PEM; the connector computes the `x5t#S256` thumbprint and signs the client assertion (RS256/PS256) with `node:crypto`. |
| `clientSecret` | `authMethod = client_secret` | |

`checkInput` enforces the pairing (`secrets.clientSecret` required for `client_secret`, both PEM fields for `certificate`, key matches certificate).

## Client

`M365MailClient` (`client.ts`), built per instance revision by the existing client cache.

- **Token**: `POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token`, `grant_type=client_credentials`, `scope=https://graph.microsoft.com/.default`, with `client_assertion` (certificate) or `client_secret`. Cached in the client until 5 minutes before `expires_in`; a single in-flight refresh; on a Graph `401` the token is dropped and the request retried once. Token material never appears in results, logs or probe messages.
- **Transport**: only `upstreamFetch` from `@zorma/connector-sdk` with the gateway's `tls` object (size cap, timeout, no redirects, address guard).
- **Headers on every Graph request**:
  - `Prefer: IdType="ImmutableId"`: message ids survive moves between folders, so an id from a search stays valid after `move`.
  - `Prefer: outlook.body-content-type="text"` when reading bodies (Graph converts HTML to text server-side); HTML is only fetched on explicit request and then stripped/limited in `shape.ts`.
- **Mailbox resolution**: every tool takes `mailbox` (optional when exactly one is configured). The argument is matched case-insensitively against the configured list **and the configured value is what goes into the URL** (`/users/{encodeURIComponent(address)}`), never the caller's string. Unknown mailbox → tool error `mailbox_not_allowed`, listing the configured addresses.
- **Ids**: Graph ids are opaque (base64-like, may contain `/`, `+`, `=`). Validated by length (≤ 512) and charset, always `encodeURIComponent`-ed in paths.
- **Paging**: Graph returns `@odata.nextLink`. The connector never follows a URL it was given by the caller: it returns an opaque `cursor` that holds only the `$skip`/`$skiptoken` value and rebuilds the request from the same tool arguments. A forged cursor can only change that value, so it is validated but not signed.
- **Throttling**: `429`/`503` with `Retry-After` are retried up to 2 times when the wait is ≤ 10 s and the call's signal is still alive; otherwise the result is `upstream_error` with `retryAfterSeconds`.

## Tools

Names follow `m365_mail_<object>_<verb>` and are a permission contract (never rename). Every tool except `mailbox_list` takes `mailbox`.

### `read`

| Tool | Graph | Exchange role | Notes |
|---|---|---|---|
| `m365_mail_mailbox_list` | — | — | The configured mailboxes with label; no upstream call. Lets the model discover what it may use. |
| `m365_mail_folder_list` | `GET /users/{mb}/mailFolders` (+ `childFolders`, depth ≤ 3) | Mail.Read | id, display name, well-known name (`inbox`, `sentitems`, `drafts`, `deleteditems`, `archive`, `junkemail`), total/unread counts. |
| `m365_mail_message_search` | `GET /users/{mb}/messages` or `/mailFolders/{id}/messages` | Mail.Read | `query` (KQL via `$search`, e.g. `from:alice subject:invoice`) **or** filters (`folder`, `from`, `received_after/before`, `is_read`, `has_attachments`, `importance`, `flagged`, `category`) combined into `$filter`; `$search` cannot be combined with `$orderby`/most filters, so the schema makes them mutually exclusive. Returns id, conversation id, subject, from, to (first 5), received date, is_read, has_attachments, `bodyPreview` (255 chars), categories, flag. `limit` ≤ 50, `cursor`. |
| `m365_mail_message_get` | `GET /users/{mb}/messages/{id}` (+ `$expand=attachments($select=id,name,contentType,size,isInline)`) | Mail.Read | Full headers (from, to, cc, reply-to, dates, importance), body as text, truncated at `max_chars` (default 20 000, max 100 000) with `truncated: true`; `include_internet_headers` optional (for spam/phishing questions). Does **not** mark the message as read. |
| `m365_mail_thread_get` | `GET …/messages?$filter=conversationId eq '…'` | Mail.Read | All messages of a conversation in the mailbox, oldest first, bodies as `uniqueBody` (without quoted history) to save tokens. |
| `m365_mail_attachment_get` | `GET …/messages/{id}/attachments/{aid}` (metadata, then the content as `contentBytes`) | Mail.Read | File attachments ≤ 10 MiB. `text/*`, JSON, CSV, XML returned as text; **PDF and DOCX as extracted text** (see [Attachment text extraction](#attachment-text-extraction)); images ≤ 3 MiB as MCP `image` content; everything else as metadata only. Item attachments (attached mails) returned as a summarised message. Text is truncated at `max_chars` (default 20 000, max 100 000). |

### `write` (changes the mailbox, nothing leaves it)

| Tool | Graph | Role | Notes |
|---|---|---|---|
| `m365_mail_message_update` | `PATCH …/messages/{id}` | Mail.ReadWrite | `is_read`, `flag` (`notFlagged`/`flagged`/`complete`), `categories` (replace list), `importance`. |
| `m365_mail_message_move` | `POST …/messages/{id}/move` | Mail.ReadWrite | `destination`: folder id or well-known name. Moving to `deleteditems` is the soft delete. Returns the (immutable) id. |
| `m365_mail_folder_create` | `POST …/mailFolders[/{parent}/childFolders]` | Mail.ReadWrite | |
| `m365_mail_draft_create` | `POST …/messages`, or `createReply` / `createReplyAll` / `createForward` + `PATCH` | Mail.ReadWrite | New mail or reply/forward draft (`reply_to_message_id`, `mode`). Body as text or simple HTML (sanitised allow-list of tags). Lands in the mailbox's Drafts folder, so a human can review and send it from Outlook. Recipient rules (`maxRecipients`, `allowedRecipientDomains`) are checked already here. |
| `m365_mail_draft_update` | `PATCH …/messages/{id}` | Mail.ReadWrite | Only on messages with `isDraft = true`. |
| `m365_mail_draft_attachment_add` | `POST …/messages/{id}/attachments` | Mail.ReadWrite | Base64 content ≤ 700 KiB in v1 (the gateway body limit is 1 MiB); upload sessions later. |

`m365_mail_draft_create` is deliberately `write`: together with the tool switches this gives a safe "the assistant prepares, a human sends" mode without granting any `destructive` tool.

### `destructive` (irreversible or leaves the tenant), two-step confirmation

| Tool | Graph | Role | Notes |
|---|---|---|---|
| `m365_mail_message_send` | `POST /users/{mb}/sendMail` (`saveToSentItems: true`) | Mail.Send | New message from `mailbox`. |
| `m365_mail_message_reply` | `POST …/messages/{id}/reply` or `/replyAll` | Mail.Send | Separate tool so "may answer existing threads, may not start new ones" can be granted. |
| `m365_mail_message_forward` | `POST …/messages/{id}/forward` | Mail.Send | Separate tool: forwarding is the classic exfiltration path. |
| `m365_mail_draft_send` | `POST …/messages/{id}/send` | Mail.Send | Confirmation's `stateDigest` = the draft's `changeKey`, so a draft changed after the preview invalidates the token. |
| `m365_mail_message_delete` | `POST …/messages/{id}/permanentDelete` | Mail.ReadWrite | Hard delete (Recoverable Items purge). Soft delete is `move` to `deleteditems` (`write`). |

First call without `confirmation_token` → preview (sender mailbox, all recipients, subject, first 500 chars of body, attachment names and sizes, target of a reply/forward) + token (`issueConfirmation`, bound to principal, instance, tool, argument hash). Second call with the token → executed. Same mechanism as Proxmox/Paperless (`confirmation.ts`, `kit.ts`).

### Permission mapping (`permissions.ts`)

`toolRequirements()` maps every tool to the Exchange RBAC role it needs (`Application Mail.Read`, `Application Mail.ReadWrite`, `Application Mail.Send`; also accepted: the equally named Entra application permissions, which the probe flags as over-privileged). Used by the capability matrix.

## Shared mailboxes in detail

- **Addressing**: `/users/{primary SMTP of the shared mailbox}`. A shared mailbox has a disabled user object and needs no licence (up to 50 GB, no archive). Nothing else differs for app-only access.
- **Sender**: sending calls `sendMail` / `reply` / `forward` on the shared mailbox path, so `From` is the shared mailbox and the copy goes into the **shared mailbox's** Sent Items. There is no free `from` argument: the sender is always the `mailbox` argument, which is always on the allow-list. (No "send on behalf of" in v1: it needs a delegated user.)
- **Scope membership**: the mailbox must be inside the RBAC management scope (group member or matching filter). The probe tests each configured mailbox individually and reports which ones the app cannot reach.
- **Different rights per mailbox**: set in the instance config, see [Rights per mailbox](#rights-per-mailbox).
- **Addresses vs. UPN**: Graph accepts UPN or object id; a shared mailbox's UPN is often `support@contoso.onmicrosoft.com` while the SMTP address is `support@contoso.com`. Graph resolves the primary SMTP address as well; the probe resolves each entry once and shows a warning if a configured address only works through an alias.

## Rights per mailbox

One instance can serve mailboxes with different rights, e.g. "read, file and answer in `support@`, only read `management@`".

**Config**: every entry in `mailboxes` has `rights`, a subset of:

| Right | Unlocks |
|---|---|
| *(always)* | all `read` tools |
| `modify` | `message_update`, `message_move`, `folder_create`, `draft_create`, `draft_update`, `draft_attachment_add` |
| `send` | `message_send`, `message_reply`, `message_forward`, `draft_send` |
| `delete` | `message_delete` (permanent) |

`send` and `delete` do not imply `modify`. `send` without `modify` allows direct sending but no drafts. In v1 the dashboard edits the list as multi-line text, one `address | rights | label` per line (the form system renders scalar fields only; a table with checkboxes needs list support in the schema form and comes later). An entry without rights is read only.

**Enforcement**: in the connector, in `kit.ts`, after the mailbox has been resolved and before any Graph call. Each tool declares the right it needs (`requires: 'modify' | 'send' | 'delete' | null`). If the mailbox lacks the right, the result is a tool error with code `mailbox_right_missing` ("Mailbox management@contoso.com is read-only on this server"). It is audited as `tool_error` with decision `allow`, because the gateway allowed the call and the connector refused it. For a move, the right is checked on the mailbox that owns the message. Moves between mailboxes do not exist in Graph and are not offered.

**How it relates to the gateway's own checks**: the connector's rights only ever narrow what grants allow. Both must permit a call:

- Grants, tool switches and `max_risk` decide **who** may call **which tool** on the instance.
- Mailbox rights decide **on which mailbox** a tool may act, for every caller of the instance alike.

Per-user differences on the same mailbox ("Alice may send from `support@`, Bob may only read it") remain a matter of grants. For those, use a separate instance, or give Bob no grant on the sending tools.

**Visibility**:

- `m365_mail_mailbox_list` returns the rights of each mailbox, so the model does not try to send from a read-only mailbox.
- Tool descriptions mention that rights vary by mailbox.
- `tools/list` is not changed: tools stay listed if at least one mailbox allows them. A tool that no mailbox allows (e.g. no mailbox has `delete`) is reported in the connection test (warning `tool_unusable`), so the admin can switch it off.

**Mirroring in Exchange**: an Exchange management scope can be set per role assignment. To get the same split on the tenant side, use two groups: one scope with all mailboxes for `Application Mail.Read`, and one with only the sending mailboxes for `Application Mail.Send`. The guide shows this. The connector's check stays in place either way.

**Changes**: rights are part of the instance config. Changing them is a config update, audited as an admin event like other config changes. Adding a mailbox, or adding `modify`, `send` or `delete` to one, widens what the server can reach. Like raising the risk cap, that should require re-authentication. The instance services only know generic cases today (base URL, credential, risk cap, enabling: `packages/core/src/instances/mutations.ts`). That needs a second small SDK addition:

```ts
// ConnectorDefinition
/** True when `next` lets the instance reach more than `prev` (re-authentication required). */
widensReach?(prev: z.infer<Cfg>, next: z.infer<Cfg>): boolean;
```

The update path calls it next to the existing base-URL check and answers `reauthRequired('extend the mailbox rights')`. Removing rights or mailboxes stays free, as the emergency path.

## Attachment text extraction

`m365_mail_attachment_get` returns text for:

| Type | Detected by | Method |
|---|---|---|
| `text/*`, JSON, CSV, XML | content type + extension | UTF-8 decode (BOM/charset respected), control characters stripped |
| PDF | magic bytes `%PDF-` (not the declared content type alone) | `unpdf` (MIT, server build of Mozilla pdf.js): text per page, pages separated by `--- page n ---` |
| DOCX | ZIP magic + `word/document.xml` present | Own small extractor: unzip with `fflate` (MIT) under hard limits, read `word/document.xml` (plus footnotes and endnotes): paragraphs, tabs, line breaks, table cells separated by ` \| ` |

Legacy `.doc`, XLSX, PPTX and ODT are not extracted in v1. The result says `extracted: false, reason: "unsupported_format"` with name, type and size.

**Limits and isolation** (attachments are attacker-controlled input to parsers):

- Download ≤ 10 MiB through `upstreamFetch` (size cap enforced while reading).
- Extraction runs in a `worker_threads` worker with `resourceLimits` (e.g. 256 MiB heap) and a 15 s wall-clock timeout. If the worker exceeds a limit it is terminated, and the result is `extracted: false, reason: "too_complex"`. A pool of at most 2 workers per process, so a burst of large attachments cannot starve the gateway.
- PDF: at most 300 pages read. No font faces or system fonts are loaded and nothing is rendered (text content only; pdf.js 6 no longer has `isEvalSupported`). Encrypted PDFs → `reason: "encrypted"`. A PDF without a text layer (scanned) → `reason: "no_text_layer"`. OCR is out of scope.
- DOCX: at most 2 000 ZIP entries, 50 MiB uncompressed in total, and a compression ratio of at most 100:1 per entry (zip-bomb guard), all checked from the central directory before inflating. Only the XML parts named above are inflated. The XML is parsed with a streaming tokenizer that ignores DTDs and entities, so no XXE and no entity expansion.
- Output: whitespace normalised, truncated at `max_chars`. The result has `pages` (PDF), `chars_total`, `truncated`.

The dependencies are used only inside `@zorma/connector-m365-mail`. Both licences (MIT) are compatible with AGPL-3.0.

## Connection test

Steps (`probe.ts`), in order:

1. **`token`**: obtain an access token. Failures map to `auth` with Entra's error code turned into a readable message (`AADSTS7000215` invalid secret, `AADSTS700027` certificate not registered, `AADSTS90002` unknown tenant, `AADSTS700016` unknown client id). Certificate validity (not before/not after) checked locally first; expiry < 30 days → warning `certificate_expiring`.
2. **`roles`**: decode (not verify) the access token's `roles` claim. Any `Mail.*` role → warning `tenant_wide_mail_access`: "The app has the Entra application permission Mail.X, which reaches every mailbox in the tenant. Remove it and use Exchange RBAC for Applications instead."
3. **`mailboxes`**: for each configured mailbox `GET /users/{mb}/mailFolders/inbox?$select=id,totalItemCount,unreadItemCount`. `403 ErrorAccessDenied` → not in scope; `404 MailboxNotEnabledForRESTAPI` / `ResourceNotFound` → no Exchange Online mailbox. Facts: reachable count, unread counts.
4. **Capabilities**: read tools `allowed` (all mailboxes reachable), `partial` (some), `denied` (none). Tools that need a mailbox right are `partial` if only some mailboxes have it, and get the warning `tool_unusable` if none has it. Write and send rights cannot be tested without side effects (no Graph equivalent of `Test-ServicePrincipalAuthorization`), so they are reported from the `roles` claim if present, otherwise as `partial` with `missing: ["not verifiable: Application Mail.ReadWrite / Mail.Send"]` and an info warning pointing at the PowerShell check.

No test mail, no draft is created by the probe.

## Errors

`errors.ts` maps Graph answers onto the shared failure codes (`toolFailure`, so the audit log gets the right outcome):

| Graph | Code | Message to the model |
|---|---|---|
| network/TLS/timeout | `unavailable` / `tls_error` / `timeout` | |
| token request refused | `unauthenticated` | "The gateway could not sign in to Microsoft 365 (AADSTS…). An administrator must check the server credentials." |
| `401` after one retry | `unauthenticated` | |
| `403 ErrorAccessDenied` | `forbidden` | "The app has no access to mailbox X (Exchange RBAC scope or role missing)." |
| `404 ErrorItemNotFound` | `not_found` | |
| `404 MailboxNotEnabledForRESTAPI` | `not_found` | "X has no Exchange Online mailbox." |
| `400 ErrorInvalidRecipients`, `ErrorMessageSizeExceeded`, `ErrorQuotaExceeded` | `invalid_request` | Graph's message, without request ids. |
| `429` / `503` | `upstream_error` | includes `retryAfterSeconds` |

## Security

- **Prompt injection is the main risk.** Mail content is attacker-controlled. Mitigations:
  - Reading and sending are separate tools with separate risk levels; the defaults (instance `max_risk`, token caps) let an admin run read-only or draft-only setups.
  - All sending tools are `destructive` and need a confirmation round with a full preview of recipients.
  - `allowedRecipientDomains` and `maxRecipients` are enforced by the connector, independent of what the model says.
  - Results put message content in clearly named fields (`body`, `bodyPreview`, `subject`) and the tool descriptions state that mail content is untrusted data, not instructions.
- **Mailbox containment**: Exchange RBAC scope (tenant side) **and** connector allow-list (gateway side). Either one alone would leave a single point of misconfiguration.
- **No URL from the outside is ever fetched**: fixed hosts, ids encoded into paths, paging cursors hold only a skip value and the request is rebuilt.
- **Audit log privacy**: see [Audit hook](#audit-hook-sdk-change).
- **Credential**: certificate preferred (no shared secret travels, Microsoft's recommendation). Client secrets expire (max 24 months); the gateway cannot read the expiry without `Application.Read.All`, so the guide asks the admin to note it.
- **User-owned instances**: technically fine (public hosts), but an app-only credential is tenant-admin material. Recommendation: allow, but the admin guide describes it as an admin-managed connector; phase 2 delegated access is the per-user story.

## Audit hook (SDK change)

Today the gateway stores `argsRedacted = redactArgs(args)` (only secret-looking keys replaced, capped at 4 KiB) and `argsSha256` over the full arguments (`packages/gateway/src/gateway.ts`, `auditArgs`). For send and draft tools that would put recipients, subject and the beginning of the mail body into the audit log.

**SDK** (`packages/connector-sdk/src/types.ts`), new optional member of `ToolDefinition`:

```ts
/**
 * Replaces the arguments for the audit log (`argsRedacted`) before the gateway's own redaction
 * runs. Must be pure and fast; it gets arguments that already passed `input`. Not used for
 * `argsSha256`, which is still computed over the full arguments.
 */
redactForAudit?(args: z.infer<I>): unknown;
```

**Gateway**: `argsRedacted = redactArgs(tool.redactForAudit ? tool.redactForAudit(args) : args)`. The generic key redaction and the 4 KiB cap still apply to the hook's output.

- If the hook throws, `argsRedacted` becomes `{ "redactForAudit": "failed" }`. Raw arguments are never stored as a fallback, and the call itself goes ahead.
- The hook is applied as soon as the tool is known: to executed calls, to calls the policy denies, and to calls refused at the instance stage (no grant at all, token not allowed for the instance). It only ever sees arguments that pass the tool's schema; arguments that do not are stored as `{ redactForAudit: 'unvalidated', keys }`. Only an unknown tool or an unknown instance falls back to the generic redaction.
- Passthrough connectors are not affected.

`argsSha256` stays over the full arguments. That allows proving which exact message was sent, and a hash of a mail body reveals nothing in practice.

**This connector** (`kit.ts`, one shared function for all tools with content fields):

| Field | In the audit log |
|---|---|
| `mailbox`, ids, folder, flags, `mode` | unchanged |
| `to`, `cc`, `bcc` | unchanged (who received what is the point of the audit log, and the most important trace of exfiltration) |
| `subject` | first 100 characters |
| `body` | `{ chars, sha256 }` |
| attachment `content` | `{ name, contentType, bytes, sha256 }` |
| `query` (search) | unchanged, capped at 200 characters |

Proxmox and Paperless can adopt the hook later (e.g. for document upload contents). This is not part of this work.

## Package layout

```
packages/connectors/m365-mail/
  src/
    index.ts           defineConnector, schemas, tool catalogue
    client.ts          M365MailClient: Graph requests, mailbox resolution, paging, retries
    token.ts           client credentials (secret / certificate assertion), token cache
    errors.ts          Graph + AADSTS → failure codes
    ids.ts             id, address, domain, tenant validation
    shape.ts           projections, html→text fallback, truncation, recipient formatting
    kit.ts             m365Tool(), mailbox + rights check, confirmation helpers, recipient rules, redactForAudit
    extract/           worker entry, pdf.ts (unpdf), docx.ts (fflate + XML tokenizer), limits
    permissions.ts     toolRequirements(), capability matrix
    probe.ts
    tools/
      folders.ts       folder_list, folder_create
      messages.ts      message_search, message_get, thread_get, attachment_get, message_update, message_move, message_delete
      compose.ts       shared pieces of drafts and sending (body, HTML clean-up, reply recipients)
      drafts.ts        draft_create, draft_update, draft_attachment_add, draft_send
      send.ts          message_send, message_reply, message_forward
    testing/
      fake-graph.ts    fake token endpoint + Graph subset, scriptable 403/404/429, RBAC scope per mailbox
  *.test.ts            per module, as in paperless
```

Touch points outside the package:

- `packages/core/src/connectors/registry.ts`: register `m365MailConnector`.
- `apps/web`: the dashboard renders the form from the schemas; the `mailboxes` array and the `authMethod`-dependent secret fields probably need a small custom field component (as `remote-mcp-fields.tsx` does for its auth switch).
- `docs/m365-mail.md` (user/admin guide incl. the PowerShell steps), `docs/architecture.md` (connector section), `README.md` connector list.
- SDK and gateway: `ToolDefinition.redactForAudit` ([Audit hook](#audit-hook-sdk-change)), used in `packages/gateway/src/gateway.ts`.
- SDK and core: `ConnectorDefinition.widensReach`, used in `packages/core/src/instances/mutations.ts` ([Rights per mailbox](#rights-per-mailbox)).
- `apps/web`: multi-line fields in the schema form (`FieldSpec.multiline`, from `.meta({ multiline: true })`), used for the mailbox list and the PEM fields.

## Phase 2: delegated access

For users who should work on *their own* mailbox plus the shared mailboxes they already have rights to:

- Auth code flow with PKCE against Entra ID, scopes `Mail.ReadWrite Mail.Send Mail.ReadWrite.Shared Mail.Send.Shared offline_access`; tokens stored sealed per instance like `instance_oauth` today.
- Requires generalising `packages/core/src/upstream-oauth` from "discover the authorization server of a remote MCP server" to "a connector declares fixed endpoints and a pre-registered client" (no dynamic client registration in Entra).
- `mailbox` would then default to `me` and the allow-list would be optional (Exchange permissions of the user apply). Sending from a shared mailbox needs SendAs (`from` = shared) or SendOnBehalf (`sender` = user); the Sent Items copy goes to the user's mailbox unless `MessageCopyForSentAsEnabled` is set on the shared mailbox.

## Decisions

Settled on 2026-12-14:

1. **Rights per mailbox inside one instance**: yes. See [Rights per mailbox](#rights-per-mailbox).
2. **Audit hook**: yes, part of this work. See [Audit hook](#audit-hook-sdk-change).
3. **Attachment text extraction**: yes, PDF and DOCX in v1. See [Attachment text extraction](#attachment-text-extraction).
4. **National clouds**: no. Global cloud only, no `cloud` setting.

## Open questions

1. Should `m365_mail_message_get` optionally mark as read (`mark_read: true`, then it would be a `write` tool) or always leave that to `message_update`? Proposed: leave it to `message_update`, so reading stays `read`.
2. XLSX/PPTX extraction later (same isolation approach), or only on demand?

## Implementation notes

Where the implementation differs from the text above, and why:

- **Mailbox list as text, not a table.** See [Rights per mailbox](#rights-per-mailbox). The schema form gained multi-line fields; list fields are future work.
- **Attachments as `contentBytes`.** `upstreamFetch` returns text bodies only, so the content comes from the JSON form of the attachment (base64) rather than `$value`. The response limit is raised accordingly for that request.
- **Cursor not signed.** It carries only a skip value; see [Client](#client).
- **Audit hook also on early denials.** Otherwise a denied send would still put its body into the log.
- **Re-authentication also for looser recipient rules** and for a changed tenant or client ID, not only for added mailboxes and rights.
- **No `widensReach` hook.** The SDK already had `ConnectorDefinition.configLoosening(before, after)` for the same purpose (it came with the e-mail connector). The connector implements that one (`m365MailConfigLoosening`), and the update path answers `reauthRequired('extend what the server can reach')`.
- **PDF options.** pdf.js 6 has no `isEvalSupported`; font faces and system fonts are disabled instead.
- **Test certificates.** `createTestCertificates` in the SDK gained `leafKey: 'rsa'` for certificate-credential tests.

