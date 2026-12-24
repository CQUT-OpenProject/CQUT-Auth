import { readFile } from "node:fs/promises";
import type { StaticConfig } from "../config.js";
import {
  SYSTEM_PROJECT_ID,
  type ActiveOidcClientRecord,
  type OidcClientAuditRecord,
  type OidcClientRepository,
} from "../persistence/contracts.js";
import {
  DEFAULT_OIDC_SCOPES,
  OIDC_SCOPES,
  type OidcScope,
} from "../shared/oidc-contracts.js";

export type ManagedClientType = "web" | "spa";
export type ManagedClientConfiguration = {
  clientType: ManagedClientType;
  displayName: string;
  description: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  scopeWhitelist: OidcScope[];
  requirePkce: boolean;
};

export class ClientValidationError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "ClientValidationError";
  }
}

const SUPPORTED_SCOPES = new Set<string>(OIDC_SCOPES);
const REVISION_FIELDS = [
  "redirectUris",
  "postLogoutRedirectUris",
  "scopeWhitelist",
];
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
function fail(message: string, field?: string): never {
  throw new ClientValidationError(message, field);
}
function invalid(label: string, detail: string, field?: string): never {
  fail(`${label}: ${detail}`, field);
}

function parseString(
  value: unknown,
  key: string,
  label: string,
  opts?: { optional?: boolean; max?: number },
) {
  if (value === undefined && opts?.optional) return "";
  if (typeof value !== "string") invalid(label, `${key} must be a string`, key);
  const normalized = value.trim();
  if (!normalized && !opts?.optional)
    invalid(label, `${key} must be a non-empty string`, key);
  if (opts?.max && normalized.length > opts.max)
    invalid(label, `${key} must be at most ${opts.max} characters`, key);
  return normalized;
}

function parseStringArray(
  value: unknown,
  key: string,
  label: string,
  opts: { required: boolean; defaultValue?: string[] },
) {
  if (value === undefined && opts.defaultValue) return [...opts.defaultValue];
  if (!Array.isArray(value))
    invalid(label, `${key} must be an array of strings`, key);
  const unique = [
    ...new Set(
      value.map((entry, i) => {
        if (typeof entry !== "string" || !entry.trim())
          invalid(label, `${key}[${i}] must be a non-empty string`, key);
        return entry.trim();
      }),
    ),
  ];
  if (!unique.length && opts.required)
    invalid(label, `${key} must contain at least one item`, key);
  if (unique.length > 20)
    invalid(label, `${key} must contain at most 20 items`, key);
  return unique;
}

function validateUri(
  value: string,
  key: string,
  appEnv: string,
  label: string,
) {
  if (value.includes("*"))
    invalid(label, `${key} must not contain wildcards`, key);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    invalid(label, `${key} must be an absolute URL`, key);
  }
  if (parsed.hash) invalid(label, `${key} must not contain a fragment`, key);
  if (parsed.username || parsed.password)
    invalid(label, `${key} must not contain credentials`, key);
  if (parsed.protocol === "https:") return;
  const loopback =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (appEnv === "test" && parsed.protocol === "http:" && loopback) return;
  invalid(
    label,
    appEnv === "test"
      ? `${key} must use https:// or loopback http://localhost|127.0.0.1 in test`
      : `${key} must use https:// when APP_ENV is not test`,
    key,
  );
}

function parseUriArray(
  value: unknown,
  key: string,
  appEnv: string,
  label: string,
  required: boolean,
) {
  const uris = parseStringArray(value, key, label, {
    required,
    ...(required ? {} : { defaultValue: [] }),
  });
  for (const uri of uris) validateUri(uri, key, appEnv, label);
  return uris;
}

function parseScopes(value: unknown, label: string): OidcScope[] {
  const scopes = parseStringArray(value, "scopeWhitelist", label, {
    required: true,
    defaultValue: [...DEFAULT_OIDC_SCOPES],
  });
  const bad = scopes.find((s) => !SUPPORTED_SCOPES.has(s));
  if (bad) invalid(label, `unsupported scope ${bad}`, "scopeWhitelist");
  if (!scopes.includes("openid"))
    invalid(label, "scopeWhitelist must include openid", "scopeWhitelist");
  return scopes as OidcScope[];
}

