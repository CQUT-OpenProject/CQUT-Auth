import type { Pool, PoolClient } from "pg";
import { ClientManagementError } from "../management/management-error.js";
import {
  assertProjectAccess,
  type ProjectWriteAuthorization,
} from "../projects/project-access.js";
import {
  revocableClientArtifactKinds,
  type ActiveOidcClientRecord,
  type ClientProjectLimits,
  type ClientRevisionStatus,
  type ClientSecurityMutationResult,
  type ManagedOidcClientRecord,
  type OidcClientAuditRecord,
  type OidcClientRecord,
  type OidcClientRevisionRecord,
  type OidcClientSecretRecord,
  type ProjectRecord,
  type RevisionMutationResult,
} from "./contracts.js";
import {
  insertAuditLog,
  mapAuditRow,
  mapProjectRow,
  toIso,
  withTransaction,
  type Queryable,
} from "./pg-helpers.js";

const REV_COLS = [
  "revision_id",
  "revision_number",
  "review_status",
  "redirect_uris",
  "post_logout_redirect_uris",
  "scope_whitelist",
  "rejection_reason",
  "created_at",
  "updated_at",
  "version",
];
const revCols = (a: string) =>
  REV_COLS.map((c) => `${a}.${c} as ${a}_${c}`).join(", ");
const MANAGED_SELECT = `select c.*, ${revCols("ar")}, ${revCols("pr")} from oidc_clients c
  left join oidc_client_revisions ar on ar.revision_id = c.active_revision_id
  left join lateral (select * from oidc_client_revisions r
    where c.lifecycle_status <> 'disabled' and r.client_id = c.client_id
      and r.review_status in ('draft', 'pending', 'rejected')
      and (ar.revision_number is null or r.revision_number > ar.revision_number)
    order by r.revision_number desc limit 1) pr on true`;
const INSERT_CLIENT_SQL = `insert into oidc_clients (client_id, project_id, display_name, description, created_by_subject_id, client_type, auto_consent, lifecycle_status, active_revision_id, authorization_generation, created_at, updated_at, version, require_pkce)
  values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12::timestamptz,$13,$14)`;

type MemoryProjectWrite = <T>(
  auth: ProjectWriteAuthorization,
  projectId: string,
  fn: (project: ProjectRecord) => Promise<T>,
) => Promise<T>;

export class OidcClientRepositoryImpl {
  private readonly clients = new Map<string, OidcClientRecord>();
  private readonly revisions = new Map<number, OidcClientRevisionRecord>();
  private readonly secrets = new Map<string, OidcClientSecretRecord>();
  private readonly audits: OidcClientAuditRecord[] = [];
  private readonly quotaSubjects = new Map<string, string | null>();
  private nextRevId = 1;

  constructor(
    private readonly poolProvider: () => Pool | undefined,
    private readonly hashClientId: (id: string) => string = (v) => v,
    private readonly revokeMemArtifacts: (
      id: string,
    ) => Promise<void> = async () => {},
    private readonly withMemProjectWrite?: MemoryProjectWrite,
  ) {}

  async upsertOidcClient(
    active: ActiveOidcClientRecord,
  ): Promise<ActiveOidcClientRecord> {
    const pool = this.poolProvider();
    if (!pool) {
      const rev = this.assignRevId(active.activeRevision);
      this.revisions.set(rev.revisionId, rev);
      this.clients.set(active.clientId, {
        ...clientPart(active),
        activeRevisionId: rev.revisionId,
      });
      this.quotaSubjects.set(active.clientId, null);
      for (const [id, s] of this.secrets)
        if (s.clientId === active.clientId) this.secrets.delete(id);
      for (const s of bootstrapSecrets(active)) this.secrets.set(s.secretId, s);
      return toActive(
        this.clients.get(active.clientId)!,
        rev,
        this.usableMemSecrets(active.clientId),
      );
    }
    return withTransaction(pool, (conn) => this.upsertActive(conn, active));
  }

  async countOidcClients(): Promise<number> {
    const pool = this.poolProvider();
    if (!pool) return this.clients.size;
    return Number(
      (await pool.query("select count(*)::int as c from oidc_clients")).rows[0]
        ?.c ?? 0,
    );
  }

  async initializeOidcClientsIfEmpty(
    clients: ActiveOidcClientRecord[],
    audits: OidcClientAuditRecord[],
  ): Promise<{ imported: boolean; count: number }> {
    const pool = this.poolProvider();
    if (!pool) {
      if (this.clients.size > 0) return { imported: false, count: 0 };
      for (const c of clients) await this.upsertOidcClient(c);
      this.audits.push(
        ...audits.map((a) =>
          enrichRevAudit(a, this.memManaged(a.clientId)?.activeRevision),
        ),
      );
      return { imported: true, count: clients.length };
    }
    return withTransaction(pool, async (conn) => {
      await conn.query(
        "select pg_advisory_xact_lock(hashtext('cqut-auth:oidc-client-initialize'))",
      );
      if (
        Number(
          (await conn.query("select count(*)::int as c from oidc_clients"))
            .rows[0]?.c ?? 0,
        ) > 0
      ) {
        return { imported: false, count: 0 };
      }
      const revs = new Map<string, OidcClientRevisionRecord>();
      for (const c of clients)
        revs.set(c.clientId, (await this.upsertActive(conn, c)).activeRevision);
      for (const a of audits)
        await insertAuditLog(conn, enrichRevAudit(a, revs.get(a.clientId)));
      return { imported: true, count: clients.length };
    });
  }

