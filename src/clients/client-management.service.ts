import { randomBytes } from "node:crypto";
import { createClientSecretDigest } from "../crypto.js";
import { ClientManagementError } from "../management/management-error.js";
import {
  assertAllowedKeys,
  parsePositiveVersion,
  parseText,
} from "../management/request-body.js";
import {
  ClientValidationError,
  validateManagedClientConfiguration,
  type ManagedClientType,
} from "../oidc/client-config.js";
import type {
  ClientSecurityMutationResult,
  ManagedOidcClientRecord,
  OidcClientAuditRecord,
  OidcClientRecord,
  OidcClientRepository,
  OidcClientRevisionRecord,
  OidcClientSecretRecord,
} from "../persistence/contracts.js";
import {
  ProjectAccessService,
  type ProjectAction,
  type ProjectActor,
  type ProjectWriteAuthorization,
} from "../projects/project-access.js";
import { base64Url, randomId } from "../utils.js";

type ServiceDependencies = {
  now?: () => Date;
  createClientId?: () => string;
  createSecret?: () => string;
  createSecretId?: () => string;
  digestSecret?: (secret: string) => Promise<string>;
  maxClientsPerProject?: number;
  maxClientsPerSubject?: number;
  adminQuotaExempt?: boolean;
  defaultSecretGraceSeconds?: number;
  maxSecretGraceSeconds?: number;
  minimumSecretRotationIntervalSeconds?: number;
};

const CONFIG_FIELDS = [
  "redirectUris",
  "postLogoutRedirectUris",
  "scopeWhitelist",
] as const;
const CREATE_FIELDS = [
  "clientType",
  "displayName",
  "description",
  "requirePkce",
  ...CONFIG_FIELDS,
] as const;

function fail(
  status: number,
  code: string,
  msg: string,
  field?: string,
  retryAfter?: number,
): never {
  throw new ClientManagementError(status, code, msg, field, retryAfter);
}

const ver = (body: Record<string, unknown>, key = "clientVersion") =>
  parsePositiveVersion(body[key], key);

export class ClientManagementService {
  private readonly deps: Required<ServiceDependencies>;

  constructor(
    private readonly repository: OidcClientRepository,
    private readonly access: ProjectAccessService,
    private readonly appEnv: string,
    d: ServiceDependencies = {},
  ) {
    this.deps = {
      now: d.now ?? (() => new Date()),
      createClientId: d.createClientId ?? (() => randomId("client", 18)),
      createSecret: d.createSecret ?? (() => base64Url(randomBytes(32))),
      createSecretId: d.createSecretId ?? (() => randomId("secret", 18)),
      digestSecret: d.digestSecret ?? createClientSecretDigest,
      maxClientsPerProject: d.maxClientsPerProject ?? 10,
      maxClientsPerSubject: d.maxClientsPerSubject ?? 30,
      adminQuotaExempt: d.adminQuotaExempt ?? true,
      defaultSecretGraceSeconds: d.defaultSecretGraceSeconds ?? 86_400,
      maxSecretGraceSeconds: d.maxSecretGraceSeconds ?? 604_800,
      minimumSecretRotationIntervalSeconds:
        d.minimumSecretRotationIntervalSeconds ?? 0,
    };
  }

  async list(actor: ProjectActor, projectId: string) {
    await this.access.require(actor, projectId, "view");
    return (await this.repository.listOidcClientsByProject(projectId)).map(
      toPublicClient,
    );
  }

  async get(actor: ProjectActor, projectId: string, clientId: string) {
    return toPublicClient(
      await this.requireAccessible(actor, projectId, clientId, "view"),
    );
  }

