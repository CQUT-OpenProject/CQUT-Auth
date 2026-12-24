import type { AuthenticatedPrincipal } from "../identity/index.js";
import type { OidcScope } from "../shared/oidc-contracts.js";
import type { AppSettingsRepositoryImpl } from "./app-settings.repository.js";
import type { IdentityRepositoryImpl } from "./identity.repository.js";
import type { ManagementSessionRepositoryImpl } from "./management-session.repository.js";
import type { OidcArtifactRepositoryImpl } from "./oidc-artifact.repository.js";
import type { OidcClientRepositoryImpl } from "./oidc-client.repository.js";
import type { PersistenceRuntimeImpl } from "./persistence.js";
import type { ProjectRepositoryImpl } from "./project.repository.js";
import type { SigningKeyRepositoryImpl } from "./signing-key.repository.js";

type PublicOf<T> = { [K in keyof T]: T[K] };

export const SYSTEM_PROJECT_ID = "system";
export type ClientLifecycleStatus = "draft" | "active" | "disabled";
export type ClientSecretStatus = "active" | "retiring" | "revoked";
export type ClientRevisionStatus =
  | "draft"
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled";
export type ProjectStatus = "active" | "archived";
export type ProjectRole = "owner" | "maintainer" | "viewer";

export type ProjectRecord = {
  projectId: string;
  name: string;
  description: string;
  status: ProjectStatus;
  createdBySubjectId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};
export type ProjectMemberRecord = {
  projectId: string;
  subjectId: string;
  role: ProjectRole;
  createdAt: string;
  updatedAt: string;
};
export type OidcClientRecord = {
  clientId: string;
  projectId: string;
  displayName: string;
  description: string;
  createdBySubjectId: string | null;
  clientType: "web" | "spa";
  autoConsent: boolean;
  requirePkce: boolean;
  lifecycleStatus: ClientLifecycleStatus;
  activeRevisionId: number | null;
  authorizationGeneration: number;
  createdAt: string;
  updatedAt: string;
  version: number;
};
export type OidcClientSecretRecord = {
  secretId: string;
  clientId: string;
  secretDigest: string;
  status: ClientSecretStatus;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  version: number;
};
export type OidcClientRevisionRecord = {
  revisionId: number;
  clientId: string;
  revisionNumber: number;
  status: ClientRevisionStatus;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  scopeWhitelist: OidcScope[];
  rejectionReason?: string | undefined;
  createdAt: string;
  updatedAt: string;
  version: number;
};
export type ManagedOidcClientRecord = {
  client: OidcClientRecord;
  secrets: OidcClientSecretRecord[];
  activeRevision: OidcClientRevisionRecord | null;
  proposedRevision: OidcClientRevisionRecord | null;
};
export type RevisionMutationResult =
  | { status: "updated"; client: ManagedOidcClientRecord }
  | { status: "version_conflict" };
export type ActiveOidcClientRecord = OidcClientRecord &
  Pick<
    OidcClientRevisionRecord,
    "redirectUris" | "postLogoutRedirectUris" | "scopeWhitelist"
  > & {
    activeRevisionId: number;
    activeRevision: OidcClientRevisionRecord;
    applicationType: "web";
    tokenEndpointAuthMethod: "client_secret_basic" | "none";
    grantTypes: string[];
    responseTypes: string[];
    allowRefreshTokenForPublicClient: boolean;
    clientSecretDigests: string[];
  };
export type ClientSecurityMutationResult =
  | {
      status: "updated";
      client: ManagedOidcClientRecord;
      secret?: OidcClientSecretRecord;
    }
  | {
      status: "version_conflict" | "secret_limit_exceeded" | "secret_not_found";
    }
  | { status: "secret_rotation_cooldown"; retryAfterSeconds: number };

export type OidcClientAuditAction =
  | "client.initialized"
  | "client.created"
  | "client.updated"
  | "client.disabled"
  | "client.secret_generated"
  | "client.secret_rotated"
  | "client.secret_retired"
  | "client.secret_revoked"
  | "client.authorizations_revoked"
  | "client.emergency_disabled"
  | "revision.created"
  | "revision.updated"
  | "revision.submitted"
  | "revision.withdrawn"
  | "revision.approved"
  | "revision.rejected"
  | "revision.cancelled"
  | "revision.activated";

export type ProjectAuditAction =
  | OidcClientAuditAction
  | "project.created"
  | "project.updated"
  | "project.archived"
  | "project.member_added"
  | "project.member_removed"
  | "project.member_role_changed"
  | "project.ownership_transferred";