  async createOidcClient(
    client: OidcClientRecord,
    revision: OidcClientRevisionRecord,
    secret: OidcClientSecretRecord | undefined,
    audits: OidcClientAuditRecord[],
    limits: ClientProjectLimits | undefined,
    auth: ProjectWriteAuthorization,
  ): Promise<ManagedOidcClientRecord | null> {
    const pool = this.poolProvider();
    if (!pool) {
      return this.runMemWrite(auth, client.projectId, async (project) => {
        if (this.clients.has(client.clientId))
          throw new Error(`oidc client already exists: ${client.clientId}`);
        if (
          limits &&
          this.memQuotaExceeded(
            client.projectId,
            project.createdBySubjectId,
            limits,
          )
        )
          return null;
        const rev = this.assignRevId(revision);
        this.clients.set(
          client.clientId,
          rev.status === "approved"
            ? {
                ...client,
                lifecycleStatus: "active",
                activeRevisionId: rev.revisionId,
              }
            : client,
        );
        this.quotaSubjects.set(client.clientId, project.createdBySubjectId);
        this.revisions.set(rev.revisionId, rev);
        if (secret) this.secrets.set(secret.secretId, secret);
        this.audits.push(...audits.map((a) => enrichRevAudit(a, rev)));
        return this.memManaged(client.clientId);
      });
    }
    const ok = await withTransaction(pool, async (conn, rollback) => {
      const project = await this.authorizeWrite(conn, auth);
      if (client.projectId !== auth.projectId) {
        throw new ClientManagementError(404, "not_found", "project not found");
      }
      if (limits) {
        if (project.createdBySubjectId) {
          await conn.query("select pg_advisory_xact_lock(hashtext($1))", [
            `cqut-auth:oidc-client-creator:${project.createdBySubjectId}`,
          ]);
        }
        const row = (
          await conn.query(
            `select count(*) filter (where c.project_id = $1 and c.lifecycle_status <> 'disabled')::int as proj,
                    count(*) filter (where p.created_by_subject_id = $2 and c.lifecycle_status <> 'disabled')::int as subj
             from oidc_clients c join projects p on p.project_id = c.project_id`,
            [client.projectId, project.createdBySubjectId],
          )
        ).rows[0];
        if (
          Number(row?.["proj"] ?? 0) >= limits.maxNonDisabledClients ||
          (project.createdBySubjectId !== null &&
            Number(row?.["subj"] ?? 0) >=
              limits.maxNonDisabledClientsPerSubject)
        ) {
          await rollback();
          return false;
        }
      }
      await conn.query(INSERT_CLIENT_SQL, clientValues(client));
      const rev = await this.insertRevision(conn, revision);
      if (revision.status === "approved") {
        await conn.query(
          "update oidc_clients set lifecycle_status = 'active', active_revision_id = $2, updated_at = $3::timestamptz where client_id = $1",
          [client.clientId, rev.revisionId, revision.updatedAt],
        );
      }
      if (secret) await this.insertSecret(conn, secret);
      for (const a of audits)
        await insertAuditLog(conn, enrichRevAudit(a, rev));
      return true;
    });
    return ok ? this.findManagedOidcClient(client.clientId) : null;
  }

  updateOidcClientMetadata(
    clientId: string,
    patch: Pick<
      OidcClientRecord,
      "displayName" | "description" | "requirePkce" | "updatedAt"
    >,
    expectedVersion: number,
    audit: OidcClientAuditRecord,
    auth: ProjectWriteAuthorization,
  ): Promise<ManagedOidcClientRecord | null> {
    return this.mutateVersioned(
      clientId,
      expectedVersion,
      auth,
      async (cur) => {
        this.bumpMemClient(cur, patch);
        this.audits.push(audit);
      },
      async (conn) => {
        const res = await conn.query(
          `update oidc_clients set display_name=$2, description=$3, require_pkce=$4,
             updated_at=$5::timestamptz, version=version+1 where client_id=$1 and version=$6`,
          [
            clientId,
            patch.displayName,
            patch.description,
            patch.requirePkce,
            patch.updatedAt,
            expectedVersion,
          ],
        );
        if (res.rowCount !== 1) return false;
        await insertAuditLog(conn, audit);
        return true;
      },
    );
  }

  async saveOidcClientRevision(
    clientId: string,
    revision: OidcClientRevisionRecord,
    audits: OidcClientAuditRecord[],
    auth: ProjectWriteAuthorization,
  ): Promise<RevisionMutationResult> {
    const pool = this.poolProvider();
    if (!pool) {
      const managed = this.memManaged(clientId);
      return this.runMemWrite(
        auth,
        managed?.client.projectId ?? "",
        async () => {
          if (!managed || managed.client.lifecycleStatus === "disabled") {
            return { status: "version_conflict" };
          }
          const rev = this.assignRevId(revision);
          this.revisions.set(rev.revisionId, rev);
          this.audits.push(...audits.map((a) => enrichRevAudit(a, rev, true)));
          if (rev.status === "approved") {
            this.bumpMemClient(managed.client, {
              lifecycleStatus: "active",
              activeRevisionId: rev.revisionId,
              updatedAt: rev.updatedAt,
            });
          }
          return this.updatedResult(clientId);
        },
      );
    }
    await this.pgClientTx(pool, auth, clientId, async (conn) => {
      const saved = await this.insertRevision(conn, revision);
      if (saved.status === "approved") {
        await conn.query(
          `update oidc_clients set lifecycle_status='active', active_revision_id=$2,
             updated_at=$3::timestamptz, version=version+1
           where client_id=$1 and lifecycle_status <> 'disabled'`,
          [clientId, saved.revisionId, revision.updatedAt],
        );
      }
      for (const a of audits)
        await insertAuditLog(conn, enrichRevAudit(a, saved, true));
    });
    return this.updatedResult(clientId);
  }

