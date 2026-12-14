# Paperless-ngx connector

This guide covers the Paperless-ngx connector: how to prepare Paperless-ngx, which TLS option to pick, and what each tool does. Tool names, risk levels and permissions are taken from the connector source (`packages/connectors/paperless/src`).

Related: [Administrator guide](admin-guide.md) · [Security](security.md) · [User guide](user-guide.md) · [Proxmox connector](proxmox.md) · [Remote MCP server connector](remote-mcp.md)

## What the connector does

The gateway talks to the Paperless-ngx REST API with one API token, which belongs to one Paperless-ngx user. Every user who connects to the server shares that token upstream. The gateway decides who may call which tool; Paperless-ngx only sees the token's user. Give that user no more than the gateway needs (see [Security](security.md#the-upstream-credential-is-shared)).

- 13 tools: 6 read, 5 write, 2 destructive.
- Search and read documents (full-text search, filters, the OCR text in chunks), file them (title, dates, correspondent, document type, storage path, tags, custom fields, notes), upload new files, change many documents at once, and manage tags, correspondents, document types and storage paths.
- Uses REST API **version 9** (`Accept: application/json; version=9`). Paperless-ngx servers that do not know version 9 answer 406; the connection test then says so. Newer servers still accept version 9.
- The gateway talks to the API over HTTPS only. Plain `http://` is refused.
- It has been tested against an in-process fake of the Paperless-ngx API, written from the published API documentation and source, and once by hand against a real Paperless-ngx 3.6.0 in a local container (all tools with a superuser, permissions with three restricted users). That run corrected the permission mapping and the note tool. Other versions, shared or owned objects and real-world document volumes are **not tested**; the permission mapping may still need a correction there.
- Not exposed: downloading files, previews and thumbnails (the gateway returns text only), merging, splitting, rotating and reprocessing documents, editing or deleting notes, changing permissions and ownership, mail rules, workflows, saved views, users and groups, and the system status page.

## Prepare Paperless-ngx

Create a **dedicated Paperless-ngx user** for the gateway. Do not use your own account and do not use a superuser: a superuser sees and changes every user's documents, and the connection test warns about it. The same goes for staff users (access to the Django admin).

1. In Paperless-ngx open **Settings → Users & Groups** and add a user, for example `mcp-gateway`. Leave **Superuser** and **Staff** off.
2. Give the user the permissions below (directly or through a group), at the level you need.
3. Make the documents the gateway should reach visible to this user: either set the user as the **owner** of documents and labels, or share them with the user or its group (**Permissions** tab of a document, tag, correspondent …). Paperless-ngx checks permissions twice: the global permission above and the ownership or sharing of each object. A user with the right permissions but no shared documents sees an empty archive.
4. Sign in as that user, open **My Profile** (user menu, top right) and create or copy the **API token** (the circular arrow icon creates a new one).
5. In the gateway enter the address of Paperless-ngx as **Base URL** (for example `https://paperless.example.com`; add the path when it runs under one, for example `https://example.com/paperless`) and the token as **API token**.

### Option A: read-only

For servers that only answer questions. Covers the 6 read tools. Give the user the **View** permission for: Document, Tag, Correspondent, Document type, Storage path and Custom field, plus **View** on Paperless task (for `paperless_task_list`) and on UISettings (so the connection test can read what the token may do; without it the test still connects but cannot list the tools). **View** Note is optional.

### Option B: filing and notes

Add on top of option A:

- **Change** Document, for `paperless_document_update` and `paperless_documents_bulk_update`.
- **Add** Note, for `paperless_document_note_add`.
- **Add** Document, for `paperless_document_upload`.
- **Add** Tag, Correspondent, Document type and Storage path, for `paperless_metadata_create`. Each kind needs its own permission; with only some of them the tool shows as partly allowed.

### Option C: deleting

Only if you want the two destructive tools: **Delete** Document for `paperless_document_delete`, and **Delete** on Tag, Correspondent, Document type or Storage path for `paperless_metadata_delete`. Think twice: whether a deleted document lands in a trash that can be restored depends on the Paperless-ngx version and its settings.

### What the connection test checks

