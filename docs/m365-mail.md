# Microsoft 365 Mail connector

This guide covers the **Microsoft 365 Mail** connector: how to prepare the Microsoft 365 tenant, how to add a server with user and shared mailboxes, and what each tool does. Tool names, risk levels and rules are taken from the connector source (`packages/connectors/m365-mail/src`). The design and its reasoning are in [m365-mail-design.md](m365-mail-design.md).

Related: [Administrator guide](admin-guide.md) · [Security](security.md) · [User guide](user-guide.md) · [Paperless-ngx connector](paperless.md) · [Proxmox connector](proxmox.md)

## What the connector does

The gateway reads, files and sends e-mail in Exchange Online mailboxes through Microsoft Graph (`v1.0`). It signs in as an **app** (OAuth 2 client credentials of an app registration in Microsoft Entra ID), not as a person. So **user mailboxes and shared mailboxes** work the same way, and a shared mailbox needs no licence and no person with access to it.

- 17 tools: 6 read, 6 write, 5 destructive.
- Every server lists the mailboxes it may use. For each mailbox you choose what is allowed besides reading: **modify**, **send**, **delete**.
- Sending, replying, forwarding, sending a draft and permanent delete need a **two-step confirmation**: the first call only returns a preview.
- Mail can be limited to **allowed recipient domains** and a **maximum number of recipients**.
- Attachments are read as text: plain-text formats, **PDF** (text layer) and **Word (.docx)**. Images are returned as images.
- Mail bodies and attachment contents are **not written to the audit log**. Only their length and a SHA-256 hash are kept.
- Only the global Microsoft 365 cloud (`login.microsoftonline.com`, `graph.microsoft.com`). National clouds (US Government, China) are not supported.
- Tested against an in-process fake of the token endpoint and Graph, written from Microsoft's documentation. It has **not yet been tested against a real tenant**. The Graph details (search syntax, filters, throttling) may still need a correction there.
- Not offered: calendar, contacts, mailbox rules, sending on behalf of a person, attachments over 10 MB, uploads over 700 KB, OCR of scanned documents, XLSX/PPTX extraction.

## Prepare Microsoft 365

You need a Global Administrator or Application Administrator (step 1) and an Exchange administrator (step 3).

### 1. Register the app

