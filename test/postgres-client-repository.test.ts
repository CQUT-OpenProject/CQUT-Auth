import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, test, vi } from "vite-plus/test";
import { Pool } from "pg";
import { ClientManagementService } from "../src/clients/client-management.service.js";
import { ClientManagementError } from "../src/management/management-error.js";
import type {
  OidcClientAuditRecord,
  ProjectAuditRecord,
} from "../src/persistence/contracts.js";
import { PostgresOidcClientRepository } from "../src/persistence/oidc-client.repository.js";
import { ProjectRepositoryImpl } from "../src/persistence/project.repository.js";
import { ProjectAccessService } from "../src/projects/project-access.js";
import { ProjectManagementService } from "../src/projects/project-management.service.js";
import { ManagementSessionRepositoryImpl } from "../src/persistence/management-session.repository.js";

const databaseUrl = process.env["TEST_DATABASE_URL"];
const owner = { subjectId: "subj_pg_owner", isAdmin: false };
const maintainer = { subjectId: "subj_pg_maintainer", isAdmin: false };
const admin = { subjectId: "subj_pg_admin", isAdmin: true };
const input = {
  clientType: "spa" as const,
  displayName: "PostgreSQL Client",
  description: "",
  redirectUris: ["http://localhost:3002/callback"],
  postLogoutRedirectUris: ["http://localhost:3002/logout"],
  scopeWhitelist: ["openid", "profile"],
};
const webInput = { ...input, clientType: "web" as const };
const clientHash = (id: string) =>
  createHmac("sha256", "postgres-client-artifact-secret")
    .update(id)
    .digest("hex");
const pid = "pg_project";
const okCount = (r: PromiseSettledResult<unknown>[]) =>
  r.filter((x) => x.status === "fulfilled").length;

