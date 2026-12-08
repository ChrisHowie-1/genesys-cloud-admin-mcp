# Genesys Cloud Admin MCP — Cloudflare Workers (Universal Team Connector)

Deploy **once** on Cloudflare Workers (Free plan: £0/month, 100,000 requests/day) using Cloudflare's official `@cloudflare/workers-oauth-provider` + **Genesys Cloud Authorization Code SSO**.

Once deployed, **colleagues install nothing** — no Node.js, no GitHub, no tunnels, no Railway, and no shared secrets. They simply paste **one URL** (`https://<your-worker>.workers.dev/mcp`) into **ChatGPT, Claude, Cursor, VS Code, or Codex** and sign in with their own Genesys Cloud account.

---

## 3-Minute One-Time Admin Deploy

### 1. Create a Genesys Cloud OAuth App (Authorization Code Grant)

1. In **Genesys Cloud**, open **Admin → Integrations → OAuth → Add Client**.
2. Name it e.g. `Genesys Cloud MCP Connector`.
3. Under **Grant Types**, choose **Code Authorization**.
4. Under **Authorized redirect URIs**, add:
   `https://genesys-cloud-admin-mcp.<your-cloudflare-subdomain>.workers.dev/callback`
   *(or your custom domain's `/callback` URL)*.
5. Under **Scope**, tick the read-only scopes you want colleagues to query (`organization:readonly`, `users:readonly`, `authorization:readonly`, `analytics:readonly`, `audits:readonly`, `routing:readonly`, `architect:readonly`, `telephony:readonly`, `stations:readonly`, `groups:readonly`, `presence:readonly`, `conversations:readonly`, `dependencies:readonly`).
6. Click **Save** and note the **Client ID** and **Client Secret**.

### 2. Create the KV Store & Set Secrets

```bash
cd cloudflare
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
```

Paste the returned `id` into `cloudflare/wrangler.jsonc` (replacing `REPLACE_WITH_YOUR_OAUTH_KV_ID`), then store your Genesys OAuth credentials as encrypted Cloudflare secrets:

```bash
npx wrangler secret put GENESYSCLOUD_OAUTH_CLIENT_ID
npx wrangler secret put GENESYSCLOUD_OAUTH_CLIENT_SECRET
```

*(Optional: to restrict sign-in strictly to your own Genesys Cloud org(s), also run `npx wrangler secret put GENESYSCLOUD_ALLOWED_ORG_IDS` with a comma-separated list of org UUIDs. Leave unset to allow any authorized org in your configured `GENESYSCLOUD_REGION`.)*

### 3. Deploy & Share One Link

```bash
npx wrangler deploy
```

Share `https://genesys-cloud-admin-mcp.<your-subdomain>.workers.dev/mcp` with colleagues:
- **ChatGPT (Web & Desktop)**: Open [chatgpt.com](https://chatgpt.com) → **Plugins → `+` → Add custom MCP server** → paste the `/mcp` URL → choose **OAuth** → sign in with Genesys Cloud → enable the plugin and select it in a new chat.
- **Claude / Cursor / VS Code / Codex**: Paste the same `/mcp` URL as a remote HTTP MCP server and sign in with Genesys Cloud when prompted.

---

## Local Verification

```bash
npm run typecheck
npm run deploy:dry-run
npm test
```