  async create(actor: ProjectActor, projectId: string, raw: unknown) {
    await this.access.require(actor, projectId, "write_client");
    assertAllowedKeys(raw, CREATE_FIELDS);
    const cfg = this.validate(raw);
    const clientId = this.deps.createClientId();
    const secret =
      cfg.clientType === "web" ? this.deps.createSecret() : undefined;
    const digest = secret ? await this.deps.digestSecret(secret) : undefined;
    const ts = this.deps.now().toISOString();
    const client: OidcClientRecord = {
      clientId,
      projectId,
      displayName: cfg.displayName,
      description: cfg.description,
      createdBySubjectId: actor.subjectId,
      clientType: cfg.clientType,
      autoConsent: false,
      requirePkce: cfg.requirePkce,
      lifecycleStatus: "active",
      activeRevisionId: null,
      authorizationGeneration: 1,
      createdAt: ts,
      updatedAt: ts,
      version: 1,
    };
    const secretRecord = digest
      ? this.newSecret(clientId, digest, ts)
      : undefined;
    const audits = [
      audit(
        actor,
        clientId,
        "client.created",
        ["clientType", "displayName", "description"],
        ts,
        { newClientStatus: "active" },
      ),
      audit(actor, clientId, "revision.created", CONFIG_FIELDS, ts, {
        newRevisionStatus: "approved",
      }),
      audit(actor, clientId, "revision.activated", CONFIG_FIELDS, ts, {
        newClientStatus: "active",
      }),
      ...(secretRecord
        ? [
            audit(
              actor,
              clientId,
              "client.secret_generated",
              ["status", "createdAt"],
              ts,
              { secretId: secretRecord.secretId },
            ),
          ]
        : []),
    ];
    const created = await this.repository.createOidcClient(
      client,
      revisionFrom(cfg, clientId, 1, ts),
      secretRecord,
      audits,
      actor.isAdmin && this.deps.adminQuotaExempt
        ? undefined
        : {
            maxNonDisabledClients: this.deps.maxClientsPerProject,
            maxNonDisabledClientsPerSubject: this.deps.maxClientsPerSubject,
          },
      { actor, projectId, action: "write_client" },
    );
    if (!created)
      fail(
        409,
        "client_quota_exceeded",
        "client quota exceeded for this project",
      );
    return {
      client: toPublicClient(created),
      ...(secret ? { clientSecret: secret } : {}),
    };
  }

  async update(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    raw: unknown,
  ) {
    const { body, current, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "write_client",
      raw,
      ["clientVersion", "displayName", "description", "requirePkce"],
    );
    const c = current.client;
    const displayName =
      body["displayName"] === undefined
        ? c.displayName
        : parseText(body["displayName"], "displayName", 1, 100);
    const description =
      body["description"] === undefined
        ? c.description
        : parseText(body["description"], "description", 0, 1000);
    const requirePkce =
      body["requirePkce"] === undefined
        ? c.requirePkce
        : parseRequirePkce(body["requirePkce"], c.clientType);
    const changed = [
      ...(displayName !== c.displayName ? ["displayName"] : []),
      ...(description !== c.description ? ["description"] : []),
      ...(requirePkce !== c.requirePkce ? ["requirePkce"] : []),
    ];
    if (!changed.length)
      fail(400, "invalid_request", "at least one client field must change");
    const ts = this.deps.now().toISOString();
    const updated = await this.repository.updateOidcClientMetadata(
      clientId,
      { displayName, description, requirePkce, updatedAt: ts },
      ver(body),
      audit(actor, clientId, "client.updated", changed, ts),
      authorization,
    );
    return toPublicClient(requireUpdated(updated));
  }

  async saveRevision(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    raw: unknown,
  ) {
    const { body, current, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "write_client",
      raw,
      CONFIG_FIELDS,
    );
    const base = current.activeRevision;
    if (!base)
      fail(409, "invalid_revision_state", "client has no active revision");
    const cfg = this.validate({
      clientType: current.client.clientType,
      displayName: current.client.displayName,
      description: current.client.description,
      ...Object.fromEntries(
        CONFIG_FIELDS.map((f) => [
          f,
          body[f] === undefined ? base[f] : body[f],
        ]),
      ),
    });
    const changed = CONFIG_FIELDS.filter(
      (f) => JSON.stringify(cfg[f]) !== JSON.stringify(base[f]),
    );
    if (!changed.length)
      fail(400, "invalid_request", "at least one revision field must change");
    const ts = this.deps.now().toISOString();
    const updated = await this.repository.saveOidcClientRevision(
      clientId,
      revisionFrom(cfg, clientId, base.revisionNumber + 1, ts),
      [
        audit(actor, clientId, "revision.created", changed, ts, {
          newRevisionStatus: "approved",
        }),
        audit(actor, clientId, "revision.activated", CONFIG_FIELDS, ts, {
          previousClientStatus: current.client.lifecycleStatus,
          newClientStatus: "active",
        }),
      ],
      authorization,
    );
    if (updated.status === "version_conflict") conflict();
    return toPublicClient(updated.client);
  }

