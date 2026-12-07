# Genesys Cloud Admin MCP Server

A portable, safety-guarded **Model Context Protocol (MCP)** server for **Genesys Cloud** administration, change auditing, and live operations.

Runs on macOS, Windows, and Linux with Node.js 18+ across **Claude Desktop**, **Claude Code**, **Cursor**, **VS Code (Copilot)**, **Windsurf**, and **Google Antigravity**.

> For a plain-English non-technical summary to share with leadership or operations teams, see [OVERVIEW.md](./OVERVIEW.md).

---

## Capabilities (13 Consolidated Tools)

- **Users & Identity (`manage_users`)**: Search, inspect, create, update, invite, manage queues, skills (0–5), division-scoped role assignments & removals (`set_roles` / `remove_roles`), WebRTC phone provisioning (with automatic European/Baltic accent normalisation), and explicit default station binding.
- **Divisions (`manage_divisions`)**: List and inspect organisation divisions (with object counts) so the AI can scope users, roles, queues, and schedules accurately in any org.
- **Queues (`manage_queues`)**: Inspect queues, manage agent memberships, and update wrap-up codes.
- **Schedules & Emergency Groups (`manage_schedules`, `manage_schedule_groups`, `manage_emergency_groups`)**: Inspect, create, and update operating/holiday schedules, and safely toggle Architect Emergency Groups (preserving existing call flow links and version, with `dryRun` before/after previews).
- **Flows (`manage_flows`)**: Read-only flow inspection, published configuration fetch, and cross-resource dependency tracking (check which flows use a schedule, queue, prompt, or data table before making changes).
- **Telephony (`manage_telephony`)**: Audit DIDs, inbound call routes, and phones.
- **Data Tables & Prompts (`manage_datatables_and_prompts`)**: Inspect prompts and schemas, and read/update dynamic IVR data table rows.
- **Skills & Groups (`manage_skills_and_groups`)**: Inspect routing skills, ACD languages, wrap-up codes, and groups.
- **Change-Audit Logs (`query_audit_logs`)**: Read-only service mappings, realtime 14-day audit queries, and historical async audit queries.
- **Live Operations (`query_live_operations`)**: Real-time queue observations (waiting, interacting, on-queue agents), live agent presence & routing status, and presence definitions.
- **Historical Analytics (`query_historical_analytics`)**: Read-only historical queue performance metrics (offered, answered, abandoned, SLA, handle/wait/ACW times) and conversation detail search — making this repo a complete single-install solution.

### Built-In Safety Guardrails

- **Read-only by default**: Mutations are blocked unless `GENESYSCLOUD_ALLOW_MUTATIONS=true` is explicitly set. Read-only queries (user search, audit logs, live observations) continue working safely even in read-only mode.
- **Dry-Run Previews (`dryRun: true`)**: Pass `dryRun: true` on any write action to inspect the exact HTTP request and JSON payload without touching Genesys Cloud (works even when mutations are disabled).
- **Zero hardcoded tenant IDs**: Automatically discovers user divisions, telephony sites, and WebRTC phone base settings (with optional UUID-validated environment overrides).

---

## Quick Start

### 1. Create a Genesys Cloud OAuth Client

In Genesys Cloud, go to **Admin → Integrations → OAuth → Add Client**:
- **Grant Type**: Client Credentials
- **Role Scope**: Assign least-privilege roles for the tasks this AI will perform (for example, read-only `Analytics`, `Audits`, `Directory`, `Routing`, `Architect`, `Telephony` views for auditing; add write roles only where approved).

### 2. Install

Requires **Node.js 18+**. Clone the repo and install dependencies:

```bash
git clone https://github.com/ChrisHowie-1/genesys-cloud-admin-mcp.git
cd genesys-cloud-admin-mcp
npm install
```

*(Optional global CLI install for invited repo members: `npm install -g git+https://github.com/ChrisHowie-1/genesys-cloud-admin-mcp.git`)*

---

## Connect to Your AI Platform

### Claude Desktop / Cursor / Windsurf / VS Code / Google Antigravity

Add to your MCP configuration file:
- **Claude Desktop (macOS)**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Claude Desktop (Windows)**: `%APPDATA%\Claude\claude_desktop_config.json`
- **Cursor**: `~/.cursor/mcp.json`
- **VS Code (Copilot)**: `.vscode/mcp.json` (uses `"servers"` instead of `"mcpServers"`)
- **Google Antigravity**: `~/.gemini/config/mcp_config.json`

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

#### Optional Pairing: Deep Voice Quality, Transcripts & Sentiment

This package already includes live queue metrics, historical SLA/abandon/handle-time reporting, and conversation search out of the box. If you also want Speech & Text Analytics transcripts, customer sentiment, detected topics, MOS audio quality, and OAuth endpoint usage, you can optionally pair it with `@makingchatbots/genesys-cloud-mcp-server`:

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

### Claude Code CLI

```bash
claude mcp add genesys-cloud-admin \
  -e GENESYSCLOUD_REGION=euw2.pure.cloud \
  -e GENESYSCLOUD_OAUTHCLIENT_ID=<YOUR_CLIENT_ID> \
  -e GENESYSCLOUD_OAUTHCLIENT_SECRET=<YOUR_CLIENT_SECRET> \
  -e GENESYSCLOUD_ALLOW_MUTATIONS=false \
  -- node /absolute/path/to/genesys-cloud-admin-mcp/bin/genesys-cloud-admin-mcp.js
```

---

## Environment Variables

| Variable | Required | Default / Behaviour |
| :--- | :--- | :--- |
| `GENESYSCLOUD_REGION` | Yes | `euw2.pure.cloud` (set to your org region, e.g. `mypurecloud.com`, `mypurecloud.ie`, `mypurecloud.de`) |
| `GENESYSCLOUD_OAUTHCLIENT_ID` | Yes | OAuth Client Credentials ID |
| `GENESYSCLOUD_OAUTHCLIENT_SECRET` | Yes | OAuth Client Credentials Secret |
| `GENESYSCLOUD_ALLOW_MUTATIONS` | No | `false` (strict read-only; set `true` to enable live changes) |
| `GENESYSCLOUD_DEFAULT_DIVISION_ID` | No | Optional UUID override for role grants (defaults to the target user's own division) |
| `GENESYSCLOUD_WEBRTC_SITE_ID` | No | Optional UUID override for WebRTC provisioning (auto-discovered if unset) |
| `GENESYSCLOUD_WEBRTC_PHONE_BASE_ID` | No | Optional UUID override for WebRTC phone template (auto-discovered if unset) |

---

## Verification

Run the built-in offline safety & protocol smoke tests:

```bash
npm test
```
