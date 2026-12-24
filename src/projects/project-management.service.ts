import { ClientManagementError } from "../management/management-error.js";
import {
  assertAllowedKeys,
  parsePositiveVersion,
  parseText,
} from "../management/request-body.js";
import {
  SYSTEM_PROJECT_ID,
  type ManagedOidcClientRecord,
  type OidcClientAuditRecord,
  type ProjectAuditRecord,
  type ProjectMemberRecord,
  type ProjectMutationResult,
  type ProjectRecord,
  type ProjectRepository,
  type ProjectRole,
} from "../persistence/contracts.js";
import { randomId } from "../utils.js";
import { ProjectAccessService, type ProjectActor } from "./project-access.js";

// Memory-mode client audits live in the client repo; Postgres writes them into
// project_audit_logs. Optional source restores the unified project audit view.
type ClientAuditSource = {
  listOidcClientAuditLogs(clientId?: string): Promise<OidcClientAuditRecord[]>;
  findManagedOidcClient(
    clientId: string,
  ): Promise<ManagedOidcClientRecord | null>;
};

export type ProjectManagementServiceLimits = {
  maxActiveProjects?: number;
  adminQuotaExempt?: boolean;
};
export type ProjectManagementServiceOptions = {
  now?: () => Date;
  createProjectId?: () => string;
  limits?: ProjectManagementServiceLimits;
  clientAudits?: ClientAuditSource;
};

const MUTATION_ERRORS: Record<
  Exclude<ProjectMutationResult["status"], "updated">,
  [number, string, string]
> = {
  version_conflict: [
    409,
    "version_conflict",
    "project changed concurrently; reload and retry",
  ],
  last_owner_required: [
    409,
    "last_owner_required",
    "project must retain at least one owner",
  ],
  subject_not_found: [404, "subject_not_found", "active subject not found"],
  member_not_found: [404, "not_found", "member not found"],
  member_exists: [409, "member_exists", "member already exists"],
};

function fail(
  status: number,
  code: string,
  message: string,
  field?: string,
): never {
  throw new ClientManagementError(status, code, message, field);
}
function invalid(field: string): never {
  fail(400, "invalid_request", `invalid ${field}`, field);
}

export class ProjectManagementService {
  readonly access: ProjectAccessService;
  private readonly now: () => Date;
  private readonly createProjectId: () => string;
  private readonly limits: ProjectManagementServiceLimits;
  private readonly clientAudits?: ClientAuditSource | undefined;

  constructor(
    private readonly repository: ProjectRepository,
    opts: ProjectManagementServiceOptions = {},
  ) {
    this.access = new ProjectAccessService(repository);
    this.now = opts.now ?? (() => new Date());
    this.createProjectId =
      opts.createProjectId ?? (() => randomId("project", 18));
    this.limits = opts.limits ?? {};
    this.clientAudits = opts.clientAudits;
  }

  async list(actor: ProjectActor) {
    const rows = await this.repository.listProjectsForSubject(
      actor.subjectId,
      actor.isAdmin,
    );
    return rows.map(({ project, role }) =>
      this.publicProject(actor, project, role),
    );
  }

  async get(actor: ProjectActor, projectId: string) {
    const { project, role } = await this.access.require(
      actor,
      projectId,
      "view",
    );
    return this.publicProject(actor, project, role);
  }

  async create(actor: ProjectActor, raw: unknown) {
    const body = assertAllowedKeys(raw, ["name", "description"]);
    const ts = this.now().toISOString();
    const project: ProjectRecord = {
      projectId: this.createProjectId(),
      name: parseText(body["name"], "name", 1, 100),
      description: parseText(body["description"] ?? "", "description", 0, 1000),
      status: "active",
      createdBySubjectId: actor.subjectId,
      version: 1,
      createdAt: ts,
      updatedAt: ts,
    };
    const owner: ProjectMemberRecord = {
      projectId: project.projectId,
      subjectId: actor.subjectId,
      role: "owner",
      createdAt: ts,
      updatedAt: ts,
    };
    const created = await this.repository.createProject(
      project,
      owner,
      audit(actor, project.projectId, "project.created", ts, {
        changedFields: ["name", "description", "status"],
      }),
      actor.isAdmin && (this.limits.adminQuotaExempt ?? true)
        ? undefined
        : { maxActiveProjects: this.limits.maxActiveProjects ?? 5 },
    );
    if (!created)
      fail(
        409,
        "project_quota_exceeded",
        "active project quota exceeded for this subject",
      );
    return this.publicProject(actor, created, "owner");
  }

