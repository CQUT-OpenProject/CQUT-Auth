import type { Pool } from "pg";
import type { ArtifactPayloadCipherServiceImpl } from "./artifact-payload-cipher.service.js";
import {
  buildArtifactCleanupSql,
  revocableClientArtifactKinds,
  type InteractionEmailVerificationResult,
  type PendingInteractionLogin,
} from "./contracts.js";
import {
  toIso,
  toOptionalIso,
  withTransaction,
  type Queryable,
} from "./pg-helpers.js";

type ArtifactRecord = {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  expiresAt?: string | undefined;
  consumedAt?: string | undefined;
  grantIdHash?: string | undefined;
  clientIdHash?: string | undefined;
  authorizationGeneration?: number | undefined;
  uidHash?: string | undefined;
  userCodeHash?: string | undefined;
  createdAt: string;
};

type ClientAuthState = {
  lifecycleStatus: "draft" | "active" | "disabled";
  authorizationGeneration: number;
};

const revocableKinds = new Set<string>(revocableClientArtifactKinds);
const internalGenerationKey = "__cqutAuthorizationGeneration";
const internalClientIdKey = "__cqutAuthorizationClientId";

export class ArtifactAlreadyConsumedError extends Error {
  readonly status = 400;
  readonly statusCode = 400;
  readonly expose = true;
  readonly error_description = "grant request is invalid";
  constructor() {
    super("invalid_grant");
    this.name = "ArtifactAlreadyConsumedError";
  }
}

export class OidcArtifactRepositoryImpl {
  private readonly artifacts = new Map<string, ArtifactRecord>();
  private cleanupInFlight: Promise<void> | undefined;
  private lastCleanupAt = 0;

  constructor(
    private readonly poolProvider: () => Pool | undefined,
    private readonly interactionTtlSeconds: number,
    private readonly cleanupOptions: {
      enabled: boolean;
      sampleRate: number;
      batchSize: number;
      minIntervalSeconds: number;
    },
    private readonly cipher: ArtifactPayloadCipherServiceImpl,
    private readonly findMemoryClientState: (
      clientId: string,
    ) => Promise<ClientAuthState | null> = async () => ({
      lifecycleStatus: "active",
      authorizationGeneration: 1,
    }),
  ) {
    if (cleanupOptions.enabled) {
      console.warn(
        "opportunistic oidc artifact cleanup is enabled; request paths may trigger extra database deletes",
      );
    }
  }

  async upsertArtifact(
    id: string,
    kind: string,
    payload: Record<string, unknown>,
    expiresIn: number,
    authorizationGeneration?: number,
  ): Promise<void> {
    this.maybeCleanupExpiredArtifacts();
    const pool = this.poolProvider();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const clientId =
      typeof payload["clientId"] === "string" ? payload["clientId"] : undefined;
    const hashField = (k: string) =>
      typeof payload[k] === "string"
        ? this.cipher.hashLookupValue(payload[k])
        : undefined;
    const build = (
      gen: number | undefined,
      consumedAt?: string,
    ): ArtifactRecord => ({
      id,
      kind,
      payload,
      expiresAt,
      consumedAt,
      grantIdHash: hashField("grantId"),
      clientIdHash: clientId
        ? this.cipher.hashLookupValue(clientId)
        : undefined,
      authorizationGeneration: gen,
      uidHash: hashField("uid"),
      userCodeHash: hashField("userCode"),
      createdAt: now,
    });

    if (!pool) {
      let gen = authorizationGeneration;
      if (clientId) {
        const state = await this.findMemoryClientState(clientId);
        if (!state || state.lifecycleStatus === "disabled") return;
        gen ??= state.authorizationGeneration;
      }
      this.artifacts.set(id, build(gen, this.artifacts.get(id)?.consumedAt));
      return;
    }

    const writePg = async (q: Queryable, gen: number | undefined) => {
      const a = build(gen);
      await q.query(
        `insert into oidc_artifacts (id, kind, grant_id_hash, client_id_hash, authorization_generation,
           uid_hash, user_code_hash, payload, expires_at, consumed_at, created_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::timestamptz,$10::timestamptz,$11::timestamptz)
         on conflict (id) do update set kind=excluded.kind, grant_id_hash=excluded.grant_id_hash,
           client_id_hash=excluded.client_id_hash, authorization_generation=excluded.authorization_generation,
           uid_hash=excluded.uid_hash, user_code_hash=excluded.user_code_hash, payload=excluded.payload,
           expires_at=excluded.expires_at, consumed_at=coalesce(oidc_artifacts.consumed_at, excluded.consumed_at)`,
        [
          a.id,
          a.kind,
          a.grantIdHash ?? null,
          a.clientIdHash ?? null,
          a.authorizationGeneration ?? null,
          a.uidHash ?? null,
          a.userCodeHash ?? null,
          JSON.stringify(await this.encryptPayload(payload)),
          a.expiresAt ?? null,
          a.consumedAt ?? null,
          a.createdAt,
        ],
      );
    };

    if (clientId && typeof pool.connect === "function") {
      await withTransaction(pool, async (conn, rollback) => {
        const row = (
          await conn.query(
            "select lifecycle_status, authorization_generation from oidc_clients where client_id=$1 for share",
            [clientId],
          )
        ).rows[0];
        if (!row || row["lifecycle_status"] === "disabled") {
          await rollback();
          return;
        }
        await writePg(
          conn,
          authorizationGeneration ?? Number(row["authorization_generation"]),
        );
      });
      return;
    }
    await writePg(
      pool,
      clientId ? (authorizationGeneration ?? 1) : authorizationGeneration,
    );
  }

