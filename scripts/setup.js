#!/usr/bin/env node

/**
 * Interactive Guided Setup Wizard for Genesys Cloud Admin MCP Server
 * - Asks plain-English questions (region, OAuth credentials, safety mode, AI app)
 * - Verifies Genesys Cloud OAuth credentials live before writing anything
 * - Safely merges into Claude Desktop, Cursor, VS Code, or Antigravity config
 *   with automatic backup and owner-only file permissions (0600)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "../bin/genesys-cloud-admin-mcp.js");

const REGIONS = [
  { key: "1", label: "UK / London (euw2.pure.cloud)", domain: "euw2.pure.cloud" },
  { key: "2", label: "Europe / Ireland (mypurecloud.ie)", domain: "mypurecloud.ie" },
  { key: "3", label: "Europe / Frankfurt (mypurecloud.de)", domain: "mypurecloud.de" },
  { key: "4", label: "US East (mypurecloud.com)", domain: "mypurecloud.com" },
  { key: "5", label: "US West (usw2.pure.cloud)", domain: "usw2.pure.cloud" },
  { key: "6", label: "Australia / Sydney (mypurecloud.com.au)", domain: "mypurecloud.com.au" },
  { key: "7", label: "Other (enter custom Genesys Cloud domain)", domain: "" },
];

export function getAppTargets(platform = process.platform, home = os.homedir(), env = process.env, cwd = process.cwd()) {
  const claudePath =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : platform === "win32"
        ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")
        : path.join(home, ".config", "Claude", "claude_desktop_config.json");

  return [
    { key: "1", id: "claude-desktop", label: "Claude Desktop", configPath: claudePath, rootKey: "mcpServers" },
    { key: "2", id: "chatgpt-codex", label: "OpenAI Codex (Codex CLI / Codex App — ~/.codex/config.toml; NOT regular ChatGPT chat)", configPath: path.join(home, ".codex", "config.toml"), rootKey: "toml" },
    { key: "3", id: "chatgpt-web", label: "ChatGPT (Web & Desktop) / Claude Web — Remote HTTPS OAuth 2.1 Connector (writes .env)", configPath: path.join(cwd, ".env"), rootKey: "env" },
    { key: "4", id: "cursor", label: "Cursor", configPath: path.join(home, ".cursor", "mcp.json"), rootKey: "mcpServers" },
    { key: "5", id: "vscode", label: "VS Code (GitHub Copilot — current folder)", configPath: path.join(cwd, ".vscode", "mcp.json"), rootKey: "servers" },
    { key: "6", id: "antigravity", label: "Google Antigravity", configPath: path.join(home, ".gemini", "config", "mcp_config.json"), rootKey: "mcpServers" },
    { key: "7", id: "claude-code", label: "Claude Code CLI (prints one copy-paste command)", configPath: null, rootKey: null },
    { key: "8", id: "print-only", label: "Just show me the config (don't edit any files)", configPath: null, rootKey: "mcpServers" },
  ];
}

function tomlEscape(str) {
  return `"${String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function mergeCodexTomlFile(configPath, serverName, entry) {
  let existing = "";
  let backupPath = null;

  if (fs.existsSync(configPath)) {
    existing = fs.readFileSync(configPath, "utf8");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${configPath}.bak.${stamp}`;
    fs.copyFileSync(configPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch {}
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  }

  // Strip any previous block for this serverName cleanly without touching other sections
  const escapedName = String(serverName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRe = new RegExp(`(^|\\n)\\[mcp_servers\\.${escapedName}(?:\\.env)?\\][\\s\\S]*?(?=\\n\\[|$)`, "g");
  const cleaned = existing.replace(blockRe, "").trimEnd();

  const envLines = Object.entries(entry.env)
    .map(([k, v]) => `${k} = ${tomlEscape(v)}`)
    .join("\n");

  const section = [
    `[mcp_servers.${serverName}]`,
    `command = ${tomlEscape(entry.command)}`,
    `args = [${entry.args.map(tomlEscape).join(", ")}]`,
    ``,
    `[mcp_servers.${serverName}.env]`,
    envLines,
  ].join("\n");

  const finalContent = cleaned ? `${cleaned}\n\n${section}\n` : `${section}\n`;
  fs.writeFileSync(configPath, finalContent, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch {}
  return { configPath, backupPath };
}

export function writeHttpEnvFile(envPath, { region, clientId, clientSecret, allowMutations, authToken, port = 8788 }) {
  let backupPath = null;
  if (fs.existsSync(envPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${envPath}.bak.${stamp}`;
    fs.copyFileSync(envPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch {}
  } else {
    fs.mkdirSync(path.dirname(envPath), { recursive: true });
  }

  const quote = (v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const lines = [
    `GENESYSCLOUD_REGION=${quote(region)}`,
    `GENESYSCLOUD_OAUTHCLIENT_ID=${quote(clientId)}`,
    `GENESYSCLOUD_OAUTHCLIENT_SECRET=${quote(clientSecret)}`,
    `GENESYSCLOUD_ALLOW_MUTATIONS=${allowMutations ? "true" : "false"}`,
    `MCP_AUTH_TOKEN=${quote(authToken)}`,
    `MCP_HOST="127.0.0.1"`,
    `MCP_PORT=${port}`,
  ];
  fs.writeFileSync(envPath, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(envPath, 0o600); } catch {}
  return { envPath, backupPath };
}

export function sanitizeOrgSlug(raw) {
  if (!raw) return "";
  return String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 40);
}

export function buildServerName(orgSlug, style = "camel") {
  const slug = sanitizeOrgSlug(orgSlug);
  if (!slug) {
    return style === "snake" ? "genesys_cloud_admin" : style === "kebab" ? "genesys-cloud-admin" : "genesysCloudAdmin";
  }
  if (style === "snake") return `genesys_cloud_admin_${slug}`;
  if (style === "kebab") return `genesys-cloud-admin-${slug.replace(/_/g, "-")}`;
  return `genesysCloudAdmin_${slug}`;
}

export function buildServerEntry({ region, clientId, clientSecret, allowMutations = false, binPath = BIN_PATH }) {
  return {
    command: "node",
    args: [binPath],
    env: {
      GENESYSCLOUD_REGION: region,
      GENESYSCLOUD_OAUTHCLIENT_ID: clientId,
      GENESYSCLOUD_OAUTHCLIENT_SECRET: clientSecret,
      GENESYSCLOUD_ALLOW_MUTATIONS: allowMutations ? "true" : "false",
    },
  };
}

export function mergeMcpConfigFile(configPath, rootKey, serverName, serverEntry) {
  let existing = {};
  let backupPath = null;

  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8").trim();
    if (raw) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Existing config at ${configPath} is not valid JSON (${err.message}). Fix it first or choose print-only mode.`);
      }
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
        throw new Error(`Existing config at ${configPath} must be a JSON object.`);
      }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupPath = `${configPath}.bak.${stamp}`;
    fs.copyFileSync(configPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch {}
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
  }

  const currentMap = existing[rootKey] && typeof existing[rootKey] === "object" && !Array.isArray(existing[rootKey])
    ? existing[rootKey]
    : {};

  const updated = {
    ...existing,
    [rootKey]: {
      ...currentMap,
      [serverName]: serverEntry,
    },
  };

  fs.writeFileSync(configPath, JSON.stringify(updated, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(configPath, 0o600); } catch {}
  return { configPath, backupPath };
}

export async function verifyGenesysCredentials(region, clientId, clientSecret) {
  const authHeader = "Basic " + Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  try {
    const res = await fetch(`https://login.${region}/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 200);
      return { ok: false, status: res.status, detail: text };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, status: "NETWORK_ERROR", detail: err.message };
  }
}

function shellEscape(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function createPrompter(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, output });
  const queue = [];
  const waiters = [];
  let closed = false;

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      waiters.shift().resolve(line);
    } else {
      queue.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift().resolve("");
    }
  });

  return {
    async ask(promptText) {
      output.write(promptText);
      if (queue.length > 0) {
        return queue.shift();
      }
      if (closed) {
        return "";
      }
      return new Promise((resolve) => {
        waiters.push({ resolve });
      });
    },
    close() {
      rl.close();
    },
  };
}

async function runWizard() {
  const skipCheck = process.argv.includes("--skip-check");
  const ui = createPrompter(process.stdin, process.stdout);

  try {
    console.log("\n=== Genesys Cloud Admin MCP — Guided Setup ===\n");
    console.log("This takes ~1 minute. Have your Genesys Cloud OAuth Client ID and Secret ready");
    console.log("(found in Genesys Cloud -> Admin -> Integrations -> OAuth).\n");

    console.log("Step 1 of 5: Give this Genesys Cloud org a short nickname (optional — helpful if you manage multiple orgs):");
    const orgNickname = (await ui.ask("  Org nickname (press Enter for default, or type e.g. prod / sandbox): ")).trim();
    const orgSlug = sanitizeOrgSlug(orgNickname);
    if (orgNickname && !orgSlug) {
      throw new Error(`Nickname "${orgNickname}" has no letters or numbers. Use a simple name like "prod" or "sandbox".`);
    }

    console.log("\nStep 2 of 5: Choose your Genesys Cloud region:");
    for (const r of REGIONS) {
      console.log(`  ${r.key}) ${r.label}`);
    }
    const regionChoice = (await ui.ask("\nEnter number [1]: ")).trim() || "1";
    const selectedRegion = REGIONS.find((r) => r.key === regionChoice) || REGIONS[0];
    let region = selectedRegion.domain;
    if (!region) {
      region = (await ui.ask("Enter your Genesys Cloud domain (e.g. mypurecloud.jp): ")).trim();
    }
    if (!region || !/^[a-z0-9.-]+$/i.test(region)) {
      throw new Error("Invalid region domain.");
    }

    console.log("\nStep 3 of 5: Enter your Genesys Cloud OAuth credentials:");
    const clientId = (await ui.ask("  OAuth Client ID: ")).trim();
    const clientSecret = (await ui.ask("  OAuth Client Secret: ")).trim();
    if (!clientId || !clientSecret) {
      throw new Error("Both OAuth Client ID and Client Secret are required.");
    }

    if (!skipCheck) {
      process.stdout.write(`\nTesting login against login.${region}... `);
      const check = await verifyGenesysCredentials(region, clientId, clientSecret);
      if (!check.ok) {
        console.log("FAILED");
        console.error(`\nCould not sign in (HTTP ${check.status}). Double-check your region, Client ID, and Client Secret.`);
        const proceed = (await ui.ask("Continue saving config anyway? (y/N): ")).trim().toLowerCase();
        if (proceed !== "y" && proceed !== "yes") {
          console.log("Setup cancelled. No files were changed.");
          process.exit(1);
        }
      } else {
        console.log("CONNECTED!");
      }
    }

    console.log("\nStep 4 of 5: Choose safety mode:");
    console.log("  1) Read-Only & Preview Mode (Recommended — safe audits, live metrics & dry-run previews)");
    console.log("  2) Live Admin Mode (Allows making real changes in Genesys Cloud)");
    const modeChoice = (await ui.ask("\nEnter number [1]: ")).trim() || "1";
    const allowMutations = modeChoice === "2";

    const targets = getAppTargets();
    console.log("\nStep 5 of 5: Which AI app are you connecting?");
    for (const t of targets) {
      console.log(`  ${t.key}) ${t.label}`);
    }
    const appChoice = (await ui.ask("\nEnter number [1]: ")).trim() || "1";
    const target = targets.find((t) => t.key === appChoice) || targets[0];

    const entry = buildServerEntry({ region, clientId, clientSecret, allowMutations });
    const camelName = buildServerName(orgSlug, "camel");
    const snakeName = buildServerName(orgSlug, "snake");
    const kebabName = buildServerName(orgSlug, "kebab");

    if (target.id === "chatgpt-codex") {
      const { configPath, backupPath } = mergeCodexTomlFile(target.configPath, snakeName, entry);
      console.log(`\nSaved OpenAI Codex configuration (${snakeName}) to: ${configPath}`);
      if (backupPath) {
        console.log(`Backed up previous config to: ${backupPath}`);
      }
      console.log("\nAll done! Next steps:");
      console.log("  1. Start a new OpenAI Codex session (Codex CLI or Codex App).");
      console.log('  2. Ask: "List my Genesys Cloud divisions and live queue status."');
      console.log("\nNote: Regular ChatGPT chat (Web or ChatGPT Desktop) does NOT read ~/.codex/config.toml.");
      console.log("If you want regular ChatGPT chat instead of Codex, rerun 'npm run setup' and choose option 3.");
      return;
    }

    if (target.id === "chatgpt-web") {
      const authToken = crypto.randomBytes(24).toString("hex");
      const envFile = orgSlug ? path.join(path.dirname(target.configPath), `.env.${orgSlug}`) : target.configPath;
      const { envPath, backupPath } = writeHttpEnvFile(envFile, {
        region,
        clientId,
        clientSecret,
        allowMutations,
        authToken,
      });
      console.log(`\nSaved secure HTTP + OAuth 2.1 settings (0600) to: ${envPath}`);
      if (backupPath) {
        console.log(`Backed up previous env file to: ${backupPath}`);
      }
      console.log("\nStep A — Start the connector server:");
      console.log(orgSlug ? `  npm run start:http -- --env .env.${orgSlug}` : "  npm run start:http");
      console.log("\nStep B — Expose http://127.0.0.1:8788 over public HTTPS (in a second terminal or cloud host):");
      console.log("  cloudflared tunnel --url http://127.0.0.1:8788");
      console.log("  (or host on Railway / company reverse proxy)");
      console.log(`\nConnector Passcode (MCP_AUTH_TOKEN — keep private): ${authToken}`);
      console.log("\nStep C — Add the connector in ChatGPT (start on chatgpt.com — syncs to ChatGPT Desktop):");
      console.log("  1. Open https://chatgpt.com in your browser and go to Plugins -> '+' -> Add custom MCP server.");
      console.log("  2. Enter Server URL: https://<your-https-url>/mcp and choose Authentication: OAuth.");
      console.log('  3. Tick "I understand and want to continue" and click Create as a plugin.');
      console.log("  4. When the approval page opens, paste your Connector Passcode above and click Authorize.");
      console.log("  5. Install/enable the plugin (syncs automatically to ChatGPT Desktop), then start a NEW chat and select it via '+' or '@'.");
      console.log("     (Business/Enterprise/Edu workspaces may need an admin to allow custom MCP plugins.)");
      return;
    }

    if (target.id === "claude-code") {
      console.log("\nCopy and run this command in your terminal:\n");
      console.log(
        `claude mcp add ${kebabName} ` +
        `-e GENESYSCLOUD_REGION=${shellEscape(region)} ` +
        `-e GENESYSCLOUD_OAUTHCLIENT_ID=${shellEscape(clientId)} ` +
        `-e GENESYSCLOUD_OAUTHCLIENT_SECRET=${shellEscape(clientSecret)} ` +
        `-e GENESYSCLOUD_ALLOW_MUTATIONS=${allowMutations ? "true" : "false"} ` +
        `-- node ${shellEscape(BIN_PATH)}`
      );
      console.log("\nDone! Start Claude Code and ask: \"List my Genesys Cloud divisions and live queue status.\"");
      return;
    }

    if (target.id === "print-only") {
      console.log("\nPaste this into your AI app's MCP configuration file:\n");
      console.log(JSON.stringify({ mcpServers: { [camelName]: entry } }, null, 2));
      return;
    }

    const { configPath, backupPath } = mergeMcpConfigFile(target.configPath, target.rootKey, camelName, entry);
    console.log(`\nSaved configuration (${camelName}) to: ${configPath}`);
    if (backupPath) {
      console.log(`Backed up previous config to: ${backupPath}`);
    }
    console.log("\nAll done! Next steps:");
    console.log(`  1. Fully quit and reopen ${target.label}.`);
    console.log(`  2. Ask your AI: "List my Genesys Cloud divisions and live queue status."`);
  } finally {
    ui.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runWizard().catch((err) => {
    console.error(`\nSetup error: ${err.message}`);
    process.exit(1);
  });
}