  async update(actor: ProjectActor, projectId: string, raw: unknown) {
    const { project } = await this.access.require(
      actor,
      projectId,
      "manage_project",
    );
    const body = assertAllowedKeys(raw, [
      "expectedProjectVersion",
      "name",
      "description",
      "status",
    ]);
    const expectedVersion = parsePositiveVersion(
      body["expectedProjectVersion"],
      "expectedProjectVersion",
    );
    const name =
      body["name"] === undefined
        ? project.name
        : parseText(body["name"], "name", 1, 100);
    const description =
      body["description"] === undefined
        ? project.description
        : parseText(body["description"], "description", 0, 1000);
    const status =
      body["status"] === undefined ? project.status : body["status"];
    if (status !== "active" && status !== "archived") invalid("status");
    if (projectId === SYSTEM_PROJECT_ID && status === "archived")
      fail(409, "system_project", "system project cannot be archived");
    const changedFields = [
      ...(name !== project.name ? ["name"] : []),
      ...(description !== project.description ? ["description"] : []),
      ...(status !== project.status ? ["status"] : []),
    ];
    if (project.status === "archived" || !changedFields.length)
      fail(400, "invalid_request", "project must change");
    const ts = this.now().toISOString();
    return this.updated(
      actor,
      await this.repository.updateProject(
        projectId,
        expectedVersion,
        { name, description, status, updatedAt: ts },
        audit(
          actor,
          projectId,
          status === "archived" ? "project.archived" : "project.updated",
          ts,
          { changedFields },
        ),
      ),
    );
  }

  async members(actor: ProjectActor, projectId: string) {
    rejectSystemMembers(projectId);
    await this.access.require(actor, projectId, "view");
    return this.repository.listProjectMembers(projectId);
  }

  async addMember(actor: ProjectActor, projectId: string, raw: unknown) {
    const { body, expectedVersion, ts } = await this.prepareMemberWrite(
      actor,
      projectId,
      raw,
      ["subjectId", "role", "expectedProjectVersion"],
    );
    const subjectId = parseText(body["subjectId"], "subjectId", 1, 200);
    const role = parseRole(body["role"]);
    return this.updated(
      actor,
      await this.repository.addProjectMember(
        { projectId, subjectId, role, createdAt: ts, updatedAt: ts },
        expectedVersion,
        audit(actor, projectId, "project.member_added", ts, {
          targetSubjectId: subjectId,
          newRole: role,
          changedFields: ["role"],
        }),
      ),
    );
  }

  async updateMember(
    actor: ProjectActor,
    projectId: string,
    subjectId: string,
    raw: unknown,
  ) {
    const { body, expectedVersion, ts } = await this.prepareMemberWrite(
      actor,
      projectId,
      raw,
      ["role", "expectedProjectVersion"],
    );
    const current = await this.requireMember(projectId, subjectId);
    const role = parseRole(body["role"]);
    return this.updated(
      actor,
      await this.repository.updateProjectMemberRole(
        projectId,
        subjectId,
        role,
        expectedVersion,
        ts,
        audit(actor, projectId, "project.member_role_changed", ts, {
          targetSubjectId: subjectId,
          previousRole: current.role,
          newRole: role,
          changedFields: ["role"],
        }),
      ),
    );
  }

  async removeMember(
    actor: ProjectActor,
    projectId: string,
    subjectId: string,
    raw: unknown,
  ) {
    const { expectedVersion, ts } = await this.prepareMemberWrite(
      actor,
      projectId,
      raw,
      ["expectedProjectVersion"],
    );
    const current = await this.requireMember(projectId, subjectId);
    return this.updated(
      actor,
      await this.repository.removeProjectMember(
        projectId,
        subjectId,
        expectedVersion,
        ts,
        audit(actor, projectId, "project.member_removed", ts, {
          targetSubjectId: subjectId,
          previousRole: current.role,
          changedFields: ["role"],
        }),
      ),
    );
  }