  disableOidcClient(
    clientId: string,
    expectedVersion: number,
    updatedAt: string,
    audits: OidcClientAuditRecord[],
    auth: ProjectWriteAuthorization,
  ): Promise<ManagedOidcClientRecord | null> {
    return this.mutateVersioned(
      clientId,
      expectedVersion,
      auth,
      async (cur) => {
        this.bumpMemClient(cur, {
          lifecycleStatus: "disabled",
          authorizationGeneration: cur.authorizationGeneration + 1,
          updatedAt,
        });
        for (const r of this.revisions.values()) {
          if (
            r.clientId === clientId &&
            (r.status === "draft" || r.status === "pending")
          ) {
            this.revisions.set(r.revisionId, {
              ...r,
              status: "cancelled",
              updatedAt,
              version: r.version + 1,
            });
          }
        }
        for (const [id, s] of this.secrets) {
          if (s.clientId === clientId && s.status !== "revoked") {
            this.secrets.set(id, {
              ...s,
              status: "revoked",
              revokedAt: updatedAt,
              version: s.version + 1,
            });
            this.audits.push(secretRevokedAudit(audits[0]!, id));
          }
        }
        await this.revokeMemArtifacts(clientId);
        this.audits.push(...audits);
      },
      async (conn) => {
        const res = await conn.query(
          `update oidc_clients set lifecycle_status='disabled', updated_at=now(),
             authorization_generation=authorization_generation+1, version=version+1
           where client_id=$1 and version=$2`,
          [clientId, expectedVersion],
        );
        if (res.rowCount !== 1) return false;
        await conn.query(
          `update oidc_client_revisions set review_status='cancelled', rejection_reason=null,
             updated_at=$2::timestamptz, version=version+1
           where client_id=$1 and review_status in ('draft', 'pending')`,
          [clientId, updatedAt],
        );
        const revoked = await conn.query(
          `update oidc_client_secrets set status='revoked', revoked_at=$2::timestamptz, version=version+1
           where client_id=$1 and status <> 'revoked' returning secret_id`,
          [clientId, updatedAt],
        );
        await this.deleteClientArtifacts(conn, clientId);
        for (const a of audits) await insertAuditLog(conn, a);
        for (const row of revoked.rows) {
          await insertAuditLog(
            conn,
            secretRevokedAudit(audits[0]!, String(row["secret_id"])),
          );
        }
        return true;
      },
    );
  }