  findArtifact(id: string): Promise<Record<string, unknown> | undefined> {
    return this.findByColumn("id", id);
  }

  async destroyArtifact(id: string): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      this.artifacts.delete(id);
      return;
    }
    await pool.query("delete from oidc_artifacts where id=$1", [id]);
  }

  async consumeArtifact(id: string): Promise<void> {
    const pool = this.poolProvider();
    if (!pool) {
      const record = this.artifacts.get(id);
      if (!record || record.consumedAt)
        throw new ArtifactAlreadyConsumedError();
      record.consumedAt = new Date().toISOString();
      return;
    }
    const res = await pool.query(
      "update oidc_artifacts set consumed_at=now() where id=$1 and consumed_at is null",
      [id],
    );
    if (res.rowCount !== 1) throw new ArtifactAlreadyConsumedError();
  }

  findArtifactByUid(
    uid: string,
    kind?: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.findByColumn(
      "uid_hash",
      this.cipher.hashLookupValue(uid),
      kind,
    );
  }

  findArtifactByUserCode(
    userCode: string,
  ): Promise<Record<string, unknown> | undefined> {
    return this.findByColumn(
      "user_code_hash",
      this.cipher.hashLookupValue(userCode),
    );
  }

  async revokeArtifactsByGrantId(grantId: string): Promise<void> {
    const pool = this.poolProvider();
    const hash = this.cipher.hashLookupValue(grantId);
    if (!pool) {
      for (const [id, a] of this.artifacts)
        if (a.grantIdHash === hash) this.artifacts.delete(id);
      return;
    }
    await pool.query("delete from oidc_artifacts where grant_id_hash=$1", [
      hash,
    ]);
  }

  async revokeArtifactsByClientId(clientId: string): Promise<void> {
    const pool = this.poolProvider();
    const hash = this.cipher.hashLookupValue(clientId);
    if (!pool) {
      for (const [id, a] of this.artifacts) {
        if (a.clientIdHash === hash && revocableKinds.has(a.kind))
          this.artifacts.delete(id);
      }
      return;
    }
    await pool.query(
      "delete from oidc_artifacts where client_id_hash=$1 and kind = any($2::text[])",
      [hash, [...revocableKinds]],
    );
  }

  saveInteractionLogin(
    uid: string,
    value: PendingInteractionLogin,
  ): Promise<void> {
    return this.upsertArtifact(
      `interaction_login:${uid}`,
      "InteractionLogin",
      value as unknown as Record<string, unknown>,
      this.interactionTtlSeconds,
    );
  }

  async getInteractionLogin(
    uid: string,
  ): Promise<PendingInteractionLogin | undefined> {
    return (await this.findArtifact(`interaction_login:${uid}`)) as
      | PendingInteractionLogin
      | undefined;
  }

  async verifyInteractionEmailCode(
    uid: string,
    expectedCodeHash: string,
    inputCodeHash: string,
    now: number,
    maxAttempts: number,
  ): Promise<InteractionEmailVerificationResult> {
    const id = `interaction_login:${uid}`;
    const pool = this.poolProvider();
    if (!pool) {
      const record = this.artifacts.get(id);
      return !record || this.isExpired(record)
        ? { status: "missing" }
        : applyEmailAttempt(
            record,
            expectedCodeHash,
            inputCodeHash,
            now,
            maxAttempts,
          );
    }
    return withTransaction(pool, async (conn) => {
      const row = (
        await conn.query(
          "select * from oidc_artifacts where id=$1 and (expires_at is null or expires_at > now()) for update",
          [id],
        )
      ).rows[0];
      const record = await this.mapArtifactRow(row);
      if (!record) return { status: "missing" };
      const result = applyEmailAttempt(
        record,
        expectedCodeHash,
        inputCodeHash,
        now,
        maxAttempts,
      );
      if (result.status !== "stale" && result.status !== "missing") {
        await conn.query(
          "update oidc_artifacts set payload=$2::jsonb where id=$1",
          [id, JSON.stringify(await this.encryptPayload(record.payload))],
        );
      }
      return result;
    });
  }

  deleteInteractionLogin(uid: string): Promise<void> {
    return this.destroyArtifact(`interaction_login:${uid}`);
  }

  async tryAcquireLoginGate(uid: string, ttlSeconds: number): Promise<boolean> {
    const id = `interaction_login_gate:${uid}`;
    const pool = this.poolProvider();
    if (!pool) {
      const existing = this.artifacts.get(id);
      if (existing && !this.isExpired(existing)) return false;
      this.artifacts.set(id, {
        id,
        kind: "InteractionLoginGate",
        payload: {},
        expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
        createdAt: new Date().toISOString(),
      });
      return true;
    }
    return withTransaction(pool, async (conn) => {
      const sel = await conn.query(
        "select id from oidc_artifacts where id=$1 and (expires_at is null or expires_at > now()) for update",
        [id],
      );
      if (sel.rows[0]) return false;
      await conn.query(
        "insert into oidc_artifacts (id, kind, payload, expires_at) values ($1, 'InteractionLoginGate', '{}'::jsonb, now() + make_interval(secs => $2))",
        [id, ttlSeconds],
      );
      return true;
    });
  }

  releaseLoginGate(uid: string): Promise<void> {
    return this.destroyArtifact(`interaction_login_gate:${uid}`);
  }

  private async findByColumn(
    column: "id" | "uid_hash" | "user_code_hash",
    value: string,
    kind?: string,
  ): Promise<Record<string, unknown> | undefined> {
    this.maybeCleanupExpiredArtifacts();
    const pool = this.poolProvider();
    let record: ArtifactRecord | null;
    if (!pool) {
      const found =
        column === "id"
          ? this.artifacts.get(value)
          : [...this.artifacts.values()].find(
              (c) =>
                c[column === "uid_hash" ? "uidHash" : "userCodeHash"] ===
                  value &&
                (kind === undefined || c.kind === kind),
            );
      record = found && !this.isExpired(found) ? found : null;
    } else {
      const res = await pool.query(
        `select * from oidc_artifacts where ${column} = $1 ${kind === undefined ? "" : "and kind = $2"}
           and (expires_at is null or expires_at > now()) limit 1`,
        kind === undefined ? [value] : [value, kind],
      );
      record = await this.mapArtifactRow(res.rows[0]);
    }
    return record ? this.mapArtifactPayload(record) : undefined;
  }

  private isExpired(record: ArtifactRecord): boolean {
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      this.artifacts.delete(record.id);
      return true;
    }
    return false;
  }

  private async mapArtifactRow(
    row: Record<string, unknown> | undefined,
  ): Promise<ArtifactRecord | null> {
    if (!row) return null;
    const id = String(row["id"]);
    let payload: Record<string, unknown>;
    try {
      const env = row["payload"] as Record<string, unknown> | null;
      if (
        !env ||
        typeof env !== "object" ||
        env["version"] !== 1 ||
        typeof env["ciphertext"] !== "string"
      ) {
        throw new Error("invalid payload envelope");
      }
      payload = await this.cipher.decryptPayload(env["ciphertext"]);
    } catch (error) {
      console.warn(
        `oidc artifact payload decrypt failed for ${id}: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      return null;
    }
    return {
      id,
      kind: String(row["kind"]),
      grantIdHash: (row["grant_id_hash"] as string | null) ?? undefined,
      clientIdHash: (row["client_id_hash"] as string | null) ?? undefined,
      authorizationGeneration:
        row["authorization_generation"] == null
          ? undefined
          : Number(row["authorization_generation"]),
      uidHash: (row["uid_hash"] as string | null) ?? undefined,
      userCodeHash: (row["user_code_hash"] as string | null) ?? undefined,
      payload,
      expiresAt: toOptionalIso(row["expires_at"]),
      consumedAt: toOptionalIso(row["consumed_at"]),
      createdAt: toIso(row["created_at"]),
    };
  }

  private async encryptPayload(payload: Record<string, unknown>) {
    return {
      version: 1 as const,
      ciphertext: await this.cipher.encryptPayload(payload),
    };
  }

  private async mapArtifactPayload(
    record: ArtifactRecord,
  ): Promise<Record<string, unknown> | undefined> {
    const clientId =
      typeof record.payload["clientId"] === "string"
        ? record.payload["clientId"]
        : undefined;
    if (
      clientId &&
      record.authorizationGeneration !== undefined &&
      revocableKinds.has(record.kind)
    ) {
      const state = await this.findClientState(clientId);
      if (
        !state ||
        state.lifecycleStatus === "disabled" ||
        state.authorizationGeneration !== record.authorizationGeneration
      ) {
        return undefined;
      }
    }
    return {
      ...record.payload,
      ...(clientId && record.authorizationGeneration !== undefined
        ? {
            [internalClientIdKey]: clientId,
            [internalGenerationKey]: record.authorizationGeneration,
          }
        : {}),
      ...(record.consumedAt
        ? { consumed: Math.floor(Date.parse(record.consumedAt) / 1000) }
        : {}),
    };
  }

  private async findClientState(
    clientId: string,
  ): Promise<ClientAuthState | null> {
    const pool = this.poolProvider();
    if (!pool) return this.findMemoryClientState(clientId);
    const row = (
      await pool.query(
        "select lifecycle_status, authorization_generation from oidc_clients where client_id=$1",
        [clientId],
      )
    ).rows[0];
    return row
      ? {
          lifecycleStatus: row["lifecycle_status"],
          authorizationGeneration: Number(row["authorization_generation"]),
        }
      : null;
  }

  private maybeCleanupExpiredArtifacts() {
    if (
      !this.cleanupOptions.enabled ||
      this.cleanupInFlight ||
      Math.random() > this.cleanupOptions.sampleRate
    )
      return;
    const now = Date.now();
    if (
      now - this.lastCleanupAt <
      this.cleanupOptions.minIntervalSeconds * 1000
    )
      return;
    this.lastCleanupAt = now;
    const pool = this.poolProvider();
    if (!pool) {
      for (const [id, a] of this.artifacts) {
        if (a.expiresAt && Date.parse(a.expiresAt) <= now)
          this.artifacts.delete(id);
      }
      return;
    }
    this.cleanupInFlight = pool
      .query(buildArtifactCleanupSql("$1"), [this.cleanupOptions.batchSize])
      .then(() => undefined)
      .catch((error) =>
        console.warn(
          `opportunistic oidc artifact cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`,
        ),
      )
      .finally(() => {
        this.cleanupInFlight = undefined;
      });
  }
}

function applyEmailAttempt(
  record: ArtifactRecord,
  expectedCodeHash: string,
  inputCodeHash: string,
  now: number,
  maxAttempts: number,
): InteractionEmailVerificationResult {
  const pending = record.payload as unknown as PendingInteractionLogin;
  const v = pending.emailVerification;
  if (!v) return { status: "missing" };
  if (v.codeHash !== expectedCodeHash) return { status: "stale" };
  const { email } = v;
  if (v.expiresAt <= now) {
    delete pending.emailVerification;
    return { status: "expired", email };
  }
  if (v.attempts >= maxAttempts) {
    delete pending.emailVerification;
    return { status: "locked", email };
  }
  if (v.codeHash === inputCodeHash) {
    delete pending.emailVerification;
    return { status: "verified", email, pending };
  }
  const attemptsRemaining = maxAttempts - ++v.attempts;
  if (attemptsRemaining === 0) {
    delete pending.emailVerification;
    return { status: "locked", email };
  }
  return {
    status: "incorrect",
    email,
    nextResendAt: v.nextResendAt,
    attemptsRemaining,
  };
}