  async rotateSecret(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    raw: unknown,
  ) {
    const { body, current, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "rotate_secret",
      raw,
      ["clientVersion", "gracePeriodSeconds"],
    );
    if (current.client.clientType !== "web")
      fail(409, "invalid_client_type", "only web clients have client secrets");
    const clientVersion = ver(body);
    const graceSec = this.parseGrace(body["gracePeriodSeconds"]);
    if (current.client.version !== clientVersion)
      fail(409, "version_conflict", "client changed concurrently");
    // Cheap checks before scrypt digest work; repo re-checks under lock.
    const nowMs = this.deps.now().getTime();
    const usable = current.secrets.filter(
      (s) =>
        s.status === "active" ||
        (s.status === "retiring" &&
          s.expiresAt !== null &&
          Date.parse(s.expiresAt) > nowMs),
    );
    if (usable.length >= 2)
      requireSecurityUpdated({ status: "secret_limit_exceeded" });
    const newest = current.secrets[0];
    if (newest && this.deps.minimumSecretRotationIntervalSeconds > 0) {
      const retry = Math.ceil(
        (Date.parse(newest.createdAt) +
          this.deps.minimumSecretRotationIntervalSeconds * 1000 -
          nowMs) /
          1000,
      );
      if (retry > 0)
        requireSecurityUpdated({
          status: "secret_rotation_cooldown",
          retryAfterSeconds: retry,
        });
    }
    const value = this.deps.createSecret();
    const ts = this.deps.now().toISOString();
    const secret = this.newSecret(
      clientId,
      await this.deps.digestSecret(value),
      ts,
    );
    const result = await this.repository.rotateOidcClientSecret(
      clientId,
      secret,
      clientVersion,
      graceSec,
      this.deps.minimumSecretRotationIntervalSeconds,
      audit(
        actor,
        clientId,
        "client.secret_rotated",
        ["status", "expiresAt"],
        ts,
        {
          secretId: secret.secretId,
          reason: `grace_period_seconds=${graceSec}`,
        },
      ),
      authorization,
    );
    const updated = requireSecurityUpdated(result);
    const persisted =
      result.status === "updated" && result.secret ? result.secret : secret;
    return {
      client: toPublicClient(updated),
      secret: { ...toPublicSecret(persisted), value },
    };
  }

  async revokeSecret(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    secretId: string,
    raw: unknown,
  ) {
    const { body, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "revoke_secret",
      raw,
      ["clientVersion", "secretVersion"],
    );
    const ts = this.deps.now().toISOString();
    const result = await this.repository.revokeOidcClientSecret(
      clientId,
      secretId,
      ver(body),
      ver(body, "secretVersion"),
      ts,
      audit(
        actor,
        clientId,
        "client.secret_revoked",
        ["status", "revokedAt"],
        ts,
        { secretId },
      ),
      authorization,
    );
    return toPublicClient(requireSecurityUpdated(result));
  }

  async revokeAuthorizations(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    raw: unknown,
  ) {
    const { body, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "revoke_authorizations",
      raw,
      ["clientVersion"],
    );
    const ts = this.deps.now().toISOString();
    const updated = await this.repository.revokeOidcClientAuthorizations(
      clientId,
      ver(body),
      ts,
      audit(
        actor,
        clientId,
        "client.authorizations_revoked",
        ["authorizations", "authorizationGeneration"],
        ts,
      ),
      authorization,
    );
    return toPublicClient(requireUpdated(updated));
  }

  async disable(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    raw: unknown,
  ) {
    const { body, current, authorization } = await this.loadWritable(
      actor,
      projectId,
      clientId,
      "disable_client",
      raw,
      ["clientVersion"],
    );
    const ts = this.deps.now().toISOString();
    const updated = await this.repository.disableOidcClient(
      clientId,
      ver(body),
      ts,
      [
        audit(
          actor,
          clientId,
          "client.emergency_disabled",
          [
            "lifecycleStatus",
            "secrets",
            "authorizations",
            "authorizationGeneration",
          ],
          ts,
          {
            previousClientStatus: current.client.lifecycleStatus,
            newClientStatus: "disabled",
          },
        ),
      ],
      authorization,
    );
    return toPublicClient(requireUpdated(updated));
  }

  private async loadWritable(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    action: ProjectWriteAuthorization["action"],
    raw: unknown,
    allowedKeys: readonly string[],
  ) {
    const body = assertAllowedKeys(raw, allowedKeys);
    const current = await this.requireAccessible(
      actor,
      projectId,
      clientId,
      action,
    );
    if (current.client.lifecycleStatus === "disabled")
      fail(409, "invalid_client_state", "disabled clients cannot be modified");
    return {
      body,
      current,
      authorization: { actor, projectId, action } as ProjectWriteAuthorization,
    };
  }

  private newSecret(
    clientId: string,
    secretDigest: string,
    createdAt: string,
  ): OidcClientSecretRecord {
    return {
      secretId: this.deps.createSecretId(),
      clientId,
      secretDigest,
      status: "active",
      createdAt,
      expiresAt: null,
      revokedAt: null,
      version: 1,
    };
  }

  private validate(raw: unknown) {
    try {
      return validateManagedClientConfiguration(raw, this.appEnv);
    } catch (error) {
      if (error instanceof ClientValidationError)
        fail(400, "invalid_client_metadata", error.message, error.field);
      throw error;
    }
  }

