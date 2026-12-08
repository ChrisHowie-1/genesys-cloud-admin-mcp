import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_DIR = path.resolve(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function mergeCookies(jar, setCookieHeaders = []) {
  for (const raw of setCookieHeaders) {
    const pair = String(raw).split(";")[0].trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!val || /Max-Age=0/i.test(raw)) {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function startMockGenesysServer() {
  const state = {
    expectedClientId: "mock-genesys-client-id",
    expectedClientSecret: "mock-genesys-client-secret",
    issuedAccessToken: "genesys-user-access-token-initial",
    refreshedAccessToken: "genesys-user-access-token-refreshed",
    issuedRefreshToken: "genesys-user-refresh-token-1",
    apiBearerSeen: [],
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      const expectedAuth =
        "Basic " +
        Buffer.from(`${state.expectedClientId}:${state.expectedClientSecret}`).toString("base64");
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_client" }));
        return;
      }

      const grantType = body.get("grant_type");
      if (grantType === "authorization_code" && body.get("code") === "mock-genesys-code-123") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: state.issuedAccessToken,
            refresh_token: state.issuedRefreshToken,
            token_type: "bearer",
            expires_in: 3600,
          })
        );
        return;
      }

      if (grantType === "refresh_token" && body.get("refresh_token") === state.issuedRefreshToken) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: state.refreshedAccessToken,
            refresh_token: "genesys-user-refresh-token-2",
            token_type: "bearer",
            expires_in: 3600,
          })
        );
        return;
      }

      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }

    const auth = req.headers.authorization || "";
    const validTokens = new Set([
      `Bearer ${state.issuedAccessToken}`,
      `Bearer ${state.refreshedAccessToken}`,
    ]);
    if (!validTokens.has(auth)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    state.apiBearerSeen.push(auth);

    if (req.method === "GET" && url.pathname === "/api/v2/users/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          name: "Demo Admin",
          email: "demo.admin@example.com",
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v2/organizations/me") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
          name: "Example Contact Centre",
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v2/authorization/divisions") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          entities: [
            { id: "cccccccc-cccc-cccc-cccc-cccccccccccc", name: "Home", description: "Default" },
            { id: "dddddddd-dddd-dddd-dddd-dddddddddddd", name: "Support", description: "Ops" },
          ],
          total: 2,
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v2/routing/wrapupcodes") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          entities: [
            { id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee", name: "Order Query" },
            { id: "ffffffff-ffff-ffff-ffff-ffffffffffff", name: "Delivery Issue" },
          ],
          pageCount: 1,
          total: 2,
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v2/analytics/conversations/aggregates/query") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          results: [
            {
              group: { mediaType: "voice" },
              data: [
                {
                  interval: "2026-11-08T00:00:00Z/2026-12-08T00:00:00Z",
                  metrics: [
                    { metric: "tHandle", stats: { count: 10, sum: 600000 } },
                    { metric: "tAcw", stats: { count: 5, sum: 50000 } },
                  ],
                },
              ],
            },
            {
              group: { mediaType: "voice", wrapUpCode: "ffffffff-ffff-ffff-ffff-ffffffffffff" },
              data: [
                {
                  interval: "2026-11-08T00:00:00Z/2026-12-08T00:00:00Z",
                  metrics: [
                    { metric: "tHandle", stats: { count: 75, sum: 9000000 } },
                    { metric: "tAcw", stats: { count: 75, sum: 1875000 } },
                  ],
                },
              ],
            },
            {
              group: { mediaType: "voice", wrapUpCode: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" },
              data: [
                {
                  interval: "2026-11-08T00:00:00Z/2026-12-08T00:00:00Z",
                  metrics: [
                    { metric: "tHandle", stats: { count: 25, sum: 2500000 } },
                    { metric: "tAcw", stats: { count: 20, sum: 200000 } },
                  ],
                },
              ],
            },
          ],
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}`, state });
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for wrangler dev at ${baseUrl}/health`);
}

