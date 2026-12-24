import type { Pool, PoolClient } from "pg";
import { ClientManagementError } from "../management/management-error.js";
import {
  assertProjectAccess,
  type ProjectWriteAuthorization,
} from "../projects/project-access.js";
import {
  SYSTEM_PROJECT_ID,
  type ProjectAuditRecord,
  type ProjectCreateLimits,
  type ProjectMemberRecord,
  type ProjectMutationResult,
  type ProjectRecord,
  type ProjectRole,
} from "./contracts.js";
import {
  insertAuditLog,
  mapAuditRow,
  mapProjectRow,
  toIso,
  withTransaction,
  type Queryable,
} from "./pg-helpers.js";

const INSERT_PROJECT_SQL = `insert into projects (project_id, name, description, status, created_by_subject_id, version, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8)`;

export class ProjectRepositoryImpl {
  private readonly projects = new Map<string, ProjectRecord>();
  private readonly members = new Map<string, ProjectMemberRecord>();
  private readonly audits: ProjectAuditRecord[] = [];
  private readonly memoryLocks = new Map<string, Promise<void>>();
  private nextAuditId = 1;

  constructor(
    private readonly poolProvider: () => Pool | undefined,
    private readonly subjectExists: (subjectId: string) => Promise<boolean>,
  ) {}