  private async requireAccessible(
    actor: ProjectActor,
    projectId: string,
    clientId: string,
    action: ProjectAction,
  ) {
    await this.access.require(actor, projectId, action);
    const managed = await this.repository.findManagedOidcClient(clientId);
    if (!managed || managed.client.projectId !== projectId)
      fail(404, "not_found", "client not found");
    return managed;
  }

  private parseGrace(value: unknown) {
    if (value === undefined) return this.deps.defaultSecretGraceSeconds;
    if (
      !Number.isInteger(value) ||
      Number(value) < 0 ||
      Number(value) > this.deps.maxSecretGraceSeconds
    ) {
      fail(
        400,
        "invalid_request",
        `gracePeriodSeconds must be an integer between 0 and ${this.deps.maxSecretGraceSeconds}`,
        "gracePeriodSeconds",
      );
    }
    return Number(value);
  }
}

function conflict(): never {
  fail(
    409,
    "version_conflict",
    "client revision was modified; reload and retry",
  );
}
const requireUpdated = (v: ManagedOidcClientRecord | null) => v ?? conflict();

function requireSecurityUpdated(result: ClientSecurityMutationResult) {
  if (result.status === "secret_limit_exceeded")
    fail(409, "secret_limit_exceeded", "client already has two usable secrets");
  if (result.status === "secret_not_found")
    fail(404, "not_found", "secret not found");
  if (result.status === "secret_rotation_cooldown") {
    fail(
      429,
      "rate_limited",
      `secret rotation cooldown active; retry after ${result.retryAfterSeconds} seconds`,
      undefined,
      result.retryAfterSeconds,
    );
  }
  if (result.status !== "updated") conflict();
  return result.client;
}

// PKCE 默认开启。SPA(公开客户端)必须开启,不允许关闭(RFC 9700)。
function parseRequirePkce(value: unknown, clientType: ManagedClientType) {
  if (typeof value !== "boolean")
    fail(
      400,
      "invalid_request",
      "requirePkce must be a boolean",
      "requirePkce",
    );
  if (clientType === "spa" && !value)
    fail(
      400,
      "invalid_request",
      "SPA clients must keep PKCE enabled",
      "requirePkce",
    );
  return value;
}

function revisionFrom(
  cfg: ReturnType<typeof validateManagedClientConfiguration>,
  clientId: string,
  revisionNumber: number,
  ts: string,
): OidcClientRevisionRecord {
  return {
    revisionId: 0,
    clientId,
    revisionNumber,
    status: "approved",
    redirectUris: cfg.redirectUris,
    postLogoutRedirectUris: cfg.postLogoutRedirectUris,
    scopeWhitelist: cfg.scopeWhitelist,
    createdAt: ts,
    updatedAt: ts,
    version: 1,
  };
}

function audit(
  actor: ProjectActor,
  clientId: string,
  action: OidcClientAuditRecord["action"],
  changedFields: readonly string[],
  createdAt: string,
  extra: Partial<OidcClientAuditRecord> = {},
): OidcClientAuditRecord {
  return {
    clientId,
    actorSubjectId: actor.subjectId,
    action,
    changedFields: [...changedFields],
    ...(actor.sourceIp ? { sourceIp: actor.sourceIp } : {}),
    createdAt,
    ...extra,
  };
}

// Explicit allowlist projections: never leak secretDigest, autoConsent, or internal generation.
function toPublicClient({
  client: c,
  activeRevision,
  proposedRevision,
  secrets,
}: ManagedOidcClientRecord) {
  return {
    clientId: c.clientId,
    projectId: c.projectId,
    displayName: c.displayName,
    description: c.description,
    createdBySubjectId: c.createdBySubjectId,
    clientType: c.clientType,
    requirePkce: c.requirePkce,
    lifecycleStatus: c.lifecycleStatus,
    activeRevision: toPublicRevision(activeRevision),
    proposedRevision: toPublicRevision(proposedRevision),
    secrets: secrets.map(toPublicSecret),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    clientVersion: c.version,
  };
}

const toPublicSecret = ({
  secretId,
  status,
  createdAt,
  expiresAt,
  revokedAt,
  version,
}: OidcClientSecretRecord) => ({
  secretId,
  status,
  createdAt,
  expiresAt,
  revokedAt,
  version,
});

const toPublicRevision = (r: OidcClientRevisionRecord | null) =>
  r && {
    revisionId: r.revisionId,
    revisionNumber: r.revisionNumber,
    status: r.status,
    redirectUris: r.redirectUris,
    postLogoutRedirectUris: r.postLogoutRedirectUris,
    scopeWhitelist: r.scopeWhitelist,
    rejectionReason: r.rejectionReason ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    version: r.version,
  };
