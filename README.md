# Genesys Cloud Admin MCP Server

Connect **ChatGPT (Web & Desktop), Claude (Web & Desktop), Cursor, VS Code, OpenAI Codex, or Google Antigravity** to **Genesys Cloud** — either as a **zero-install shared Cloudflare Workers URL (Recommended for teams & ChatGPT)** or locally on your own computer.

> Want a plain-English summary to share with non-technical managers or colleagues? See [OVERVIEW.md](./OVERVIEW.md).

---

## Option A (Recommended for Teams & ChatGPT): 1-URL Cloudflare Workers Deploy

Deploy **once** to Cloudflare Workers (Free plan: 100,000 requests/day) using Cloudflare's official OAuth 2.1 provider and **Genesys Cloud SSO**:
- Colleagues install **nothing** (no Node.js, no GitHub, no tunnels, no Railway, no shared secrets).
- Anyone on **ChatGPT, Claude, Cursor, VS Code, or Codex** just pastes one `https://<your-worker>.workers.dev/mcp` URL and signs in with their own Genesys Cloud login.
- Genesys Cloud enforces each person's own permissions automatically.

See the 3-minute deploy guide in **[cloudflare/README.md](./cloudflare/README.md)**.

---

## Option B: Local Desktop Setup (Claude Desktop, Cursor, VS Code, Codex, Antigravity)