describe.skipIf(!databaseUrl)(
  "PostgreSQL enforces client revision transactions and concurrency",
  { concurrent: false },
  () => {
    const pool = new Pool({ connectionString: databaseUrl });
    let schema = "";
    let seq = 0;

    beforeAll(async () => {
      const sql = await readFile(
        new URL("../scripts/init-db.sql", import.meta.url),
        "utf8",
      );
      schema = sql.split("create extension if not exists pg_cron;")[0]!;
    });

    afterAll(async () => {
      await pool.end();
    });

    const countQuery = async (sql: string, values?: unknown[]) =>
      Number((await pool.query(sql, values)).rows[0]?.["count"]);

    const insertMember = (projectId: string, subjectId: string, role: string) =>
      pool.query(
        "insert into project_members (project_id, subject_id, role) values ($1, $2, $3)",
        [projectId, subjectId, role],
      );

    async function reset(now: () => Date = () => new Date()) {
      await pool.query("drop schema public cascade; create schema public");
      await pool.query(schema);
      await pool.query(
        "insert into subjects (subject_id) values ($1), ($2), ($3)",
        [owner.subjectId, maintainer.subjectId, admin.subjectId],
      );
      await pool.query(
        "insert into projects (project_id, name, created_by_subject_id) values ($1, 'PostgreSQL project', $2)",
        [pid, owner.subjectId],
      );
      await insertMember(pid, owner.subjectId, "owner");
      const repository = new PostgresOidcClientRepository(pool, clientHash);
      const projects = new ProjectRepositoryImpl(
        () => pool,
        async () => true,
      );
      const service = new ClientManagementService(
        repository,
        new ProjectAccessService(projects),
        "test",
        {
          createClientId: () => `pg_client_${++seq}`,
          maxClientsPerProject: 20,
          adminQuotaExempt: false,
          now,
        },
      );
      return { repository, projects, service };
    }

    const createActive = async (service: ClientManagementService) =>
      (await service.create(owner, pid, input)).client;

    test("client lists use bounded queries and preserve complete client details", async () => {
      const { repository, service } = await reset();
      const created = await Promise.all([
        service.create(owner, pid, webInput),
        service.create(owner, pid, webInput),
        service.create(owner, pid, input),
      ]);
      const details = await Promise.all(
        created.map(({ client }) =>
          repository.findManagedOidcClient(client.clientId),
        ),
      );
      const queries = vi.spyOn(pool, "query");
      try {
        const listed = await repository.listOidcClientsByProject(pid);
        assert.equal(queries.mock.calls.length, 2);
        assert.equal(listed.length, 3);
        for (const d of details) {
          assert.deepEqual(
            listed.find((e) => e.client.clientId === d!.client.clientId),
            d,
          );
        }
        queries.mockClear();
        assert.equal(
          (await repository.listOidcClientsByProject("missing-project")).length,
          0,
        );
        assert.equal(queries.mock.calls.length, 1);
        queries.mockClear();
        assert.deepEqual(
          (await repository.listActiveOidcClientRedirectUris()).sort(),
          details.flatMap((d) => d!.activeRevision!.redirectUris).sort(),
        );
        assert.equal(queries.mock.calls.length, 1);
      } finally {
        queries.mockRestore();
      }
    });

    test("PostgreSQL session cleanup bounds deletes and skips locked expired rows", async () => {
      await reset();
      await pool.query(
        `insert into management_sessions(token_hash,subject_id,created_at,last_seen_at,expires_at)
         select 'synthetic-expired-' || i, $1, now(), now(), now() - interval '1 hour'
         from generate_series(1,3) i`,
        [owner.subjectId],
      );
      const sessions = new ManagementSessionRepositoryImpl(() => pool);
      const conn = await pool.connect();
      try {
        await conn.query("begin");
        await conn.query(
          "select token_hash from management_sessions where token_hash='synthetic-expired-1' for update",
        );
        const now = new Date().toISOString();
        assert.equal(await sessions.deleteExpiredManagementSessions(now, 1), 1);
        assert.equal(
          await sessions.deleteExpiredManagementSessions(now, 10),
          1,
        );
        assert.ok(await sessions.findManagementSession("synthetic-expired-1"));
        await conn.query("rollback");
        assert.equal(
          await sessions.deleteExpiredManagementSessions(now, 10),
          1,
        );
        assert.equal(
          (
            await pool.query(
              "select indexname from pg_indexes where schemaname='public' and tablename='management_sessions' and indexname='idx_management_sessions_subject_id'",
            )
          ).rowCount,
          1,
        );
      } finally {
        await conn.query("rollback");
        conn.release();
      }
    });

    test.each<
      [
        string,
        (
          | "updateOidcClientMetadata"
          | "createOidcClient"
          | "rotateOidcClientSecret"
        ),
        (ctx: Awaited<ReturnType<typeof reset>>) => Promise<{
          pending: Promise<unknown>;
          verify: () => Promise<void>;
        }>,
      ]
    >([
      [
        "a client update",
        "updateOidcClientMetadata",
        async ({ repository, service }) => {
          const { client } = await service.create(owner, pid, input);
          return {
            pending: service.update(maintainer, pid, client.clientId, {
              clientVersion: client.clientVersion,
              displayName: "Must not commit",
            }),
            verify: async () => {
              const cur = await repository.findManagedOidcClient(
                client.clientId,
              );
              assert.equal(cur?.client.displayName, input.displayName);
              assert.equal(
                (
                  await repository.listOidcClientAuditLogs(client.clientId)
                ).filter((a) => a.action === "client.updated").length,
                0,
              );
            },
          };
        },
      ],
      [
        "client creation",
        "createOidcClient",
        async ({ repository, service }) => ({
          pending: service.create(maintainer, pid, input),
          verify: async () => {
            assert.equal(await repository.countOidcClients(), 0);
            assert.equal(
              (await repository.listOidcClientAuditLogs()).filter(
                (a) => a.action === "client.created",
              ).length,
              0,
            );
          },
        }),
      ],
      [
        "secret rotation",
        "rotateOidcClientSecret",
        async ({ repository, service }) => {
          const { client } = await service.create(owner, pid, webInput);
          return {
            pending: service.rotateSecret(maintainer, pid, client.clientId, {
              clientVersion: client.clientVersion,
              gracePeriodSeconds: 60,
            }),
            verify: async () => {
              assert.equal(
                (await repository.findManagedOidcClient(client.clientId))
                  ?.secrets.length,
                1,
              );
              assert.equal(
                (
                  await repository.listOidcClientAuditLogs(client.clientId)
                ).filter((a) => a.action === "client.secret_rotated").length,
                0,
              );
            },
          };
        },
      ],
    ])(
      "rejects %s after its maintainer is concurrently removed",
      async (_label, method, setup) => {
        const ctx = await reset();
        await insertMember(pid, maintainer.subjectId, "maintainer");
        let releaseWrite!: () => void;
        let writeReached!: () => void;
        const paused = new Promise<void>((r) => {
          releaseWrite = r;
        });
        const reached = new Promise<void>((r) => {
          writeReached = r;
        });
        const orig = ctx.repository[method].bind(ctx.repository) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        (ctx.repository as unknown as Record<string, unknown>)[method] = async (
          ...args: unknown[]
        ) => {
          writeReached();
          await paused;
          return orig(...args);
        };
        const { pending, verify } = await setup(ctx);
        await reached;
        const now = new Date().toISOString();
        const removed = await ctx.projects.removeProjectMember(
          pid,
          maintainer.subjectId,
          1,
          now,
          {
            projectId: pid,
            actorSubjectId: owner.subjectId,
            targetSubjectId: maintainer.subjectId,
            action: "project.member_removed",
            changedFields: ["role"],
            previousRole: "maintainer",
            createdAt: now,
          },
        );
        assert.equal(removed.status, "updated");
        releaseWrite();
        await assert.rejects(pending);
        await verify();
      },
    );

    test("rechecks active subject status inside the member transaction", async () => {
      const { projects } = await reset();
      await pool.query(
        "update subjects set status = 'disabled' where subject_id = $1",
        [maintainer.subjectId],
      );
      const now = new Date().toISOString();
      const added = await projects.addProjectMember(
        {
          projectId: pid,
          subjectId: maintainer.subjectId,
          role: "viewer",
          createdAt: now,
          updatedAt: now,
        },
        1,
        {
          projectId: pid,
          actorSubjectId: owner.subjectId,
          targetSubjectId: maintainer.subjectId,
          action: "project.member_added",
          changedFields: ["role"],
          newRole: "viewer",
          createdAt: now,
        },
      );
      assert.equal(added.status, "subject_not_found");
      assert.equal(
        await projects.findProjectRole(pid, maintainer.subjectId),
        null,
      );
      assert.equal(
        (await projects.listProjectAuditLogs(pid, 100)).filter(
          (a) =>
            a.action === "project.member_added" &&
            a.targetSubjectId === maintainer.subjectId,
        ).length,
        0,
      );
    });

    test("serializes active project quota by creating subject", async () => {
      const { projects } = await reset();
      await pool.query(
        "update projects set created_by_subject_id = $2 where project_id = $1",
        [pid, admin.subjectId],
      );
      let pSeq = 0;
      const service = new ProjectManagementService(projects, {
        now: () => new Date(),
        createProjectId: () => `subject_project_${++pSeq}`,
        limits: { maxActiveProjects: 1, adminQuotaExempt: false },
      });
      const results = await Promise.allSettled([
        service.create(owner, { name: "First", description: "" }),
        service.create(owner, { name: "Second", description: "" }),
      ]);
      assert.equal(okCount(results), 1);
      const rej = results.find(
        (r) => r.status === "rejected",
      ) as PromiseRejectedResult;
      assert.ok(rej.reason instanceof ClientManagementError);
      assert.equal(rej.reason.code, "project_quota_exceeded");
      assert.equal(
        await countQuery(
          "select count(*)::int as count from projects where created_by_subject_id = $1 and status = 'active'",
          [owner.subjectId],
        ),
        1,
      );
    });

    test("enforces subject client quota across concurrent projects", async () => {
      const { repository, projects } = await reset();
      const pid2 = "pg_project_second";
      await pool.query(
        "insert into projects (project_id, name, created_by_subject_id) values ($1, 'Second project', $2)",
        [pid2, owner.subjectId],
      );
      await insertMember(pid2, owner.subjectId, "owner");
      const service = new ClientManagementService(
        repository,
        new ProjectAccessService(projects),
        "test",
        {
          createClientId: () => `subject_client_${++seq}`,
          maxClientsPerProject: 10,
          maxClientsPerSubject: 1,
          adminQuotaExempt: false,
        },
      );
      const results = await Promise.allSettled([
        service.create(owner, pid, input),
        service.create(owner, pid2, input),
      ]);
      assert.equal(okCount(results), 1);
      assert.equal(
        await countQuery(
          `select count(*)::int as count from oidc_clients c
           join projects p on p.project_id = c.project_id
           where p.created_by_subject_id = $1 and c.lifecycle_status <> 'disabled'`,
          [owner.subjectId],
        ),
        1,
      );
    });

    test("initializes the fresh schema and partial index", async () => {
      await reset();
      const idx = await pool.query(
        "select indexdef from pg_indexes where schemaname = 'public' and indexname = 'uq_oidc_client_revisions_open'",
      );
      assert.equal(idx.rowCount, 1);
      assert.match(String(idx.rows[0]?.["indexdef"]), /draft.*pending/);
    });

    test("activates concurrent revision saves with latest winner", async () => {
      const { repository, service } = await reset();
      const active = await createActive(service);
      await Promise.allSettled([
        service.saveRevision(owner, pid, active.clientId, {
          redirectUris: ["http://localhost:3002/first"],
        }),
        service.saveRevision(owner, pid, active.clientId, {
          redirectUris: ["http://localhost:3002/second"],
        }),
      ]);
      const cur = await repository.findManagedOidcClient(active.clientId);
      assert.equal(cur?.client.lifecycleStatus, "active");
      assert.ok(cur?.activeRevision);
      assert.equal(cur?.proposedRevision, null);
    });

    test("keeps revision save and disable atomic when racing", async () => {
      const { repository, service } = await reset();
      const active = await createActive(service);
      const results = await Promise.allSettled([
        service.saveRevision(owner, pid, active.clientId, {
          redirectUris: ["http://localhost:3002/race"],
        }),
        service.disable(owner, pid, active.clientId, {
          clientVersion: active.clientVersion,
        }),
      ]);
      assert.ok(okCount(results) >= 1);
      const cur = await repository.findManagedOidcClient(active.clientId);
      assert.ok(cur);
      assert.equal(cur.proposedRevision, null);
    });

    test("serializes secret rotation and isolates client authorization revocation", async () => {
      const { repository, service } = await reset();
      const { client } = await service.create(owner, pid, webInput);
      const cid = client.clientId;
      const attempts = await Promise.allSettled([
        service.rotateSecret(owner, pid, cid, {
          clientVersion: client.clientVersion,
          gracePeriodSeconds: 60,
        }),
        service.rotateSecret(owner, pid, cid, {
          clientVersion: client.clientVersion,
          gracePeriodSeconds: 60,
        }),
      ]);
      assert.equal(okCount(attempts), 1);
      const cur = await service.get(owner, pid, cid);
      assert.equal(cur.secrets.filter((s) => s.status !== "revoked").length, 2);
      const retiring = cur.secrets.find((s) => s.status === "retiring")!;
      const afterRevoke = await service.revokeSecret(
        owner,
        pid,
        cid,
        retiring.secretId,
        { clientVersion: cur.clientVersion, secretVersion: retiring.version },
      );
      await pool.query(
        `insert into oidc_artifacts (id, kind, client_id_hash, payload, created_at)
         values ('Grant:owned', 'Grant', $1, '{}'::jsonb, now()),
                ('Grant:other', 'Grant', 'other-client', '{}'::jsonb, now()),
                ('Session:owned', 'Session', $1, '{}'::jsonb, now())`,
        [clientHash(cid)],
      );
      const revoked = await service.revokeAuthorizations(owner, pid, cid, {
        clientVersion: afterRevoke.clientVersion,
      });
      assert.equal(
        await countQuery(
          "select count(*)::int as count from oidc_artifacts where id = 'Grant:owned'",
        ),
        0,
      );
      assert.equal(
        await countQuery(
          "select count(*)::int as count from oidc_artifacts where id in ('Grant:other', 'Session:owned')",
        ),
        2,
      );
      const disabled = await service.disable(owner, pid, cid, {
        clientVersion: revoked.clientVersion,
      });
      assert.equal(disabled.lifecycleStatus, "disabled");
      assert.ok(disabled.secrets.every((s) => s.status === "revoked"));
      assert.equal(await repository.findOidcClient(cid), null);
    });

    test("uses PostgreSQL time for rotation creation and grace expiry", async () => {
      const { service } = await reset(
        () => new Date("2020-01-01T00:00:00.000Z"),
      );
      const { client } = await service.create(owner, pid, webInput);
      const before = Date.now();
      const rotated = await service.rotateSecret(owner, pid, client.clientId, {
        clientVersion: client.clientVersion,
        gracePeriodSeconds: 60,
      });
      const createdAt = new Date(rotated.secret.createdAt).getTime();
      assert.ok(createdAt >= before - 2_000 && createdAt <= Date.now() + 2_000);
      const retiring = rotated.client.secrets.find(
        (s) => s.status === "retiring",
      );
      assert.ok(retiring?.expiresAt);
      assert.ok(
        Math.abs(new Date(retiring.expiresAt).getTime() - createdAt - 60_000) <
          2_000,
      );
    });

    test("stacks successive approved revisions", async () => {
      const { service } = await reset();
      const { clientId: cid } = await createActive(service);
      const s2 = await service.saveRevision(owner, pid, cid, {
        scopeWhitelist: ["openid", "email"],
      });
      assert.equal(s2.proposedRevision, null);
      const s3 = await service.saveRevision(owner, pid, cid, {
        scopeWhitelist: ["openid", "profile", "email"],
      });
      assert.equal(s3.activeRevision?.revisionNumber, 3);
      const s4 = await service.saveRevision(owner, pid, cid, {
        redirectUris: ["http://localhost:3002/fourth"],
      });
      assert.equal(s4.activeRevision?.revisionNumber, 4);
      assert.deepEqual(s4.activeRevision?.scopeWhitelist, [
        "openid",
        "profile",
        "email",
      ]);
    });

    test("rolls back revision activation when audit insertion fails", async () => {
      const { repository, service } = await reset();
      const { clientId: cid } = await createActive(service);
      const now = new Date().toISOString();
      const invalidAudit = {
        clientId: cid,
        actorSubjectId: admin.subjectId,
        action: "revision.activated",
        changedFields: [1n] as unknown as string[],
        createdAt: now,
      } satisfies OidcClientAuditRecord;
      await assert.rejects(() =>
        repository.saveOidcClientRevision(
          cid,
          {
            revisionId: 0,
            clientId: cid,
            revisionNumber: 2,
            status: "approved",
            redirectUris: ["http://localhost:3002/rollback"],
            postLogoutRedirectUris: [],
            scopeWhitelist: ["openid"],
            createdAt: now,
            updatedAt: now,
            version: 1,
          },
          [invalidAudit],
          { actor: admin, projectId: pid, action: "write_client" },
        ),
      );
      const cur = await repository.findManagedOidcClient(cid);
      assert.equal(cur?.activeRevision?.revisionNumber, 1);
      assert.equal(cur?.proposedRevision, null);
    });

    test("serializes project member roles and preserves an owner", async () => {
      const { projects } = await reset();
      const now = new Date().toISOString();
      const audit = (
        action: ProjectAuditRecord["action"],
      ): ProjectAuditRecord => ({
        projectId: pid,
        actorSubjectId: owner.subjectId,
        action,
        changedFields: ["role"],
        createdAt: now,
      });
      const added = await projects.addProjectMember(
        {
          projectId: pid,
          subjectId: admin.subjectId,
          role: "maintainer",
          createdAt: now,
          updatedAt: now,
        },
        1,
        audit("project.member_added"),
      );
      assert.equal(added.status, "updated");
      const v = added.status === "updated" ? added.project.version : 0;
      const concurrent = await Promise.all([
        projects.updateProjectMemberRole(
          pid,
          admin.subjectId,
          "viewer",
          v,
          now,
          audit("project.member_role_changed"),
        ),
        projects.updateProjectMemberRole(
          pid,
          admin.subjectId,
          "owner",
          v,
          now,
          audit("project.member_role_changed"),
        ),
      ]);
      assert.equal(concurrent.filter((r) => r.status === "updated").length, 1);
      const cur = (await projects.findProject(pid))!;
      const role = await projects.findProjectRole(pid, admin.subjectId);
      const removal = await projects.removeProjectMember(
        pid,
        owner.subjectId,
        cur.version,
        now,
        audit("project.member_removed"),
      );
      assert.equal(
        removal.status,
        role === "owner" ? "updated" : "last_owner_required",
      );
      assert.ok(
        (await projects.listProjectMembers(pid)).some(
          (m) => m.role === "owner",
        ),
      );
    });
  },
);
