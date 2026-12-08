/**
 * Runtime-agnostic Genesys Cloud Admin MCP Core (Node.js & Cloudflare Workers).
 *
 * Zero module-level mutable request state: every client/server instance is isolated
 * so multi-user remote deployments (Cloudflare Workers + Genesys SSO) never mix
 * tokens or org contexts across requests.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export const SERVER_VERSION = "3.2.0";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ALWAYS_READ_ONLY_TOOLS = new Set([
  "manage_flows",
  "query_audit_logs",
  "query_live_operations",
  "manage_divisions",
  "query_historical_analytics",
]);

const DESTRUCTIVE_WHEN_WRITABLE_TOOLS = new Set([
  "manage_users",
  "manage_queues",
  "manage_telephony",
  "manage_datatables_and_prompts",
]);

const READ_ONLY_POST_ENDPOINTS = new Set([
  "/users/search",
  "/audits/query",
  "/audits/query/realtime",
  "/analytics/queues/observations/query",
  "/analytics/users/observations/query",
  "/analytics/conversations/aggregates/query",
  "/analytics/conversations/details/query",
]);

export function assertUuid(value, label) {
  if (!value || !UUID_RE.test(String(value))) {
    throw new Error(`Invalid ${label}: expected a valid UUID.`);
  }
  return String(value);
}

export function optionalUuidEnv(raw, envName) {
  if (!raw) return "";
  if (!UUID_RE.test(raw.trim())) {
    throw new Error(`Invalid ${envName}: expected a valid UUID.`);
  }
  return raw.trim();
}

export function stripDiacritics(str) {
  if (!str) return "";
  const extraMap = {
    "Ł": "L", "ł": "l", "Đ": "D", "đ": "d", "Ø": "O", "ø": "o",
    "ß": "ss", "Æ": "AE", "æ": "ae", "Œ": "OE", "œ": "oe"
  };
  return String(str)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ŁłĐđØøßÆæŒœ]/g, (ch) => extraMap[ch] || ch);
}

export function buildWebRtcPhoneName(name) {
  const cleaned = stripDiacritics(name || "User")
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${cleaned || "User"}_WebRTC`;
}

function encodeBasicAuth(clientId, clientSecret) {
  const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return "Basic " + btoa(binary);
}

export function createGenesysClient(config = {}) {
  const rawRegion = String(config.region || "euw2.pure.cloud").trim();
  const explicitApiBase = String(config.apiBaseUrl || "").trim().replace(/\/+$/, "");
  const allowMutations = Boolean(config.allowMutations);
  const clientId = config.clientId || "";
  const clientSecret = config.clientSecret || "";
  const defaultDivisionId = optionalUuidEnv(config.defaultDivisionId || "", "GENESYSCLOUD_DEFAULT_DIVISION_ID");
  const webrtcSiteId = optionalUuidEnv(config.webrtcSiteId || "", "GENESYSCLOUD_WEBRTC_SITE_ID");
  const webrtcPhoneBaseId = optionalUuidEnv(config.webrtcPhoneBaseId || "", "GENESYSCLOUD_WEBRTC_PHONE_BASE_ID");

  const regionDomains = [
    rawRegion,
    rawRegion === "euw2.pure.cloud" ? "mypurecloud.co.uk" : null,
    "mypurecloud.ie",
  ].filter(Boolean);

  let cachedToken = config.accessToken || null;
  let tokenExpiry = config.accessToken ? Number.POSITIVE_INFINITY : 0;
  let workingDomain = rawRegion;
  let inFlightTokenPromise = null;

  async function getAccessToken({ forceRefresh = false } = {}) {
    if (typeof config.getAccessToken === "function") {
      return config.getAccessToken({ forceRefresh });
    }

    if (config.accessToken && !forceRefresh) {
      return { token: cachedToken, domain: workingDomain };
    }

    const now = Date.now();
    if (!forceRefresh && cachedToken && now < tokenExpiry - 60000) {
      return { token: cachedToken, domain: workingDomain };
    }
    if (inFlightTokenPromise) {
      return inFlightTokenPromise;
    }

    inFlightTokenPromise = (async () => {
      try {
        if (!clientId || !clientSecret) {
          throw new Error("Missing GENESYSCLOUD_OAUTHCLIENT_ID or GENESYSCLOUD_OAUTHCLIENT_SECRET");
        }

        const authHeader = encodeBasicAuth(clientId, clientSecret);
        let lastError = null;
        for (const domain of regionDomains) {
          try {
            const loginUrl = `https://login.${domain}/oauth/token`;
            const body = new URLSearchParams({ grant_type: "client_credentials" });

            const res = await fetch(loginUrl, {
              method: "POST",
              headers: {
                Authorization: authHeader,
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json",
                "User-Agent": "genesys-cloud-admin-mcp/" + SERVER_VERSION,
              },
              body: body.toString(),
            });

            if (res.ok) {
              const data = await res.json();
              cachedToken = data.access_token;
              tokenExpiry = Date.now() + data.expires_in * 1000;
              workingDomain = domain;
              return { token: cachedToken, domain: workingDomain };
            }
            const errText = await res.text();
            lastError = new Error(`Auth failed on ${domain} (${res.status}): ${errText}`);
          } catch (e) {
            lastError = e;
          }
        }

        throw lastError || new Error("Failed to authenticate with Genesys Cloud");
      } finally {
        inFlightTokenPromise = null;
      }
    })();

    return inFlightTokenPromise;
  }

  async function genesysApi(method, endpoint, queryParams = {}, bodyData = null, options = {}, requestContext = null) {
    const upperMethod = method.toUpperCase();
    const isReadOnly =
      upperMethod === "GET" ||
      Boolean(options.readOnly) ||
      (upperMethod === "POST" && READ_ONLY_POST_ENDPOINTS.has(endpoint));
    const dryRun = options.dryRun ?? requestContext?.getStore()?.dryRun ?? false;
    const retryCount = options._retryCount || 0;
    const authRetried = Boolean(options._authRetried);

    if (!isReadOnly && dryRun) {
      const previewUrl = new URL(`https://api.${workingDomain}/api/v2${endpoint}`);
      Object.entries(queryParams).forEach(([k, v]) => {
        if (v !== undefined && v !== null) {
          previewUrl.searchParams.append(k, String(v));
        }
      });
      return {
        dryRun: true,
        executed: false,
        wouldExecute: {
          method: upperMethod,
          endpoint,
          url: previewUrl.toString(),
          queryParams,
          body: bodyData ?? null,
        },
      };
    }

    if (!isReadOnly && !allowMutations) {
      throw new Error(
        `[GUARDRAIL SAFETY INTERLOCK] Mutation '${upperMethod} ${endpoint}' was blocked because GENESYSCLOUD_ALLOW_MUTATIONS is not set to true. (Use dryRun: true to preview changes safely).`
      );
    }

    const { token, domain } = await getAccessToken({ forceRefresh: authRetried });

    const baseApiOrigin = explicitApiBase || `https://api.${domain}`;
    const url = new URL(`${baseApiOrigin}/api/v2${endpoint}`);
    Object.entries(queryParams).forEach(([k, v]) => {
      if (v !== undefined && v !== null) {
        url.searchParams.append(k, String(v));
      }
    });

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": "genesys-cloud-admin-mcp/" + SERVER_VERSION,
    };

    const fetchOptions = { method: upperMethod, headers };

    if (bodyData !== null && bodyData !== undefined && upperMethod !== "GET") {
      headers["Content-Type"] = "application/json";
      fetchOptions.body = JSON.stringify(bodyData);
    }

    const res = await fetch(url.toString(), fetchOptions);

    if (res.status === 401 && !authRetried && (typeof config.getAccessToken === "function" || (clientId && clientSecret))) {
      return genesysApi(method, endpoint, queryParams, bodyData, { ...options, _authRetried: true }, requestContext);
    }

    if (res.status === 429 && retryCount < 3) {
      const retrySec = Math.min(Number(res.headers.get("retry-after")) || 3, 30);
      await new Promise((r) => setTimeout(r, retrySec * 1000));
      return genesysApi(method, endpoint, queryParams, bodyData, { ...options, _retryCount: retryCount + 1 }, requestContext);
    }

    if (!res.ok) {
      const errText = await res.text();
      const safeMsg = errText.length > 500 ? `${errText.slice(0, 500)}...[truncated]` : errText;
      throw new Error(`Genesys API Error (${res.status}): ${safeMsg}`);
    }

    if (res.status === 204) {
      return { success: true, status: 204 };
    }

    return res.json();
  }

  return {
    allowMutations,
    defaultDivisionId,
    webrtcSiteId,
    webrtcPhoneBaseId,
    genesysApi,
  };
}

export function createGenesysAdminServer(config = {}) {
  const client = config.client || createGenesysClient(config);
  const allowMutations = client.allowMutations;
  const requestContext = new AsyncLocalStorage();

  function withToolAnnotations(tool) {
    const isReadOnly = ALWAYS_READ_ONLY_TOOLS.has(tool.name) || !allowMutations;
    return {
      ...tool,
      annotations: {
        readOnlyHint: isReadOnly,
        destructiveHint: !isReadOnly && DESTRUCTIVE_WHEN_WRITABLE_TOOLS.has(tool.name),
        idempotentHint: isReadOnly,
        openWorldHint: true,
      },
    };
  }

  const genesysApi = (method, endpoint, queryParams = {}, bodyData = null, options = {}) =>
    client.genesysApi(method, endpoint, queryParams, bodyData, options, requestContext);

  async function resolveRoleGrants(userId, args) {
    if (Array.isArray(args.grants) && args.grants.length > 0) {
      return args.grants;
    }
    const roleIds = args.roleIds || [];
    if (!roleIds.length) {
      throw new Error("Must specify either grants array [{ roleId, divisionId }] or roleIds array.");
    }

    let divisionId = args.divisionId || client.defaultDivisionId;
    if (!divisionId) {
      const user = await genesysApi("GET", `/users/${userId}`);
      divisionId = user?.division?.id || "";
    }
    if (!divisionId) {
      throw new Error("Could not resolve divisionId. Pass divisionId, grants, or set GENESYSCLOUD_DEFAULT_DIVISION_ID.");
    }
    return roleIds.map((roleId) => ({ roleId, divisionId }));
  }

  async function resolveWebRtcDefaults(args) {
    let siteId = args.siteId || client.webrtcSiteId;
    let phoneBaseId = args.phoneBaseId || client.webrtcPhoneBaseId;

    if (!siteId) {
      const sites = await genesysApi("GET", "/telephony/providers/edges/sites", { pageSize: 50 });
      const entities = (sites.entities || []).filter((s) => s.state !== "deleted");
      const chosen = entities.find((s) => s.primarySites?.length || /uk|london|default|primary/i.test(s.name || "")) || entities[0];
      if (!chosen?.id) {
        throw new Error("No telephony Site found. Pass siteId or set GENESYSCLOUD_WEBRTC_SITE_ID.");
      }
      siteId = chosen.id;
    }

    if (!phoneBaseId) {
      const phoneBases = await genesysApi("GET", "/telephony/providers/edges/phonebasesettings", { pageSize: 50 });
      const entities = phoneBases.entities || [];
      const chosen = entities.find((p) => /webrtc/i.test(p.name || "") || /webrtc/i.test(p.phoneMetaBase?.name || "")) || entities[0];
      if (!chosen?.id) {
        throw new Error("No WebRTC PhoneBaseSettings found. Pass phoneBaseId or set GENESYSCLOUD_WEBRTC_PHONE_BASE_ID.");
      }
      phoneBaseId = chosen.id;
    }

    return { siteId, phoneBaseId };
  }

const server = new Server(
  { name: "genesys-cloud-admin", version: SERVER_VERSION },
  { capabilities: { tools: {} } }
);

// Declare All Genesys Cloud Admin Tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = [
      // ======================================================================
      // 1. USER & IDENTITY LIFECYCLE (PROVISIONING / DEPROVISIONING)
      // ======================================================================
      {
        name: "manage_users",
        description: "Search, inspect, provision, update, or deprovision Genesys Cloud users with roles, skills, and division settings.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "search", "get", "create", "update", "get_queues", "set_queues", "get_roles", "set_roles", "remove_roles", "get_skills", "set_skills", "list_all_roles", "send_invite", "provision_webrtc_phone", "set_default_station"],
              description: "Action to perform on users."
            },
            userId: { type: "string", description: "User GUID ID (required for get/update/delete/queues/roles/skills)." },
            email: { type: "string", description: "User email address." },
            name: { type: "string", description: "User full name or query." },
            query: { type: "string", description: "Search query string." },
            title: { type: "string", description: "User job title / position." },
            divisionId: { type: "string", description: "Target division ID (optional; defaults to GENESYSCLOUD_DEFAULT_DIVISION_ID or user's division)." },
            state: { type: "string", enum: ["active", "inactive", "deleted"], description: "User account state." },
            queueIds: { type: "array", items: { type: "string" }, description: "List of Queue IDs to assign." },
            roleIds: { type: "array", items: { type: "string" }, description: "List of Role IDs to assign or remove." },
            grants: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  roleId: { type: "string" },
                  divisionId: { type: "string" }
                },
                required: ["roleId", "divisionId"]
              },
              description: "Explicit division-scoped role grants [{ roleId, divisionId }] for set_roles/remove_roles."
            },
            siteId: { type: "string", description: "Optional telephony Site ID for provision_webrtc_phone (auto-discovered if omitted)." },
            phoneBaseId: { type: "string", description: "Optional WebRTC Phone Base Settings ID for provision_webrtc_phone (auto-discovered if omitted)." },
            phoneName: { type: "string", description: "Explicit station/phone name for set_default_station." },
            stationId: { type: "string", description: "Explicit Station GUID for set_default_station." },
            stationName: { type: "string", description: "Optional display label when setting stationId." },
            skills: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  proficiency: { type: "number", minimum: 0, maximum: 5 }
                },
                required: ["id", "proficiency"]
              },
              description: "List of Routing Skills with proficiency (0-5)."
            },
            dryRun: { type: "boolean", default: false, description: "Preview the mutation payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 2. QUEUE & ROUTING MANAGEMENT
      // ======================================================================
      {
        name: "manage_queues",
        description: "Search, inspect, create, or update ACD Queues, member rosters, routing methods, and wrap-up codes.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "get_members", "add_members", "remove_members", "get_wrapup_codes", "set_wrapup_codes"],
              description: "Action to perform on queues."
            },
            queueId: { type: "string", description: "Queue GUID ID." },
            name: { type: "string", description: "Queue name." },
            description: { type: "string", description: "Queue description." },
            divisionId: { type: "string", description: "Target division ID." },
            memberIds: { type: "array", items: { type: "string" }, description: "Array of user IDs to add/remove." },
            wrapupCodeIds: { type: "array", items: { type: "string" }, description: "Array of Wrap-up Code IDs." },
            dryRun: { type: "boolean", default: false, description: "Preview the mutation payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 3. ARCHITECT SCHEDULES & HOLIDAY MANAGEMENT
      // ======================================================================
      {
        name: "manage_schedules",
        description: "Search, inspect, create, or update operating, closed, and holiday schedules (dates, recurring rules, open/close hours).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "create", "update"],
              description: "Action to perform on schedules."
            },
            scheduleId: { type: "string", description: "Schedule GUID ID." },
            name: { type: "string", description: "Schedule name (e.g., 'August Bank Holiday 2026')." },
            start: { type: "string", description: "ISO 8601 start date-time (e.g., '2026-08-31T00:00:00.000Z')." },
            end: { type: "string", description: "ISO 8601 end date-time (e.g., '2026-08-31T23:59:59.000Z')." },
            divisionId: { type: "string", description: "Division ID." },
            dryRun: { type: "boolean", default: false, description: "Preview the mutation payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      {
        name: "manage_schedule_groups",
        description: "Search, inspect, create, or update Architect Schedule Groups (linking Open, Closed, and Holiday schedules to business units).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "update"],
              description: "Action to perform on schedule groups."
            },
            scheduleGroupId: { type: "string", description: "Schedule Group GUID ID." },
            name: { type: "string", description: "Schedule group name (e.g., 'Customer_Support_Hours')." },
            timeZone: { type: "string", default: "Europe/London", description: "Timezone identifier." },
            openScheduleIds: { type: "array", items: { type: "string" }, description: "Array of Open Schedule IDs." },
            closedScheduleIds: { type: "array", items: { type: "string" }, description: "Array of Closed Schedule IDs." },
            holidayScheduleIds: { type: "array", items: { type: "string" }, description: "Array of Holiday Schedule IDs." },
            divisionId: { type: "string", description: "Division ID." },
            dryRun: { type: "boolean", default: false, description: "Preview the mutation payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 4. ARCHITECT FLOWS & DEPENDENCY TRACKING
      // ======================================================================
      {
        name: "manage_flows",
        description: "List, inspect, and analyze Architect call flows (Inbound, In-Queue, Bot, Outbound, Common Modules) and versions.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "get_published", "get_dependencies"],
              description: "Action to perform."
            },
            flowId: { type: "string", description: "Flow GUID ID." },
            name: { type: "string", description: "Flow name search filter." },
            type: {
              type: "string",
              enum: ["inboundcall", "inqueuecall", "outboundcall", "inboundchat", "inboundemail", "inboundshortmessage", "commonmodule"],
              description: "Type of flow."
            },
            resourceId: { type: "string", description: "Resource GUID (required for get_dependencies)." },
            resourceType: {
              type: "string",
              enum: ["SCHEDULEGROUP", "SCHEDULE", "QUEUE", "USERPROMPT", "DATATABLE", "FLOW"],
              description: "Resource type for dependency tracking."
            },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 5. TELEPHONY, DIDs & CALL ROUTING
      // ======================================================================
      {
        name: "manage_telephony",
        description: "Search, inspect, assign, or audit DIDs, phone numbers, phone hardware/WebRTC, and Inbound Call Routes.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list_dids", "get_did", "list_call_routes", "get_call_route", "list_phones", "get_phone"],
              description: "Telephony action."
            },
            didId: { type: "string", description: "DID ID." },
            phoneNumber: { type: "string", description: "Phone number / E.164 pattern (e.g. '+441234567890')." },
            callRouteId: { type: "string", description: "Call Route ID." },
            phoneId: { type: "string", description: "Phone ID." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 6. DATA TABLES & DYNAMIC TTS PROMPTS
      // ======================================================================
      {
        name: "manage_datatables_and_prompts",
        description: "Inspect and update Architect Data Tables (dynamic routing/TTS tables) and Audio/TTS Prompts.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list_datatables", "get_datatable", "list_datatable_rows", "get_datatable_row", "update_datatable_row", "list_prompts", "get_prompt"],
              description: "Action on datatables or prompts."
            },
            datatableId: { type: "string", description: "DataTable GUID ID." },
            rowKey: { type: "string", description: "Row Key / Identifier in DataTable." },
            rowData: { type: "object", description: "Row data object to update or insert." },
            promptId: { type: "string", description: "Prompt GUID ID." },
            name: { type: "string", description: "Search by prompt or datatable name." },
            dryRun: { type: "boolean", default: false, description: "Preview the mutation payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 7. SKILLS, LANGUAGES & GROUPS
      // ======================================================================
      {
        name: "manage_skills_and_groups",
        description: "Manage Routing Skills, ACD Languages, Wrap-up Codes, and General Groups.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list_skills", "get_skill", "list_languages", "list_wrapup_codes", "list_groups", "get_group_members"],
              description: "Action to perform."
            },
            skillId: { type: "string", description: "Skill ID." },
            groupId: { type: "string", description: "Group ID." },
            name: { type: "string", description: "Name filter." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 8. CHANGE-AUDIT LOGS (WHO CHANGED WHAT & WHEN)
      // ======================================================================
      {
        name: "query_audit_logs",
        description: "Read-only Genesys Cloud change-audit queries (service mappings, realtime operational audits, and historical async audit queries).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list_service_mappings", "query_realtime", "query", "get_results"],
              description: "Audit query action."
            },
            interval: { type: "string", description: "ISO-8601 interval 'start/end' (defaults to last 24 hours)." },
            serviceName: { type: "string", description: "Genesys audit service name (e.g., 'Directory', 'Routing', 'Architect', 'Telephony', 'PeoplePermissions', 'OAuth')." },
            userId: { type: "string", description: "Filter by actor User GUID." },
            entityType: { type: "string", description: "Filter by entity type (e.g., 'User', 'Queue', 'Flow', 'Schedule')." },
            entityId: { type: "string", description: "Filter by specific entity GUID." },
            auditAction: { type: "string", description: "Filter by audit action (e.g., 'Create', 'Update', 'Delete', 'Publish')." },
            transactionId: { type: "string", description: "Existing async audit transaction ID (for get_results)." },
            cursor: { type: "string", description: "Pagination cursor for get_results." },
            pageSize: { type: "integer", default: 25 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 9. LIVE OPERATIONS (REAL-TIME QUEUE & AGENT WALLBOARD METRICS)
      // ======================================================================
      {
        name: "query_live_operations",
        description: "Read-only real-time queue observations (waiting, interacting, on-queue agents) and live agent presence/routing status.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["queue_observations", "user_observations", "user_status", "list_presences"],
              description: "Live operations query action."
            },
            queueIds: { type: "array", items: { type: "string" }, description: "Queue GUIDs for queue_observations." },
            queueName: { type: "string", description: "Optional queue name filter (auto-resolves queueIds if queueIds omitted)." },
            userIds: { type: "array", items: { type: "string" }, description: "User GUIDs for user_observations." },
            userId: { type: "string", description: "Single User GUID for user_status." },
            mediaType: { type: "string", enum: ["voice", "chat", "email", "callback", "message"], description: "Optional mediaType filter for queue_observations." },
            pageSize: { type: "integer", default: 25 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 10. ORGANIZATION DIVISIONS (ROLE & RESOURCE SCOPING)
      // ======================================================================
      {
        name: "manage_divisions",
        description: "List and inspect Genesys Cloud divisions (with object counts) for accurate role, user, queue, and schedule division scoping.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get"],
              description: "Division lookup action."
            },
            divisionId: { type: "string", description: "Division GUID (required for get)." },
            name: { type: "string", description: "Optional division name filter." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 11. ARCHITECT EMERGENCY GROUPS (OUTAGE & INCIDENT TOGGLES)
      // ======================================================================
      {
        name: "manage_emergency_groups",
        description: "Inspect or safely toggle Architect Emergency Groups (preserving existing call flow links and version; supports dryRun previews).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "update"],
              description: "Emergency group action."
            },
            emergencyGroupId: { type: "string", description: "Emergency Group GUID (required for get/update)." },
            name: { type: "string", description: "Optional name filter (for list) or updated name (for update)." },
            description: { type: "string", description: "Optional updated description (for update)." },
            enabled: { type: "boolean", description: "Enable (true) or disable (false) emergency mode (for update)." },
            emergencyCallFlows: {
              type: "array",
              items: { type: "object" },
              description: "Optional replacement emergencyCallFlows array (existing flows preserved if omitted)."
            },
            dryRun: { type: "boolean", default: false, description: "Preview the before/after emergency toggle payload without modifying Genesys Cloud." },
            pageSize: { type: "integer", default: 100 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      },

      // ======================================================================
      // 12. HISTORICAL QUEUE & CONVERSATION ANALYTICS (SLA, ABANDONS, HANDLE TIME)
      // ======================================================================
      {
        name: "query_historical_analytics",
        description: "Read-only historical analytics: queue performance (queue_aggregates), ranked wrap-up code usage with names & ACW (wrapup_aggregates), flexible custom breakdowns by any Genesys groupBy dimensions & metrics with auto name resolution (custom_aggregates), and conversation detail search (conversation_details).",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["queue_aggregates", "wrapup_aggregates", "custom_aggregates", "conversation_details"],
              description: "Historical analytics query action."
            },
            interval: { type: "string", description: "ISO-8601 interval 'start/end' (defaults to last 24 hours; supports up to 30+ days for aggregates)." },
            granularity: { type: "string", description: "Optional ISO-8601 bucket granularity for aggregate queries (e.g., 'PT1H', 'P1D')." },
            groupBy: {
              type: "array",
              items: { type: "string" },
              description: "Optional Genesys ConversationAggregate dimensions for custom_aggregates or queue_aggregates (e.g., ['wrapUpCode'], ['userId', 'mediaType'], ['queueId', 'disconnectType'], ['divisionId'], ['dnis'], ['requestedRoutingSkillId'])."
            },
            metrics: {
              type: "array",
              items: { type: "string" },
              description: "Optional Genesys ConversationAggregate metrics for custom_aggregates or queue_aggregates (e.g., ['nOffered', 'tAnswered', 'tAbandon', 'tHandle', 'tTalk', 'tHeld', 'tAcw', 'nTransferred', 'nBlindTransferred', 'nConsultTransferred', 'oServiceLevel', 'oServiceTarget'])."
            },
            queueIds: { type: "array", items: { type: "string" }, description: "Optional Queue GUIDs filter." },
            queueName: { type: "string", description: "Optional queue name filter (auto-resolves queueIds if queueIds omitted)." },
            divisionIds: { type: "array", items: { type: "string" }, description: "Optional Division GUIDs filter." },
            wrapUpCodes: { type: "array", items: { type: "string" }, description: "Optional Wrap-Up Code GUIDs or system codes filter." },
            userId: { type: "string", description: "Optional Agent User GUID filter." },
            mediaType: { type: "string", enum: ["voice", "chat", "email", "callback", "message"], description: "Optional media type filter." },
            direction: { type: "string", enum: ["inbound", "outbound"], description: "Optional call/conversation direction filter." },
            resolveNames: { type: "boolean", default: true, description: "Automatically map returned queueId, wrapUpCode, divisionId, and userId GUIDs to names in custom_aggregates." },
            topN: { type: "integer", default: 50, description: "Max ranked wrap-up codes to return for wrapup_aggregates (default 50, max 200)." },
            pageSize: { type: "integer", default: 25 },
            pageNumber: { type: "integer", default: 1 }
          },
          required: ["action"]
        }
      }
    ];
  return { tools: tools.map(withToolAnnotations) };
});

// Tool Handlers Execution Router
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  return requestContext.run({ dryRun: Boolean(args?.dryRun) }, async () => {
    try {
      switch (name) {
      // ----------------------------------------------------------------------
      // 1. MANAGE USERS
      // ----------------------------------------------------------------------
      case "manage_users": {
        const { action, userId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            if (args.state) q.state = args.state;
            const res = await genesysApi("GET", "/users", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "search": {
            const searchQuery = args.query || args.name || "";
            const body = {
              pageSize,
              pageNumber,
              query: [
                {
                  fields: ["name", "email", "title", "department"],
                  value: searchQuery,
                  type: "CONTAINS"
                }
              ]
            };
            const res = await genesysApi("POST", "/users/search", {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_all_roles": {
            const res = await genesysApi("GET", "/authorization/roles", { pageSize: 100, userAddable: true });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("GET", `/users/${safeUserId}`, { expand: "routingStatus,presence,skills,languages,queues" });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "create": {
            const body = {
              name: args.name,
              email: args.email,
              title: args.title,
              divisionId: args.divisionId,
              manager: args.managerId || undefined
            };
            const res = await genesysApi("POST", "/users", {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "update": {
            const safeUserId = assertUuid(userId, "userId");
            const body = {};
            if (args.name) body.name = args.name;
            if (args.title) body.title = args.title;
            if (args.state) body.state = args.state;
            const res = await genesysApi("PATCH", `/users/${safeUserId}`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_queues": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("GET", `/users/${safeUserId}/queues`, { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "set_queues": {
            const safeUserId = assertUuid(userId, "userId");
            const body = (args.queueIds || []).map((id) => ({ id }));
            const res = await genesysApi("PATCH", `/users/${safeUserId}/queues`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "set_roles": {
            const safeUserId = assertUuid(userId, "userId");
            const grants = await resolveRoleGrants(safeUserId, args);
            const res = await genesysApi("POST", `/authorization/subjects/${safeUserId}/bulkadd`, {}, { grants });
            return { content: [{ type: "text", text: JSON.stringify({ success: !res.dryRun, grants, result: res }, null, 2) }] };
          }
          case "remove_roles": {
            const safeUserId = assertUuid(userId, "userId");
            const grants = await resolveRoleGrants(safeUserId, args);
            const res = await genesysApi("POST", `/authorization/subjects/${safeUserId}/bulkremove`, {}, { grants });
            return { content: [{ type: "text", text: JSON.stringify({ success: !res.dryRun, removedGrants: grants, result: res }, null, 2) }] };
          }
          case "send_invite": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("POST", `/users/${safeUserId}/invite`);
            if (res.dryRun) {
              return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
            }
            return { content: [{ type: "text", text: JSON.stringify({ success: true, message: "Welcome invitation email sent successfully." }, null, 2) }] };
          }
          case "provision_webrtc_phone": {
            const safeUserId = assertUuid(userId, "userId");
            const { siteId, phoneBaseId } = await resolveWebRtcDefaults(args);

            // 1. Get WebRTC Line Base Settings
            const lineBases = await genesysApi("GET", "/telephony/providers/edges/linebasesettings", { pageSize: 50 });
            const webrtcLine = (lineBases.entities || []).find(l => l.name?.toLowerCase().includes("webrtc") || l.lineMetaBase?.name?.toLowerCase().includes("webrtc")) || (lineBases.entities || [])[0];

            if (!webrtcLine) {
              throw new Error("No WebRTC LineBaseSettings found in organization.");
            }

            // 2. Get User Name & Strip Diacritics for WebRTC Station Compatibility
            const user = await genesysApi("GET", `/users/${safeUserId}`);
            const phoneName = args.phoneName || buildWebRtcPhoneName(user.name);

            // 3. Create WebRTC Phone
            const phoneBody = {
              name: phoneName,
              state: "active",
              site: { id: siteId },
              phoneBaseSettings: { id: phoneBaseId },
              webRtcUser: { id: safeUserId },
              lines: [
                {
                  name: phoneName,
                  templateId: webrtcLine.id,
                  lineBaseSettings: { id: webrtcLine.id }
                }
              ]
            };

            const createdPhone = await genesysApi("POST", "/telephony/providers/edges/phones", {}, phoneBody);
            if (createdPhone.dryRun) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      dryRun: true,
                      executed: false,
                      phoneName,
                      siteId,
                      phoneBaseId,
                      wouldCreatePhone: createdPhone.wouldExecute,
                      wouldFollowUpWith: `PUT /users/${safeUserId}/station/defaultstation/{resolvedStationIdFor:${phoneName}}`
                    }, null, 2)
                  }
                ]
              };
            }

            let defaultStationSet = false;
            let stationBindingError = undefined;
            try {
              const stations = await genesysApi("GET", "/stations", { name: phoneName });
              const station = (stations.entities || []).find(s => s.name === phoneName);
              if (station?.id) {
                const safeStationId = assertUuid(station.id, "stationId");
                await genesysApi("PUT", `/users/${safeUserId}/station/defaultstation/${safeStationId}`);
                defaultStationSet = true;
              } else {
                stationBindingError = `Station '${phoneName}' was not yet visible after provisioning; bind via set_default_station.`;
              }
            } catch (bindErr) {
              stationBindingError = bindErr.message;
            }

            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    success: true,
                    phoneName,
                    phoneId: createdPhone.id,
                    siteId,
                    phoneBaseId,
                    defaultStationSet,
                    ...(stationBindingError ? { stationBindingError } : {})
                  }, null, 2)
                }
              ]
            };
          }
          case "set_default_station": {
            const safeUserId = assertUuid(userId, "userId");
            let station = null;
            if (args.stationId) {
              station = { id: assertUuid(args.stationId, "stationId"), name: args.stationName || "Explicit Station" };
            } else {
              const phoneName = args.phoneName || (args.name ? buildWebRtcPhoneName(args.name) : null);
              if (!phoneName) {
                throw new Error("Must specify phoneName, name, or stationId for set_default_station");
              }
              const stations = await genesysApi("GET", "/stations", { name: phoneName, pageSize: 10 });
              station = (stations.entities || []).find(s => s.name === phoneName);
              if (!station?.id) {
                throw new Error(`Station '${phoneName}' not found in organization.`);
              }
              station.id = assertUuid(station.id, "stationId");
            }

            const res = await genesysApi("PUT", `/users/${safeUserId}/station/defaultstation/${station.id}`);
            if (res.dryRun) {
              return { content: [{ type: "text", text: JSON.stringify({ ...res, stationId: station.id, stationName: station.name }, null, 2) }] };
            }
            return { content: [{ type: "text", text: JSON.stringify({ success: true, stationId: station.id, stationName: station.name, message: "Default station assigned successfully." }, null, 2) }] };
          }
          case "get_roles": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("GET", `/users/${safeUserId}/roles`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_skills": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("GET", `/users/${safeUserId}/routingskills`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "set_skills": {
            const safeUserId = assertUuid(userId, "userId");
            const res = await genesysApi("PUT", `/users/${safeUserId}/routingskills/bulk`, {}, args.skills);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported user action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 2. MANAGE QUEUES
      // ----------------------------------------------------------------------
      case "manage_queues": {
        const { action, queueId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/routing/queues", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const res = await genesysApi("GET", `/routing/queues/${safeQueueId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_members": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const res = await genesysApi("GET", `/routing/queues/${safeQueueId}/members`, { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "add_members": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const body = (args.memberIds || []).map((id) => ({ id }));
            const res = await genesysApi("POST", `/routing/queues/${safeQueueId}/members`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "remove_members": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const ids = (args.memberIds || []).join(",");
            const res = await genesysApi("DELETE", `/routing/queues/${safeQueueId}/members`, { ids });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_wrapup_codes": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const res = await genesysApi("GET", `/routing/queues/${safeQueueId}/wrapupcodes`, { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "set_wrapup_codes": {
            const safeQueueId = assertUuid(queueId, "queueId");
            const body = (args.wrapupCodeIds || []).map((id) => ({ id }));
            const res = await genesysApi("POST", `/routing/queues/${safeQueueId}/wrapupcodes`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported queue action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 3. MANAGE SCHEDULES & SCHEDULE GROUPS
      // ----------------------------------------------------------------------
      case "manage_schedules": {
        const { action, scheduleId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/architect/schedules", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeScheduleId = assertUuid(scheduleId, "scheduleId");
            const res = await genesysApi("GET", `/architect/schedules/${safeScheduleId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "create": {
            const body = {
              name: args.name,
              start: args.start,
              end: args.end,
              division: args.divisionId ? { id: args.divisionId } : undefined
            };
            const res = await genesysApi("POST", "/architect/schedules", {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "update": {
            const safeScheduleId = assertUuid(scheduleId, "scheduleId");
            const body = {};
            if (args.name) body.name = args.name;
            if (args.start) body.start = args.start;
            if (args.end) body.end = args.end;
            const res = await genesysApi("PUT", `/architect/schedules/${safeScheduleId}`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported schedule action: ${action}`);
        }
      }

      case "manage_schedule_groups": {
        const { action, scheduleGroupId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/architect/schedulegroups", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeGroupId = assertUuid(scheduleGroupId, "scheduleGroupId");
            const res = await genesysApi("GET", `/architect/schedulegroups/${safeGroupId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "update": {
            const safeGroupId = assertUuid(scheduleGroupId, "scheduleGroupId");
            const body = {};
            if (args.name) body.name = args.name;
            if (args.timeZone) body.timeZone = args.timeZone;
            if (args.openScheduleIds) body.openSchedules = args.openScheduleIds.map((id) => ({ id }));
            if (args.closedScheduleIds) body.closedSchedules = args.closedScheduleIds.map((id) => ({ id }));
            if (args.holidayScheduleIds) body.holidaySchedules = args.holidayScheduleIds.map((id) => ({ id }));
            const res = await genesysApi("PUT", `/architect/schedulegroups/${safeGroupId}`, {}, body);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported schedule group action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 4. MANAGE FLOWS & DEPENDENCY TRACKING
      // ----------------------------------------------------------------------
      case "manage_flows": {
        const { action, flowId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            if (args.type) q.type = args.type;
            const res = await genesysApi("GET", "/flows", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeFlowId = assertUuid(flowId, "flowId");
            const res = await genesysApi("GET", `/flows/${safeFlowId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_published": {
            const safeFlowId = assertUuid(flowId, "flowId");
            const res = await genesysApi("GET", `/flows/${safeFlowId}/latestconfiguration`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_dependencies": {
            const q = {
              id: assertUuid(args.resourceId, "resourceId"),
              objectType: args.resourceType,
              resourceType: args.resourceType,
            };
            const res = await genesysApi("GET", "/architect/dependencytracking/consumingresources", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported flow action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 5. MANAGE TELEPHONY & DIDs
      // ----------------------------------------------------------------------
      case "manage_telephony": {
        const { action, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list_dids": {
            const q = { pageSize, pageNumber };
            if (args.phoneNumber) q.phoneNumber = args.phoneNumber;
            const res = await genesysApi("GET", "/telephony/providers/edges/dids", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_did": {
            const safeDidId = assertUuid(args.didId, "didId");
            const res = await genesysApi("GET", `/telephony/providers/edges/dids/${safeDidId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_call_routes": {
            const res = await genesysApi("GET", "/routing/inboundroutes", { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_call_route": {
            const safeRouteId = assertUuid(args.callRouteId, "callRouteId");
            const res = await genesysApi("GET", `/routing/inboundroutes/${safeRouteId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_phones": {
            const res = await genesysApi("GET", "/telephony/providers/edges/phones", { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_phone": {
            const safePhoneId = assertUuid(args.phoneId, "phoneId");
            const res = await genesysApi("GET", `/telephony/providers/edges/phones/${safePhoneId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported telephony action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 6. DATA TABLES & PROMPTS
      // ----------------------------------------------------------------------
      case "manage_datatables_and_prompts": {
        const { action, datatableId, rowKey, rowData, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list_datatables": {
            const res = await genesysApi("GET", "/flows/datatables", { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_datatable": {
            const safeTableId = assertUuid(datatableId, "datatableId");
            const res = await genesysApi("GET", `/flows/datatables/${safeTableId}`, { expand: "schema" });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_datatable_rows": {
            const safeTableId = assertUuid(datatableId, "datatableId");
            const res = await genesysApi("GET", `/flows/datatables/${safeTableId}/rows`, { pageSize, pageNumber, showbrief: false });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_datatable_row": {
            const safeTableId = assertUuid(datatableId, "datatableId");
            const res = await genesysApi("GET", `/flows/datatables/${safeTableId}/rows/${encodeURIComponent(rowKey)}`, { showbrief: false });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "update_datatable_row": {
            const safeTableId = assertUuid(datatableId, "datatableId");
            const res = await genesysApi("PUT", `/flows/datatables/${safeTableId}/rows/${encodeURIComponent(rowKey)}`, {}, rowData);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_prompts": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/architect/prompts", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_prompt": {
            const safePromptId = assertUuid(args.promptId, "promptId");
            const res = await genesysApi("GET", `/architect/prompts/${safePromptId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported datatable/prompt action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 7. SKILLS, LANGUAGES & GROUPS
      // ----------------------------------------------------------------------
      case "manage_skills_and_groups": {
        const { action, groupId, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list_skills": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/routing/skills", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_skill": {
            const safeSkillId = assertUuid(args.skillId, "skillId");
            const res = await genesysApi("GET", `/routing/skills/${safeSkillId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_languages": {
            const res = await genesysApi("GET", "/routing/languages", { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_wrapup_codes": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/routing/wrapupcodes", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "list_groups": {
            const res = await genesysApi("GET", "/groups", { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get_group_members": {
            const safeGroupId = assertUuid(groupId, "groupId");
            const res = await genesysApi("GET", `/groups/${safeGroupId}/members`, { pageSize, pageNumber });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported skills/groups action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 8. CHANGE-AUDIT LOGS (READ-ONLY)
      // ----------------------------------------------------------------------
      case "query_audit_logs": {
        const { action, pageSize = 25, pageNumber = 1 } = args;
        const defaultInterval = () => {
          const end = new Date();
          const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
          return `${start.toISOString()}/${end.toISOString()}`;
        };
        const buildFilters = () => {
          const filters = [];
          if (args.userId) filters.push({ property: "UserId", value: args.userId });
          if (args.entityType) filters.push({ property: "EntityType", value: args.entityType });
          if (args.entityId) filters.push({ property: "EntityId", value: args.entityId });
          if (args.auditAction) filters.push({ property: "Action", value: args.auditAction });
          return filters;
        };

        switch (action) {
          case "list_service_mappings": {
            const res = await genesysApi("GET", "/audits/query/servicemapping");
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "query_realtime": {
            const body = {
              interval: args.interval || defaultInterval(),
              serviceName: args.serviceName || "Directory",
              filters: buildFilters(),
              sort: [{ name: "Timestamp", sortOrder: "desc" }],
              pageNumber,
              pageSize,
            };
            const res = await genesysApi("POST", "/audits/query/realtime", {}, body, { readOnly: true });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "query": {
            const body = {
              interval: args.interval || defaultInterval(),
              serviceName: args.serviceName || "Directory",
              filters: buildFilters(),
              sort: [{ name: "Timestamp", sortOrder: "desc" }],
            };
            const txn = await genesysApi("POST", "/audits/query", {}, body, { readOnly: true });
            const transactionId = txn.id;
            let status = txn;
            try {
              for (let i = 0; i < 15; i++) {
                if (status.state === "Succeeded" || status.state === "Failed" || status.state === "Cancelled") {
                  break;
                }
                await new Promise((r) => setTimeout(r, 1000));
                status = await genesysApi("GET", `/audits/query/${transactionId}`);
              }
            } catch (pollErr) {
              return { content: [{ type: "text", text: JSON.stringify({ transactionId, state: status.state, pollError: pollErr.message, hint: "Retry with action='get_results' and this transactionId." }, null, 2) }] };
            }
            if (status.state !== "Succeeded") {
              return { content: [{ type: "text", text: JSON.stringify({ transactionId, state: status.state, status }, null, 2) }] };
            }
            const results = await genesysApi("GET", `/audits/query/${transactionId}/results`, { pageSize });
            return { content: [{ type: "text", text: JSON.stringify({ transactionId, state: status.state, ...results }, null, 2) }] };
          }
          case "get_results": {
            const txnId = assertUuid(args.transactionId, "transactionId");
            const q = { pageSize };
            if (args.cursor) q.cursor = args.cursor;
            const res = await genesysApi("GET", `/audits/query/${txnId}/results`, q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported audit log action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 9. LIVE OPERATIONS (REAL-TIME QUEUE & AGENT OBSERVATIONS)
      // ----------------------------------------------------------------------
      case "query_live_operations": {
        const { action, pageSize = 25 } = args;
        switch (action) {
          case "queue_observations": {
            let queueIds = Array.isArray(args.queueIds) ? args.queueIds.filter(Boolean) : [];
            const queueNamesById = {};
            if (!queueIds.length) {
              const q = { pageSize };
              if (args.queueName) q.name = args.queueName;
              const queuesRes = await genesysApi("GET", "/routing/queues", q);
              const entities = queuesRes.entities || [];
              queueIds = entities.map((item) => {
                queueNamesById[item.id] = item.name;
                return item.id;
              });
            }
            if (!queueIds.length) {
              return { content: [{ type: "text", text: JSON.stringify({ results: [], message: "No matching queues found." }, null, 2) }] };
            }

            const predicates = queueIds.map((id) => ({ type: "dimension", dimension: "queueId", operator: "matches", value: id }));
            const filter = {
              type: "and",
              clauses: [{ type: "or", predicates }],
            };
            if (args.mediaType) {
              filter.clauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "mediaType", operator: "matches", value: args.mediaType }],
              });
            }

            const body = {
              filter,
              metrics: [
                "oWaiting",
                "oInteracting",
                "oLongestWaiting",
                "oActiveUsers",
                "oOnQueueUsers",
                "oOffQueueUsers",
                "oUserRoutingStatuses",
                "oUserPresences",
              ],
            };
            const res = await genesysApi("POST", "/analytics/queues/observations/query", {}, body, { readOnly: true });
            if (Object.keys(queueNamesById).length && Array.isArray(res.results)) {
              res.results = res.results.map((r) => ({
                ...r,
                queueName: queueNamesById[r.group?.queueId] || undefined,
              }));
            }
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "user_observations": {
            const userIds = Array.isArray(args.userIds) ? args.userIds.filter(Boolean) : [];
            if (!userIds.length) {
              throw new Error("userIds array is required for user_observations.");
            }
            const body = {
              filter: {
                type: "or",
                predicates: userIds.map((id) => ({ type: "dimension", dimension: "userId", operator: "matches", value: id })),
              },
              metrics: ["oActiveQueues", "oMemberQueues"],
            };
            const res = await genesysApi("POST", "/analytics/users/observations/query", {}, body, { readOnly: true });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "user_status": {
            const targetUserId = assertUuid(args.userId, "userId");
            const [presence, routingStatus] = await Promise.all([
              genesysApi("GET", `/users/${targetUserId}/presences/purecloud`),
              genesysApi("GET", `/users/${targetUserId}/routingstatus`),
            ]);
            return { content: [{ type: "text", text: JSON.stringify({ userId: targetUserId, presence, routingStatus }, null, 2) }] };
          }
          case "list_presences": {
            const res = await genesysApi("GET", "/presencedefinitions", { pageSize: 100 });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported live operations action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 10. MANAGE DIVISIONS (READ-ONLY LOOKUPS)
      // ----------------------------------------------------------------------
      case "manage_divisions": {
        const { action, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber, objectCount: true };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/authorization/divisions", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeDivId = assertUuid(args.divisionId, "divisionId");
            const res = await genesysApi("GET", `/authorization/divisions/${safeDivId}`, { objectCount: true });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported division action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 11. MANAGE EMERGENCY GROUPS (SAFE TOGGLE WITH DRY-RUN)
      // ----------------------------------------------------------------------
      case "manage_emergency_groups": {
        const { action, pageSize = 100, pageNumber = 1 } = args;
        switch (action) {
          case "list": {
            const q = { pageSize, pageNumber };
            if (args.name) q.name = args.name;
            const res = await genesysApi("GET", "/architect/emergencygroups", q);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "get": {
            const safeEgId = assertUuid(args.emergencyGroupId, "emergencyGroupId");
            const res = await genesysApi("GET", `/architect/emergencygroups/${safeEgId}`);
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "update": {
            const safeEgId = assertUuid(args.emergencyGroupId, "emergencyGroupId");
            const existing = await genesysApi("GET", `/architect/emergencygroups/${safeEgId}`);
            const body = {
              name: args.name ?? existing.name,
              description: args.description ?? existing.description,
              version: existing.version,
              enabled: typeof args.enabled === "boolean" ? args.enabled : existing.enabled,
              emergencyCallFlows: Array.isArray(args.emergencyCallFlows) ? args.emergencyCallFlows : existing.emergencyCallFlows,
            };
            const res = await genesysApi("PUT", `/architect/emergencygroups/${safeEgId}`, {}, body);
            if (res.dryRun) {
              return {
                content: [{
                  type: "text",
                  text: JSON.stringify({
                    ...res,
                    previousState: { name: existing.name, enabled: existing.enabled, version: existing.version },
                    proposedState: { name: body.name, enabled: body.enabled, version: body.version },
                  }, null, 2)
                }]
              };
            }
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported emergency group action: ${action}`);
        }
      }

      // ----------------------------------------------------------------------
      // 12. HISTORICAL QUEUE & CONVERSATION ANALYTICS (READ-ONLY)
      // ----------------------------------------------------------------------
      case "query_historical_analytics": {
        const { action, pageSize = 25, pageNumber = 1 } = args;
        const defaultInterval = () => {
          const end = new Date();
          const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
          return `${start.toISOString()}/${end.toISOString()}`;
        };
        const resolveQueueFilter = async () => {
          let queueIds = Array.isArray(args.queueIds) ? args.queueIds.filter(Boolean).map((id) => assertUuid(id, "queueId")) : [];
          const queueNamesById = {};
          if (!queueIds.length && args.queueName) {
            const queuesRes = await genesysApi("GET", "/routing/queues", { name: args.queueName, pageSize: 25 });
            for (const item of queuesRes.entities || []) {
              queueIds.push(item.id);
              queueNamesById[item.id] = item.name;
            }
          }
          return { queueIds, queueNamesById };
        };
        const IDENT_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
        const validateIdentList = (arr, label, maxLen) => {
          if (!Array.isArray(arr) || !arr.length) return [];
          if (arr.length > maxLen) throw new Error(`Too many ${label} entries (max ${maxLen}).`);
          return arr.map((item) => {
            const v = String(item || "").trim();
            if (!IDENT_RE.test(v)) throw new Error(`Invalid ${label} value: '${v}'.`);
            return v;
          });
        };
        const buildAggregateFilterClauses = (queueIds) => {
          const clauses = [];
          if (queueIds.length) {
            clauses.push({
              type: "or",
              predicates: queueIds.map((id) => ({ type: "dimension", dimension: "queueId", operator: "matches", value: id })),
            });
          }
          if (Array.isArray(args.divisionIds) && args.divisionIds.length) {
            const safeDivIds = args.divisionIds.filter(Boolean).map((id) => assertUuid(id, "divisionId"));
            if (safeDivIds.length) {
              clauses.push({
                type: "or",
                predicates: safeDivIds.map((id) => ({ type: "dimension", dimension: "divisionId", operator: "matches", value: id })),
              });
            }
          }
          if (Array.isArray(args.wrapUpCodes) && args.wrapUpCodes.length) {
            const safeCodes = args.wrapUpCodes
              .map((c) => String(c || "").trim())
              .filter(Boolean)
              .slice(0, 50);
            if (safeCodes.length) {
              clauses.push({
                type: "or",
                predicates: safeCodes.map((value) => ({ type: "dimension", dimension: "wrapUpCode", operator: "matches", value })),
              });
            }
          }
          if (args.userId) {
            const safeUserId = assertUuid(args.userId, "userId");
            clauses.push({
              type: "or",
              predicates: [{ type: "dimension", dimension: "userId", operator: "matches", value: safeUserId }],
            });
          }
          if (args.mediaType) {
            clauses.push({
              type: "or",
              predicates: [{ type: "dimension", dimension: "mediaType", operator: "matches", value: args.mediaType }],
            });
          }
          if (args.direction) {
            clauses.push({
              type: "or",
              predicates: [{ type: "dimension", dimension: "direction", operator: "matches", value: args.direction }],
            });
          }
          return clauses;
        };

        switch (action) {
          case "queue_aggregates": {
            const { queueIds, queueNamesById } = await resolveQueueFilter();
            if (args.queueName && !queueIds.length) {
              return { content: [{ type: "text", text: JSON.stringify({ results: [], message: `No queues matched '${args.queueName}'.` }, null, 2) }] };
            }

            const clauses = buildAggregateFilterClauses(queueIds);
            const customGroupBy = validateIdentList(args.groupBy, "groupBy", 6);
            const customMetrics = validateIdentList(args.metrics, "metrics", 25);

            const body = {
              interval: args.interval || defaultInterval(),
              groupBy: customGroupBy.length ? customGroupBy : ["queueId", "mediaType"],
              metrics: customMetrics.length
                ? customMetrics
                : ["nOffered", "tAnswered", "tAbandon", "tHandle", "tTalk", "tWait", "tAcw", "oServiceLevel", "oServiceTarget"],
            };
            if (args.granularity) body.granularity = args.granularity;
            if (clauses.length) body.filter = { type: "and", clauses };

            const res = await genesysApi("POST", "/analytics/conversations/aggregates/query", {}, body, { readOnly: true });
            if (Object.keys(queueNamesById).length && Array.isArray(res.results)) {
              res.results = res.results.map((r) => ({
                ...r,
                queueName: queueNamesById[r.group?.queueId] || undefined,
              }));
            }
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          case "custom_aggregates": {
            const { queueIds, queueNamesById } = await resolveQueueFilter();
            if (args.queueName && !queueIds.length) {
              return { content: [{ type: "text", text: JSON.stringify({ results: [], message: `No queues matched '${args.queueName}'.` }, null, 2) }] };
            }

            const clauses = buildAggregateFilterClauses(queueIds);
            const groupBy = validateIdentList(args.groupBy, "groupBy", 6);
            const metrics = validateIdentList(args.metrics, "metrics", 25);
            const interval = args.interval || defaultInterval();

            const body = {
              interval,
              groupBy: groupBy.length ? groupBy : ["queueId", "mediaType"],
              metrics: metrics.length
                ? metrics
                : ["nOffered", "tAnswered", "tAbandon", "tHandle", "tTalk", "tHeld", "tAcw", "nTransferred", "oServiceLevel"],
            };
            if (args.granularity) body.granularity = args.granularity;
            if (clauses.length) body.filter = { type: "and", clauses };

            const res = await genesysApi("POST", "/analytics/conversations/aggregates/query", {}, body, { readOnly: true });
            const results = Array.isArray(res.results) ? res.results : [];

            if (args.resolveNames !== false && results.length) {
              const needQueues = new Set();
              const needWrapUps = new Set();
              const needDivisions = new Set();
              const needUsers = new Set();

              for (const r of results) {
                const g = r.group || {};
                if (g.queueId && !queueNamesById[g.queueId]) needQueues.add(g.queueId);
                if (g.wrapUpCode) needWrapUps.add(g.wrapUpCode);
                if (g.divisionId) needDivisions.add(g.divisionId);
                if (g.userId && UUID_RE.test(g.userId)) needUsers.add(g.userId);
              }

              const queueMap = { ...queueNamesById };
              const wrapUpMap = {};
              const divisionMap = {};
              const userMap = {};

              await Promise.all([
                needQueues.size
                  ? (async () => {
                      try {
                        for (let page = 1; page <= 10; page++) {
                          const qRes = await genesysApi("GET", "/routing/queues", { pageSize: 100, pageNumber: page });
                          for (const item of qRes.entities || []) {
                            if (item?.id) queueMap[item.id] = item.name || item.id;
                          }
                          if (!qRes.pageCount || page >= qRes.pageCount) break;
                        }
                      } catch {}
                    })()
                  : Promise.resolve(),
                needWrapUps.size
                  ? (async () => {
                      try {
                        for (let page = 1; page <= 10; page++) {
                          const wRes = await genesysApi("GET", "/routing/wrapupcodes", { pageSize: 200, pageNumber: page });
                          for (const item of wRes.entities || []) {
                            if (item?.id) wrapUpMap[item.id] = item.name || item.id;
                          }
                          if (!wRes.pageCount || page >= wRes.pageCount) break;
                        }
                      } catch {}
                    })()
                  : Promise.resolve(),
                needDivisions.size
                  ? (async () => {
                      try {
                        for (let page = 1; page <= 5; page++) {
                          const dRes = await genesysApi("GET", "/authorization/divisions", { pageSize: 100, pageNumber: page });
                          for (const item of dRes.entities || []) {
                            if (item?.id) divisionMap[item.id] = item.name || item.id;
                          }
                          if (!dRes.pageCount || page >= dRes.pageCount) break;
                        }
                      } catch {}
                    })()
                  : Promise.resolve(),
                needUsers.size
                  ? (async () => {
                      try {
                        const ids = [...needUsers].slice(0, 200);
                        for (let i = 0; i < ids.length; i += 50) {
                          const chunk = ids.slice(i, i + 50);
                          const uRes = await genesysApi("GET", "/users", { id: chunk.join(","), pageSize: 50, state: "any" });
                          for (const item of uRes.entities || []) {
                            if (item?.id) userMap[item.id] = item.name || item.email || item.id;
                          }
                        }
                      } catch {}
                    })()
                  : Promise.resolve(),
              ]);

              res.results = results.map((r) => {
                const g = r.group || {};
                const resolvedNames = {};
                if (g.queueId && queueMap[g.queueId]) resolvedNames.queueName = queueMap[g.queueId];
                if (g.wrapUpCode && wrapUpMap[g.wrapUpCode]) resolvedNames.wrapUpCodeName = wrapUpMap[g.wrapUpCode];
                if (g.divisionId && divisionMap[g.divisionId]) resolvedNames.divisionName = divisionMap[g.divisionId];
                if (g.userId && userMap[g.userId]) resolvedNames.userName = userMap[g.userId];
                return Object.keys(resolvedNames).length ? { ...r, resolvedNames } : r;
              });
            }

            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      interval,
                      groupBy: body.groupBy,
                      metrics: body.metrics,
                      resultCount: (res.results || []).length,
                      results: res.results || [],
                    },
                    null,
                    2
                  ),
                },
              ],
            };
          }
          case "wrapup_aggregates": {
            const { queueIds, queueNamesById } = await resolveQueueFilter();
            if (args.queueName && !queueIds.length) {
              return { content: [{ type: "text", text: JSON.stringify({ wrapUpCodes: [], totalWrapUpSelections: 0, message: `No queues matched '${args.queueName}'.` }, null, 2) }] };
            }

            const clauses = [];
            if (queueIds.length) {
              clauses.push({
                type: "or",
                predicates: queueIds.map((id) => ({ type: "dimension", dimension: "queueId", operator: "matches", value: id })),
              });
            }
            if (args.userId) {
              const safeUserId = assertUuid(args.userId, "userId");
              clauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "userId", operator: "matches", value: safeUserId }],
              });
            }
            if (args.mediaType) {
              clauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "mediaType", operator: "matches", value: args.mediaType }],
              });
            }
            if (args.direction) {
              clauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "direction", operator: "matches", value: args.direction }],
              });
            }

            const interval = args.interval || defaultInterval();
            const body = {
              interval,
              groupBy: ["wrapUpCode"],
              metrics: ["tHandle", "tAcw"],
            };
            if (args.granularity) body.granularity = args.granularity;
            if (clauses.length) body.filter = { type: "and", clauses };

            const loadWrapUpNameMap = async () => {
              const map = {};
              try {
                for (let page = 1; page <= 10; page++) {
                  const res = await genesysApi("GET", "/routing/wrapupcodes", { pageSize: 200, pageNumber: page });
                  for (const item of res.entities || []) {
                    if (item?.id) map[item.id] = item.name || item.id;
                  }
                  if (!res.pageCount || page >= res.pageCount) break;
                }
                return { map, resolved: true };
              } catch (err) {
                return { map, resolved: false, warning: err.message };
              }
            };

            const [aggRes, nameLookup] = await Promise.all([
              genesysApi("POST", "/analytics/conversations/aggregates/query", {}, body, { readOnly: true }),
              loadWrapUpNameMap(),
            ]);

            const byCode = new Map();
            let untaggedHandleCount = 0;
            let untaggedAcwCount = 0;
            let untaggedAcwMs = 0;

            for (const row of aggRes.results || []) {
              const codeId = row.group?.wrapUpCode;
              let handleCount = 0;
              let handleSumMs = 0;
              let acwCount = 0;
              let acwSumMs = 0;

              for (const bucket of row.data || []) {
                for (const m of bucket.metrics || []) {
                  if (m.metric === "tHandle") {
                    handleCount += Number(m.stats?.count || 0);
                    handleSumMs += Number(m.stats?.sum || 0);
                  } else if (m.metric === "tAcw") {
                    acwCount += Number(m.stats?.count || 0);
                    acwSumMs += Number(m.stats?.sum || 0);
                  }
                }
              }

              if (!codeId) {
                untaggedHandleCount += handleCount;
                untaggedAcwCount += acwCount;
                untaggedAcwMs += acwSumMs;
                continue;
              }

              const existing = byCode.get(codeId) || {
                wrapUpCodeId: codeId,
                handleCount: 0,
                handleSumMs: 0,
                acwCount: 0,
                acwSumMs: 0,
              };
              existing.handleCount += handleCount;
              existing.handleSumMs += handleSumMs;
              existing.acwCount += acwCount;
              existing.acwSumMs += acwSumMs;
              byCode.set(codeId, existing);
            }

            const entries = [...byCode.values()].map((item) => ({
              ...item,
              usageCount: Math.max(item.handleCount, item.acwCount),
            }));
            const totalWrapUpSelections = entries.reduce((sum, e) => sum + e.usageCount, 0);
            const rawTopN = args.topN !== undefined && args.topN !== null ? Number(args.topN) : 50;
            const limit = Math.min(Math.max(Number.isFinite(rawTopN) ? Math.trunc(rawTopN) : 50, 1), 200);

            entries.sort((a, b) => (b.usageCount - a.usageCount) || (b.acwSumMs - a.acwSumMs));

            const wrapUpCodes = entries.slice(0, limit).map((item, idx) => {
              const mappedName = nameLookup.map[item.wrapUpCodeId];
              const avgAcwMs = item.acwCount > 0 ? Math.round(item.acwSumMs / item.acwCount) : null;
              const avgHandleMs = item.handleCount > 0 ? Math.round(item.handleSumMs / item.handleCount) : null;
              return {
                rank: idx + 1,
                wrapUpCodeId: item.wrapUpCodeId,
                wrapUpCodeName: mappedName || item.wrapUpCodeId,
                isConfiguredCode: nameLookup.resolved ? Boolean(mappedName) : null,
                usageCount: item.usageCount,
                percentageOfWrapUps: totalWrapUpSelections > 0
                  ? Number(((item.usageCount / totalWrapUpSelections) * 100).toFixed(2))
                  : 0,
                acwCount: item.acwCount,
                totalAcwMs: item.acwSumMs,
                avgAcwMs,
                avgAcwSeconds: avgAcwMs !== null ? Number((avgAcwMs / 1000).toFixed(1)) : null,
                avgHandleSeconds: avgHandleMs !== null ? Number((avgHandleMs / 1000).toFixed(1)) : null,
              };
            });

            const summary = {
              interval,
              filters: {
                queueIds: queueIds.length ? queueIds : undefined,
                queueNames: Object.keys(queueNamesById).length ? Object.values(queueNamesById) : undefined,
                mediaType: args.mediaType || undefined,
                direction: args.direction || undefined,
                userId: args.userId || undefined,
              },
              totalWrapUpSelections,
              distinctWrapUpCodes: entries.length,
              returnedCount: wrapUpCodes.length,
              untaggedInteractions: {
                handleCount: untaggedHandleCount,
                acwCount: untaggedAcwCount,
                avgAcwSeconds: untaggedAcwCount > 0 ? Number((untaggedAcwMs / untaggedAcwCount / 1000).toFixed(1)) : null,
              },
              wrapUpNameResolution: nameLookup.resolved
                ? "resolved"
                : `partial_fallback (${nameLookup.warning})`,
              wrapUpCodes,
            };

            return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
          }
          case "conversation_details": {
            const { queueIds } = await resolveQueueFilter();
            if (args.queueName && !queueIds.length) {
              return { content: [{ type: "text", text: JSON.stringify({ conversations: [], totalHits: 0, message: `No queues matched '${args.queueName}'.` }, null, 2) }] };
            }

            const segmentClauses = [];
            if (queueIds.length) {
              segmentClauses.push({
                type: "or",
                predicates: queueIds.map((id) => ({ type: "dimension", dimension: "queueId", operator: "matches", value: id })),
              });
            }
            if (args.userId) {
              const safeUserId = assertUuid(args.userId, "userId");
              segmentClauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "userId", operator: "matches", value: safeUserId }],
              });
            }
            if (args.mediaType) {
              segmentClauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "mediaType", operator: "matches", value: args.mediaType }],
              });
            }
            if (args.direction) {
              segmentClauses.push({
                type: "or",
                predicates: [{ type: "dimension", dimension: "direction", operator: "matches", value: args.direction }],
              });
            }

            const body = {
              interval: args.interval || defaultInterval(),
              order: "desc",
              orderBy: "conversationStart",
              paging: { pageSize, pageNumber },
            };
            if (segmentClauses.length) {
              body.segmentFilters = [{ type: "and", clauses: segmentClauses }];
            }

            const res = await genesysApi("POST", "/analytics/conversations/details/query", {}, body, { readOnly: true });
            return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
          }
          default:
            throw new Error(`Unsupported historical analytics action: ${action}`);
        }
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Genesys Cloud Admin Error: ${err.message}` }],
      };
    }
  });
});

return server;
}