  async transfer(actor: ProjectActor, projectId: string, raw: unknown) {
    const { body, expectedVersion, ts } = await this.prepareMemberWrite(
      actor,
      projectId,
      raw,
      ["fromSubjectId", "toSubjectId", "expectedProjectVersion"],
    );
    const fromId = parseText(body["fromSubjectId"], "fromSubjectId", 1, 200);
    const toId = parseText(body["toSubjectId"], "toSubjectId", 1, 200);
    if (fromId === toId) invalid("toSubjectId");
    if (!actor.isAdmin && fromId !== actor.subjectId) {
      fail(
        403,
        "access_denied",
        "project owners can only transfer their own ownership",
      );
    }
    const members = await this.repository.listProjectMembers(projectId);
    const source = members.find(
      (m) => m.subjectId === fromId && m.role === "owner",
    );
    const target = members.find((m) => m.subjectId === toId);
    if (!source || !target || target.role === "owner")
      fail(404, "not_found", "transfer target not found");
    const roleAudit = (
      action: ProjectAuditRecord["action"],
      values: Partial<ProjectAuditRecord>,
    ) =>
      audit(actor, projectId, action, ts, {
        changedFields: ["role"],
        ...values,
      });
    return this.updated(
      actor,
      await this.repository.transferProjectOwnership(
        projectId,
        fromId,
        toId,
        expectedVersion,
        ts,
        [
          roleAudit("project.ownership_transferred", { targetSubjectId: toId }),
          roleAudit("project.member_role_changed", {
            targetSubjectId: fromId,
            previousRole: "owner",
            newRole: "maintainer",
          }),
          roleAudit("project.member_role_changed", {
            targetSubjectId: toId,
            previousRole: target.role,
            newRole: "owner",
          }),
        ],
      ),
    );
  }

  async audits(
    actor: ProjectActor,
    projectId: string,
    limit: number,
    beforeId?: number,
  ) {
    await this.access.require(actor, projectId, "view");
    const projectAudits = await this.repository.listProjectAuditLogs(
      projectId,
      limit,
      beforeId,
    );
    if (!this.clientAudits) return projectAudits;
    const matching: ProjectAuditRecord[] = [];
    for (const a of await this.clientAudits.listOidcClientAuditLogs()) {
      const client = await this.clientAudits.findManagedOidcClient(a.clientId);
      if (client?.client.projectId === projectId)
        matching.push({ ...a, projectId });
    }
    return [...projectAudits, ...matching]
      .filter((a) => !beforeId || (a.id ?? Number.MAX_SAFE_INTEGER) < beforeId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }

  private async prepareMemberWrite(
    actor: ProjectActor,
    projectId: string,
    raw: unknown,
    allowed: readonly string[],
  ) {
    rejectSystemMembers(projectId);
    await this.access.require(actor, projectId, "manage_members");
    const body = assertAllowedKeys(raw, allowed);
    return {
      body,
      expectedVersion: parsePositiveVersion(
        body["expectedProjectVersion"],
        "expectedProjectVersion",
      ),
      ts: this.now().toISOString(),
    };
  }

  private async requireMember(projectId: string, subjectId: string) {
    const current = (await this.repository.listProjectMembers(projectId)).find(
      (m) => m.subjectId === subjectId,
    );
    if (!current) fail(404, "not_found", "member not found");
    return current;
  }

  private async updated(actor: ProjectActor, result: ProjectMutationResult) {
    if (result.status !== "updated") fail(...MUTATION_ERRORS[result.status]);
    const role = await this.repository.findProjectRole(
      result.project.projectId,
      actor.subjectId,
    );
    return this.publicProject(actor, result.project, role);
  }

  private publicProject(
    actor: ProjectActor,
    project: ProjectRecord,
    role: ProjectRole | null,
  ) {
    return {
      ...project,
      role,
      capabilities: this.access.capabilities(actor, project, role),
    };
  }
}

function audit(
  actor: ProjectActor,
  projectId: string,
  action: ProjectAuditRecord["action"],
  createdAt: string,
  values: Partial<ProjectAuditRecord>,
): ProjectAuditRecord {
  return {
    projectId,
    actorSubjectId: actor.subjectId,
    action,
    changedFields: [],
    ...(actor.sourceIp ? { sourceIp: actor.sourceIp } : {}),
    createdAt,
    ...values,
  };
}

function parseRole(value: unknown): ProjectRole {
  if (value !== "owner" && value !== "maintainer" && value !== "viewer")
    invalid("role");
  return value;
}

function rejectSystemMembers(projectId: string) {
  if (projectId === SYSTEM_PROJECT_ID)
    fail(404, "not_found", "project not found");
}