  async rotateOidcClientSecret(
    clientId: string,
    secret: OidcClientSecretRecord,
    expectedVer: number,
    graceSec: number,
    minIntervalSec: number,
    audit: OidcClientAuditRecord,
    auth: ProjectWriteAuthorization,
  ): Promise<ClientSecurityMutationResult> {
    const pool = this.poolProvider();
    if (!pool) {
      const cur = this.clients.get(clientId);
      return this.runMemWrite(auth, cur?.projectId ?? "", async () => {
        if (!cur || cur.version !== expectedVer)
          return { status: "version_conflict" };
        const usable = this.usableMemSecrets(clientId, secret.createdAt);
        if (usable.length >= 2) return { status: "secret_limit_exceeded" };
        const newest = [...this.secrets.values()]
          .filter((c) => c.clientId === clientId)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (newest) {
          const retry = Math.ceil(
            (Date.parse(newest.createdAt) +
              minIntervalSec * 1000 -
              Date.parse(secret.createdAt)) /
              1000,
          );
          if (retry > 0)
            return {
              status: "secret_rotation_cooldown",
              retryAfterSeconds: retry,
            };
        }
        const active = usable.find((c) => c.status === "active");
        if (active) {
          this.secrets.set(active.secretId, {
            ...active,
            status: graceSec === 0 ? "revoked" : "retiring",
            expiresAt:
              graceSec === 0
                ? active.expiresAt
                : new Date(
                    Date.parse(secret.createdAt) + graceSec * 1000,
                  ).toISOString(),
            revokedAt: graceSec === 0 ? secret.createdAt : null,
            version: active.version + 1,
          });
          this.audits.push(
            secretTransitionAudit(audit, active.secretId, graceSec),
          );
        }
        this.secrets.set(secret.secretId, secret);
        this.bumpMemClient(cur, { updatedAt: secret.createdAt });
        this.audits.push(audit);
        const terminal = [...this.secrets.values()]
          .filter(
            (c) =>
              c.clientId === clientId &&
              (c.status === "revoked" ||
                (c.status === "retiring" &&
                  c.expiresAt !== null &&
                  c.expiresAt <= secret.createdAt)),
          )
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        for (const old of terminal.slice(100))
          this.secrets.delete(old.secretId);
        return {
          status: "updated",
          client: this.memManaged(clientId)!,
          secret,
        };
      });
    }
    const result = await this.pgClientTx<
      | { status: "updated"; secret: OidcClientSecretRecord }
      | Exclude<ClientSecurityMutationResult, { status: "updated" }>
    >(pool, auth, clientId, async (conn, rollback) => {
      if (!(await pgHasVersion(conn, clientId, expectedVer))) {
        await rollback();
        return { status: "version_conflict" };
      }
      const usable = await conn.query(
        `select secret_id from oidc_client_secrets where client_id=$1
           and status in ('active', 'retiring') and (expires_at is null or expires_at > now()) for update`,
        [clientId],
      );
      if ((usable.rowCount ?? 0) >= 2) {
        await rollback();
        return { status: "secret_limit_exceeded" };
      }
      if (minIntervalSec > 0) {
        const newest = await conn.query(
          `select greatest(0, least(2147483647, ceil(extract(epoch from
             (created_at + ($2 * interval '1 second') - now())))))::int as retry
           from oidc_client_secrets where client_id=$1 order by created_at desc limit 1`,
          [clientId, minIntervalSec],
        );
        const retry = Number(newest.rows[0]?.["retry"] ?? 0);
        if (retry > 0) {
          await rollback();
          return {
            status: "secret_rotation_cooldown",
            retryAfterSeconds: retry,
          };
        }
      }
      const transitioned =
        graceSec === 0
          ? await conn.query(
              `update oidc_client_secrets set status='revoked', revoked_at=now(), version=version+1
               where client_id=$1 and status='active' returning secret_id`,
              [clientId],
            )
          : await conn.query(
              `update oidc_client_secrets set status='retiring',
                 expires_at=now() + ($2 * interval '1 second'), version=version+1
               where client_id=$1 and status='active' returning secret_id`,
              [clientId, graceSec],
            );
      const inserted = await this.insertSecret(conn, secret, true);
      await conn.query(
        "update oidc_clients set updated_at=now(), version=version+1 where client_id=$1 and version=$2",
        [clientId, expectedVer],
      );
      await insertAuditLog(conn, audit);
      for (const row of transitioned.rows) {
        await insertAuditLog(
          conn,
          secretTransitionAudit(audit, String(row["secret_id"]), graceSec),
        );
      }
      await conn.query(
        `delete from oidc_client_secrets where secret_id in (
           select secret_id from oidc_client_secrets where client_id=$1
             and (status='revoked' or (status='retiring' and expires_at <= now()))
           order by created_at desc, secret_id offset 100)`,
        [clientId],
      );
      return { status: "updated", secret: inserted };
    });
    return result.status === "updated"
      ? {
          status: "updated",
          client: (await this.findManagedOidcClient(clientId))!,
          secret: result.secret,
        }
      : result;
  }

  async revokeOidcClientSecret(
    clientId: string,
    secretId: string,
    expectedVer: number,
    expectedSecretVer: number,
    updatedAt: string,
    audit: OidcClientAuditRecord,
    auth: ProjectWriteAuthorization,
  ): Promise<ClientSecurityMutationResult> {
    const pool = this.poolProvider();
    if (!pool) {
      const cur = this.clients.get(clientId);
      return this.runMemWrite(auth, cur?.projectId ?? "", async () => {
        if (!cur || cur.version !== expectedVer)
          return { status: "version_conflict" };
        const s = this.secrets.get(secretId);
        if (!s || s.clientId !== clientId)
          return { status: "secret_not_found" };
        if (s.version !== expectedSecretVer || s.status === "revoked")
          return { status: "version_conflict" };
        this.secrets.set(secretId, {
          ...s,
          status: "revoked",
          revokedAt: updatedAt,
          version: s.version + 1,
        });
        this.bumpMemClient(cur, { updatedAt });
        this.audits.push(audit);
        return { status: "updated", client: this.memManaged(clientId)! };
      });
    }
    const status = await this.pgClientTx<
      "updated" | "version_conflict" | "secret_not_found"
    >(pool, auth, clientId, async (conn, rollback) => {
      if (!(await pgHasVersion(conn, clientId, expectedVer))) {
        await rollback();
        return "version_conflict";
      }
      const existing = await conn.query(
        "select status, version from oidc_client_secrets where client_id=$1 and secret_id=$2 for update",
        [clientId, secretId],
      );
      if (!existing.rowCount) {
        await rollback();
        return "secret_not_found";
      }
      const res = await conn.query(
        `update oidc_client_secrets set status='revoked', revoked_at=$4::timestamptz, version=version+1
           where client_id=$1 and secret_id=$2 and version=$3 and status <> 'revoked'`,
        [clientId, secretId, expectedSecretVer, updatedAt],
      );
      if (res.rowCount !== 1) {
        await rollback();
        return "version_conflict";
      }
      await conn.query(
        "update oidc_clients set updated_at=now(), version=version+1 where client_id=$1 and version=$2",
        [clientId, expectedVer],
      );
      await insertAuditLog(conn, audit);
      return "updated";
    });
    return status === "updated"
      ? { status, client: (await this.findManagedOidcClient(clientId))! }
      : { status };
  }