test("Cloudflare Worker OAuth 2.1 + Genesys SSO + MCP Streamable HTTP full end-to-end flow", async () => {
  const mockGenesys = await startMockGenesysServer();
  const workerPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${workerPort}`;
  const wranglerBin = path.join(WORKER_DIR, "node_modules", ".bin", "wrangler");

  let logs = "";
  const proc = spawn(
    wranglerBin,
    [
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(workerPort),
      "--inspector-port",
      "0",
      "--var",
      `GENESYSCLOUD_OAUTH_CLIENT_ID:${mockGenesys.state.expectedClientId}`,
      "--var",
      `GENESYSCLOUD_OAUTH_CLIENT_SECRET:${mockGenesys.state.expectedClientSecret}`,
      "--var",
      `GENESYSCLOUD_TEST_MOCK_BASE_URL:${mockGenesys.baseUrl}`,
      "--var",
      "GENESYSCLOUD_ALLOW_MUTATIONS:false",
    ],
    {
      cwd: WORKER_DIR,
      env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  proc.stdout.on("data", (d) => {
    logs += d.toString();
  });
  proc.stderr.on("data", (d) => {
    logs += d.toString();
  });

  try {
    // 1. Wait for Worker boot & verify /health + /
    const health = await waitForHealth(baseUrl);
    assert.equal(health.status, "ok");
    assert.equal(health.oauth, true);
    assert.equal(health.configured, true);
    assert.equal(health.mode, "read_only_preview");

    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(await homeRes.text(), new RegExp(`${baseUrl}/mcp`));

    // 2. Unauthenticated /mcp returns 401 with RFC 9728 WWW-Authenticate
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(unauthRes.status, 401);
    const wwwAuth = unauthRes.headers.get("www-authenticate") || "";
    const metaMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
    assert.ok(metaMatch, `Expected resource_metadata in WWW-Authenticate, got: ${wwwAuth}`);

    // 3. RFC 9728 & RFC 8414 discovery metadata (following WWW-Authenticate like real MCP clients)
    const prmRes = await fetch(metaMatch[1]);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, `${baseUrl}/mcp`);

    const asmRes = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    assert.equal(asmRes.status, 200);
    const asm = await asmRes.json();
    assert.equal(asm.authorization_endpoint, `${baseUrl}/authorize`);
    assert.equal(asm.token_endpoint, `${baseUrl}/token`);
    assert.equal(asm.registration_endpoint, `${baseUrl}/register`);
    assert.ok(asm.code_challenge_methods_supported.includes("S256"));

    // 4. Dynamic Client Registration (ChatGPT callback)
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    const regRes = await fetch(`${baseUrl}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "ChatGPT",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regRes.status, 201);
    const client = await regRes.json();
    assert.ok(client.client_id);

    // 5. GET /authorize renders consent screen with no restrictive form-action CSP
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const clientState = "chatgpt-state-e2e-1";
    const jar = new Map();

    const authUrl = new URL(`${baseUrl}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "mcp:tools");
    authUrl.searchParams.set("state", clientState);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", `${baseUrl}/mcp`);

    const consentRes = await fetch(authUrl, { redirect: "manual" });
    assert.equal(consentRes.status, 200);
    mergeCookies(jar, consentRes.headers.getSetCookie?.() || []);
    const csp = consentRes.headers.get("content-security-policy") || "";
    assert.doesNotMatch(csp, /form-action/, "Consent CSP must not restrict form-action redirect chains");
    const consentHtml = await consentRes.text();
    const handleMatch = consentHtml.match(/name="handle" value="([^"]+)"/);
    assert.ok(handleMatch, "Expected OAuth consent handle in HTML form");

    // 6. POST /authorize approves consent and redirects to Genesys Cloud login
    const approveRes = await fetch(`${baseUrl}/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        handle: handleMatch[1],
        decision: "approve",
      }).toString(),
      redirect: "manual",
    });
    assert.equal(approveRes.status, 302);
    mergeCookies(jar, approveRes.headers.getSetCookie?.() || []);
    const genesysRedirect = new URL(approveRes.headers.get("location"));
    assert.equal(genesysRedirect.origin, mockGenesys.baseUrl);
    assert.equal(genesysRedirect.pathname, "/oauth/authorize");
    const upstreamState = genesysRedirect.searchParams.get("state");
    assert.ok(upstreamState);

    // 7. GET /callback (Genesys redirects user back -> Worker completes OAuth -> redirects to ChatGPT)
    const cbUrl = new URL(`${baseUrl}/callback`);
    cbUrl.searchParams.set("code", "mock-genesys-code-123");
    cbUrl.searchParams.set("state", upstreamState);
    const cbRes = await fetch(cbUrl, {
      headers: { Cookie: cookieHeader(jar) },
      redirect: "manual",
    });
    assert.equal(cbRes.status, 302);
    const finalLoc = new URL(cbRes.headers.get("location"));
    assert.equal(`${finalLoc.origin}${finalLoc.pathname}`, redirectUri);
    assert.equal(finalLoc.searchParams.get("state"), clientState);
    const mcpAuthCode = finalLoc.searchParams.get("code");
    assert.ok(mcpAuthCode);

    // 8. POST /token exchanges MCP authorization code + PKCE S256 verifier for Bearer token
    const tokenRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: mcpAuthCode,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${baseUrl}/mcp`,
      }).toString(),
    });
    assert.equal(tokenRes.status, 200);
    const tokens = await tokenRes.json();
    assert.ok(tokens.access_token);
    assert.ok(tokens.refresh_token);

    // 9. Authenticated GET /mcp returns 405 (stateless Streamable HTTP)
    const getMcp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "text/event-stream" },
    });
    assert.equal(getMcp.status, 405);

    // 10. Authenticated POST /mcp tools/list returns all 13 tools with readOnlyHint: true
    const listRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 13);
    for (const t of listJson.result.tools) {
      assert.equal(t.annotations?.readOnlyHint, true);
    }

    // 11. Authenticated tool call forwards user's own Genesys Bearer token to Genesys API
    const divRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "manage_divisions", arguments: { action: "list" } },
      }),
    });
    assert.equal(divRes.status, 200);
    const divJson = await divRes.json();
    assert.notEqual(divJson.result.isError, true);
    const payload = JSON.parse(divJson.result.content[0].text);
    assert.equal(payload.total, 2);
    assert.equal(payload.entities[1].name, "Support");
    assert.ok(mockGenesys.state.apiBearerSeen.includes(`Bearer ${mockGenesys.state.issuedAccessToken}`));

    // 11b. Wrap-up code historical analytics aggregates rank codes with percentages, avg ACW & names
    const wrapRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 110,
        method: "tools/call",
        params: {
          name: "query_historical_analytics",
          arguments: { action: "wrapup_aggregates", mediaType: "voice", topN: 5 },
        },
      }),
    });
    assert.equal(wrapRes.status, 200);
    const wrapJson = await wrapRes.json();
    assert.notEqual(wrapJson.result.isError, true);
    const wrapData = JSON.parse(wrapJson.result.content[0].text);
    assert.equal(wrapData.totalWrapUpSelections, 100);
    assert.equal(wrapData.wrapUpCodes.length, 2);
    assert.equal(wrapData.wrapUpCodes[0].wrapUpCodeName, "Delivery Issue");
    assert.equal(wrapData.wrapUpCodes[0].percentageOfWrapUps, 75);
    assert.equal(wrapData.wrapUpCodes[0].avgAcwSeconds, 25);
    assert.equal(wrapData.wrapUpCodes[1].wrapUpCodeName, "Order Query");
    assert.equal(wrapData.wrapUpCodes[1].percentageOfWrapUps, 25);
    assert.equal(wrapData.wrapUpCodes[1].avgAcwSeconds, 10);
    assert.equal(wrapData.untaggedInteractions.handleCount, 10);

    // 11c. Flexible custom_aggregates supports arbitrary groupBy + metrics with auto name resolution
    const customRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 111,
        method: "tools/call",
        params: {
          name: "query_historical_analytics",
          arguments: {
            action: "custom_aggregates",
            groupBy: ["wrapUpCode"],
            metrics: ["tHandle", "tAcw"],
            mediaType: "voice",
          },
        },
      }),
    });
    assert.equal(customRes.status, 200);
    const customJson = await customRes.json();
    assert.notEqual(customJson.result.isError, true);
    const customData = JSON.parse(customJson.result.content[0].text);
    assert.deepEqual(customData.groupBy, ["wrapUpCode"]);
    assert.deepEqual(customData.metrics, ["tHandle", "tAcw"]);
    const deliveryRow = customData.results.find(
      (r) => r.group?.wrapUpCode === "ffffffff-ffff-ffff-ffff-ffffffffffff"
    );
    assert.equal(deliveryRow?.resolvedNames?.wrapUpCodeName, "Delivery Issue");

    // 12. Read-only guardrail blocks live mutations on Worker
    const mutRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "manage_users",
          arguments: {
            action: "remove_roles",
            userId: "11111111-1111-1111-1111-111111111111",
            grants: [
              {
                roleId: "22222222-2222-2222-2222-222222222222",
                divisionId: "33333333-3333-3333-3333-333333333333",
              },
            ],
            dryRun: false,
          },
        },
      }),
    });
    assert.equal(mutRes.status, 200);
    const mutJson = await mutRes.json();
    assert.equal(mutJson.result.isError, true);
    assert.match(mutJson.result.content[0].text, /GUARDRAIL SAFETY INTERLOCK/);

    // 13. Refresh token works cleanly
    const refreshRes = await fetch(`${baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: client.client_id,
      }).toString(),
    });
    assert.equal(refreshRes.status, 200);
    const refreshed = await refreshRes.json();
    assert.ok(refreshed.access_token);
  } catch (err) {
    err.message = `${err.message}\n--- wrangler dev logs ---\n${logs}`;
    throw err;
  } finally {
    proc.kill("SIGTERM");
    mockGenesys.server.close();
  }
});