  async ensureSystemProject(): Promise<ProjectRecord> {
    const existing = await this.findProject(SYSTEM_PROJECT_ID);
    if (existing) return existing;
    const now = new Date().toISOString();
    const project: ProjectRecord = {
      projectId: SYSTEM_PROJECT_ID,
      name: "System",
      description: "Bootstrap OIDC clients",
      status: "active",
      createdBySubjectId: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const audit: ProjectAuditRecord = {
      projectId: project.projectId,
      actorSubjectId: null,
      action: "project.created",
      changedFields: ["name", "description", "status"],
      createdAt: now,
    };
    const pool = this.poolProvider();
    if (!pool) {
      this.projects.set(project.projectId, project);
      this.pushAudit(audit);
      return project;
    }
    await withTransaction(pool, async (conn) => {
      const inserted = await conn.query(
        `${INSERT_PROJECT_SQL} on conflict (project_id) do nothing returning project_id`,
        projectValues(project),
      );
      if (inserted.rowCount) await insertAuditLog(conn, audit);
    });
    return (await this.findProject(project.projectId))!;
  }

  async createProject(
    project: ProjectRecord,
    owner: ProjectMemberRecord,
    audit: ProjectAuditRecord,
    limits?: ProjectCreateLimits,
  ): Promise<ProjectRecord | null> {
    const pool = this.poolProvider();
    if (!pool) {
      return this.withMemoryLock(`subject:${owner.subjectId}`, async () => {
        if (
          limits &&
          [...this.projects.values()].filter(
            (c) =>
              c.createdBySubjectId === owner.subjectId && c.status === "active",
          ).length >= limits.maxActiveProjects
        ) {
          return null;
        }
        this.projects.set(project.projectId, project);
        this.members.set(memberKey(project.projectId, owner.subjectId), owner);
        this.pushAudit(audit);
        return project;
      });
    }
    return withTransaction(pool, async (conn, rollback) => {
      await conn.query("select pg_advisory_xact_lock(hashtext($1))", [
        `cqut-auth:project-creator:${owner.subjectId}`,
      ]);
      if (limits) {
        const count = await conn.query(
          "select count(*)::int as c from projects where created_by_subject_id=$1 and status='active'",
          [owner.subjectId],
        );
        if (Number(count.rows[0]?.["c"] ?? 0) >= limits.maxActiveProjects) {
          await rollback();
          return null;
        }
      }
      await conn.query(INSERT_PROJECT_SQL, projectValues(project));
      await insertMember(conn, owner);
      await insertAuditLog(conn, audit);
      return project;
    });
  }

  async findProject(projectId: string): Promise<ProjectRecord | null> {
    const pool = this.poolProvider();
    if (!pool) return this.projects.get(projectId) ?? null;
    const res = await pool.query("select * from projects where project_id=$1", [
      projectId,
    ]);
    return res.rowCount ? mapProjectRow(res.rows[0]!) : null;
  }

  async findProjectRole(
    projectId: string,
    subjectId: string,
  ): Promise<ProjectRole | null> {
    const pool = this.poolProvider();
    if (!pool)
      return this.members.get(memberKey(projectId, subjectId))?.role ?? null;
    const res = await pool.query(
      "select role from project_members where project_id=$1 and subject_id=$2",
      [projectId, subjectId],
    );
    return (res.rows[0]?.["role"] as ProjectRole | undefined) ?? null;
  }

  async listProjectsForSubject(
    subjectId: string,
    includeAll: boolean,
  ): Promise<Array<{ project: ProjectRecord; role: ProjectRole | null }>> {
    const pool = this.poolProvider();
    if (!pool) {
      return [...this.projects.values()]
        .map((project) => ({
          project,
          role:
            this.members.get(memberKey(project.projectId, subjectId))?.role ??
            null,
        }))
        .filter(({ role }) => includeAll || role)
        .sort((a, b) => b.project.updatedAt.localeCompare(a.project.updatedAt));
    }
    const res = await pool.query(
      `select p.*, pm.role from projects p
       left join project_members pm on pm.project_id=p.project_id and pm.subject_id=$1
       where $2::boolean or pm.subject_id is not null order by p.updated_at desc`,
      [subjectId, includeAll],
    );
    return res.rows.map((r) => ({
      project: mapProjectRow(r),
      role: (r["role"] as ProjectRole | null) ?? null,
    }));
  }

  async listProjectMembers(projectId: string): Promise<ProjectMemberRecord[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return [...this.members.values()]
        .filter((m) => m.projectId === projectId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    const res = await pool.query(
      "select * from project_members where project_id=$1 order by created_at, subject_id",
      [projectId],
    );
    return res.rows.map(memberFromRow);
  }

  updateProject(
    projectId: string,
    expectedVersion: number,
    patch: Pick<ProjectRecord, "name" | "description" | "status" | "updatedAt">,
    audit: ProjectAuditRecord,
  ): Promise<ProjectMutationResult> {
    return this.mutateProject(projectId, expectedVersion, audit, async (q) => {
      if (!q) {
        const cur = this.projects.get(projectId)!;
        this.projects.set(projectId, {
          ...cur,
          ...patch,
          version: cur.version + 1,
        });
      } else {
        await q.query(
          "update projects set name=$2, description=$3, status=$4, updated_at=$5, version=version+1 where project_id=$1",
          [
            projectId,
            patch.name,
            patch.description,
            patch.status,
            patch.updatedAt,
          ],
        );
      }
      return "updated";
    });
  }

  addProjectMember(
    member: ProjectMemberRecord,
    expectedVersion: number,
    audit: ProjectAuditRecord,
  ): Promise<ProjectMutationResult> {
    return this.mutateProject(
      member.projectId,
      expectedVersion,
      audit,
      async (q) => {
        const active = q
          ? Boolean(
              (
                await q.query(
                  "select 1 from subjects where subject_id=$1 and status='active' for share",
                  [member.subjectId],
                )
              ).rowCount,
            )
          : await this.subjectExists(member.subjectId);
        if (!active) return "subject_not_found";
        if (!q) {
          const key = memberKey(member.projectId, member.subjectId);
          if (this.members.has(key)) return "member_exists";
          this.members.set(key, member);
          return "updated";
        }
        return (await insertMember(q, member, true))
          ? "updated"
          : "member_exists";
      },
      member.updatedAt,
    );
  }

  updateProjectMemberRole(
    projectId: string,
    subjectId: string,
    role: ProjectRole,
    expectedVersion: number,
    updatedAt: string,
    audit: ProjectAuditRecord,
  ): Promise<ProjectMutationResult> {
    return this.mutateProject(
      projectId,
      expectedVersion,
      audit,
      async (q) => {
        const cur = await this.member(q, projectId, subjectId);
        if (!cur) return "member_not_found";
        if (
          cur.role === "owner" &&
          role !== "owner" &&
          (await this.ownerCount(q, projectId)) === 1
        ) {
          return "last_owner_required";
        }
        if (!q)
          this.members.set(memberKey(projectId, subjectId), {
            ...cur,
            role,
            updatedAt,
          });
        else {
          await q.query(
            "update project_members set role=$3, updated_at=$4 where project_id=$1 and subject_id=$2",
            [projectId, subjectId, role, updatedAt],
          );
        }
        return "updated";
      },
      updatedAt,
    );
  }

  removeProjectMember(
    projectId: string,
    subjectId: string,
    expectedVersion: number,
    updatedAt: string,
    audit: ProjectAuditRecord,
  ): Promise<ProjectMutationResult> {
    return this.mutateProject(
      projectId,
      expectedVersion,
      audit,
      async (q) => {
        const cur = await this.member(q, projectId, subjectId);
        if (!cur) return "member_not_found";
        if (cur.role === "owner" && (await this.ownerCount(q, projectId)) === 1)
          return "last_owner_required";
        if (!q) this.members.delete(memberKey(projectId, subjectId));
        else
          await q.query(
            "delete from project_members where project_id=$1 and subject_id=$2",
            [projectId, subjectId],
          );
        return "updated";
      },
      updatedAt,
    );
  }

  transferProjectOwnership(
    projectId: string,
    fromSubjectId: string,
    toSubjectId: string,
    expectedVersion: number,
    updatedAt: string,
    audits: ProjectAuditRecord[],
  ): Promise<ProjectMutationResult> {
    return this.mutateProject(
      projectId,
      expectedVersion,
      audits,
      async (q) => {
        const from = await this.member(q, projectId, fromSubjectId);
        const to = await this.member(q, projectId, toSubjectId);
        if (!from || !to || from.role !== "owner" || to.role === "owner")
          return "member_not_found";
        if (!q) {
          this.members.set(memberKey(projectId, fromSubjectId), {
            ...from,
            role: "maintainer",
            updatedAt,
          });
          this.members.set(memberKey(projectId, toSubjectId), {
            ...to,
            role: "owner",
            updatedAt,
          });
        } else {
          await q.query(
            `update project_members set role = case when subject_id=$2 then 'maintainer' else 'owner' end,
             updated_at=$4 where project_id=$1 and subject_id in ($2, $3)`,
            [projectId, fromSubjectId, toSubjectId, updatedAt],
          );
        }
        return "updated";
      },
      updatedAt,
    );
  }

  async listProjectAuditLogs(
    projectId: string,
    limit: number,
    beforeId?: number,
  ): Promise<ProjectAuditRecord[]> {
    const pool = this.poolProvider();
    if (!pool) {
      return this.audits
        .filter(
          (a) =>
            a.projectId === projectId && (!beforeId || (a.id ?? 0) < beforeId),
        )
        .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
        .slice(0, limit);
    }
    const res = await pool.query(
      "select * from project_audit_logs where project_id=$1 and ($2::bigint is null or id < $2) order by id desc limit $3",
      [projectId, beforeId ?? null, limit],
    );
    return res.rows.map(mapAuditRow);
  }

  private async mutateProject(
    projectId: string,
    expectedVersion: number,
    audit: ProjectAuditRecord | ProjectAuditRecord[],
    mutation: (
      q: PoolClient | undefined,
    ) => Promise<Exclude<ProjectMutationResult["status"], "version_conflict">>,
    bumpUpdatedAt?: string,
  ): Promise<ProjectMutationResult> {
    const audits = Array.isArray(audit) ? audit : [audit];
    const pool = this.poolProvider();
    if (!pool) {
      return this.withMemoryLock(projectId, async () => {
        const cur = this.projects.get(projectId);
        if (!cur || cur.version !== expectedVersion)
          return { status: "version_conflict" };
        const status = await mutation(undefined);
        if (status !== "updated") return { status };
        if (bumpUpdatedAt) {
          this.projects.set(projectId, {
            ...cur,
            version: cur.version + 1,
            updatedAt: bumpUpdatedAt,
          });
        }
        for (const record of audits) this.pushAudit(record);
        return { status, project: this.projects.get(projectId)! };
      });
    }
    return withTransaction(pool, async (conn, rollback) => {
      const locked = await conn.query(
        "select version from projects where project_id=$1 for update",
        [projectId],
      );
      if (Number(locked.rows[0]?.["version"]) !== expectedVersion) {
        await rollback();
        return { status: "version_conflict" };
      }
      const status = await mutation(conn);
      if (status !== "updated") {
        await rollback();
        return { status };
      }
      if (bumpUpdatedAt) {
        await conn.query(
          "update projects set version=version+1, updated_at=$2 where project_id=$1",
          [projectId, bumpUpdatedAt],
        );
      }
      for (const record of audits) await insertAuditLog(conn, record);
      const project = await conn.query(
        "select * from projects where project_id=$1",
        [projectId],
      );
      return { status, project: mapProjectRow(project.rows[0]!) };
    });
  }

  withMemoryProjectWrite<T>(
    auth: ProjectWriteAuthorization,
    clientProjectId: string,
    mutation: (project: ProjectRecord) => Promise<T>,
  ) {
    return this.withMemoryLock(auth.projectId, async () => {
      const project = this.projects.get(auth.projectId) ?? null;
      const role =
        this.members.get(memberKey(auth.projectId, auth.actor.subjectId))
          ?.role ?? null;
      assertProjectAccess(auth.actor, project, role, auth.action);
      if (clientProjectId !== auth.projectId) {
        throw new ClientManagementError(404, "not_found", "client not found");
      }
      return project!.createdBySubjectId
        ? this.withMemoryLock(
            `client-subject:${project!.createdBySubjectId}`,
            () => mutation(project!),
          )
        : mutation(project!);
    });
  }

  private async withMemoryLock<T>(key: string, mutation: () => Promise<T>) {
    const previous = this.memoryLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => lock);
    this.memoryLocks.set(key, queued);
    await previous;
    try {
      return await mutation();
    } finally {
      release();
      if (this.memoryLocks.get(key) === queued) this.memoryLocks.delete(key);
    }
  }

  private async member(
    q: PoolClient | undefined,
    projectId: string,
    subjectId: string,
  ) {
    if (!q) return this.members.get(memberKey(projectId, subjectId)) ?? null;
    const res = await q.query(
      "select * from project_members where project_id=$1 and subject_id=$2",
      [projectId, subjectId],
    );
    return res.rowCount ? memberFromRow(res.rows[0]!) : null;
  }

  private async ownerCount(q: PoolClient | undefined, projectId: string) {
    if (!q)
      return [...this.members.values()].filter(
        (m) => m.projectId === projectId && m.role === "owner",
      ).length;
    const res = await q.query(
      "select count(*)::int as c from project_members where project_id=$1 and role='owner'",
      [projectId],
    );
    return Number(res.rows[0]?.["c"]);
  }

  private pushAudit(audit: ProjectAuditRecord) {
    this.audits.push({ ...audit, id: this.nextAuditId++ });
  }
}

const memberKey = (projectId: string, subjectId: string) =>
  `${projectId}\u0000${subjectId}`;

const projectValues = (p: ProjectRecord) => [
  p.projectId,
  p.name,
  p.description,
  p.status,
  p.createdBySubjectId,
  p.version,
  p.createdAt,
  p.updatedAt,
];

async function insertMember(
  q: Queryable,
  m: ProjectMemberRecord,
  ignoreConflict = false,
) {
  const res = await q.query(
    `insert into project_members (project_id, subject_id, role, created_at, updated_at)
     values ($1, $2, $3, $4, $5)${ignoreConflict ? " on conflict (project_id, subject_id) do nothing" : ""}`,
    [m.projectId, m.subjectId, m.role, m.createdAt, m.updatedAt],
  );
  return Boolean(res.rowCount);
}

const memberFromRow = (row: Record<string, unknown>): ProjectMemberRecord => ({
  projectId: String(row["project_id"]),
  subjectId: String(row["subject_id"]),
  role: row["role"] as ProjectRole,
  createdAt: toIso(row["created_at"]),
  updatedAt: toIso(row["updated_at"]),
});
