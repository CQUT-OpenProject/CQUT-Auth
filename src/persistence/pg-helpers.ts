import type { Pool, PoolClient } from "pg";
import type {
  OidcClientAuditRecord,
  ProjectAuditRecord,
  ProjectRecord,
} from "./contracts.js";

export type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

export const toIso = (v: unknown) =>
  v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString();

export const toOptionalIso = (v: unknown) => (v ? toIso(v) : undefined);

export async function withTransaction<T>(
  pool: Pool,
  fn: (conn: PoolClient, rollback: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const conn = await pool.connect();
  let rolledBack = false;
  const rollback = async () => {
    if (rolledBack) return;
    rolledBack = true;
    await conn.query("rollback");
  };
  try {
    await conn.query("begin");
    const result = await fn(conn, rollback);
    if (!rolledBack) await conn.query("commit");
    return result;
  } catch (error) {
    if (!rolledBack) await conn.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    conn.release();
  }
}

export const mapProjectRow = (row: Record<string, unknown>): ProjectRecord => ({
  projectId: String(row["project_id"]),
  name: String(row["name"]),
  description: String(row["description"]),
  status: row["status"] as ProjectRecord["status"],
  createdBySubjectId: (row["created_by_subject_id"] as string | null) ?? null,
  version: Number(row["version"]),
  createdAt: toIso(row["created_at"]),
  updatedAt: toIso(row["updated_at"]),
});

export async function insertAuditLog(
  q: Queryable,
  audit: ProjectAuditRecord | OidcClientAuditRecord,
): Promise<void> {
  const pa = audit as Partial<ProjectAuditRecord>;
  await q.query(
    `insert into project_audit_logs
       (project_id, client_id, revision_id, revision_number, secret_id,
        actor_subject_id, target_subject_id, action, changed_fields,
        previous_client_status, new_client_status, previous_revision_status,
        new_revision_status, previous_role, new_role, reason, source_ip, created_at)
     values (coalesce($1, (select project_id from oidc_clients where client_id = $2)),
       $2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18::timestamptz)`,
    [
      audit.projectId ?? null,
      audit.clientId ?? null,
      audit.revisionId ?? null,
      audit.revisionNumber ?? null,
      audit.secretId ?? null,
      audit.actorSubjectId,
      pa.targetSubjectId ?? null,
      audit.action,
      JSON.stringify(audit.changedFields),
      audit.previousClientStatus ?? null,
      audit.newClientStatus ?? null,
      audit.previousRevisionStatus ?? null,
      audit.newRevisionStatus ?? null,
      pa.previousRole ?? null,
      pa.newRole ?? null,
      audit.reason ?? null,
      audit.sourceIp ?? null,
      audit.createdAt,
    ],
  );
}

const AUDIT_STR_COLS = [
  ["client_id", "clientId"],
  ["secret_id", "secretId"],
  ["target_subject_id", "targetSubjectId"],
  ["previous_client_status", "previousClientStatus"],
  ["new_client_status", "newClientStatus"],
  ["previous_revision_status", "previousRevisionStatus"],
  ["new_revision_status", "newRevisionStatus"],
  ["previous_role", "previousRole"],
  ["new_role", "newRole"],
  ["reason", "reason"],
  ["source_ip", "sourceIp"],
] as const;

export function mapAuditRow(row: Record<string, unknown>): ProjectAuditRecord {
  const audit: ProjectAuditRecord = {
    id: Number(row["id"]),
    projectId: String(row["project_id"]),
    actorSubjectId: (row["actor_subject_id"] as string | null) ?? null,
    action: row["action"] as ProjectAuditRecord["action"],
    changedFields: Array.isArray(row["changed_fields"])
      ? (row["changed_fields"] as string[])
      : JSON.parse(String(row["changed_fields"] ?? "[]")),
    createdAt: toIso(row["created_at"]),
  };
  const target = audit as Record<string, unknown>;
  for (const [col, key] of AUDIT_STR_COLS)
    if (row[col]) target[key] = String(row[col]);
  if (row["revision_id"] != null) audit.revisionId = Number(row["revision_id"]);
  if (row["revision_number"] != null)
    audit.revisionNumber = Number(row["revision_number"]);
  return audit;
}
