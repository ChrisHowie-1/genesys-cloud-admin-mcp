# Genesys Cloud Admin MCP Server

Connect **ChatGPT (Web & Desktop), OpenAI Codex, Claude (Desktop, Code & Web), Cursor, VS Code, or Google Antigravity** to your **Genesys Cloud** contact centre in about 3 minutes — with built-in OAuth 2.1, read-only safety, and preview mode.

> Want a plain-English summary to share with non-technical managers or colleagues? See [OVERVIEW.md](./OVERVIEW.md).

---

## Before You Start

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

> **Using ChatGPT (Web or Desktop)?** Regular ChatGPT chat does **not** load local Codex configs (Option 2 is for OpenAI Codex CLI/App only). Pick **Option 3** during `npm run setup`, run `npm run start:http`, and expose `http://127.0.0.1:8788` over HTTPS (e.g. `cloudflared tunnel --url http://127.0.0.1:8788` or Railway). Then open **[chatgpt.com](https://chatgpt.com)** in your browser → **Plugins → `+` → Add custom MCP server**, enter `https://<your-https-url>/mcp`, choose **Authentication: OAuth**, click **Create as a plugin**, paste your generated **Connector Passcode** (`MCP_AUTH_TOKEN`) on the approval screen, and install/enable the plugin (it syncs automatically to ChatGPT Desktop). Finally, **open a new chat and select the plugin via `+` or `@`** (Business/Enterprise workspaces may require an admin to allow custom MCP plugins).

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
- **Live & Historical Reporting**: Real-time queue wallboard counts, live agent presence/status, historical queue SLA/abandon/handle-time summaries, and conversation search.
- **Safe Administration**: User onboarding & updates (division-scoped role add/remove, skills, queues, WebRTC phones with accent normalisation, default stations), queue members & wrap-up codes, schedules, emergency outage groups, and data table row updates.
- **Built-In Safety**: Read-only by default, `dryRun: true` previews before any live change, and no blind call-flow overwrites.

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
