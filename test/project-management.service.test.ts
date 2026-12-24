import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { ClientManagementService } from "../src/clients/client-management.service.js";
import { ClientManagementError } from "../src/management/management-error.js";
import { ProjectManagementService } from "../src/projects/project-management.service.js";
import { createTestPersistence, seedTestSubject } from "./oidc-op.helpers.js";

const owner = { subjectId: "subj_project_owner", isAdmin: false };
const maintainer = { subjectId: "subj_project_maintainer", isAdmin: false };
const viewer = { subjectId: "subj_project_viewer", isAdmin: false };
const outsider = { subjectId: "subj_project_outsider", isAdmin: false };

async function withFixture(
  fn: (ctx: {
    projects: ProjectManagementService;
    clients: ClientManagementService;
    project: Awaited<ReturnType<ProjectManagementService["create"]>>;
  }) => Promise<void>,
) {
  const modules = await createTestPersistence();
  for (const actor of [owner, maintainer, viewer, outsider]) {
    await seedTestSubject(modules.identity, actor.subjectId);
  }
  const projects = new ProjectManagementService(modules.projects, {
    now: () => new Date(),
    createProjectId: () => "project_test",
    clientAudits: modules.clients,
  });
  const clients = new ClientManagementService(
    modules.clients,
    projects.access,
    "test",
    {
      createClientId: () => "project_client",
      createSecret: () => "single-use-secret",
    },
  );
  const project = await projects.create(owner, {
    name: "Project Test",
    description: "",
  });
  try {
    await fn({ projects, clients, project });
  } finally {
    await modules.runtime.close();
  }
}

const isErr = (status?: number, code?: string) => (error: unknown) =>
  error instanceof ClientManagementError &&
  (status === undefined || error.status === status) &&
  (code === undefined || error.code === code);

test("project roles authorize clients and removed members lose access immediately", () =>
  withFixture(async ({ projects, clients, project: initial }) => {
    const pid = initial.projectId;
    let project = await projects.addMember(owner, pid, {
      subjectId: maintainer.subjectId,
      role: "maintainer",
      expectedProjectVersion: initial.version,
    });
    project = await projects.addMember(owner, pid, {
      subjectId: viewer.subjectId,
      role: "viewer",
      expectedProjectVersion: project.version,
    });
    const created = await clients.create(maintainer, pid, {
      clientType: "web",
      displayName: "Team client",
      description: "",
      redirectUris: ["http://localhost:3002/callback"],
      postLogoutRedirectUris: [],
      scopeWhitelist: ["openid", "profile"],
    });
    const cid = created.client.clientId;
    assert.equal((await clients.get(viewer, pid, cid)).clientId, cid);
    await assert.rejects(
      () =>
        clients.create(viewer, pid, {
          clientType: "spa",
          displayName: "Forbidden",
          description: "",
          redirectUris: ["http://localhost:3002/forbidden"],
          postLogoutRedirectUris: [],
          scopeWhitelist: ["openid"],
        }),
      isErr(403),
    );
    await assert.rejects(() => clients.get(outsider, pid, cid), isErr(404));

    project = await projects.removeMember(owner, pid, maintainer.subjectId, {
      expectedProjectVersion: project.version,
    });
    await assert.rejects(() => clients.get(maintainer, pid, cid), isErr(404));

    const audit = await projects.audits(owner, pid, 100);
    assert.ok(audit.some((e) => e.action === "client.secret_generated"));
    assert.equal(JSON.stringify(audit).includes("single-use-secret"), false);
    assert.equal(JSON.stringify(audit).includes("scrypt$"), false);
    assert.ok(project.version > initial.version);
  }));

test("project owner protection, optimistic concurrency, and transfer are atomic", () =>
  withFixture(async ({ projects, project: initial }) => {
    const pid = initial.projectId;
    await assert.rejects(
      () =>
        projects.removeMember(owner, pid, owner.subjectId, {
          expectedProjectVersion: initial.version,
        }),
      isErr(undefined, "last_owner_required"),
    );
    let project = await projects.addMember(owner, pid, {
      subjectId: maintainer.subjectId,
      role: "maintainer",
      expectedProjectVersion: initial.version,
    });
    const concurrent = await Promise.allSettled([
      projects.updateMember(owner, pid, maintainer.subjectId, {
        role: "viewer",
        expectedProjectVersion: project.version,
      }),
      projects.updateMember(owner, pid, maintainer.subjectId, {
        role: "owner",
        expectedProjectVersion: project.version,
      }),
    ]);
    assert.equal(concurrent.filter((r) => r.status === "fulfilled").length, 1);

    project = await projects.get(owner, pid);
    const members = await projects.members(owner, pid);
    if (
      members.find((m) => m.subjectId === maintainer.subjectId)?.role !==
      "maintainer"
    ) {
      project = await projects.updateMember(owner, pid, maintainer.subjectId, {
        role: "maintainer",
        expectedProjectVersion: project.version,
      });
    }
    project = await projects.transfer(owner, pid, {
      fromSubjectId: owner.subjectId,
      toSubjectId: maintainer.subjectId,
      expectedProjectVersion: project.version,
    });
    const transferred = await projects.members(maintainer, pid);
    assert.equal(
      transferred.find((m) => m.subjectId === owner.subjectId)?.role,
      "maintainer",
    );
    assert.equal(
      transferred.find((m) => m.subjectId === maintainer.subjectId)?.role,
      "owner",
    );
    const audits = await projects.audits(maintainer, pid, 100);
    assert.ok(audits.some((e) => e.action === "project.ownership_transferred"));
    assert.ok(
      audits.some(
        (e) =>
          e.action === "project.member_role_changed" &&
          e.targetSubjectId === owner.subjectId &&
          e.previousRole === "owner" &&
          e.newRole === "maintainer",
      ),
    );
    assert.ok(
      audits.some(
        (e) =>
          e.action === "project.member_role_changed" &&
          e.targetSubjectId === maintainer.subjectId &&
          e.newRole === "owner",
      ),
    );

    project = await projects.addMember(maintainer, pid, {
      subjectId: viewer.subjectId,
      role: "viewer",
      expectedProjectVersion: project.version,
    });
    await assert.rejects(
      () =>
        projects.transfer(maintainer, pid, {
          fromSubjectId: owner.subjectId,
          toSubjectId: viewer.subjectId,
          expectedProjectVersion: project.version,
        }),
      isErr(403, "access_denied"),
    );
    const transferredAgain = await projects.transfer(maintainer, pid, {
      fromSubjectId: maintainer.subjectId,
      toSubjectId: viewer.subjectId,
      expectedProjectVersion: project.version,
    });
    assert.ok(transferredAgain.version > project.version);
  }));
