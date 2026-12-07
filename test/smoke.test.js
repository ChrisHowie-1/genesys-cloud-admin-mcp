import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildServerEntry, buildServerName, getAppTargets, mergeCodexTomlFile, mergeMcpConfigFile, writeHttpEnvFile } from "../scripts/setup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "../bin/genesys-cloud-admin-mcp.js");
const SETUP_PATH = path.resolve(__dirname, "../scripts/setup.js");

function runRpcSession(requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [BIN_PATH], {
      env: {
        ...process.env,
        GENESYSCLOUD_OAUTHCLIENT_ID: "test-client",
        GENESYSCLOUD_OAUTHCLIENT_SECRET: "test-secret",
        GENESYSCLOUD_ALLOW_MUTATIONS: "false",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = new Map();
    let buf = "";
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`Timed out waiting for RPC responses. Got IDs: ${[...responses.keys()].join(",")}`));
    }, 10000);

    proc.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      }
      if (responses.size >= requests.length) {
        clearTimeout(timer);
        proc.kill();
        resolve(responses);
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    for (const req of requests) {
      proc.stdin.write(JSON.stringify(req) + "\n");
    }
  });
}

test("server contains no hardcoded tenant UUIDs", () => {
  const src = fs.readFileSync(BIN_PATH, "utf8");
  const uuidMatch = src.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi);
  assert.equal(uuidMatch, null, `Found unexpected hardcoded UUIDs: ${uuidMatch}`);
});

test("MCP handshake, tool catalog, dry-run previews, guardrail interlock, and UUID validation", async () => {
  const responses = await runRpcSession([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "manage_users", arguments: { action: "remove_roles", userId: "11111111-1111-1111-1111-111111111111", grants: [{ roleId: "22222222-2222-2222-2222-222222222222", divisionId: "33333333-3333-3333-3333-333333333333" }], dryRun: true } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "manage_users", arguments: { action: "remove_roles", userId: "11111111-1111-1111-1111-111111111111", grants: [{ roleId: "22222222-2222-2222-2222-222222222222", divisionId: "33333333-3333-3333-3333-333333333333" }], dryRun: false } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "query_audit_logs", arguments: { action: "get_results", transactionId: "../invalid" } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "manage_users", arguments: { action: "get", userId: "../../authorization/roles" } } },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "manage_datatables_and_prompts", arguments: { action: "list_datatable_rows", datatableId: "../etc" } } },
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "manage_divisions", arguments: { action: "get", divisionId: "../bad" } } },
    { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "manage_emergency_groups", arguments: { action: "get", emergencyGroupId: "../bad" } } },
    { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "query_historical_analytics", arguments: { action: "conversation_details", userId: "../bad" } } },
  ]);

  const init = responses.get(1).result;
  assert.equal(init.serverInfo.name, "genesys-cloud-admin");
  assert.equal(init.serverInfo.version, "2.3.0");

  const tools = responses.get(2).result.tools;
  const toolNames = tools.map((t) => t.name);
  assert.equal(toolNames.length, 13);
  assert.ok(toolNames.includes("query_audit_logs"));
  assert.ok(toolNames.includes("query_live_operations"));
  assert.ok(toolNames.includes("manage_divisions"));
  assert.ok(toolNames.includes("manage_emergency_groups"));
  assert.ok(toolNames.includes("query_historical_analytics"));

  // Every declared action enum in every tool schema must have a matching case handler
  const src = fs.readFileSync(BIN_PATH, "utf8");
  for (const tool of tools) {
    const actions = tool.inputSchema?.properties?.action?.enum || [];
    for (const act of actions) {
      assert.ok(src.includes(`case "${act}":`), `Missing handler case for ${tool.name}.${act}`);
    }
  }

  const dryRunRes = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(dryRunRes.result.dryRun, true);
  assert.equal(dryRunRes.result.wouldExecute.endpoint, "/authorization/subjects/11111111-1111-1111-1111-111111111111/bulkremove");

  const blocked = responses.get(4).result;
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /GUARDRAIL SAFETY INTERLOCK/);

  const badUuid = responses.get(5).result;
  assert.equal(badUuid.isError, true);
  assert.match(badUuid.content[0].text, /Invalid transactionId/);

  const badUser = responses.get(6).result;
  assert.equal(badUser.isError, true);
  assert.match(badUser.content[0].text, /Invalid userId/);

  const badTable = responses.get(7).result;
  assert.equal(badTable.isError, true);
  assert.match(badTable.content[0].text, /Invalid datatableId/);

  assert.match(responses.get(8).result.content[0].text, /Invalid divisionId/);
  assert.match(responses.get(9).result.content[0].text, /Invalid emergencyGroupId/);
  assert.match(responses.get(10).result.content[0].text, /Invalid userId/);
});

