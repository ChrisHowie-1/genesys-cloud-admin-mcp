import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface GenesysAuthProps {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  region: string;
  userId: string;
  userName: string;
  userEmail: string;
  orgId: string;
  orgName: string;
}

export interface WorkerEnv {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  GENESYSCLOUD_REGION?: string;
  GENESYSCLOUD_ALLOW_MUTATIONS?: string;
  GENESYSCLOUD_OAUTH_CLIENT_ID: string;
  GENESYSCLOUD_OAUTH_CLIENT_SECRET: string;
  GENESYSCLOUD_ALLOWED_ORG_IDS?: string;
  GENESYSCLOUD_DEFAULT_DIVISION_ID?: string;
  GENESYSCLOUD_WEBRTC_SITE_ID?: string;
  GENESYSCLOUD_WEBRTC_PHONE_BASE_ID?: string;
  MCP_RESOURCE_URL?: string;
  /** Strictly loopback-only override (http://127.0.0.1:<port>) for local integration tests */
  GENESYSCLOUD_TEST_MOCK_BASE_URL?: string;
}
