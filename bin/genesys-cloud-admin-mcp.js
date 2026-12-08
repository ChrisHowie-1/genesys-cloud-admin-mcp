#!/usr/bin/env node

/**
 * Genesys Cloud Admin & Operations MCP Server — Node.js CLI Entrypoint
 * Supports local stdio (default) and Streamable HTTP (--http) transports.
 * For zero-install universal remote hosting with Genesys Cloud SSO, see ./cloudflare/
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  SERVER_VERSION,
  createGenesysAdminServer,
  createGenesysClient,
} from "../lib/genesys-core.js";
import {
  applyApiCorsHeaders,
  createOAuthHttpController,
  resolvePublicOrigin,
} from "../lib/oauth-http.js";

// Load local .env file (or explicit --env <path>) if present (never overrides explicitly exported env vars)
(function loadDotEnvIfPresent() {
  const envArgIdx = process.argv.indexOf("--env");
  const customEnv = envArgIdx >= 0 ? process.argv[envArgIdx + 1] : process.env.MCP_ENV_FILE;
  const envPath = path.resolve(process.cwd(), customEnv || ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch {}
})();

const ALLOW_MUTATIONS =
  process.env.GENESYSCLOUD_ALLOW_MUTATIONS === "true" ||
  process.env.GENESYS_ALLOW_MUTATIONS === "true";

const sharedClient = createGenesysClient({
  region: process.env.GENESYSCLOUD_REGION || process.env.GENESYS_REGION || "euw2.pure.cloud",
  clientId: process.env.GENESYSCLOUD_OAUTHCLIENT_ID || process.env.GENESYS_CLIENT_ID || "",
  clientSecret: process.env.GENESYSCLOUD_OAUTHCLIENT_SECRET || process.env.GENESYS_CLIENT_SECRET || "",
  allowMutations: ALLOW_MUTATIONS,
  defaultDivisionId: process.env.GENESYSCLOUD_DEFAULT_DIVISION_ID || process.env.GENESYS_DEFAULT_DIVISION_ID || "",
  webrtcSiteId: process.env.GENESYSCLOUD_WEBRTC_SITE_ID || process.env.GENESYS_WEBRTC_SITE_ID || "",
  webrtcPhoneBaseId: process.env.GENESYSCLOUD_WEBRTC_PHONE_BASE_ID || process.env.GENESYS_WEBRTC_PHONE_BASE_ID || "",
});

function createMcpServer() {
  return createGenesysAdminServer({ client: sharedClient });
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function startHttpServer() {
  const authToken = (process.env.MCP_AUTH_TOKEN || "").trim();
  if (!authToken || authToken.length < 16) {
    console.error("[SECURITY] Refusing to start HTTP mode without MCP_AUTH_TOKEN (minimum 16 characters). Run 'npm run setup' or set MCP_AUTH_TOKEN.");
    process.exit(1);
  }

  const isCloudPlatform = Boolean(process.env.PORT || process.env.RAILWAY_ENVIRONMENT);
  const host =
    process.env.MCP_HOST !== undefined && process.env.MCP_HOST !== ""
      ? process.env.MCP_HOST
      : isCloudPlatform
        ? "0.0.0.0"
        : "127.0.0.1";
  const rawPort =
    process.env.MCP_PORT !== undefined && process.env.MCP_PORT !== ""
      ? process.env.MCP_PORT
      : process.env.PORT !== undefined && process.env.PORT !== ""
        ? process.env.PORT
        : "8788";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`[CONFIG] Invalid MCP_PORT/PORT: ${rawPort}`);
    process.exit(1);
  }

  const publicUrl = (process.env.MCP_PUBLIC_URL || "").trim();
  const oauth = createOAuthHttpController({
    authToken,
    allowMutations: ALLOW_MUTATIONS,
    publicUrl,
  });

  const httpServer = http.createServer(async (req, res) => {
    const reqPath = (req.url || "/").split("?")[0];
    const listenAddr = httpServer.address();
    const listeningPort = typeof listenAddr === "object" && listenAddr ? listenAddr.port : port;

    if (req.method === "GET" && reqPath === "/health") {
      applyApiCorsHeaders(res);
      res.writeHead(200, { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" });
      res.end(
        JSON.stringify({
          status: "ok",
          server: "genesys-cloud-admin",
          version: SERVER_VERSION,
          oauth: true,
          mode: ALLOW_MUTATIONS ? "live_admin" : "read_only_preview",
        })
      );
      return;
    }

    if (await oauth.handleOAuthRoute(req, res, listeningPort)) {
      return;
    }

    if (reqPath !== "/mcp" && reqPath !== "/mcp/") {
      applyApiCorsHeaders(res);
      res.writeHead(404, { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" });
      res.end(
        JSON.stringify({
          error: "Not found. Use /mcp for MCP requests, /.well-known/oauth-protected-resource for OAuth discovery, or /health for status.",
        })
      );
      return;
    }

    applyApiCorsHeaders(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const origin = resolvePublicOrigin(req, listeningPort, publicUrl);
    const authResult = oauth.verifyBearerRequest(req, origin);
    if (!authResult.ok) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": oauth.buildWwwAuthenticate(origin),
      });
      res.end(
        JSON.stringify({
          error: "Unauthorized. Complete OAuth 2.1 authorization or provide Authorization: Bearer <MCP_AUTH_TOKEN>.",
        })
      );
      return;
    }

    if (req.method === "GET") {
      res.writeHead(405, {
        "Content-Type": "application/json",
        Allow: "POST, DELETE, OPTIONS",
      });
      res.end(JSON.stringify({ error: "Method Not Allowed. This stateless MCP endpoint accepts POST requests." }));
      return;
    }

    let parsedBody;
    if (req.method === "POST") {
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        const status = err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message === "PAYLOAD_TOO_LARGE" ? "Request body too large" : "Invalid JSON body" }));
        return;
      }
    }

    const mcpServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `MCP HTTP Error: ${err.message}` }));
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  console.error(`[INIT] Genesys Cloud Admin MCP Server (Streamable HTTP + OAuth 2.1 v${SERVER_VERSION}) listening on http://${host}:${actualPort}/mcp`);
  const safeRailwayDomain = (process.env.RAILWAY_PUBLIC_DOMAIN || "").trim();
  if (/^[a-z0-9.-]+$/i.test(safeRailwayDomain)) {
    console.error(`[INIT] Railway public endpoint: https://${safeRailwayDomain}/mcp`);
  }

  const shutdown = () => {
    httpServer.close(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const useHttp = process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http";
if (useHttp) {
  await startHttpServer();
} else {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[INIT] Genesys Cloud Admin MCP Server (stdio v${SERVER_VERSION}) running.`);
}
