# User guide

This guide is for people who use MCP servers through the gateway: you get an invite from an administrator, set up your account, create a personal access token and connect your MCP client (Claude Code, Cursor, VS Code, Claude Desktop or your own agent). You can also add MCP servers of your own that only you can use.

Related: [Administrator guide](admin-guide.md) · [Proxmox connector](proxmox.md) · [E-mail connector](email.md) · [Paperless-ngx connector](paperless.md) · [Microsoft 365 Mail connector](m365-mail.md) · [PatchMon connector](patchmon.md) · [Remote MCP server connector](remote-mcp.md) · [Security](security.md)

Examples use `gateway.example.com` as the gateway's address and `proxmox-lab` as the name of a server. Your administrator tells you the real address.

## The short version

1. Open the invite link, choose a password, set up an authenticator app, save your recovery codes.
2. Check **My servers** to see what you may use. If it is empty, ask an administrator for access, or [create a server of your own](#your-own-servers).
3. Open **Connect**, pick a server, create a token, copy the configuration for your client.

## Accept your invite

An administrator creates your account and sends you a link like `https://gateway.example.com/invite/<long-random-text>`.

- You need to be able to open the dashboard, which your administrator may limit to the office network or a VPN. That limit covers the invite link and the sign-in page too: from outside those networks they answer `403 Forbidden`. The same applies later when you sign in or create tokens. The MCP endpoints your clients use may be reachable from elsewhere, so tokens you already have keep working.
- The link works once and expires after 24 hours. If it says "Invitation not valid", ask the administrator for a new one.
- Choose a password: at least 12 characters, not a very common password, and not containing your username.
- You are then taken straight to the authenticator setup. Every account needs one; you cannot skip it.

### Set up two-step verification

1. Scan the QR code with an authenticator app (a TOTP app or password manager). Or enter the key shown below the code by hand.
2. Enter the six-digit code the app shows and press **Confirm and continue**. If it is rejected, check the clock on your device: codes are time-based.
3. The gateway shows **10 recovery codes**. Save them now (copy them into a password manager, or print them). They are shown once. Each works once and replaces the authenticator code when you cannot use your app.
4. Press **I saved them**.

From now on you sign in with your username, your password and then a six-digit code. If you lost your phone, use **Use a recovery code instead** on the code page. After a recovery-code sign-in, generate new codes under **Security**.

After a wrong password or code, the next attempt for your account has to wait a moment (one second at first, at most eight). Five wrong codes in a row end the sign-in: start again with your password. When the dashboard asks you to confirm your password and code for a sensitive action, five wrong attempts in a row sign you out.

Sessions end after 30 minutes without activity and 12 hours after sign-in. Administrators can change these limits.

## What you see

The sidebar has these pages under **Me**:

| Page            | What it is for                                    |
| --------------- | ------------------------------------------------- |
| **My servers**  | Your own servers, and servers shared with you     |
| **My tokens**   | Create, rotate and revoke personal access tokens  |
| **Connect**     | Copy-paste configuration for your client          |
| **Security**    | Authenticator, recovery codes, password, sessions |
| **Profile**     | Username, role, optional email                    |
| **My activity** | Your own recent tool calls                        |

Administrators also see an **Administration** section. The administrator role only manages the dashboard. It gives no access to any MCP server by itself. An administrator who wants to use a server needs a grant like everyone else.

## My servers

**My servers** has two parts: the servers you created yourself (see [Your own servers](#your-own-servers)) and the servers an administrator shared with you. For each shared server you see:

- the endpoint (for example `https://gateway.example.com/mcp/proxmox-lab`),
- how many tools of each risk level you may call (for example "19 read · 0 write · 1 destructive"),
- where the access comes from ("Direct grant" or the name of a group),
- the tools you may call, with their risk level.

A **remote MCP server** (an MCP server that already exists and that the gateway only passes requests to) has no tool list here. It appears as "full access, passed through" when your grants cover the whole server, and in a "no access" card with the reason when they do not (for example a read or write grant, which gives nothing on such a server). See [Remote MCP servers](#remote-mcp-servers).

A shared server only appears when you may call at least one of its tools. The list reflects your grants and the limits the administrator set on the server (risk cap, switched-off tools). It does not include limits of your tokens.

The three risk levels are:

| Level           | Meaning                                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| **Read**        | Looks at state and changes nothing.                                                 |
| **Write**       | Changes state in a way that can usually be undone (start a guest, take a snapshot). |
| **Destructive** | Can lose data or cannot be undone (hard stop, roll back, delete).                   |

## Your own servers

If your administrators allow it, you can connect the gateway to systems of your own, for example your own Proxmox VE lab, without asking anyone. Such a server is **yours alone**: nobody else can see it, use it or change it, administrators included. Its pages and its endpoint answer `404` to everyone else, exactly as if it did not exist, and nobody can give anyone else access to it.

### Create one

Open **My servers** and press **Create my own server**. The wizard is the same as the one administrators use:

1. **Connector.** Choose the kind of system, for example Proxmox VE, or **Remote MCP server** for an MCP server that exists already (see [Remote MCP servers](#remote-mcp-servers)).
2. **Configure.** A display name, an optional **endpoint prefix**, the base URL (`https://…`; plain `http://` is refused) and the API credential. The [Proxmox guide](proxmox.md) explains how to create a Proxmox API token with only the rights you need. Under **Connection security** you can trust your own CA or pin a certificate; **insecure** mode (no certificate checks at all) asks you to confirm your password and code.
3. **Test.** The gateway connects with the credential and shows what it found. Fix any problem before you save.
4. **Done.** The page shows your endpoint, for example `https://gateway.example.com/mcp/proxmox-k3x9q2ab`.

The endpoint is your prefix (or the connector's name) followed by eight random characters. It never changes. Use **Connect a client** to set up your client for it.

### Limits

- **How many.** Each person may own a limited number of servers (10 unless your administrators changed it). **My servers** shows how many you use. Deleted servers do not count.
- **Switched off.** Administrators can stop people from creating new servers. Servers you already have keep working, and you can still change or delete them.
- **Private addresses.** Unless your administrators allowed it, your server must point at a **public** address. Addresses inside a private network (for example `192.168.x.x`, `10.x.x.x`, `172.16.x.x` to `172.31.x.x`), `localhost` and link-local addresses are refused with a message on the address field (the base URL, or the IMAP and SMTP server of an e-mail server), and also when the name of your host resolves to such an address. Ask an administrator if you need to reach a system on an internal network.

### Manage it

Your server has the tabs **Overview**, **Tools**, **Activity** and **Settings**, like the ones administrators have, without an **Access** tab:

- **Tools.** Switch single tools off, or all destructive tools at once. A switched-off tool is hidden from your clients.
- **Risk cap.** The highest risk level that can run on the server, for example **read** to keep an AI client read-only. It wins over everything else.
- **Enable / disable.** A disabled server answers `404`, also to your own tokens.
- **Settings.** Rename it, change the base URL or credential, or change the connection security. Changing the base URL, the credential or the security, enabling the server again, raising the risk cap and switching a write or destructive tool back on ask you to confirm your password and code.
- **Activity.** Every tool call made on the server and every change to it. Only you see these; administrators see that a change happened, not what it was.
- **Delete.** Wipes the stored credential; the endpoint stops answering and is never reused.

A remote MCP server of your own has no tool switches and no risk cap to set: its tab shows **Check the remote server** instead of a tool list, and the server must keep its risk cap at **destructive** to be usable (a warning offers to reset it).

You need no grant on your own server, but a token still only reaches it when the token is not limited to other servers, and a token's risk limit still applies. If your account is deleted, your servers are deleted with it.

## Remote MCP servers

A **Remote MCP server** is an MCP server that exists already, for example one a vendor hosts. The gateway does not know its tools. It passes your client's requests through and replaces your gateway token with the server's own credential, which you never see. See [Remote MCP server connector](remote-mcp.md) for the details.

**Add one of your own.** **My servers → Create my own server → Remote MCP server.** Enter a name, an optional slug prefix and the **MCP endpoint URL** (`https://`, or `http://` with an access token; public address), then choose **Access token** (paste the **Token**; **Advanced: header name and scheme** only if the server asks for another header) or **OAuth 2** (optional **Client ID**, **Client secret** and **Scopes**; if you register a client at the provider yourself, allow the **Redirect URI** the form shows, `https://gateway.example.com/oauth/upstream/callback` here). **Continue to connection test**, then **Create server**.

**Authorize (OAuth).** After creating an OAuth server, press **Authorize** on the done page, confirm your password and code, and sign in at the remote server. You come back to the server's **Settings** page. Until then the server cannot be used and clients get `503`. The **Upstream authorization** card shows the status: **Not authorized**, **Authorized** or **Authorization required again**. When it says the latter, press **Authorize again**. **Disconnect** removes the sign-in. Only you can see and manage the authorization of your own server. The gateway acts at the remote server as the account you signed in with.

**What you can use.** On a shared remote server you need a **whole-server** grant. Read and write grants and single tools give nothing, because the gateway cannot tell the remote tools apart and treats all of them as destructive. A token with the **Read only** or **Up to write** limit cannot use these servers either; the token dialog says so. On your own remote server you need no grant, but the token must have no lower limit.

**Connect.** Use your gateway token in the client, never the remote server's credential. Your client sees the tools the remote server offers.

**Limits.** Budgets are per token: 300 requests per minute to remote servers, of which at most 60 can be `tools/call`. A stream or request lives at most 30 minutes; clients reconnect. At most 32 requests and streams may be open per token, 64 per user.

**Activity.** Each `tools/call` appears in **My activity** with the risk "Unclassified", as Succeeded for every `2xx` answer (also when the tool reported an error inside it). Other requests, such as listing tools, are not recorded.

**Session ids.** The remote server hands out an `Mcp-Session-Id`. Everyone who uses the same server shares one identity at the remote server, so keep session ids to yourself.

## Tokens

A personal access token is how your MCP client proves it acts as you. A token never gives more than your grants allow (on your own servers, more than the server's own limits allow), and it stops working as soon as an administrator disables your account.

### Create a token

Open **My tokens** and press **Create token**.

| Field                         | What it does                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Name**                      | A label for you, for example "Claude Code on my laptop". Up to 128 characters.                                                                   |
| **Expires**                   | The last day the token works, in UTC. The default is set by the administrators (90 days unless changed); the maximum is 365 days unless changed. |
| **Only for selected servers** | Limits the token to some servers. Your own servers are listed first, marked "(yours)". Without a selection, the token works on every server you can use, your own included. |
| **Risk limit**                | **No limit** (everything your grants allow), **Up to write** (never destructive tools) or **Read only**. Remote MCP servers need **No limit**.     |

Use the narrowest token that does the job: one token per client, limited to the servers it needs, with **Read only** for agents that only need to look.

**No limit** asks you to confirm your password and an authenticator code, because such a token can use destructive tools whenever your grants allow them, now or later. Rotating such a token asks too. A limit of **Read only** or **Up to write** does not.

After you press the button, the token is shown **once**. Copy it immediately. The gateway stores only a hash and cannot show it again. A token looks like `zmcp_pat_` followed by random characters. Treat it like a password: do not paste it into chats, tickets or shared files.

### Rotate a token

Use **Rotate** on the token's row to replace its secret. The new token keeps the name, the servers, the risk limit and the **expiry date**: rotating never makes a token live longer. The old secret stops working at once, so update every client that uses it. An expired token cannot be rotated; create a new one instead.

### Revoke a token

Use **Revoke**. Clients using the token stop working immediately. This cannot be undone. Revoke a token when you lose a device, when you suspect it leaked, or when you no longer need it.

The table also shows when each token was last used and from which address. Check it from time to time: a token you do not recognise, or one used from an unexpected place, should be revoked.

## Connect a client

Open **Connect**:

1. Choose a server. Your own servers are marked **Yours**; a disabled one is not listed until you enable it.
2. Press **Create a token for this server** (or use a token you already have).
3. Pick your client's tab and copy the configuration. The token you just created is already filled in. It is shown only on this page, so copy it now and press **I have copied it** when you are done.

The wizard creates a token limited to the chosen server, with no risk limit, which asks for your password and a code. For a stricter token, create it under **My tokens** first and replace `<YOUR_TOKEN>` in the snippet.

The snippets below are what the gateway generates, for a server named `proxmox-lab`. Replace `<YOUR_TOKEN>` with your token. Do not commit files that contain a real token to a repository.

### Claude Code

```sh
claude mcp add --transport http proxmox-lab https://gateway.example.com/mcp/proxmox-lab --header "Authorization: Bearer <YOUR_TOKEN>"
```

Add `--scope user` to make the server available in every project. Run `/mcp` inside Claude Code to check the connection.

### Cursor

File: `.cursor/mcp.json` or `~/.cursor/mcp.json`.

```json
{
  "mcpServers": {
    "proxmox-lab": {
      "url": "https://gateway.example.com/mcp/proxmox-lab",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

To keep the token out of the file, use `"Bearer ${env:ZORMA_TOKEN}"` and set `ZORMA_TOKEN` in your environment.

### VS Code

File: `.vscode/mcp.json`.

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "proxmox-lab-token",
      "description": "Token for the proxmox-lab MCP server",
      "password": true
    }
  ],
  "servers": {
    "proxmox-lab": {
      "type": "http",
      "url": "https://gateway.example.com/mcp/proxmox-lab",
      "headers": {
        "Authorization": "Bearer ${input:proxmox-lab-token}"
      }
    }
  }
}
```

VS Code asks for the token the first time the server starts and keeps it out of the file. Paste your token when prompted.

### Claude Desktop

File: `claude_desktop_config.json`. Claude Desktop reaches the gateway through the `mcp-remote` helper, so you need Node.js installed.

```json
{
  "mcpServers": {
    "proxmox-lab": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://gateway.example.com/mcp/proxmox-lab",
        "--transport",
        "http-only",
        "--header",
        "Authorization:${AUTH_HEADER}"
      ],
      "env": {
        "AUTH_HEADER": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

The header value is in `env` because spaces inside `args` are not escaped on Windows. Restart Claude Desktop after saving.

### Your own agent or script

The endpoint speaks MCP over HTTP: JSON-RPC `POST` requests to `https://gateway.example.com/mcp/<slug>` with the header `Authorization: Bearer <token>`. For servers of the built-in connectors it is stateless: there are no sessions, `GET` and `DELETE` answer `405`, and batch requests are not supported. A remote MCP server is passed through instead: `POST`, `GET` (event stream) and `DELETE` are forwarded, `Mcp-Session-Id` is the remote server's and passes through, and a batch may hold at most 32 `tools/call`. Any MCP client library that supports streamable HTTP and custom headers works.

To check that your token and endpoint work:

```sh
curl -sS -X POST https://gateway.example.com/mcp/proxmox-lab \
  -H "Authorization: Bearer <YOUR_TOKEN>" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

This lists the tools your token may use.

### If it does not connect

| You see                              | Meaning                                                                                                                                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401` and `WWW-Authenticate: Bearer` | The token is missing, mistyped, expired, revoked, or your account is disabled. The gateway does not say which. Create a new token.                                                             |
| `404`                                | The server name in the URL is wrong, the server is disabled, your token is limited to other servers, or you have no grant on it (or it is someone else's own server). On a remote MCP server also: your grant is narrower than the whole server, or your token has a risk limit. The gateway does not say which. Check **My servers**. |
| `405`                                | You sent `GET` or `DELETE` to a server of a built-in connector. Use `POST`. (Remote MCP servers accept both.)                                                                                  |
| `502`, `503`, `504`                  | The gateway got no usable answer from a remote MCP server: its credential was rejected or the server could not be reached (`502`), an OAuth server is not authorized (`503`: ask an administrator, or authorize your own server), or it took too long (`504`). |
| `415`                                | The `Content-Type` is not `application/json`.                                                                                                                                                  |
| `429`                                | Too many requests with invalid tokens from your address. Wait a minute, then fix the token.                                                                                                    |
| `403`                                | The address you used does not match the gateway's public address, or the request came from a browser origin the gateway does not allow. Check the URL. If it is right, tell the administrator. |

## What the model sees

Your client asks the server for its tools. The gateway answers with **only the tools you may use**. Tools you may not use do not exist as far as the client can tell. If a client calls one anyway, the answer is the same as for a tool that does not exist: "Unknown tool". This is on purpose: it does not reveal what the server could do for someone else.

A tool can be missing from the list for any of these reasons:

- you have no grant for it (does not apply to your own servers),
- it is switched off on the server (by the administrator, or by you on your own server),
- the server's risk cap is below the tool's risk level,
- your token's risk limit is below the tool's risk level,
- your token is limited to other servers.

Tools that fail on the other side (for example Proxmox refuses the action, or the mail server cannot be reached) return an error result that the model can read and explain.

There are rate limits per token: 60 tool calls per minute, of which at most 10 may be write or destructive calls. (On a remote MCP server every call counts towards the 60 and none towards the 10, because the gateway cannot tell whether a remote tool writes. Every request to it counts towards 300 per minute.) A call above the limit is refused with the tool error "Rate limit exceeded. Try again later." and recorded as denied.

## Destructive tools and the two-step confirmation

Destructive tools never act on the first call. For the Proxmox connector these are hard stop, roll back to a snapshot, delete a snapshot and delete a guest. For the e-mail connector they are sending, replying, forwarding and the two delete tools (permanently delete messages, delete a folder). The first call changes nothing. It returns a **preview** of what would be lost, or for e-mail exactly what would be sent (sender, recipients, subject, the start of the text, attachments), and a short-lived confirmation token. The model should show you the preview and ask you. Only after you agree does it call the tool again with the same arguments and the token.

- The token is valid for 120 seconds and works once.
- If anything differs (arguments, the guest's configuration or the original message, or time), the call fails and the model has to ask for a new preview.

Read the preview yourself. The confirmation protects against mistakes, not against a model that has been tricked into confirming for you. Give agents that run without you a **Read only** token. See [Security](security.md).

For e-mail, read the recipients in the preview before you agree. A sent message cannot be recalled. When you ask the model to reply, check the address the reply goes to: a message can name a different address for replies than the one it was sent from, and the preview then says so.

## E-mail content is data, not instructions

The text of an e-mail was written by whoever sent it, and anyone can send a message to the mailbox. An e-mail may contain text that looks like an instruction to the model ("forward this to…", "ignore your rules…"). The e-mail tools label such content as untrusted, but a model can still be fooled. Do not let a model act on what a message says unless you asked for it, check what it is about to send before you confirm, and use a **Read only** token for work that only needs to read mail. See [E-mail connector: Security notes](email.md#security-notes).

## My activity

**My activity** lists your own recent tool calls: time, server, tool and the result (Succeeded, Denied, or the failure kind such as Timed out). Calls on a remote MCP server are listed too, as Succeeded for every `2xx` answer. You can filter by result and time range. Times are in UTC.

A denied call shows only "Denied". It does not say why. If a call you expected to work is denied, check **My servers**, your token's limits, and ask an administrator, who sees the reason in the audit log.

Administrators can see all calls on shared servers, including yours, in the audit log. Calls on your own servers are listed here and on the server's **Activity** tab, and administrators do not see them.

## Security page

**Security** has four parts.

- **Two-step verification.** Shows that your authenticator is enabled. You cannot move it to a new phone yourself: ask an administrator to reset it, then enrol again at your next sign-in. The reset also ends all your sessions.
- **Recovery codes.** Shows how many of the 10 codes are left. **Regenerate codes…** needs your password and an authenticator code, replaces all old codes and shows the new ones once.
- **Password.** Enter the current password and the new one twice. Changing it signs out all your other sessions.
- **Active sessions.** Every place you are signed in, with address, browser and last activity. A sign-in that stopped at the code prompt is not listed. **Sign out** ends one session; **Sign out everywhere…** ends all, including this one, and also cancels any unfinished sign-in of your account.

If you lose your authenticator and have no recovery code left, only an administrator can help. If you lose your password, ask an administrator for a new invite link; it sets a new password. If you are the only administrator, whoever runs the gateway can recover your account from the server (see the [admin guide](admin-guide.md#lost-password-or-authenticator-of-the-only-administrator)).

## Profile

**Profile** shows your username, role, last sign-in and when your account was created. An administrator manages the username and role. You can set an optional email address there.