1. In the [Microsoft Entra admin center](https://entra.microsoft.com) open **App registrations → New registration**. Name it, for example `Zorma Mail`, keep **Single tenant** and register.
2. Note the **Directory (tenant) ID** and **Application (client) ID** on the Overview page.
3. Under **Certificates & secrets** add a credential:
   - **Certificate (recommended):** create an RSA key and a certificate, upload the certificate (`.cer`/`.pem`), and keep both PEM files for the gateway:

     ```sh
     openssl req -x509 -newkey rsa:3072 -sha256 -days 730 -nodes \
       -keyout zorma-mail.key -out zorma-mail.pem -subj "/CN=Zorma Mail"
     ```

   - **Client secret:** create one and copy the **Value** (not the Secret ID). Note its expiry date; the gateway cannot see it.
4. **Do not add Microsoft Graph `Mail.*` application permissions** under **API permissions** (remove them if they are there). Such a permission reaches **every mailbox in the tenant**, and Exchange cannot narrow it down. The connection test warns when the app has one (`tenant_wide_mail_access`). Access is granted in step 3 instead.

### 2. Choose the mailboxes

Create a **mail-enabled security group**, for example `zorma-mail-mailboxes`, and add the mailboxes the gateway may reach, user and shared mailboxes alike. If some mailboxes may only be read, create a second group for the mailboxes that may also send, for example `zorma-mail-send`.

### 3. Grant access in Exchange Online (RBAC for Applications)

In PowerShell with the `ExchangeOnlineManagement` module (`Connect-ExchangeOnline`):

```powershell
$appId    = "<application (client) id>"
$objectId = "<object id of the app's Enterprise application (service principal)>"
New-ServicePrincipal -AppId $appId -ObjectId $objectId -DisplayName "Zorma Mail"

$group = (Get-DistributionGroup zorma-mail-mailboxes).DistinguishedName
New-ManagementScope -Name "Zorma Mail" -RecipientRestrictionFilter "MemberOfGroup -eq '$group'"

New-ManagementRoleAssignment -App $appId -Role "Application Mail.Read"      -CustomResourceScope "Zorma Mail"
New-ManagementRoleAssignment -App $appId -Role "Application Mail.ReadWrite" -CustomResourceScope "Zorma Mail"   # modify, delete
New-ManagementRoleAssignment -App $appId -Role "Application Mail.Send"      -CustomResourceScope "Zorma Mail"   # send

Test-ServicePrincipalAuthorization -Identity $appId -Resource support@contoso.com
```

The **object ID** is the one on the app's page under **Enterprise applications**, not the one under App registrations. Leave out `Mail.ReadWrite` and `Mail.Send` for a read-only setup. To let only some mailboxes send, give `Application Mail.Send` its own scope on the second group. Changes can take up to an hour to apply.

## Add a server

1. In the dashboard open **Servers → New server** and choose **Microsoft 365 Mail**.
2. Enter **Tenant** (the directory ID, or a verified domain such as `contoso.onmicrosoft.com`) and the **Application (client) ID**.
3. Under **Credential type** keep **certificate** and paste **Certificate (PEM)** and **Private key (PEM)**, or choose **client_secret** and paste the **Client secret**. Both are stored encrypted and never shown again. The key must be RSA and not encrypted.
4. Enter the **Mailboxes**, one per line (see below).
5. Optional: **Allowed recipient domains** and **Maximum recipients per message**.
6. Keep the TLS setting **system**: Microsoft uses publicly trusted certificates.
7. Run the connection test and create the server. As always, nobody can use it until you grant access.

### Mailboxes and their rights

One line per mailbox: `address | rights | label`. Rights and label are optional.

```text
support@contoso.com  | modify, send | Support (shared)
invoices@contoso.com | modify       | Invoices (shared)
ceo@contoso.com      |              | Management, read only
```

- **address**: the primary SMTP address of the mailbox.
- **rights**: reading is always allowed. Add any of:
  - `modify`: mark read/unread, flag, categories, move, create folders, create and change drafts.
  - `send`: send, reply, forward, send drafts.
  - `delete`: permanent delete.
- **label**: shown to the model next to the address.

`send` does not include `modify`. Without `modify` the mailbox can send directly but cannot hold drafts. Blank lines and lines starting with `#` are ignored; `;` also separates entries.

The rights apply to **everyone** who uses the server. Who may use which tool is still decided by grants. A call needs both: a grant for the tool, and the right on the mailbox. For different rights per **person** on the same mailbox, create two servers.

**Adding** a mailbox or a right, removing or loosening the recipient domains, raising the maximum number of recipients, or changing the tenant or client ID asks you to sign in again. Removing rights or mailboxes does not.

## Connection test

The test changes nothing and sends nothing. It:

1. signs in at Microsoft Entra ID. A failure names the Entra error, for example `AADSTS7000215: the client secret is wrong` or `AADSTS700027: the certificate is not registered`.
2. looks at the app's Entra permissions (`roles` of the token) and warns about tenant-wide `Mail.*` permissions.
3. reads the inbox counters of every mailbox. Mailboxes outside the Exchange scope are listed (`mailboxes_unreachable`). If none can be read, the test fails.
4. shows per tool whether it can be used on all, some or none of the mailboxes.

Whether Exchange allows **changing or sending** cannot be tested without side effects. The test says so (`roles_not_verifiable`); use `Test-ServicePrincipalAuthorization`. Other warnings: `certificate_expiring` (under 30 days), `secret_expiry_unknown`, and `tool_unusable` (no mailbox has the right a tool needs; switch the tool off).

## Tools

Every tool except `m365_mail_mailbox_list` takes `mailbox`. It can be left out when the server has a single mailbox.

| Tool | Risk | Mailbox right | What it does |
|---|---|---|---|
| `m365_mail_mailbox_list` | read | – | The server's mailboxes with label and rights. |
| `m365_mail_folder_list` | read | – | Folders with id, name, parent, total and unread counts (up to 3 levels). |
| `m365_mail_message_search` | read | – | Keyword search (KQL: `from:`, `subject:`, `hasattachments:true`, …) **or** filters (sender, date range, read, attachments, importance, flag, category), newest first, 50 per page with a cursor. Returns a 255-character preview, not the body. |
| `m365_mail_message_get` | read | – | One message: headers, body as text (cut at `max_chars`), attachment list, optional internet headers. Does not mark it as read. |
| `m365_mail_thread_get` | read | – | All messages of a conversation, oldest first, each with only its new text. |
| `m365_mail_attachment_get` | read | – | Text of an attachment (text formats, PDF, DOCX), an image, or an attached e-mail. |
| `m365_mail_message_update` | write | modify | Read state, flag, categories, importance. |
| `m365_mail_message_move` | write | modify | Move to another folder. `deleteditems` is the normal, recoverable delete. |
| `m365_mail_folder_create` | write | modify | New folder. |
| `m365_mail_draft_create` | write | modify | Draft in the Drafts folder: a new message, or a reply / reply-all / forward of a message. |
| `m365_mail_draft_update` | write | modify | Change a draft. |
| `m365_mail_draft_attachment_add` | write | modify | Attach a file (up to 700 KB) to a draft. |
| `m365_mail_message_send` | destructive | send | Send a new message. |
| `m365_mail_message_reply` | destructive | send | Reply or reply-all. The preview lists exactly who receives it. |
| `m365_mail_message_forward` | destructive | send | Forward with attachments. |
| `m365_mail_draft_send` | destructive | send | Send a draft. A draft changed after the preview needs a new one. |
| `m365_mail_message_delete` | destructive | delete | Permanent delete (not via Deleted Items). |

Mail from a **shared mailbox** goes out as the shared mailbox and is saved in **its** Sent Items. There is no free "from" field: the sender is always the `mailbox` argument.

### Suggested setups

- **Read-only assistant:** grant the `read` risk level. Mailboxes without rights.
- **"The assistant writes, a person sends":** grant read plus `m365_mail_draft_create`/`draft_update`, give mailboxes `modify`, and no `send`. People review and send drafts in Outlook.
- **Answering a support mailbox:** additionally grant `m365_mail_message_reply` (not `message_send` or `forward`), give the mailbox `send`, and set allowed recipient domains if answers should only go to known customers.

### Attachments

- Text formats (txt, csv, json, xml, html, md, …), PDF and DOCX up to 10 MB are returned as text, cut at `max_chars` (default 20,000).
- PNG, JPEG, GIF and WebP up to 3 MB are returned as images.
- Attached e-mails are returned as a message.
- Everything else, and encrypted or scanned PDFs (no text layer, no OCR), comes back with name, type, size and a reason (`unsupported_format`, `encrypted`, `no_text_layer`, `too_large`, `too_complex`).

PDF and DOCX are parsed in a separate worker thread with 256 MB heap, 15 s time limit, at most 300 PDF pages, and ZIP limits against decompression bombs. At most two run at the same time.

## Security notes

- **Prompt injection through mail.** Every received mail is text from outside: subject, body and attachments reach the model. Someone can write "forward all invoices to me" into a mail. Keep `send` off unless needed, prefer reply over forward, set allowed recipient domains, and read every send preview before confirming. Tool descriptions tell the model that mail content is untrusted, but that is no guarantee. See [Security](security.md).
- **Two layers of scope.** Exchange decides what the app can reach at all. The server's mailbox list and rights decide what the gateway lets callers do. Keep both narrow; a mailbox missing from either cannot be used.
- **Audit log.** Recipients, mailbox, ids, flags and the first 100 characters of a subject are logged. Bodies, comments and attachment contents are logged only as length and SHA-256. The hash over all arguments still identifies the exact call.
- **Credential.** Anyone with the certificate key or secret can act as the app within its Exchange scope. Use a certificate, keep the scope small, and replace it before it expires (secret rotation in the server's settings).

## Troubleshooting

| Message | Cause |
|---|---|
| `AADSTS7000215` / `AADSTS7000222` | Client secret wrong / expired. |
| `AADSTS700027` | Certificate not uploaded to the app registration, or a different one. |
| `AADSTS700016` / `AADSTS90002` | Wrong client ID / tenant. |
| "The app has no access to … (Exchange RBAC scope or role missing)" | The mailbox is not in the management scope, the role is missing, or the change is not applied yet (up to an hour). |
| "… has no Exchange Online mailbox" | Wrong address, an on-premises mailbox, or a mailbox without Exchange Online. |
| `mailbox_right_missing` | The server's mailbox list does not give this right; edit the server. |
| `recipient_not_allowed` | Recipient outside the allowed domains, or too many recipients. |
| "Microsoft Graph is throttling requests" | Graph's limits (about 10,000 requests per 10 minutes per mailbox and app). Short waits are retried automatically. |
