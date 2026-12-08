/**
 * Universal Genesys Cloud Admin MCP Server — Cloudflare Workers Entrypoint
 *
 * Uses Cloudflare's official @cloudflare/workers-oauth-provider (OAuth 2.1 + PKCE + DCR + CIMD)
 * paired with Genesys Cloud Authorization Code SSO and stateless Streamable HTTP MCP.
 *
 * Zero installs for colleagues: paste https://<your-worker>.workers.dev/mcp into
 * ChatGPT, Claude, Cursor, VS Code, or Codex and sign in with Genesys Cloud.
 */

import { OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createGenesysAdminServer } from "../../lib/genesys-core.js";
import {
  defaultAuthHandler,
  refreshGenesysAccessToken,
  resolveGenesysEndpoints,
  resolveGenesysRegion,
} from "./genesys-oauth.js";
import type { GenesysAuthProps, WorkerEnv } from "./types.js";

function resolveResourceUrl(request: Request, env: WorkerEnv): string {
  const configured = String(env.MCP_RESOURCE_URL || "").trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return configured.replace(/\/+$/, "");
      }
    } catch {
      // Fall back to request origin
    }
  }
  const url = new URL(request.url);
  return `${url.origin}/mcp`;
}

const mcpApiHandler = {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: ExecutionContext
  ): Promise<Response> {
    if (request.method === "GET") {
      return Response.json(
        { error: "Method Not Allowed. This stateless MCP endpoint accepts POST requests." },
        {
          status: 405,
          headers: {
            Allow: "POST, DELETE, OPTIONS",
            "X-Content-Type-Options": "nosniff",
          },
        }
      );
    }

    const props = (ctx as ExecutionContext & { props?: GenesysAuthProps }).props;
    if (!props?.accessToken) {
      return Response.json(
        { error: "Missing authenticated Genesys Cloud user context." },
        { status: 401, headers: { "X-Content-Type-Options": "nosniff" } }
      );
    }

    let currentAccessToken = props.accessToken;
    let currentRefreshToken = props.refreshToken;
    const region = props.region || resolveGenesysRegion(env);
    const { apiBase } = resolveGenesysEndpoints(env, region);

    const server = createGenesysAdminServer({
      region,
      apiBaseUrl: apiBase,
      allowMutations: env.GENESYSCLOUD_ALLOW_MUTATIONS === "true",
      defaultDivisionId: env.GENESYSCLOUD_DEFAULT_DIVISION_ID || "",
      webrtcSiteId: env.GENESYSCLOUD_WEBRTC_SITE_ID || "",
      webrtcPhoneBaseId: env.GENESYSCLOUD_WEBRTC_PHONE_BASE_ID || "",
      getAccessToken: async ({ forceRefresh }: { forceRefresh?: boolean }) => {
        if (forceRefresh && currentRefreshToken) {
          const refreshed = await refreshGenesysAccessToken(env, region, currentRefreshToken);
          if (refreshed) {
            currentAccessToken = refreshed.accessToken;
            currentRefreshToken = refreshed.refreshToken;
          }
        }
        return { token: currentAccessToken, domain: region };
      },
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      ctx.waitUntil(
        Promise.allSettled([transport.close(), server.close()]).then(() => undefined)
      );
    }
  },
};

function createProvider(resourceUrl: string): OAuthProvider<WorkerEnv> {
  return new OAuthProvider<WorkerEnv>({
    apiRoute: ["/mcp", "/mcp/"],
    apiHandler: mcpApiHandler,
    defaultHandler: defaultAuthHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: ["mcp:tools"],
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: {
      resource: resourceUrl,
      resource_name: "Genesys Cloud Admin MCP",
    },
    tokenExchangeCallback: async ({ grantType, props, env }) => {
      const current = props as GenesysAuthProps | undefined;
      if (!current) return undefined;

      if (grantType === "refresh_token" && current.refreshToken) {
        const needsRefresh = !current.expiresAt || Date.now() >= current.expiresAt - 5 * 60 * 1000;
        if (needsRefresh) {
          const refreshed = await refreshGenesysAccessToken(
            env,
            current.region,
            current.refreshToken
          );
          if (!refreshed) {
            throw new OAuthError("invalid_grant", {
              description: "Genesys Cloud session expired. Please reconnect and sign in again.",
            });
          }
          const updated: GenesysAuthProps = {
            ...current,
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken,
            expiresAt: refreshed.expiresAt,
          };
          return {
            newProps: updated,
            accessTokenProps: updated,
          };
        }
      }

      return {
        accessTokenProps: current,
      };
    },
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const resourceUrl = resolveResourceUrl(request, env);
    const provider = createProvider(resourceUrl);
    return provider.fetch(request, env, ctx);
  },
};
