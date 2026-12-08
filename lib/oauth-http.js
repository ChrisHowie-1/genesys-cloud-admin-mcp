/**
 * Zero-dependency OAuth 2.1 + PKCE (S256) + Dynamic Client Registration (RFC 7591)
 * & Protected Resource Metadata (RFC 9728 / RFC 8414) for Remote Streamable HTTP MCP.
 *
 * Enables native ChatGPT (Web & Desktop) and Claude Web custom MCP connectors while
 * preserving backwards-compatible static Bearer authentication (MCP_AUTH_TOKEN).
 *
 * Security properties:
 *  - Fail-closed: requires MCP_AUTH_TOKEN (>= 16 chars)
 *  - Stateless HMAC-SHA256 tokens derived from MCP_AUTH_TOKEN (survive restarts;
 *    rotating MCP_AUTH_TOKEN immediately revokes all issued OAuth tokens)
 *  - Strict PKCE S256 required on all authorization_code grants
 *  - Strict redirect_uri validation (HTTPS or loopback HTTP only; exact match)
 *  - Single-use authorization codes (120s TTL) & anti-CSRF form transaction tokens
 *  - Sliding-window brute-force rate limit on passcode approval
 */

import crypto from "node:crypto";

const ACCESS_TOKEN_TTL_SEC = 12 * 60 * 60; // 12 hours
const REFRESH_TOKEN_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const AUTH_CODE_TTL_MS = 120 * 1000; // 2 minutes
const PENDING_TX_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CLIENTS = 200;
const MAX_PENDING_TX = 200;
const MAX_AUTH_CODES = 200;
const MAX_FAILED_ATTEMPTS_PER_MIN = 10;
const MAX_BODY_BYTES = 64 * 1024;
const VALID_HOST_RE = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i;
const VALID_PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const h1 = crypto.createHash("sha256").update(a).digest();
  const h2 = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(h1, h2);
}

function deriveKey(secret, purpose) {
  return crypto.createHmac("sha256", secret).update(purpose).digest();
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeResourceUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export function isAllowedRedirectUri(raw) {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.hash) return false;
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

function isLoopbackRemoteAddress(addr) {
  const ip = String(addr || "").toLowerCase();
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

export function resolvePublicOrigin(req, fallbackPort, explicitPublicUrl = "") {
  const configured = String(explicitPublicUrl || "").trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed override and fall back to request headers
    }
  }

  const trustForwarded =
    process.env.MCP_TRUST_PROXY === "true" ||
    Boolean(process.env.RAILWAY_ENVIRONMENT) ||
    isLoopbackRemoteAddress(req.socket?.remoteAddress);
  const railwayDomain = String(process.env.RAILWAY_PUBLIC_DOMAIN || "").trim();
  const rawHost = String(
    (trustForwarded ? req.headers["x-forwarded-host"] : "") ||
      req.headers.host ||
      (VALID_HOST_RE.test(railwayDomain) ? railwayDomain : "")
  )
    .split(",")[0]
    .trim();
  const safeHost = VALID_HOST_RE.test(rawHost) ? rawHost : `127.0.0.1:${fallbackPort}`;

  const rawProto = String((trustForwarded ? req.headers["x-forwarded-proto"] : "") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  let proto;
  if (rawProto === "https" || rawProto === "http") {
    proto = rawProto;
  } else {
    const hostOnly = safeHost.startsWith("[")
      ? safeHost.slice(0, safeHost.indexOf("]") + 1)
      : safeHost.split(":")[0];
    proto = isLoopbackHostname(hostOnly) ? "http" : "https";
  }

  return `${proto}://${safeHost}`;
}

export function applyApiCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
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
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseParamsBody(rawText, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("application/json")) {
    let parsed;
    try {
      parsed = rawText.trim() ? JSON.parse(rawText) : {};
    } catch {
      throw new Error("INVALID_BODY");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("INVALID_BODY");
    }
    return parsed;
  }
  const params = new URLSearchParams(rawText);
  const out = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function parseBasicClientAuth(authHeader) {
  if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Basic ")) {
    return null;
  }
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    return null;
  }
}