// PKCE 默认开启。SPA(公开客户端)必须开启,不允许关闭(RFC 9700)。
function parseRequirePkce(
  value: unknown,
  clientType: ManagedClientType,
  label: string,
): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean")
    invalid(label, "requirePkce must be a boolean", "requirePkce");
  if (clientType === "spa" && !value)
    invalid(label, "SPA clients must keep PKCE enabled", "requirePkce");
  return value;
}

export function validateManagedClientConfiguration(
  raw: unknown,
  appEnv: string,
  label = "oidc client",
): ManagedClientConfiguration {
  if (!isObject(raw)) fail(`${label} must be an object`);
  const clientType = raw["clientType"];
  if (clientType !== "web" && clientType !== "spa")
    invalid(label, "clientType must be web or spa", "clientType");
  const redirectUris = parseUriArray(
    raw["redirectUris"],
    "redirectUris",
    appEnv,
    label,
    true,
  );
  const postLogoutRedirectUris = parseUriArray(
    raw["postLogoutRedirectUris"],
    "postLogoutRedirectUris",
    appEnv,
    label,
    false,
  );
  const scopeWhitelist = parseScopes(raw["scopeWhitelist"], label);
  if (clientType === "spa" && scopeWhitelist.includes("offline_access")) {
    invalid(
      label,
      "SPA clients cannot request offline_access in this release",
      "scopeWhitelist",
    );
  }
  return {
    clientType,
    displayName: parseString(raw["displayName"], "displayName", label, {
      max: 100,
    }),
    description: parseString(raw["description"], "description", label, {
      optional: true,
      max: 1000,
    }),
    redirectUris,
    postLogoutRedirectUris,
    scopeWhitelist,
    requirePkce: parseRequirePkce(raw["requirePkce"], clientType, label),
  };
}

export function configurationToProtocolFields(cfg: ManagedClientConfiguration) {
  const web = cfg.clientType === "web";
  return {
    applicationType: "web" as const,
    tokenEndpointAuthMethod: web
      ? ("client_secret_basic" as const)
      : ("none" as const),
    grantTypes: web
      ? ["authorization_code", "refresh_token"]
      : ["authorization_code"],
    responseTypes: ["code"],
    requirePkce: web ? cfg.requirePkce : true,
    allowRefreshTokenForPublicClient: false,
    autoConsent: false,
  };
}