  revokeOidcClientAuthorizations(
    clientId: string,
    expectedVer: number,
    updatedAt: string,
    audit: OidcClientAuditRecord,
    auth: ProjectWriteAuthorization,
  ): Promise<ManagedOidcClientRecord | null> {
    return this.mutateVersioned(
      clientId,
      expectedVer,
      auth,
      async (cur) => {
        await this.revokeMemArtifacts(clientId);
        this.bumpMemClient(cur, {
          authorizationGeneration: cur.authorizationGeneration + 1,
          updatedAt,
        });
        this.audits.push(audit);
      },
      async (conn) => {
        const res = await conn.query(
          `update oidc_clients set updated_at=now(), authorization_generation=authorization_generation+1,
             version=version+1 where client_id=$1 and version=$2`,
          [clientId, expectedVer],
        );
        if (res.rowCount !== 1) return false;
        await this.deleteClientArtifacts(conn, clientId);
        await insertAuditLog(conn, audit);
        return true;
      },
    );
  }

  async findManagedOidcClient(
    clientId: string,
  ): Promise<ManagedOidcClientRecord | null> {
    const pool = this.poolProvider();
    if (!pool) return this.memManaged(clientId);
    const managed = mapManagedRow(
      (await pool.query(`${MANAGED_SELECT} where c.client_id=$1`, [clientId]))
        .rows[0],
    );
    if (managed) managed.secrets = await listSecrets(clientId, pool);
    return managed;
  }

  async findOidcClient(
    clientId: string,
  ): Promise<ActiveOidcClientRecord | null> {
    const pool = this.poolProvider();
    const managed = pool
      ? mapManagedRow(
          (
            await pool.query(
              `select c.*, ${revCols("ar")} from oidc_clients c
               join oidc_client_revisions ar on ar.revision_id = c.active_revision_id
               where c.client_id=$1 and c.lifecycle_status='active'`,
              [clientId],
            )
          ).rows[0],
        )
      : this.memManaged(clientId);
    if (
      !managed ||
      managed.client.lifecycleStatus !== "active" ||
      !managed.activeRevision
    )
      return null;
    const usable = pool
      ? await listSecrets(clientId, pool, true)
      : managed.secrets.filter((s) => isUsableSecret(s));
    return toActive(managed.client, managed.activeRevision, usable);
  }

  async listActiveOidcClients(): Promise<ActiveOidcClientRecord[]> {
    return (await this.listManaged("active")).flatMap((e) =>
      e.activeRevision
        ? [
            toActive(
              e.client,
              e.activeRevision,
              e.secrets.filter((s) => isUsableSecret(s)),
            ),
          ]
        : [],
    );
  }

