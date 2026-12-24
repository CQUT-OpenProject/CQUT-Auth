import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import type { StaticConfig } from "../config.js";
import { AppSettingsRepositoryImpl } from "./app-settings.repository.js";
import {
  ArtifactCleanupConfigurationError,
  ensureArtifactCleanupJob,
} from "./artifact-cleanup.scheduler.js";
import { ArtifactPayloadCipherServiceImpl } from "./artifact-payload-cipher.service.js";
import type {
  AppSettingsRepository,
  IdentityRepository,
  ManagementSessionRepository,
  OidcArtifactRepository,
  OidcClientRepository,
  PersistenceRuntime,
  ProjectRepository,
  SigningKeyRepository,
} from "./contracts.js";
import { IdentityRepositoryImpl } from "./identity.repository.js";
import { ManagementSessionRepositoryImpl } from "./management-session.repository.js";
import { OidcArtifactRepositoryImpl } from "./oidc-artifact.repository.js";
import { OidcClientRepositoryImpl } from "./oidc-client.repository.js";
import { ProjectRepositoryImpl } from "./project.repository.js";
import { SigningKeyRepositoryImpl } from "./signing-key.repository.js";

const REQUIRED_CLIENT_COLS = [
  "display_name",
  "description",
  "project_id",
  "created_by_subject_id",
  "client_type",
  "require_pkce",
  "lifecycle_status",
  "active_revision_id",
  "authorization_generation",
  "version",
];

async function loadSchemaSections(): Promise<[string, string]> {
  const sql = await readFile(
    new URL("../../scripts/init-db.sql", import.meta.url),
    "utf8",
  );
  const body = sql.split("-- SCHEMA_BEGIN")[1]?.split("-- SCHEMA_END")[0];
  const [beforeFk, afterFk] = body?.split("-- SCHEMA_AFTER_FK") ?? [];
  if (!beforeFk || !afterFk)
    throw new Error("scripts/init-db.sql is missing schema section markers");
  return [beforeFk, afterFk];
}

export class PersistenceRuntimeImpl {
  private pool: Pool | undefined;
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;
  private cleanupInFlight: Promise<void> | undefined;
  readonly identity: IdentityRepositoryImpl;
  readonly clients: OidcClientRepositoryImpl;
  readonly projects: ProjectRepositoryImpl;
  readonly sessions: ManagementSessionRepositoryImpl;
  readonly artifacts: OidcArtifactRepositoryImpl;
  readonly signingKeys: SigningKeyRepositoryImpl;
  readonly settings: AppSettingsRepositoryImpl;

  constructor(private readonly config: StaticConfig) {
    const getPool = () => this.pool;
    const cipher = new ArtifactPayloadCipherServiceImpl(
      config.artifactEncryptionSecret,
    );
    this.identity = new IdentityRepositoryImpl(getPool);
    this.projects = new ProjectRepositoryImpl(
      getPool,
      async (subjectId) =>
        (await this.identity.findSubject(subjectId))?.status === "active",
    );
    this.sessions = new ManagementSessionRepositoryImpl(getPool);
    this.artifacts = new OidcArtifactRepositoryImpl(
      getPool,
      config.interactionTtlSeconds,
      {
        enabled: config.artifactOpportunisticCleanupEnabled,
        sampleRate: config.artifactOpportunisticCleanupSampleRate,
        batchSize: config.artifactOpportunisticCleanupBatchSize,
        minIntervalSeconds: config.artifactOpportunisticCleanupIntervalSeconds,
      },
      cipher,
      async (clientId) => {
        const m = await this.clients.findManagedOidcClient(clientId);
        return m
          ? {
              lifecycleStatus: m.client.lifecycleStatus,
              authorizationGeneration: m.client.authorizationGeneration,
            }
          : null;
      },
    );
    this.clients = new OidcClientRepositoryImpl(
      getPool,
      (id) => cipher.hashLookupValue(id),
      (id) => this.artifacts.revokeArtifactsByClientId(id),
      (auth, projId, fn) =>
        this.projects.withMemoryProjectWrite(auth, projId, fn),
    );
    this.signingKeys = new SigningKeyRepositoryImpl(
      getPool,
      config.keyEncryptionSecret,
    );
    this.settings = new AppSettingsRepositoryImpl(getPool);
  }

  async init() {
    if (!this.config.databaseUrl) {
      if (!this.config.allowInMemoryStore)
        throw new Error("DATABASE_URL is required for oidc-op");
      console.warn(
        "DATABASE_URL not configured for oidc-op, using in-memory store",
      );
    } else {
      try {
        this.pool = new Pool({ connectionString: this.config.databaseUrl });
        await this.pool.query("select 1");
        const [beforeFk, afterFk] = await loadSchemaSections();
        await this.pool.query(beforeFk);
        await this.assertFreshClientSchema();
        await this.pool.query(afterFk);
        await ensureArtifactCleanupJob(this.pool, {
          schedule: this.config.artifactCleanupCron,
          batchSize: this.config.artifactCleanupBatchSize,
        });
      } catch (error) {
        await this.pool?.end().catch(() => undefined);
        this.pool = undefined;
        if (
          error instanceof ArtifactCleanupConfigurationError ||
          !this.config.allowInMemoryStore
        )
          throw error;
        console.warn(
          `database unavailable for oidc-op, using in-memory store: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }
    await this.projects.ensureSystemProject();
    this.cleanupTimer = setInterval(() => {
      if (this.cleanupInFlight) return;
      this.cleanupInFlight = this.sessions
        .deleteExpiredManagementSessions(new Date().toISOString())
        .then(() => undefined)
        .catch((err: unknown) =>
          console.warn("management session cleanup failed", err),
        )
        .finally(() => {
          this.cleanupInFlight = undefined;
        });
    }, 60_000);
    this.cleanupTimer.unref();
  }

  async close() {
    clearInterval(this.cleanupTimer);
    await this.cleanupInFlight;
    await this.pool?.end();
  }

  hasDatabase() {
    return Boolean(this.pool);
  }

  async checkReadiness() {
    if (!this.pool) return this.config.allowInMemoryStore;
    try {
      await this.pool.query("select 1");
      return true;
    } catch {
      return false;
    }
  }

  private async assertFreshClientSchema() {
    const res = await this.pool!.query(
      "select column_name from information_schema.columns where table_schema = current_schema() and table_name = 'oidc_clients'",
    );
    const cols = new Set(
      res.rows.map((r: { column_name: string }) => r.column_name),
    );
    const missing = REQUIRED_CLIENT_COLS.filter((c) => !cols.has(c));
    if (missing.length) {
      throw new Error(
        `incompatible legacy oidc_clients schema; rebuild the database for the client management release (missing: ${missing.join(", ")})`,
      );
    }
  }
}

export type PersistenceModules = {
  runtime: PersistenceRuntime;
  identity: IdentityRepository;
  projects: ProjectRepository;
  clients: OidcClientRepository;
  sessions: ManagementSessionRepository;
  artifacts: OidcArtifactRepository;
  signingKeys: SigningKeyRepository;
  settings: AppSettingsRepository;
};

export async function createPersistence(
  config: StaticConfig,
): Promise<PersistenceModules> {
  const runtime = new PersistenceRuntimeImpl(config);
  await runtime.init();
  const {
    identity,
    projects,
    clients,
    sessions,
    artifacts,
    signingKeys,
    settings,
  } = runtime;
  return {
    runtime,
    identity,
    projects,
    clients,
    sessions,
    artifacts,
    signingKeys,
    settings,
  };
}