You need two free things on your computer (Mac, Windows, or Linux):
1. **Node.js (v18 or newer)** — download the green **LTS** installer from [nodejs.org](https://nodejs.org) if you don't have it.
2. **A Genesys Cloud OAuth Login** — takes 1 minute in Step 1 below.

---

## 3-Step Setup

### Step 1: Create a Genesys Cloud Login

1. Sign in to **Genesys Cloud** and go to **Admin → Integrations → OAuth**.
2. Click **Add Client** and enter a name (for example, `AI Assistant`).
3. Under **Grant Types**, select **Client Credentials**.
4. Open the **Roles** tab and assign only what you need:
   - **Recommended starter (Read-Only Auditing & Reporting)**: Assign a role with View permissions for *Analytics*, *Audits*, *Directory*, *Routing*, *Architect*, and *Telephony*.
   - **Admin updates**: Add edit/add permissions only for the areas you want the AI to help manage (such as Users, Queues, Schedules, or Emergency Groups).
5. Click **Save** and keep the **Client ID** and **Client Secret** handy.

---

### Step 2: Download & Run the Guided Setup

Open **Terminal** (Mac) or **PowerShell** (Windows) and paste these four lines:

```bash
git clone https://github.com/ChrisHowie-1/genesys-cloud-admin-mcp.git
cd genesys-cloud-admin-mcp
npm install
npm run setup
```

The guided setup will:
- Ask for your Genesys region, Client ID, and Client Secret,
- **Test your Genesys login live** so you know it works immediately,
- Default to **Read-Only & Preview Mode** so nothing changes by accident,
- Automatically back up and update your chosen AI app (**Claude Desktop, OpenAI Codex, ChatGPT Web & Desktop OAuth server, Cursor, VS Code, or Antigravity**) — no manual config editing required.

> **Managing multiple Genesys Cloud orgs (e.g. Prod + Sandbox)?** Just run `npm run setup` once per org and give each one a short nickname — both orgs are registered side by side without overwriting each other.

> **Using ChatGPT (Web or Desktop)?** Regular ChatGPT chat calls MCP servers from OpenAI's cloud (it does **not** load local Codex configs). The easiest way with zero tunnels is deploying this repo once to **Railway** (see below) — or run Option 3 locally behind an HTTPS tunnel.

### Deploying on Railway (Easiest for ChatGPT — No Tunnels)

1. In **Railway**, create a new project from this GitHub repo (`railway.json` automatically configures `npm run start:http` and `/health` — private repos work once your GitHub account is connected).
2. Add these 4 Variables in Railway (**Settings → Variables**):
   - `GENESYSCLOUD_REGION` (e.g. `euw2.pure.cloud`)
   - `GENESYSCLOUD_OAUTHCLIENT_ID`
   - `GENESYSCLOUD_OAUTHCLIENT_SECRET`
   - `MCP_AUTH_TOKEN` (choose any random 24+ character secret — this is your ChatGPT Connector Passcode)
3. Under **Settings → Networking**, click **Generate Domain** to get your `https://<your-app>.up.railway.app` URL.
4. Open **[chatgpt.com](https://chatgpt.com)** → **Plugins → `+` → Add custom MCP server**:
   - **Server URL**: `https://<your-app>.up.railway.app/mcp`
   - **Authentication**: **OAuth**
   - Tick *"I understand and want to continue"*, click **Create as a plugin**, paste your `MCP_AUTH_TOKEN` passcode on the approval screen, and install/enable the plugin (syncs automatically to ChatGPT Desktop).
5. Open a **new chat** and select your Genesys plugin via **`+`** or **`@`**.

---

### Step 3: Restart Your AI App & Try It

Fully quit and reopen your AI app, then try one of these prompts:

- *"List our Genesys Cloud divisions and check live queue waiting counts."*
- *"Show me yesterday's SLA, abandon rate, and handle time by queue."*
- *"Who changed routing or user permissions in the last 24 hours?"*
- *"Preview toggling our emergency outage group using dry-run mode (don't make any live changes)."*

---

## What's Included (13 Tools)

- **Auditing & Oversight**: Organisation divisions, change-audit logs (recent 14-day + historical), call flow dependency checks, DIDs, inbound routes, phones, prompts, and data tables.
- **Live & Historical Reporting**: Real-time queue wallboard counts, live agent presence/status, historical queue SLA/abandon/handle-time summaries, wrap-up code usage rankings (with mapped names, percentages & average ACW), and conversation search.
- **Safe Administration**: User onboarding & updates (division-scoped role add/remove, skills, queues, WebRTC phones with accent normalisation, default stations), queue members & wrap-up codes, schedules, emergency outage groups, and data table row updates.
- **Built-In Safety**: Read-only by default, `dryRun: true` previews before any live change, and no blind call-flow overwrites.

---

## Managed Hosted SSO & Done-For-You Setup (B2B)

This repository is free and open-source under the [MIT Licence](./LICENSE) so your IT and InfoSec teams can inspect every line or self-host it directly.

If you would rather skip the OAuth 2.1, Cloudflare Workers, and scope setup — or need a partner-ready rollout for a contact centre — **[TeesGrowth](https://teesgrowth.co.uk/services/genesys-cloud-mcp)** offers two B2B options:

- **Done-For-You Client-Hosted Deploy**: Deployed directly into **your own Cloudflare account** with least-privilege `:readonly` Genesys OAuth scopes, org-UUID allowlisting, custom subdomain, live ChatGPT/Claude verification, and an InfoSec & UK GDPR architecture brief (zero ongoing data processing by TeesGrowth — runs strictly inside your own Cloudflare, Genesys, and AI accounts).
- **Managed Hosted SSO Add-On**: Dedicated single-tenant Cloudflare Worker and isolated KV per organisation, managed upstream releases, and UK admin support.
- **Custom Genesys AI Workflows**: Scoped write-mode automation with human-in-the-loop `dryRun` approvals and bespoke reporting tools.

For pricing, a 5-minute sandbox demo, or the InfoSec & UK GDPR one-pager, email **hello@teesgrowth.co.uk** or see **[teesgrowth.co.uk/services/genesys-cloud-mcp](https://teesgrowth.co.uk/services/genesys-cloud-mcp)**.

---

<details>
<summary><strong>Advanced: Manual Setup, Environment Variables & Optional Voice-Quality Pairing</strong></summary>

### Manual JSON Config

If you prefer editing your AI app's MCP config file manually, paste this block (VS Code uses `"servers"` instead of `"mcpServers"`):

```json
{
  "mcpServers": {
    "genesysCloudAdmin": {
      "command": "node",
      "args": ["/absolute/path/to/genesys-cloud-admin-mcp/bin/genesys-cloud-admin-mcp.js"],
      "env": {
        "GENESYSCLOUD_REGION": "euw2.pure.cloud",
        "GENESYSCLOUD_OAUTHCLIENT_ID": "<YOUR_CLIENT_ID>",
        "GENESYSCLOUD_OAUTHCLIENT_SECRET": "<YOUR_CLIENT_SECRET>",
        "GENESYSCLOUD_ALLOW_MUTATIONS": "false"
      }
    }
  }
}
```

### Environment Variables

| Variable | Required | Default / Behaviour |
| :--- | :--- | :--- |
| `GENESYSCLOUD_REGION` | Yes | `euw2.pure.cloud` (or `mypurecloud.com`, `mypurecloud.ie`, `mypurecloud.de`, `usw2.pure.cloud`, etc.) |
| `GENESYSCLOUD_OAUTHCLIENT_ID` | Yes | OAuth Client Credentials ID |
| `GENESYSCLOUD_OAUTHCLIENT_SECRET` | Yes | OAuth Client Credentials Secret |
| `GENESYSCLOUD_ALLOW_MUTATIONS` | No | `false` (strict read-only; set `true` to enable live updates) |
| `GENESYSCLOUD_DEFAULT_DIVISION_ID` | No | Optional UUID override for role grants (defaults to user's division) |
| `GENESYSCLOUD_WEBRTC_SITE_ID` | No | Optional UUID override for WebRTC provisioning (auto-discovered if unset) |
| `GENESYSCLOUD_WEBRTC_PHONE_BASE_ID` | No | Optional UUID override for WebRTC phone template (auto-discovered if unset) |

### Optional Pairing: Transcripts, Sentiment & Audio Quality (MOS)

This package already includes live queue status and historical SLA/abandon/handle-time reporting. If you also want Speech & Text Analytics transcripts, sentiment, topics, and MOS audio quality scores, add `@makingchatbots/genesys-cloud-mcp-server` alongside it:

```json
    "genesysCloudAnalytics": {
      "command": "npx",
      "args": ["-y", "@makingchatbots/genesys-cloud-mcp-server"],
      "env": {
        "GENESYSCLOUD_REGION": "euw2.pure.cloud",
        "GENESYSCLOUD_OAUTHCLIENT_ID": "<YOUR_READONLY_CLIENT_ID>",
        "GENESYSCLOUD_OAUTHCLIENT_SECRET": "<YOUR_READONLY_CLIENT_SECRET>"
      }
    }
```

### Offline Verification

```bash
npm test
```

</details>