The test calls `GET /api/ui_settings/` (is the token valid, which user is it, which global permissions does that user hold; the response headers carry the Paperless-ngx version) and `GET /api/statistics/` (document counts). A user without the `view_uisettings` permission is still accepted: the test then authenticates through the statistics call, warns with `permissions_unreadable` and shows no tool overview. It lists every tool as allowed, partly allowed or not allowed from those global permissions. It cannot see ownership and sharing of single objects, so "allowed" means "allowed for the objects the user can see". It warns about superuser and staff tokens and about disabled TLS verification.

### Token hygiene

- The token has the full rights of its user. Anyone who gets it can use the Paperless-ngx API directly, without the gateway's grants, caps and audit log. Keep it in the gateway only.
- Create several servers with different users for different jobs, for example one read-only user for an assistant that answers questions and one filing user for the inbox workflow.
- **Rotate credentials** in the gateway after you re-create the token in Paperless-ngx. Re-creating the token invalidates the old one at once.

## TLS for self-signed certificates

Paperless-ngx usually sits behind a reverse proxy. The gateway checks its certificate the same way it does for every server:

| Option | Use it when |
| --- | --- |
| System trust store | The proxy has a certificate from a public or already trusted CA (for example Let's Encrypt). |
| Custom CA certificate (best for private CAs) | Your internal CA signs the certificate. Paste the CA certificate (PEM). |
| Pinned certificate fingerprint | The certificate is self-signed and you do not want to distribute a CA. |
| Do not verify (insecure) | Only for a short test on a network you control. The connection test shows the presented certificate so you can pin it instead. |

## Tool reference

Names are a permission contract and never change. Lists are paginated with `page` and `page_size` and return `next_page` while there is more. Every result is kept below about 25,000 characters.

| Tool | Risk | What it does |
| --- | --- | --- |
| `paperless_document_search` | read | Full-text search (`query`, Tantivy syntax) and filters (tags, correspondent, document type, storage path, dates, inbox, title, content, similar documents). Returns metadata with names and a matching snippet, not the text. |
| `paperless_document_get` | read | One document: metadata, custom fields with names, notes and the OCR text in chunks of up to 20,000 characters (`content_offset`, `content_next_offset`). |
| `paperless_document_suggestions` | read | The classifier's suggestions for correspondent, tags, document type, storage path and dates of one document. |
| `paperless_metadata_list` | read | Lists tags, correspondents, document types, storage paths or custom fields with ids, names, document counts and automatic matching rules. |
| `paperless_statistics` | read | Archive overview: document and inbox counts, file types, label counts, highest archive serial number. |
| `paperless_task_list` | read | Recent processing tasks (uploads, mail) with status, result and the resulting document id. |
| `paperless_document_update` | write | Changes title, created date, correspondent, document type, storage path, archive serial number, tags (replace, add, remove) and custom fields (set, remove) of one document; returns the previous values. |
| `paperless_document_note_add` | write | Adds a note to a document. |
| `paperless_document_upload` | write | Uploads a file (base64, up to 10 MB) with optional metadata, waits for the consumption and returns the new document id, or a task id. |
| `paperless_documents_bulk_update` | write | Adds or removes a tag, or sets or clears the correspondent, document type or storage path, for up to 100 documents at once. |
| `paperless_metadata_create` | write | Creates a tag, correspondent, document type or storage path without automatic matching. |
| `paperless_document_delete` | destructive | Deletes one document with its file and text. Two-step confirmation. |
| `paperless_metadata_delete` | destructive | Deletes one tag, correspondent, document type or storage path; documents keep existing but lose the label. Two-step confirmation. |

### Permissions per tool

Global Paperless-ngx permissions (Django codenames) the token's user must hold. The connection test uses exactly this table.

| Tool | Permissions |
| --- | --- |
| `paperless_document_search` | `view_document` |
| `paperless_document_get` | `view_document` |
| `paperless_document_suggestions` | `view_document` |
| `paperless_metadata_list` | any of `view_tag`, `view_correspondent`, `view_documenttype`, `view_storagepath`, `view_customfield` (partly allowed unless all five) |
| `paperless_statistics` | any valid token |
| `paperless_task_list` | `view_paperlesstask` |
| `paperless_document_update` | `view_document` + `change_document` |
| `paperless_document_note_add` | `view_document` + `change_document` + `add_note` |
| `paperless_document_upload` | `add_document` |
| `paperless_documents_bulk_update` | `view_document` + `change_document` |
| `paperless_metadata_create` | any of `add_tag`, `add_correspondent`, `add_documenttype`, `add_storagepath` (partly allowed unless all four) |
| `paperless_document_delete` | `view_document` + `delete_document` |
| `paperless_metadata_delete` | `view_*` and `delete_*` of the kind (partly allowed unless all four kinds) |

If Paperless-ngx refuses a call anyway, for example because the document is owned by someone else, the tool returns a `permission_denied` error that the model can read.

## Working with documents

- **Finding.** `paperless_document_search` returns ids. A good pattern for a model: `paperless_metadata_list` once to learn the tag, correspondent and type ids, then search with filters, then `paperless_document_get` for the few documents that matter.
- **Reading long documents.** The text arrives in chunks. The result tells the length of the whole text and, while there is more, the offset for the next call. The text is what the OCR recognised and can contain errors.
- **Filing.** `paperless_document_suggestions` plus `paperless_document_update` is the inbox workflow: take documents with `in_inbox: true`, read them, set correspondent, type and tags, remove the inbox tag.
- **Uploading.** The file travels as base64 inside the tool call, so use it for small files such as notes, generated reports and single scans, not for archives of scans. After the upload Paperless-ngx runs OCR and its matching rules, which can add tags and a correspondent on its own. A file that is already in the archive is refused as a duplicate (`conflict`). If processing takes longer than `wait_seconds`, the result carries a `task_id`; look it up with `paperless_task_list`.
- **Bulk changes.** `paperless_documents_bulk_update` changes up to 100 documents with one operation. It is a write tool without a preview. Collect the ids with a search first and check a sample afterwards.
- **Custom fields.** Values follow the field type: text, number, boolean, a date as `YYYY-MM-DD`, the id of a select option (shown in `extra_data` of `paperless_metadata_list`), or a list of document ids. `set_custom_fields` and `remove_custom_field_ids` leave all other fields of the document alone.

## Destructive tools: two-step confirmation

`paperless_document_delete` and `paperless_metadata_delete` never act on the first call. The first call changes nothing: it returns a preview (the document's title, dates, correspondent and tags; or the label's name and how many documents carry it) and a `confirmation_token`. After the user agrees, the same call with the same arguments and the token acts. The token is valid for 120 seconds, works once, and is bound to the caller, the server, the arguments and the state of the object: if the document or label changed after the preview, or the arguments differ, the token is refused and a new preview is needed. This is the same mechanism as in the [Proxmox connector](proxmox.md#destructive-tools-two-step-confirmation).

## Prompt injection through documents

Documents are text from third parties: letters, invoices, e-mails, web pages saved as PDF. Anyone who can get a document into the archive, by mail, by a shared folder or by sending you a letter that gets scanned, can put text into the results of `paperless_document_get`, `paperless_document_search` (the snippet) and notes. A model that obeys such text could tag, change or delete other documents, or forward content. Read [Security](security.md#prompt-injection-can-only-be-bounded) and follow its advice, in particular:

- Grant read-only access for assistants that read documents from unknown senders. Do not give the same assistant write or destructive tools.
- Keep the Paperless-ngx user limited to the documents the job needs (sharing, not ownership of everything).
- Do not combine this server with tools that send data out (mail, web) in one agent.

## Known limitations

- Only tried by hand against Paperless-ngx 3.6.0 (see above). Reports from other versions are welcome.
- The two delete tools show their preview even when the user lacks the delete permission; Paperless-ngx then refuses the confirmed call with a permission error.
- Right after a change Paperless-ngx may touch a document again in the background (for example after a bulk update), which invalidates a delete confirmation token; ask for a new preview.
- Needs API version 9, so Paperless-ngx 2.x from roughly the release that introduced it onwards; older servers fail the connection test with a clear message.
- Only global model permissions are checked by the connection test, not the ownership or sharing of single objects.
- Files cannot be downloaded or previewed; only the OCR text is available.
- `paperless_document_note_add` cannot edit or remove notes.
- Uploads are limited to 10 MB per call because the file is passed through the model's tool call.