function parseBootstrapClient(
  raw: unknown,
  appEnv: string,
  seen: Set<string>,
): ActiveOidcClientRecord {
  if (!isObject(raw)) fail("each oidc client item must be an object");
  const clientId = parseString(
    raw["clientId"],
    "clientId",
    "oidc client <unknown>",
    { max: 200 },
  );
  if (seen.has(clientId))
    fail(`duplicate oidc client clientId: ${clientId}`, "clientId");
  seen.add(clientId);
  const label = `oidc client ${clientId}`;
  if (
    raw["applicationType"] !== undefined &&
    raw["applicationType"] !== "web"
  ) {
    invalid(label, "only web applicationType is supported");
  }
  const tokenMethod = raw["tokenEndpointAuthMethod"] ?? "client_secret_basic";
  if (tokenMethod !== "client_secret_basic" && tokenMethod !== "none")
    invalid(label, "invalid tokenEndpointAuthMethod");
  const clientType: ManagedClientType = tokenMethod === "none" ? "spa" : "web";
  const cfg = validateManagedClientConfiguration(
    {
      clientType,
      displayName: raw["displayName"] ?? clientId,
      description: raw["description"] ?? "",
      redirectUris: raw["redirectUris"],
      postLogoutRedirectUris: raw["postLogoutRedirectUris"] ?? [],
      scopeWhitelist: raw["scopeWhitelist"],
      requirePkce: raw["requirePkce"],
    },
    appEnv,
    label,
  );
  const digest = raw["clientSecretDigest"];
  if (
    clientType === "web" &&
    (typeof digest !== "string" || !digest.startsWith("scrypt$"))
  ) {
    invalid(
      label,
      "clientSecretDigest is required and must use scrypt digest format",
    );
  }
  if (clientType === "spa" && digest !== undefined)
    invalid(label, "clientSecretDigest must be omitted for SPA clients");
  const protocol = configurationToProtocolFields(cfg);
  if (
    raw["grantTypes"] !== undefined &&
    JSON.stringify(raw["grantTypes"]) !== JSON.stringify(protocol.grantTypes)
  ) {
    invalid(
      label,
      `grantTypes must be ${protocol.grantTypes.join(", ")}`,
      "grantTypes",
    );
  }
  if (
    raw["responseTypes"] !== undefined &&
    JSON.stringify(raw["responseTypes"]) !== JSON.stringify(["code"])
  ) {
    invalid(label, "responseTypes must be code", "responseTypes");
  }
  if (raw["allowRefreshTokenForPublicClient"] === true) {
    invalid(
      label,
      "public client refresh tokens are not supported",
      "allowRefreshTokenForPublicClient",
    );
  }
  const now = new Date().toISOString();
  const revFields = {
    redirectUris: cfg.redirectUris,
    postLogoutRedirectUris: cfg.postLogoutRedirectUris,
    scopeWhitelist: cfg.scopeWhitelist,
  };
  return {
    clientId,
    projectId: SYSTEM_PROJECT_ID,
    clientSecretDigests: typeof digest === "string" ? [digest] : [],
    displayName: cfg.displayName,
    description: cfg.description,
    createdBySubjectId: null,
    clientType,
    lifecycleStatus: "active",
    activeRevisionId: 0,
    authorizationGeneration: 1,
    activeRevision: {
      revisionId: 0,
      clientId,
      revisionNumber: 1,
      status: "approved",
      ...revFields,
      createdAt: now,
      updatedAt: now,
      version: 1,
    },
    ...protocol,
    ...revFields,
    autoConsent: raw["autoConsent"] === true,
    createdAt: now,
    updatedAt: now,
    version: 1,
  };
}

export async function loadOidcClientsFromConfig(
  config: Pick<StaticConfig, "appEnv" | "oidcClientsConfigPath">,
) {
  let rawText: string;
  try {
    rawText = await readFile(config.oidcClientsConfigPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(
      `failed to read OIDC clients config (${config.oidcClientsConfigPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `failed to parse OIDC clients config (${config.oidcClientsConfigPath}) as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isObject(parsed) || !Array.isArray(parsed["clients"])) {
    throw new Error(
      `OIDC clients config (${config.oidcClientsConfigPath}) must contain a "clients" array`,
    );
  }
  const seen = new Set<string>();
  return parsed["clients"].map((entry) =>
    parseBootstrapClient(entry, config.appEnv, seen),
  );
}

export async function initializeOidcClientsFromConfig(
  store: OidcClientRepository,
  config: Pick<StaticConfig, "appEnv" | "oidcClientsConfigPath">,
) {
  if ((await store.countOidcClients()) > 0)
    return { imported: false, count: 0 };
  const clients = await loadOidcClientsFromConfig(config);
  if (!clients.length) return { imported: false, count: 0 };
  const now = new Date().toISOString();
  const audits: OidcClientAuditRecord[] = clients.flatMap(({ clientId }) => {
    const base = {
      projectId: SYSTEM_PROJECT_ID,
      clientId,
      actorSubjectId: null,
      createdAt: now,
    };
    return [
      {
        ...base,
        action: "client.initialized" as const,
        changedFields: [],
        newClientStatus: "active" as const,
      },
      {
        ...base,
        action: "revision.created" as const,
        changedFields: REVISION_FIELDS,
        newRevisionStatus: "approved" as const,
      },
      {
        ...base,
        action: "revision.activated" as const,
        changedFields: REVISION_FIELDS,
        newClientStatus: "active" as const,
      },
    ];
  });
  return store.initializeOidcClientsIfEmpty(clients, audits);
}
