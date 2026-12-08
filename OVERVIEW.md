# Genesys Cloud AI Assistant Connector — 1-Page Overview

> A secure, open-standard bridge that lets everyday AI assistants safely inspect, analyse, and help manage your **Genesys Cloud** contact centre — using plain English instead of manual clicks across dozens of admin screens.

---

## What It Is

**Model Context Protocol (MCP)** is an industry-standard way to connect AI assistants to business platforms safely. Rather than relying on a single AI vendor, our Genesys Cloud setup is split into two focused connectors:

- **Genesys Cloud Admin Connector (All-in-One Guarded Actions & Reporting)**: Covers live wallboard visibility, historical queue SLA/abandon/handle-time reporting, organisation divisions, emergency outage toggles, configuration audits, change-history tracking, and approved day-to-day administration in a single install.
- **Optional Deep-Insights Connector (Read-Only)**: Adds speech transcripts, customer sentiment, detected topics, and voice audio quality scores when needed — with zero ability to change anything.

---

## What It Can Do Day-to-Day

| Area | Example Plain-English Questions & Tasks |
| :--- | :--- |
| **Auditing & Governance** | *"Who changed routing or user permissions in the last 24 hours?"* · *"Which call flows rely on this holiday schedule before we touch it?"* · *"Audit all phone numbers, inbound routes, and active API integrations."* |
| **Live & Historical Analysis** | *"How many callers are waiting right now and how many agents are on queue?"* · *"What were our SLA, abandon rate, and average handle time by queue yesterday?"* |
| **Safe Automation** | *"Onboard a new starter with the right division, roles, skills, queues, and WebRTC phone."* · *"Preview toggling our emergency outage group before switching it on."* · *"Add the bank holiday schedule to our opening hours."* |

---

## What Makes This Setup Stand Out

- **Read-Only Safety Lock by Default**: Changes are blocked unless explicitly enabled, while searches, live metrics, and audit checks still run freely.
- **Preview Before Changing ("Dry-Run Mode")**: Any update — adding/removing roles, assigning phones, updating schedules — can be previewed first so a human can verify the exact change before anything touches live production.
- **Built-In Change Accountability**: Queries Genesys Cloud's own change-audit trail (both recent 14-day activity and older history) to see who changed what and when.
- **Real-Time Wallboard View**: Shows live queue waiting counts, active conversations, and agent availability alongside historical analytics.
- **Ready for International Teams**: Automatically handles accented European names cleanly when creating WebRTC phone profiles so logins and station bindings don't break.
- **Portable Across Tenants**: No organisation-specific IDs are baked in — it automatically detects divisions, sites, and phone templates so it can be reused across divisions, sandboxes, or client tenants.
- **Sensible Boundaries**: It can inspect call flows and check what depends on them, but deliberately cannot overwrite live IVR call flows blindly.

---

## Using It With Other AI Platforms

Because it follows the open MCP standard, there is **no lock-in** to a single AI tool. The exact same connector can be plugged into:

- **Desktop & Workspace AI Tools**: Claude Desktop, Claude Code, Cursor, Windsurf, VS Code / GitHub Copilot, and Google Antigravity (works on Mac, Windows, and Linux).
- **Web & Enterprise AI Platforms**: ChatGPT Plugins (Web & Desktop), Claude Web, and custom internal AI agents (when hosted privately behind your organisation's sign-in/VPN).

### How Onboarding Another Platform Works (3 Simple Steps)
1. **Create a Scoped Login in Genesys Cloud**: IT creates a dedicated integration login with only the permissions that team needs (for example, read-only for analysts, or user-admin for service desk).
2. **Connect the AI App**: Point the chosen AI tool at the Genesys Cloud connector and supply that login (kept in your standard secret manager, never stored in prompts).
3. **Start in Read-Only / Preview Mode**: Teams can immediately ask questions, run audits, and preview proposed changes before deciding whether to switch on live updates.

---

## Managed Deployment, InfoSec Pack & Support

The full connector codebase is open-source ([MIT Licence](./LICENSE)) so your security team can audit every line before granting OAuth access.

If you want a turnkey rollout — either **deployed directly inside your own Cloudflare account** (zero ongoing data processing by TeesGrowth — runs strictly inside your own Cloudflare, Genesys, and AI accounts) or as a **dedicated managed SSO endpoint** — contact **[TeesGrowth](https://teesgrowth.co.uk/services/genesys-cloud-mcp)** at **hello@teesgrowth.co.uk** for pricing, a 5-minute live demo, and our UK GDPR & InfoSec architecture brief.
