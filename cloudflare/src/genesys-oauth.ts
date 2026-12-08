import {
  AuthorizationError,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { SERVER_VERSION } from "../../lib/genesys-core.js";
import type { GenesysAuthProps, WorkerEnv } from "./types.js";

const VALID_REGION_RE = /^[a-z0-9.-]+$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeHtml(str: unknown): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function encodeBasicAuth(clientId: string, clientSecret: string): string {
  const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `Basic ${btoa(binary)}`;
}

export function resolveGenesysRegion(env: WorkerEnv): string {
  const raw = String(env.GENESYSCLOUD_REGION || "euw2.pure.cloud").trim().toLowerCase();
  if (!VALID_REGION_RE.test(raw)) {
    throw new Error("Invalid GENESYSCLOUD_REGION configuration.");
  }
  return raw;
}

export function resolveGenesysEndpoints(env: WorkerEnv, region: string): {
  loginBase: string;
  apiBase: string;
} {
  const mockBase = String(env.GENESYSCLOUD_TEST_MOCK_BASE_URL || "").trim();
  if (mockBase) {
    try {
      const parsed = new URL(mockBase);
      if (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1") {
        const clean = parsed.origin;
        return { loginBase: clean, apiBase: clean };
      }
    } catch {
      // Ignore invalid mock override
    }
  }
  return {
    loginBase: `https://login.${region}`,
    apiBase: `https://api.${region}`,
  };
}

export async function refreshGenesysAccessToken(
  env: WorkerEnv,
  region: string,
  refreshToken: string
): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number } | null> {
  if (!refreshToken || !env.GENESYSCLOUD_OAUTH_CLIENT_ID || !env.GENESYSCLOUD_OAUTH_CLIENT_SECRET) {
    return null;
  }
  const { loginBase } = resolveGenesysEndpoints(env, region);
  const res = await fetch(`${loginBase}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: encodeBasicAuth(
        env.GENESYSCLOUD_OAUTH_CLIENT_ID,
        env.GENESYSCLOUD_OAUTH_CLIENT_SECRET
      ),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });

  if (!res.ok) return null;
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) return null;
  const ttlMs = Math.max(60, Number(data.expires_in || 3600)) * 1000;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + ttlMs,
  };
}

function parseAllowedOrgIds(raw?: string): Set<string> | null {
  const cleaned = String(raw || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => UUID_RE.test(s));
  return cleaned.length > 0 ? new Set(cleaned) : null;
}

function renderLandingPage(origin: string, region: string, allowMutations: boolean): string {
  const mcpUrl = `${origin}/mcp`;
  const modeLabel = allowMutations
    ? "Live Admin Mode (Write actions enabled with dry-run previews)"
    : "Read-Only & Preview Mode (Safe auditing & dry-run previews only)";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Genesys Cloud Admin MCP</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; max-width: 560px; width: 100%; padding: 32px; box-shadow: 0 24px 60px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 8px; font-size: 22px; color: #f8fafc; }
  p { margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.6; }
  .url-box { background: #0f172a; border: 1px solid #38bdf8; border-radius: 10px; padding: 14px 16px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; color: #7dd3fc; word-break: break-all; margin: 16px 0; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 14px 16px; font-size: 13px; margin-bottom: 18px; }
  .meta div { margin: 5px 0; }
  ol { margin: 0; padding-left: 20px; color: #cbd5e1; font-size: 14px; line-height: 1.7; }
  strong { color: #f8fafc; }
</style>
</head>
<body>
  <main class="card">
    <h1>Genesys Cloud Admin MCP Server</h1>
    <p>Connect ChatGPT, Claude, Cursor, VS Code, or Codex directly to Genesys Cloud using your normal Genesys Cloud sign-in — no installs, no tunnels, and no shared secrets.</p>
    <div class="url-box">${escapeHtml(mcpUrl)}</div>
    <div class="meta">
      <div><strong>Region:</strong> ${escapeHtml(region)}</div>
      <div><strong>Safety Mode:</strong> ${escapeHtml(modeLabel)}</div>
      <div><strong>Version:</strong> v${escapeHtml(SERVER_VERSION)}</div>
    </div>
    <ol>
      <li>Paste the URL above into your AI app's MCP / Plugins settings (choose <strong>OAuth</strong>).</li>
      <li>Sign in with your own <strong>Genesys Cloud</strong> account when prompted.</li>
      <li>Your AI assistant only has the exact permissions your Genesys Cloud role already allows.</li>
    </ol>
  </main>
</body>
</html>`;
}

function renderConsentPage(opts: {
  handle: string;
  clientName: string;
  clientDomain?: string;
  redirectHost: string;
  region: string;
  allowMutations: boolean;
}): string {
  const badge = opts.allowMutations
    ? '<span class="badge warn">Live Admin Mode (Writes Enabled)</span>'
    : '<span class="badge safe">Read-Only &amp; Preview Mode</span>';

  const domainRow = opts.clientDomain
    ? `<div><strong>Verified Client Domain:</strong> ${escapeHtml(opts.clientDomain)}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect to Genesys Cloud</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; box-sizing: border-box; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; max-width: 460px; width: 100%; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 8px; font-size: 20px; color: #f8fafc; }
  p { margin: 0 0 16px; color: #cbd5e1; font-size: 14px; line-height: 1.5; }
  .meta { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 12px 14px; margin-bottom: 20px; font-size: 13px; }
  .meta div { margin: 5px 0; }
  .meta strong { color: #f8fafc; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-top: 6px; }
  .badge.safe { background: #064e3b; color: #6ee7b7; border: 1px solid #059669; }
  .badge.warn { background: #78350f; color: #fde68a; border: 1px solid #d97706; }
  .actions { display: flex; gap: 10px; }
  button { flex: 1; padding: 12px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .btn-primary { background: #0284c7; color: #fff; }
  .btn-primary:hover { background: #0369a1; }
  .btn-secondary { background: #334155; color: #e2e8f0; }
  .btn-secondary:hover { background: #475569; }
  .hint { font-size: 12px; color: #94a3b8; margin-top: 14px; }
</style>
</head>
<body>
  <main class="card">
    <h1>Connect Genesys Cloud</h1>
    <p>An AI application is requesting access to Genesys Cloud tools using your own Genesys Cloud account.</p>
    <div class="meta">
      <div><strong>Application:</strong> ${escapeHtml(opts.clientName)}</div>
      ${domainRow}
      <div><strong>Callback Host:</strong> ${escapeHtml(opts.redirectHost)}</div>
      <div><strong>Genesys Region:</strong> ${escapeHtml(opts.region)}</div>
      <div>${badge}</div>
    </div>
    <form method="POST" action="/authorize">
      <input type="hidden" name="handle" value="${escapeHtml(opts.handle)}">
      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-secondary">Cancel</button>
        <button type="submit" name="decision" value="approve" class="btn-primary">Sign in with Genesys Cloud</button>
      </div>
    </form>
    <p class="hint">You will be redirected to Genesys Cloud to sign in. Only permissions assigned to your own Genesys account will be accessible.</p>
  </main>
</body>
</html>`;
}

function renderErrorPage(title: string, message: string, status = 400): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .card { background: #1e293b; border: 1px solid #dc2626; border-radius: 14px; max-width: 460px; width: 100%; padding: 28px; }
  h1 { margin: 0 0 10px; font-size: 20px; color: #fecaca; }
  p { margin: 0; color: #cbd5e1; font-size: 14px; line-height: 1.6; }
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

export const defaultAuthHandler: ExportedHandler<WorkerEnv> = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const region = resolveGenesysRegion(env);
    const allowMutations = env.GENESYSCLOUD_ALLOW_MUTATIONS === "true";

    // Health check endpoint
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json(
        {
          status: "ok",
          server: "genesys-cloud-admin-cloudflare",
          version: SERVER_VERSION,
          region,
          oauth: true,
          configured: Boolean(
            env.GENESYSCLOUD_OAUTH_CLIENT_ID && env.GENESYSCLOUD_OAUTH_CLIENT_SECRET
          ),
          mode: allowMutations ? "live_admin" : "read_only_preview",
        },
        {
          headers: {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        }
      );
    }

    // Colleague-friendly landing page
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(renderLandingPage(url.origin, region, allowMutations), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        },
      });
    }

    // Step 1: OAuth 2.1 Authorization Endpoint (GET consent screen)
    if (url.pathname === "/authorize" && request.method === "GET") {
      if (!env.GENESYSCLOUD_OAUTH_CLIENT_ID || !env.GENESYSCLOUD_OAUTH_CLIENT_SECRET) {
        return renderErrorPage(
          "Server Not Configured",
          "Set GENESYSCLOUD_OAUTH_CLIENT_ID and GENESYSCLOUD_OAUTH_CLIENT_SECRET via 'wrangler secret put' before connecting.",
          503
        );
      }

      let authRequest;
      try {
        authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Invalid OAuth authorization request.";
        return renderErrorPage("Invalid Authorization Request", msg, 400);
      }

      const consent = await env.OAUTH_PROVIDER.describeConsent(authRequest);
      const tx = await env.OAUTH_PROVIDER.beginConsent(authRequest);
      const redirectHost = (() => {
        try {
          return new URL(consent.redirectUri).host || consent.redirectUri;
        } catch {
          return consent.redirectUri;
        }
      })();

      const headers = new Headers(tx.headers);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      // Intentionally omit form-action so Chromium never blocks cross-origin OAuth redirect chains
      headers.set(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
      );

      return new Response(
        renderConsentPage({
          handle: tx.handle,
          clientName: consent.clientName,
          clientDomain: consent.clientDomain,
          redirectHost,
          region,
          allowMutations,
        }),
        { status: 200, headers }
      );
    }

    // Step 2: OAuth 2.1 Authorization Endpoint (POST consent decision -> redirect to Genesys Cloud login)
    if (url.pathname === "/authorize" && request.method === "POST") {
      if (!env.GENESYSCLOUD_OAUTH_CLIENT_ID || !env.GENESYSCLOUD_OAUTH_CLIENT_SECRET) {
        return renderErrorPage(
          "Server Not Configured",
          "Genesys Cloud OAuth client secrets are not configured on this Worker.",
          503
        );
      }

      const form = await request.formData();
      const handle = String(form.get("handle") || "");
      const decision = String(form.get("decision") || "");

      try {
        if (decision === "deny") {
          const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle, {
            description: "User cancelled Genesys Cloud authorization.",
          });
          return new Response(null, { status: 302, headers: denied.headers });
        }

        const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
        const upstream = await env.OAUTH_PROVIDER.beginUpstream(approved.request, {
          data: { region },
          headers: approved.headers,
        });

        const { loginBase } = resolveGenesysEndpoints(env, region);
        const callbackUrl = `${url.origin}/callback`;
        const genesysAuthUrl = new URL(`${loginBase}/oauth/authorize`);
        genesysAuthUrl.searchParams.set("response_type", "code");
        genesysAuthUrl.searchParams.set("client_id", env.GENESYSCLOUD_OAUTH_CLIENT_ID);
        genesysAuthUrl.searchParams.set("redirect_uri", callbackUrl);
        genesysAuthUrl.searchParams.set("state", upstream.state);

        const headers = new Headers(upstream.headers);
        headers.set("Location", genesysAuthUrl.toString());
        return new Response(null, { status: 302, headers });
      } catch (err) {
        if (err instanceof AuthorizationError) {
          return renderErrorPage("Authorization Session Expired", err.message, 400);
        }
        const msg = err instanceof Error ? err.message : "Authorization failed.";
        return renderErrorPage("Authorization Error", msg, 400);
      }
    }

    // Step 3: Genesys Cloud OAuth Callback (GET /callback)
    if (url.pathname === "/callback" && request.method === "GET") {
      let resumed;
      try {
        resumed = await env.OAUTH_PROVIDER.finishUpstream<{ region?: string }>(request);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Invalid or expired login state.";
        return renderErrorPage("Sign-In Session Expired", msg, 400);
      }

      const genesysError = url.searchParams.get("error");
      if (genesysError) {
        const desc = url.searchParams.get("error_description") || "Genesys Cloud sign-in was cancelled or denied.";
        const redirectUrl = authorizationErrorRedirect(
          resumed.request,
          genesysError === "access_denied" ? "access_denied" : "server_error",
          desc
        );
        const headers = new Headers(resumed.headers);
        headers.set("Location", redirectUrl);
        return new Response(null, { status: 302, headers });
      }

      const code = url.searchParams.get("code") || "";
      if (!code) {
        return renderErrorPage("Missing Authorization Code", "Genesys Cloud did not return an authorization code.", 400);
      }

      const activeRegion =
        resumed.data?.region && VALID_REGION_RE.test(resumed.data.region)
          ? resumed.data.region
          : region;
      const { loginBase, apiBase } = resolveGenesysEndpoints(env, activeRegion);
      const callbackUrl = `${url.origin}/callback`;

      // Exchange Genesys authorization code for the user's own Genesys access & refresh tokens
      const tokenRes = await fetch(`${loginBase}/oauth/token`, {
        method: "POST",
        headers: {
          Authorization: encodeBasicAuth(
            env.GENESYSCLOUD_OAUTH_CLIENT_ID,
            env.GENESYSCLOUD_OAUTH_CLIENT_SECRET
          ),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: callbackUrl,
        }).toString(),
      });

      if (!tokenRes.ok) {
        const detail = (await tokenRes.text()).slice(0, 300);
        return renderErrorPage(
          "Genesys Cloud Sign-In Failed",
          `Could not exchange authorization code (HTTP ${tokenRes.status}). Check your Genesys OAuth client redirect URI (${callbackUrl}). ${detail}`,
          502
        );
      }

      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tokenData.access_token) {
        return renderErrorPage("Genesys Cloud Sign-In Failed", "No access token returned by Genesys Cloud.", 502);
      }

      // Fetch authenticated user & organization identity from Genesys Cloud
      const genesysHeaders = {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/json",
      };
      const [meRes, orgRes] = await Promise.all([
        fetch(`${apiBase}/api/v2/users/me`, { headers: genesysHeaders }),
        fetch(`${apiBase}/api/v2/organizations/me`, { headers: genesysHeaders }),
      ]);

      if (!meRes.ok || !orgRes.ok) {
        return renderErrorPage(
          "Genesys Cloud Profile Lookup Failed",
          `Signed in, but could not verify user/org identity (users/me=${meRes.status}, org/me=${orgRes.status}).`,
          502
        );
      }

      const me = (await meRes.json()) as { id?: string; name?: string; email?: string };
      const org = (await orgRes.json()) as { id?: string; name?: string };
      if (!me.id || !org.id) {
        return renderErrorPage("Invalid Genesys Profile", "Missing user ID or organization ID.", 502);
      }

      // Optional organization allowlist enforcement
      const allowedOrgs = parseAllowedOrgIds(env.GENESYSCLOUD_ALLOWED_ORG_IDS);
      if (allowedOrgs && !allowedOrgs.has(org.id.toLowerCase())) {
        return renderErrorPage(
          "Organization Not Permitted",
          `Your Genesys Cloud organization (${org.name || org.id}) is not in this connector's allowed organizations list.`,
          403
        );
      }

      const expiresAt = Date.now() + Math.max(60, Number(tokenData.expires_in || 3600)) * 1000;
      const safeUserId = encodeURIComponent(me.id);
      const props: GenesysAuthProps = {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token,
        expiresAt,
        region: activeRegion,
        userId: me.id,
        userName: me.name || me.email || me.id,
        userEmail: me.email || "",
        orgId: org.id,
        orgName: org.name || org.id,
      };

      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: resumed.request,
        userId: safeUserId,
        metadata: {
          label: `${props.userName} (${props.orgName})`,
          orgId: props.orgId,
          region: activeRegion,
        },
        scope: resumed.request.scope,
        props,
      });

      const headers = new Headers(resumed.headers);
      headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers });
    }

    return Response.json(
      { error: "Not found. Use /mcp for MCP clients, /health for status, or / for setup instructions." },
      { status: 404, headers: { "X-Content-Type-Options": "nosniff" } }
    );
  },
};