function setBounded(map, key, value, maxSize) {
  if (map.size >= maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

function renderAuthorizeHtml({ txId, clientName, redirectHost, allowMutations, errorMessage = "" }) {
  const modeBadge = allowMutations
    ? '<span class="badge warn">Live Admin Mode (Writes Enabled)</span>'
    : '<span class="badge safe">Read-Only &amp; Preview Mode</span>';
  const errHtml = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Genesys Cloud Admin MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; max-width: 440px; width: 100%; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
  p { margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.5; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; margin-bottom: 18px; font-size: 13px; }
  .meta div { margin: 4px 0; }
  .meta strong { color: #f8fafc; }
  .badge { display: inline-block; padding: 3px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-top: 6px; }
  .badge.safe { background: #064e3b; color: #6ee7b7; border: 1px solid #059669; }
  .badge.warn { background: #78350f; color: #fde68a; border: 1px solid #d97706; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; color: #f1f5f9; }
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 14px; margin-bottom: 16px; }
  input[type="password"]:focus { outline: 2px solid #38bdf8; border-color: #38bdf8; }
  .error { background: #7f1d1d; border: 1px solid #dc2626; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 11px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .btn-primary { background: #0284c7; color: #fff; }
  .btn-primary:hover { background: #0369a1; }
  .btn-secondary { background: #334155; color: #e2e8f0; }
  .btn-secondary:hover { background: #475569; }
  .hint { font-size: 12px; color: #94a3b8; margin-top: 14px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Authorize Genesys Cloud Connector</h1>
    <p>An AI app is requesting access to your Genesys Cloud Admin MCP server.</p>
    <div class="meta">
      <div><strong>App:</strong> ${escapeHtml(clientName)}</div>
      <div><strong>Callback Host:</strong> ${escapeHtml(redirectHost)}</div>
      <div>${modeBadge}</div>
    </div>
    ${errHtml}
    <form method="POST" action="/oauth/authorize" autocomplete="off">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <label for="passcode">Connector Passcode</label>
      <input id="passcode" name="passcode" type="password" placeholder="Paste MCP_AUTH_TOKEN from npm run setup" autocomplete="off" autofocus>
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-secondary">Cancel</button>
        <button type="submit" name="decision" value="approve" class="btn-primary">Authorize</button>
      </div>
    </form>
    <p class="hint">Your passcode is the <code>MCP_AUTH_TOKEN</code> generated when you ran <code>npm run setup</code>.</p>
  </main>
</body>
</html>`;
}

export function createOAuthHttpController({
  authToken,
  allowMutations = false,
  publicUrl = "",
}) {
  const accessKey = deriveKey(authToken, "genesys-mcp-oauth-access-v1");
  const refreshKey = deriveKey(authToken, "genesys-mcp-oauth-refresh-v1");

  const registeredClients = new Map();
  const pendingTx = new Map();
  const authCodes = new Map();
  const failedAttempts = [];

  function pruneExpired(now = Date.now()) {
    for (const [k, v] of pendingTx.entries()) {
      if (v.expiresAt <= now) pendingTx.delete(k);
    }
    for (const [k, v] of authCodes.entries()) {
      if (v.expiresAt <= now) authCodes.delete(k);
    }
    while (failedAttempts.length && now - failedAttempts[0] > 60_000) {
      failedAttempts.shift();
    }
  }

  function mintToken(kind, claims) {
    const key = kind === "at" ? accessKey : refreshKey;
    const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    const sigB64 = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
    return `gcmcp_${kind}_${payloadB64}.${sigB64}`;
  }

  function verifySignedToken(token, kind, expectedOrigin = "") {
    const prefix = `gcmcp_${kind}_`;
    if (typeof token !== "string" || !token.startsWith(prefix)) return null;
    const body = token.slice(prefix.length);
    const dot = body.indexOf(".");
    if (dot <= 0) return null;
    const payloadB64 = body.slice(0, dot);
    const sigB64 = body.slice(dot + 1);
    const key = kind === "at" ? accessKey : refreshKey;
    const expectedSig = crypto.createHmac("sha256", key).update(payloadB64).digest("base64url");
    if (!timingSafeEqualStr(sigB64, expectedSig)) return null;

    let claims;
    try {
      claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      return null;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!claims || claims.typ !== kind || typeof claims.exp !== "number" || claims.exp <= nowSec) {
      return null;
    }
    if (expectedOrigin && claims.aud) {
      const normAud = normalizeResourceUrl(claims.aud);
      const normOrigin = normalizeResourceUrl(expectedOrigin);
      if (normAud !== normOrigin && normAud !== `${normOrigin}/mcp`) {
        return null;
      }
    }
    return claims;
  }

  function verifyBearerRequest(req, origin) {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      return { ok: false };
    }
    const provided = authHeader.slice(7).trim();
    if (!provided) return { ok: false };

    if (timingSafeEqualStr(provided, authToken)) {
      return { ok: true, mode: "static" };
    }

    const claims = verifySignedToken(provided, "at", origin);
    if (claims) {
      return { ok: true, mode: "oauth", claims };
    }

    return { ok: false };
  }

  function buildWwwAuthenticate(origin) {
    return `Bearer realm="genesys-cloud-admin-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
  }

  function verifyClientCredentials(clientId, clientSecret) {
    const client = registeredClients.get(clientId);
    if (!client) return { found: false, ok: false };
    if (client.tokenEndpointAuthMethod === "none") {
      return { found: true, ok: true, client };
    }
    if (!clientSecret || !client.clientSecretHash) {
      return { found: true, ok: false, client };
    }
    const providedHash = crypto.createHash("sha256").update(clientSecret).digest("hex");
    return {
      found: true,
      ok: timingSafeEqualStr(providedHash, client.clientSecretHash),
      client,
    };
  }

  async function handleOAuthRoute(req, res, fallbackPort) {
    const urlObj = new URL(req.url || "/", "http://localhost");
    const reqPath = urlObj.pathname;
    const origin = resolvePublicOrigin(req, fallbackPort, publicUrl);

    // 1. RFC 9728 Protected Resource Metadata
    if (
      reqPath === "/.well-known/oauth-protected-resource" ||
      reqPath === "/.well-known/oauth-protected-resource/mcp"
    ) {
      applyApiCorsHeaders(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
      });
      return true;
    }

    // 2. RFC 8414 Authorization Server Metadata (+ OIDC discovery alias)
    if (
      reqPath === "/.well-known/oauth-authorization-server" ||
      reqPath === "/.well-known/oauth-authorization-server/mcp" ||
      reqPath === "/.well-known/openid-configuration"
    ) {
      applyApiCorsHeaders(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return true;
      }
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp:tools"],
        client_id_metadata_document_supported: false,
      });
      return true;
    }

    // 3. RFC 7591 Dynamic Client Registration
    if (reqPath === "/oauth/register") {
      applyApiCorsHeaders(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "invalid_request", error_description: "Use POST for client registration." });
        return true;
      }

      let body;
      try {
        const raw = await readRawBody(req);
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch (err) {
        sendJson(res, err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          error: "invalid_client_metadata",
          error_description: "Invalid JSON registration payload.",
        });
        return true;
      }

      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (redirectUris.length === 0 || redirectUris.length > 10 || !redirectUris.every(isAllowedRedirectUri)) {
        sendJson(res, 400, {
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be a non-empty list of HTTPS or localhost callback URLs.",
        });
        return true;
      }

      const requestedAuth = body.token_endpoint_auth_method || "none";
      if (!["none", "client_secret_post", "client_secret_basic"].includes(requestedAuth)) {
        sendJson(res, 400, {
          error: "invalid_client_metadata",
          error_description: "Unsupported token_endpoint_auth_method.",
        });
        return true;
      }

      const clientId = `gcmcp_cli_${crypto.randomBytes(16).toString("hex")}`;
      const clientName = String(body.client_name || "MCP Client").trim().slice(0, 100) || "MCP Client";
      const clientSecret = requestedAuth === "none" ? undefined : crypto.randomBytes(24).toString("base64url");
      const clientSecretHash = clientSecret
        ? crypto.createHash("sha256").update(clientSecret).digest("hex")
        : null;

      setBounded(
        registeredClients,
        clientId,
        {
          clientId,
          clientName,
          redirectUris: [...redirectUris],
          tokenEndpointAuthMethod: requestedAuth,
          clientSecretHash,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        MAX_CLIENTS
      );

      const response = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: requestedAuth,
      };
      if (clientSecret) {
        response.client_secret = clientSecret;
        response.client_secret_expires_at = 0;
      }
      sendJson(res, 201, response);
      return true;
    }

    // 4. OAuth 2.1 Authorization Endpoint (GET approval UI / POST approval submission)
    if (reqPath === "/oauth/authorize") {
      pruneExpired();

      const buildHtmlHeaders = (redirectOrigin = "") => {
        const safeOrigin = /^https?:\/\/(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(redirectOrigin)
          ? ` ${redirectOrigin}`
          : "";
        return {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${safeOrigin}; frame-ancestors 'none'`,
        };
      };

      if (req.method === "GET") {
        const clientId = urlObj.searchParams.get("client_id") || "";
        const redirectUri = urlObj.searchParams.get("redirect_uri") || "";
        const responseType = urlObj.searchParams.get("response_type") || "";
        const codeChallenge = urlObj.searchParams.get("code_challenge") || "";
        const codeChallengeMethod = urlObj.searchParams.get("code_challenge_method") || "";
        const state = urlObj.searchParams.get("state") || "";
        const scope = (urlObj.searchParams.get("scope") || "mcp:tools").trim().slice(0, 120);
        const resource = normalizeResourceUrl(urlObj.searchParams.get("resource") || "");

        const client = registeredClients.get(clientId);
        if (!client || !client.redirectUris.includes(redirectUri)) {
          sendJson(res, 400, {
            error: "invalid_request",
            error_description: "Unknown client_id or unregistered redirect_uri.",
          });
          return true;
        }

        const redirectError = (code, description) => {
          const target = new URL(redirectUri);
          target.searchParams.set("error", code);
          target.searchParams.set("error_description", description);
          if (state) target.searchParams.set("state", state);
          res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
          res.end();
        };

        if (responseType !== "code") {
          redirectError("unsupported_response_type", "Only response_type=code is supported.");
          return true;
        }
        if (codeChallengeMethod !== "S256" || !VALID_PKCE_CHALLENGE_RE.test(codeChallenge)) {
          redirectError("invalid_request", "PKCE S256 code_challenge is required.");
          return true;
        }
        if (resource && resource !== origin && resource !== `${origin}/mcp`) {
          redirectError("invalid_target", "Requested resource does not match this MCP server.");
          return true;
        }

        const txId = crypto.randomBytes(24).toString("hex");
        const parsedRedirect = new URL(redirectUri);
        const redirectHost = parsedRedirect.host;
        const redirectOrigin = parsedRedirect.origin;
        setBounded(
          pendingTx,
          txId,
          {
            clientId,
            clientName: client.clientName,
            redirectUri,
            redirectHost,
            redirectOrigin,
            codeChallenge,
            state,
            scope: scope || "mcp:tools",
            resource: resource || `${origin}/mcp`,
            expiresAt: Date.now() + PENDING_TX_TTL_MS,
          },
          MAX_PENDING_TX
        );

        res.writeHead(200, buildHtmlHeaders(redirectOrigin));
        res.end(
          renderAuthorizeHtml({
            txId,
            clientName: client.clientName,
            redirectHost,
            allowMutations,
          })
        );
        return true;
      }

      if (req.method === "POST") {
        let params;
        try {
          const raw = await readRawBody(req);
          params = parseParamsBody(raw, req.headers["content-type"]);
        } catch {
          sendJson(res, 400, { error: "invalid_request", error_description: "Invalid authorization submission." });
          return true;
        }

        const txId = String(params.tx || "");
        const tx = pendingTx.get(txId);
        if (!tx || tx.expiresAt <= Date.now()) {
          pendingTx.delete(txId);
          sendJson(res, 400, {
            error: "invalid_request",
            error_description: "Authorization session expired. Please restart connection from your AI app.",
          });
          return true;
        }

        if (params.decision === "deny") {
          pendingTx.delete(txId);
          const target = new URL(tx.redirectUri);
          target.searchParams.set("error", "access_denied");
          target.searchParams.set("error_description", "User declined authorization.");
          if (tx.state) target.searchParams.set("state", tx.state);
          res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
          res.end();
          return true;
        }

        if (failedAttempts.length >= MAX_FAILED_ATTEMPTS_PER_MIN) {
          res.writeHead(429, buildHtmlHeaders(tx.redirectOrigin));
          res.end(
            renderAuthorizeHtml({
              txId,
              clientName: tx.clientName,
              redirectHost: tx.redirectHost,
              allowMutations,
              errorMessage: "Too many invalid passcode attempts. Wait 60 seconds and try again.",
            })
          );
          return true;
        }

        const passcode = String(params.passcode || "").trim();
        if (!timingSafeEqualStr(passcode, authToken)) {
          failedAttempts.push(Date.now());
          res.writeHead(401, buildHtmlHeaders(tx.redirectOrigin));
          res.end(
            renderAuthorizeHtml({
              txId,
              clientName: tx.clientName,
              redirectHost: tx.redirectHost,
              allowMutations,
              errorMessage: "Invalid passcode. Paste the exact MCP_AUTH_TOKEN from npm run setup.",
            })
          );
          return true;
        }

        pendingTx.delete(txId);
        const code = crypto.randomBytes(32).toString("base64url");
        setBounded(
          authCodes,
          code,
          {
            clientId: tx.clientId,
            redirectUri: tx.redirectUri,
            codeChallenge: tx.codeChallenge,
            scope: tx.scope,
            resource: tx.resource,
            expiresAt: Date.now() + AUTH_CODE_TTL_MS,
          },
          MAX_AUTH_CODES
        );

        const target = new URL(tx.redirectUri);
        target.searchParams.set("code", code);
        if (tx.state) target.searchParams.set("state", tx.state);
        res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
        res.end();
        return true;
      }

      sendJson(res, 405, { error: "invalid_request", error_description: "Use GET or POST on /oauth/authorize." });
      return true;
    }

    // 5. OAuth 2.1 Token Endpoint (authorization_code + refresh_token)
    if (reqPath === "/oauth/token") {
      applyApiCorsHeaders(res);
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "invalid_request", error_description: "Use POST on /oauth/token." });
        return true;
      }

      pruneExpired();

      let params;
      try {
        const raw = await readRawBody(req);
        params = parseParamsBody(raw, req.headers["content-type"]);
      } catch (err) {
        sendJson(res, err.message === "PAYLOAD_TOO_LARGE" ? 413 : 400, {
          error: "invalid_request",
          error_description: "Malformed token request body.",
        });
        return true;
      }

      const basicAuth = parseBasicClientAuth(req.headers.authorization);
      const clientId = String(basicAuth?.clientId || params.client_id || "").trim();
      const clientSecret = String(basicAuth?.clientSecret || params.client_secret || "");
      const grantType = String(params.grant_type || "");

      if (grantType === "authorization_code") {
        const code = String(params.code || "");
        const redirectUri = String(params.redirect_uri || "");
        const codeVerifier = String(params.code_verifier || "");
        const resource = normalizeResourceUrl(params.resource || "");

        const record = authCodes.get(code);
        authCodes.delete(code); // Always single-use
        if (!record || record.expiresAt <= Date.now()) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
          return true;
        }
        if (clientId !== record.clientId || redirectUri !== record.redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id or redirect_uri mismatch." });
          return true;
        }
        if (resource && normalizeResourceUrl(record.resource) !== resource && resource !== origin) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "resource mismatch." });
          return true;
        }

        const credCheck = verifyClientCredentials(clientId, clientSecret);
        if (!credCheck.ok) {
          sendJson(res, 401, { error: "invalid_client", error_description: "Client authentication failed." });
          return true;
        }

        if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Invalid PKCE code_verifier." });
          return true;
        }
        const computedChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
        if (!timingSafeEqualStr(computedChallenge, record.codeChallenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed." });
          return true;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const authMethod = credCheck.client?.tokenEndpointAuthMethod || "none";
        const aud = record.resource || `${origin}/mcp`;
        const accessToken = mintToken("at", {
          typ: "at",
          sub: "genesys-cloud-admin-mcp",
          cid: clientId,
          aud,
          scp: record.scope,
          iat: nowSec,
          exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        });
        const refreshToken = mintToken("rt", {
          typ: "rt",
          sub: "genesys-cloud-admin-mcp",
          cid: clientId,
          auth: authMethod,
          aud,
          scp: record.scope,
          iat: nowSec,
          exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: refreshToken,
          scope: record.scope,
        });
        return true;
      }

      if (grantType === "refresh_token") {
        const incomingRefresh = String(params.refresh_token || "");
        const claims = verifySignedToken(incomingRefresh, "rt", origin);
        if (!claims) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "Refresh token is invalid or expired." });
          return true;
        }
        if (clientId && clientId !== claims.cid) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "client_id does not match refresh token." });
          return true;
        }

        const credCheck = verifyClientCredentials(claims.cid, clientSecret);
        if (credCheck.found && !credCheck.ok) {
          sendJson(res, 401, { error: "invalid_client", error_description: "Client authentication failed." });
          return true;
        }
        if (!credCheck.found && claims.auth !== "none") {
          sendJson(res, 401, {
            error: "invalid_client",
            error_description: "Confidential client session expired after server restart. Please reconnect.",
          });
          return true;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const accessToken = mintToken("at", {
          typ: "at",
          sub: claims.sub,
          cid: claims.cid,
          aud: claims.aud || `${origin}/mcp`,
          scp: claims.scp || "mcp:tools",
          iat: nowSec,
          exp: nowSec + ACCESS_TOKEN_TTL_SEC,
        });
        const refreshToken = mintToken("rt", {
          typ: "rt",
          sub: claims.sub,
          cid: claims.cid,
          auth: claims.auth || "none",
          aud: claims.aud || `${origin}/mcp`,
          scp: claims.scp || "mcp:tools",
          iat: nowSec,
          exp: nowSec + REFRESH_TOKEN_TTL_SEC,
        });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SEC,
          refresh_token: refreshToken,
          scope: claims.scp || "mcp:tools",
        });
        return true;
      }

      sendJson(res, 400, {
        error: "unsupported_grant_type",
        error_description: "Supported grant_types: authorization_code, refresh_token.",
      });
      return true;
    }

    return false;
  }

  return {
    handleOAuthRoute,
    verifyBearerRequest,
    buildWwwAuthenticate,
  };
}