  async listActiveOidcClientRedirectUris(): Promise<string[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return [...this.clients.values()].flatMap((c) =>
        c.lifecycleStatus === "active" && c.activeRevisionId
          ? (this.revisions.get(c.activeRevisionId)?.redirectUris ?? [])
          : [],
      );
    }
    const res = await pool.query(
      `select ar.redirect_uris from oidc_clients c
       join oidc_client_revisions ar on ar.revision_id = c.active_revision_id
       where c.lifecycle_status='active'`,
    );
    return res.rows.flatMap(
      (r: { redirect_uris: string[] }) => r.redirect_uris,
    );
  }

  listOidcClientsByProject(
    projectId: string,
  ): Promise<ManagedOidcClientRecord[]> {
    return this.listManaged("project", projectId);
  }

  async listOidcClientAuditLogs(
    clientId?: string,
  ): Promise<OidcClientAuditRecord[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return this.audits
        .filter((a) => !clientId || a.clientId === clientId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    const res = clientId
      ? await pool.query(
          "select * from project_audit_logs where client_id=$1 order by created_at, id",
          [clientId],
        )
      : await pool.query(
          "select * from project_audit_logs where client_id is not null order by created_at, id",
        );
    return res.rows.map((r) => mapAuditRow(r) as OidcClientAuditRecord);
  }

  private async mutateVersioned(
    clientId: string,
    expectedVer: number,
    auth: ProjectWriteAuthorization,
    onMem: (cur: OidcClientRecord) => Promise<void>,
    onPg: (conn: PoolClient) => Promise<boolean>,
  ): Promise<ManagedOidcClientRecord | null> {
    const pool = this.poolProvider();
    if (!pool) {
      const cur = this.clients.get(clientId);
      return this.runMemWrite(auth, cur?.projectId ?? "", async () => {
        if (!cur || cur.version !== expectedVer) return null;
        await onMem(cur);
        return this.memManaged(clientId);
      });
    }
    const ok = await this.pgClientTx(
      pool,
      auth,
      clientId,
      async (conn, rollback) => {
        if (await onPg(conn)) return true;
        await rollback();
        return false;
      },
    );
    return ok ? this.findManagedOidcClient(clientId) : null;
  }

  private bumpMemClient(
    cur: OidcClientRecord,
    patch: Partial<OidcClientRecord>,
  ) {
    this.clients.set(cur.clientId, {
      ...cur,
      ...patch,
      version: cur.version + 1,
    });
  }

  private runMemWrite<T>(
    auth: ProjectWriteAuthorization,
    projectId: string,
    fn: (project: ProjectRecord) => Promise<T>,
  ): Promise<T> {
    if (this.withMemProjectWrite)
      return this.withMemProjectWrite(auth, projectId, fn);
    return fn({
      projectId: auth.projectId,
      name: "",
      description: "",
      status: "active",
      createdBySubjectId: null,
      version: 1,
      createdAt: "",
      updatedAt: "",
    });
  }

  private pgClientTx<T>(
    pool: Pool,
    auth: ProjectWriteAuthorization,
    clientId: string,
    fn: (conn: PoolClient, rollback: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return withTransaction(pool, async (conn, rollback) => {
      await this.authorizeWrite(conn, auth, clientId);
      return fn(conn, rollback);
    });
  }

  private async listManaged(
    filter: "active" | "project",
    projectId?: string,
  ): Promise<ManagedOidcClientRecord[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return [...this.clients.values()]
        .filter((c) =>
          filter === "project"
            ? c.projectId === projectId
            : c.lifecycleStatus === "active",
        )
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            a.clientId.localeCompare(b.clientId),
        )
        .map((c) => this.memManaged(c.clientId)!);
    }
    const where =
      filter === "project" ? "c.project_id=$1" : "c.lifecycle_status='active'";
    const res = await pool.query(
      `${MANAGED_SELECT} where ${where} order by c.updated_at desc, c.client_id`,
      filter === "project" ? [projectId] : [],
    );
    const clients = res.rows.map((r) => mapManagedRow(r)!);
    if (!clients.length) return clients;
    const secrets = await pool.query(
      "select * from oidc_client_secrets where client_id = any($1::text[]) order by created_at desc, secret_id",
      [clients.map((e) => e.client.clientId)],
    );
    const byId = new Map(clients.map((e) => [e.client.clientId, e]));
    for (const row of secrets.rows) {
      const s = mapSecretRow(row);
      byId.get(s.clientId)!.secrets.push(s);
    }
    return clients;
  }

  private memManaged(clientId: string): ManagedOidcClientRecord | null {
    const client = this.clients.get(clientId);
    if (!client) return null;
    const activeRevision = client.activeRevisionId
      ? (this.revisions.get(client.activeRevisionId) ?? null)
      : null;
    return {
      client,
      secrets: [...this.secrets.values()]
        .filter((s) => s.clientId === clientId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      activeRevision,
      proposedRevision:
        client.lifecycleStatus === "disabled"
          ? null
          : ([...this.revisions.values()]
              .filter(
                (r) =>
                  r.clientId === clientId &&
                  (r.status === "draft" ||
                    r.status === "pending" ||
                    r.status === "rejected") &&
                  (!activeRevision ||
                    r.revisionNumber > activeRevision.revisionNumber),
              )
              .sort((a, b) => b.revisionNumber - a.revisionNumber)[0] ?? null),
    };
  }

  private async updatedResult(
    clientId: string,
  ): Promise<RevisionMutationResult> {
    const client = await this.findManagedOidcClient(clientId);
    return client
      ? { status: "updated", client }
      : { status: "version_conflict" };
  }

  private assignRevId(rev: OidcClientRevisionRecord) {
    if (rev.revisionId > 0) {
      this.nextRevId = Math.max(this.nextRevId, rev.revisionId + 1);
      return rev;
    }
    return { ...rev, revisionId: this.nextRevId++ };
  }

  private memQuotaExceeded(
    projectId: string,
    subjectId: string | null,
    limits: ClientProjectLimits,
  ) {
    const active = [...this.clients.values()].filter(
      (c) => c.lifecycleStatus !== "disabled",
    );
    return (
      active.filter((c) => c.projectId === projectId).length >=
        limits.maxNonDisabledClients ||
      (subjectId !== null &&
        active.filter((c) => this.quotaSubjects.get(c.clientId) === subjectId)
          .length >= limits.maxNonDisabledClientsPerSubject)
    );
  }

  private async authorizeWrite(
    q: Queryable,
    auth: ProjectWriteAuthorization,
    clientId?: string,
  ) {
    const row = (
      await q.query(
        `select p.*, pm.role from projects p
         left join project_members pm on pm.project_id=p.project_id and pm.subject_id=$2
         where p.project_id=$1 for update of p`,
        [auth.projectId, auth.actor.subjectId],
      )
    ).rows[0] as Record<string, unknown> | undefined;
    const project = row ? mapProjectRow(row) : null;
    assertProjectAccess(
      auth.actor,
      project,
      (row?.["role"] as "owner" | "maintainer" | "viewer" | null) ?? null,
      auth.action,
    );
    if (clientId) {
      const c = await q.query(
        "select project_id from oidc_clients where client_id=$1 for update",
        [clientId],
      );
      if (c.rows[0]?.["project_id"] !== auth.projectId) {
        throw new ClientManagementError(404, "not_found", "client not found");
      }
    }
    return project!;
  }

  private async insertRevision(
    q: Queryable,
    r: OidcClientRevisionRecord,
    upsert = false,
  ) {
    const onConflict = upsert
      ? `on conflict (client_id, revision_number) do update set review_status=excluded.review_status,
         redirect_uris=excluded.redirect_uris, post_logout_redirect_uris=excluded.post_logout_redirect_uris,
         scope_whitelist=excluded.scope_whitelist, rejection_reason=excluded.rejection_reason,
         updated_at=excluded.updated_at, version=excluded.version`
      : "";
    const res = await q.query(
      `insert into oidc_client_revisions (client_id, revision_number, review_status, redirect_uris,
         post_logout_redirect_uris, scope_whitelist, rejection_reason, created_at, updated_at, version)
       values ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8::timestamptz,$9::timestamptz,$10) ${onConflict} returning *`,
      [
        r.clientId,
        r.revisionNumber,
        r.status,
        JSON.stringify(r.redirectUris),
        JSON.stringify(r.postLogoutRedirectUris),
        JSON.stringify(r.scopeWhitelist),
        r.rejectionReason ?? null,
        r.createdAt,
        r.updatedAt,
        r.version,
      ],
    );
    return mapRevisionRow(res.rows[0])!;
  }

  private async insertSecret(
    q: Queryable,
    s: OidcClientSecretRecord,
    useDbTime = false,
  ) {
    const res = await q.query(
      `insert into oidc_client_secrets (secret_id, client_id, secret_digest, status, created_at, expires_at, revoked_at, version)
       values ($1,$2,$3,$4,coalesce($5::timestamptz, now()),$6::timestamptz,$7::timestamptz,$8) returning *`,
      [
        s.secretId,
        s.clientId,
        s.secretDigest,
        s.status,
        useDbTime ? null : s.createdAt,
        s.expiresAt,
        s.revokedAt,
        s.version,
      ],
    );
    return mapSecretRow(res.rows[0]);
  }

  private usableMemSecrets(clientId: string, now?: string) {
    return [...this.secrets.values()].filter(
      (s) => s.clientId === clientId && isUsableSecret(s, now),
    );
  }

  private deleteClientArtifacts(q: Queryable, clientId: string) {
    return q.query(
      "delete from oidc_artifacts where client_id_hash=$1 and kind = any($2::text[])",
      [this.hashClientId(clientId), [...revocableClientArtifactKinds]],
    );
  }

  private async upsertActive(q: Queryable, active: ActiveOidcClientRecord) {
    const base = { ...clientPart(active), activeRevisionId: null };
    await q.query(
      `${INSERT_CLIENT_SQL} on conflict (client_id) do update set
       display_name=excluded.display_name, description=excluded.description, project_id=excluded.project_id,
       created_by_subject_id=excluded.created_by_subject_id, client_type=excluded.client_type,
       auto_consent=excluded.auto_consent, require_pkce=excluded.require_pkce,
       lifecycle_status=excluded.lifecycle_status, updated_at=excluded.updated_at, version=excluded.version`,
      clientValues(base),
    );
    const rev = await this.insertRevision(q, active.activeRevision, true);
    await q.query(
      "update oidc_clients set active_revision_id=$2 where client_id=$1",
      [active.clientId, rev.revisionId],
    );
    await q.query("delete from oidc_client_secrets where client_id=$1", [
      active.clientId,
    ]);
    for (const s of bootstrapSecrets(active)) await this.insertSecret(q, s);
    return toActive(
      { ...base, activeRevisionId: rev.revisionId },
      rev,
      await listSecrets(active.clientId, q),
    );
  }
}