test("setup wizard safely merges config, creates backup, sets 0600 permissions, and rejects invalid JSON", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesys-mcp-setup-"));
  try {
    const cfgPath = path.join(tmpDir, "mcp_config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { existingTool: { command: "echo" } } }, null, 2));

    const entry = buildServerEntry({
      region: "euw2.pure.cloud",
      clientId: "cid-123",
      clientSecret: "sec-456",
      allowMutations: false,
    });
    const { backupPath } = mergeMcpConfigFile(cfgPath, "mcpServers", "genesysCloudAdmin", entry);

    assert.ok(backupPath && fs.existsSync(backupPath), "Expected backup file before overwrite");
    const merged = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.deepEqual(merged.mcpServers.existingTool, { command: "echo" });
    assert.equal(merged.mcpServers.genesysCloudAdmin.env.GENESYSCLOUD_ALLOW_MUTATIONS, "false");
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

    // Cross-platform target paths & VS Code root key
    const winTargets = getAppTargets("win32", "C:\\Users\\demo", { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" }, "C:\\work");
    assert.match(winTargets[0].configPath, /Claude.*claude_desktop_config\.json$/);
    assert.equal(winTargets.find((t) => t.id === "vscode").rootKey, "servers");

    // Rejects malformed JSON instead of clobbering
    const badPath = path.join(tmpDir, "broken.json");
    fs.writeFileSync(badPath, "{ broken json");
    assert.throws(() => mergeMcpConfigFile(badPath, "mcpServers", "genesysCloudAdmin", entry), /not valid JSON/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("setup wizard CLI print-only mode completes interactively", async () => {
  const output = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SETUP_PATH, "--skip-check"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => {
      if (code !== 0) reject(new Error(`setup exited ${code}: ${stderr}`));
      else resolve(stdout);
    });
    // Org nickname "sandbox", Region 1 (UK), Client ID, Secret, Mode 1 (Read-Only), App 8 (Print-only)
    proc.stdin.write("sandbox\n1\ndemo-client-id\ndemo-secret\n1\n8\n");
    proc.stdin.end();
  });

  assert.match(output, /"genesysCloudAdmin_sandbox"/);
  assert.match(output, /"GENESYSCLOUD_REGION": "euw2\.pure\.cloud"/);
  assert.match(output, /"GENESYSCLOUD_ALLOW_MUTATIONS": "false"/);
  assert.equal(buildServerName("Prod UK", "camel"), "genesysCloudAdmin_prod_uk");
  assert.equal(buildServerName("Prod UK", "snake"), "genesys_cloud_admin_prod_uk");
  assert.equal(buildServerName("Prod UK", "kebab"), "genesys-cloud-admin-prod-uk");
  assert.equal(buildServerName("", "camel"), "genesysCloudAdmin");
});

test("setup wizard safely merges Codex/ChatGPT TOML config and writes secure HTTP .env", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesys-mcp-chatgpt-"));
  try {
    const tomlPath = path.join(tmpDir, "config.toml");
    fs.writeFileSync(tomlPath, '[mcp_servers.other_tool]\ncommand = "echo"\n');
    const entry = buildServerEntry({
      region: "euw2.pure.cloud",
      clientId: "cid",
      clientSecret: "sec",
      allowMutations: false,
    });
    const { backupPath } = mergeCodexTomlFile(tomlPath, "genesys_cloud_admin", entry);
    assert.ok(backupPath && fs.existsSync(backupPath));
    const tomlText = fs.readFileSync(tomlPath, "utf8");
    assert.match(tomlText, /\[mcp_servers\.other_tool\]/);
    assert.match(tomlText, /\[mcp_servers\.genesys_cloud_admin\]/);
    assert.match(tomlText, /GENESYSCLOUD_ALLOW_MUTATIONS = "false"/);
    assert.equal(fs.statSync(tomlPath).mode & 0o777, 0o600);

    const envPath = path.join(tmpDir, ".env");
    writeHttpEnvFile(envPath, {
      region: "euw2.pure.cloud",
      clientId: "cid",
      clientSecret: "sec",
      allowMutations: false,
      authToken: "a".repeat(32),
    });
    assert.equal(fs.statSync(envPath).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(envPath, "utf8"), /MCP_AUTH_TOKEN=/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Streamable HTTP mode fails closed without token, blocks unauthorized requests, and serves MCP over Bearer auth", async () => {
  // 1. Fail-closed check without MCP_AUTH_TOKEN
  const noTokenCode = await new Promise((resolve) => {
    const proc = spawn(process.execPath, [BIN_PATH, "--http"], {
      env: { ...process.env, MCP_AUTH_TOKEN: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.on("close", resolve);
  });
  assert.notEqual(noTokenCode, 0, "HTTP mode must refuse to start without MCP_AUTH_TOKEN");

  // 2. Start on ephemeral port (MCP_PORT=0) with valid token
  const token = "test-secret-token-for-http-mode-12345";
  const proc = spawn(process.execPath, [BIN_PATH, "--http"], {
    env: {
      ...process.env,
      GENESYSCLOUD_OAUTHCLIENT_ID: "dummy",
      GENESYSCLOUD_OAUTHCLIENT_SECRET: "dummy",
      GENESYSCLOUD_ALLOW_MUTATIONS: "false",
      MCP_AUTH_TOKEN: token,
      MCP_HOST: "127.0.0.1",
      MCP_PORT: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`HTTP server startup timed out: ${stderr}`)), 8000);
      proc.stderr.on("data", (d) => {
        stderr += d.toString();
        const m = stderr.match(/http:\/\/127\.0\.0\.1:(\d+)\/mcp/);
        if (m) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${m[1]}`);
        }
      });
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`HTTP server exited early (${code}): ${stderr}`));
      });
    });

    // Health check
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, "ok");
    assert.equal(healthJson.version, "2.3.0");

    // Unauthorized rejection
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(unauth.status, 401);

    // Authorized tools/list via Streamable HTTP
    const okRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(okRes.status, 200);
    const bodyText = await okRes.text();
    assert.match(bodyText, /query_historical_analytics/);
    assert.match(bodyText, /manage_emergency_groups/);
    assert.match(bodyText, /manage_divisions/);
  } finally {
    proc.kill("SIGTERM");
  }
});