export type OidcClientAuditRecord = {
  id?: number;
  projectId?: string;
  clientId: string;
  revisionId?: number | undefined;
  revisionNumber?: number | undefined;
  secretId?: string | undefined;
  actorSubjectId: string | null;
  action: OidcClientAuditAction;
  changedFields: string[];
  previousClientStatus?: ClientLifecycleStatus | undefined;
  newClientStatus?: ClientLifecycleStatus | undefined;
  previousRevisionStatus?: ClientRevisionStatus | undefined;
  newRevisionStatus?: ClientRevisionStatus | undefined;
  reason?: string | undefined;
  sourceIp?: string | undefined;
  createdAt: string;
};
export type ProjectAuditRecord = Omit<
  OidcClientAuditRecord,
  "clientId" | "action"
> & {
  projectId: string;
  clientId?: string;
  targetSubjectId?: string;
  action: ProjectAuditAction;
  previousRole?: ProjectRole;
  newRole?: ProjectRole;
};
export type ProjectMutationResult =
  | { status: "updated"; project: ProjectRecord }
  | {
      status:
        | "version_conflict"
        | "last_owner_required"
        | "member_not_found"
        | "member_exists"
        | "subject_not_found";
    };

export type ClientProjectLimits = {
  maxNonDisabledClients: number;
  maxNonDisabledClientsPerSubject: number;
};
export type ProjectCreateLimits = { maxActiveProjects: number };
export type ManagementSessionRecord = {
  tokenHash: string;
  subjectId: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
};
export type PendingInteractionLogin = {
  principal: AuthenticatedPrincipal;
  authTime: number;
  emailVerification?: {
    email: string;
    codeHash: string;
    expiresAt: number;
    attempts: number;
    nextResendAt: number;
  };
};
export type InteractionEmailVerificationResult =
  | { status: "missing" | "stale" }
  | { status: "expired" | "locked"; email: string }
  | {
      status: "incorrect";
      email: string;
      nextResendAt: number;
      attemptsRemaining: number;
    }
  | { status: "verified"; email: string; pending: PendingInteractionLogin };
export type OidcSigningKeyRecord = {
  kid: string;
  alg: string;
  use: string;
  publicJwk: JsonWebKey;
  privateJwkCiphertext: string;
  status: "active" | "retiring" | "retired";
  createdAt: string;
  activatedAt?: string | undefined;
  retiredAt?: string | undefined;
};
export type AppSettingRecord = {
  key: string;
  valueCiphertext: string;
  version: number;
  createdAt: string;
  updatedAt: string;
};
export type AppSettingAuditAction =
  | "runtime_policy.updated"
  | "runtime_policy.verified";
export type AppSettingAuditRecord = {
  id: number;
  settingKey: string;
  actorSubjectId: string | null;
  action: AppSettingAuditAction;
  changedFields: string[];
  previousValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  secretsReplaced: Record<string, boolean>;
  previousVersion: number;
  newVersion: number;
  sourceIp?: string | undefined;
  createdAt: string;
};
export type AppSettingMutationResult =
  | { status: "updated"; record: AppSettingRecord }
  | { status: "version_conflict" };
export type SaveAppSettingInput = {
  key: string;
  valueCiphertext: string;
  expectedVersion: number;
  updatedAt: string;
  audit: Omit<
    AppSettingAuditRecord,
    "id" | "settingKey" | "previousVersion" | "newVersion"
  >;
};

export type IdentityRepository = PublicOf<IdentityRepositoryImpl>;
export type OidcClientRepository = PublicOf<OidcClientRepositoryImpl>;
export type ProjectRepository = Omit<
  PublicOf<ProjectRepositoryImpl>,
  "withMemoryProjectWrite"
>;
export type ManagementSessionRepository =
  PublicOf<ManagementSessionRepositoryImpl>;
export type OidcArtifactRepository = PublicOf<OidcArtifactRepositoryImpl>;
export type SigningKeyRepository = PublicOf<SigningKeyRepositoryImpl>;
export type AppSettingsRepository = PublicOf<AppSettingsRepositoryImpl>;
export type PersistenceRuntime = Pick<
  PublicOf<PersistenceRuntimeImpl>,
  "init" | "close" | "hasDatabase" | "checkReadiness"
>;

export const revocableClientArtifactKinds = [
  "AuthorizationCode",
  "AccessToken",
  "RefreshToken",
  "Grant",
] as const;

export const buildArtifactCleanupSql = (limit: string | number) =>
  `with doomed as ( select id from oidc_artifacts where expires_at is not null and expires_at <= now() order by expires_at asc limit ${limit} ) delete from oidc_artifacts as oa using doomed where oa.id = doomed.id`;