export class PostgresOidcClientRepository extends OidcClientRepositoryImpl {
  constructor(
    pool: Pool,
    hash?: (id: string) => string,
    revoke?: (id: string) => Promise<void>,
  ) {
    super(() => pool, hash, revoke);
  }
}

async function pgHasVersion(q: Queryable, clientId: string, version: number) {
  const row = (
    await q.query("select version from oidc_clients where client_id=$1", [
      clientId,
    ])
  ).rows[0];
  return Number(row?.["version"]) === version;
}

async function listSecrets(clientId: string, q: Queryable, usableOnly = false) {
  const filter = usableOnly
    ? " and (status='active' or (status='retiring' and expires_at > now()))"
    : "";
  const res = await q.query(
    `select * from oidc_client_secrets where client_id=$1${filter} order by created_at desc, secret_id`,
    [clientId],
  );
  return res.rows.map(mapSecretRow);
}

function isUsableSecret(
  s: OidcClientSecretRecord,
  now = new Date().toISOString(),
) {
  return (
    s.status === "active" ||
    (s.status === "retiring" && s.expiresAt !== null && s.expiresAt > now)
  );
}

function toActive(
  client: OidcClientRecord,
  rev: OidcClientRevisionRecord,
  secrets: OidcClientSecretRecord[],
): ActiveOidcClientRecord {
  const web = client.clientType === "web";
  return {
    ...client,
    activeRevisionId: rev.revisionId,
    activeRevision: rev,
    applicationType: "web",
    tokenEndpointAuthMethod: web ? "client_secret_basic" : "none",
    redirectUris: rev.redirectUris,
    postLogoutRedirectUris: rev.postLogoutRedirectUris,
    grantTypes: web
      ? ["authorization_code", "refresh_token"]
      : ["authorization_code"],
    responseTypes: ["code"],
    scopeWhitelist: rev.scopeWhitelist,
    // Public (SPA) clients must always use PKCE (RFC 9700); web clients may opt out.
    requirePkce: web ? client.requirePkce : true,
    allowRefreshTokenForPublicClient: false,
    clientSecretDigests: web ? secrets.map((s) => s.secretDigest) : [],
  };
}

function clientPart(c: ActiveOidcClientRecord): OidcClientRecord {
  return {
    clientId: c.clientId,
    projectId: c.projectId,
    displayName: c.displayName,
    description: c.description,
    createdBySubjectId: c.createdBySubjectId,
    clientType: c.clientType,
    autoConsent: c.autoConsent,
    requirePkce: c.requirePkce,
    lifecycleStatus: c.lifecycleStatus,
    activeRevisionId: c.activeRevisionId,
    authorizationGeneration: c.authorizationGeneration,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    version: c.version,
  };
}

const clientValues = (c: OidcClientRecord) => [
  c.clientId,
  c.projectId,
  c.displayName,
  c.description,
  c.createdBySubjectId,
  c.clientType,
  c.autoConsent,
  c.lifecycleStatus,
  c.activeRevisionId,
  c.authorizationGeneration,
  c.createdAt,
  c.updatedAt,
  c.version,
  c.requirePkce,
];

function mapSecretRow(row: Record<string, unknown>): OidcClientSecretRecord {
  return {
    secretId: String(row["secret_id"]),
    clientId: String(row["client_id"]),
    secretDigest: String(row["secret_digest"]),
    status: row["status"] as OidcClientSecretRecord["status"],
    createdAt: toIso(row["created_at"]),
    expiresAt: row["expires_at"] == null ? null : toIso(row["expires_at"]),
    revokedAt: row["revoked_at"] == null ? null : toIso(row["revoked_at"]),
    version: Number(row["version"]),
  };
}

function mapManagedRow(
  row: Record<string, unknown> | undefined,
): ManagedOidcClientRecord | null {
  if (!row) return null;
  return {
    client: {
      clientId: String(row["client_id"]),
      projectId: String(row["project_id"]),
      displayName: String(row["display_name"]),
      description: String(row["description"] ?? ""),
      createdBySubjectId:
        (row["created_by_subject_id"] as string | null) ?? null,
      clientType: row["client_type"] as OidcClientRecord["clientType"],
      autoConsent: Boolean(row["auto_consent"]),
      requirePkce:
        row["require_pkce"] == null ? true : Boolean(row["require_pkce"]),
      lifecycleStatus: row[
        "lifecycle_status"
      ] as OidcClientRecord["lifecycleStatus"],
      activeRevisionId:
        row["active_revision_id"] == null
          ? null
          : Number(row["active_revision_id"]),
      authorizationGeneration: Number(row["authorization_generation"]),
      createdAt: toIso(row["created_at"]),
      updatedAt: toIso(row["updated_at"]),
      version: Number(row["version"]),
    },
    secrets: [],
    activeRevision:
      row["ar_revision_id"] == null ? null : mapRevisionRow(row, "ar_"),
    proposedRevision:
      row["pr_revision_id"] == null ? null : mapRevisionRow(row, "pr_"),
  };
}

function mapRevisionRow(
  row: Record<string, unknown> | undefined,
  p = "",
): OidcClientRevisionRecord | null {
  if (!row) return null;
  return {
    revisionId: Number(row[`${p}revision_id`]),
    clientId: String(row["client_id"]),
    revisionNumber: Number(row[`${p}revision_number`]),
    status: row[`${p}review_status`] as ClientRevisionStatus,
    redirectUris: row[`${p}redirect_uris`] as string[],
    postLogoutRedirectUris: row[`${p}post_logout_redirect_uris`] as string[],
    scopeWhitelist: row[
      `${p}scope_whitelist`
    ] as OidcClientRevisionRecord["scopeWhitelist"],
    rejectionReason:
      (row[`${p}rejection_reason`] as string | null) ?? undefined,
    createdAt: toIso(row[`${p}created_at`]),
    updatedAt: toIso(row[`${p}updated_at`]),
    version: Number(row[`${p}version`]),
  };
}

const bootstrapSecrets = (
  active: ActiveOidcClientRecord,
): OidcClientSecretRecord[] =>
  active.clientSecretDigests.map((secretDigest, i) => ({
    secretId: `bootstrap:${active.clientId}:${i + 1}`,
    clientId: active.clientId,
    secretDigest,
    status: i === 0 ? "active" : "retiring",
    createdAt: active.createdAt,
    expiresAt: i === 0 ? null : active.updatedAt,
    revokedAt: null,
    version: 1,
  }));

const enrichRevAudit = (
  audit: OidcClientAuditRecord,
  rev: OidcClientRevisionRecord | null | undefined,
  always = false,
): OidcClientAuditRecord =>
  rev && (always || audit.action.startsWith("revision."))
    ? {
        ...audit,
        revisionId: rev.revisionId,
        revisionNumber: rev.revisionNumber,
      }
    : audit;

const secretRevokedAudit = (
  base: OidcClientAuditRecord,
  secretId: string,
): OidcClientAuditRecord => ({
  ...base,
  action: "client.secret_revoked",
  secretId,
  changedFields: ["status", "revokedAt"],
});

const secretTransitionAudit = (
  base: OidcClientAuditRecord,
  secretId: string,
  graceSec: number,
): OidcClientAuditRecord => ({
  ...base,
  action: graceSec === 0 ? "client.secret_revoked" : "client.secret_retired",
  secretId,
  changedFields: ["status", graceSec === 0 ? "revokedAt" : "expiresAt"],
});
