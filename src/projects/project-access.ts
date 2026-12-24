import { ClientManagementError } from "../management/management-error.js";
import {
  SYSTEM_PROJECT_ID,
  type ProjectRecord,
  type ProjectRepository,
  type ProjectRole,
} from "../persistence/contracts.js";

const PROJECT_ACTIONS = [
  "view",
  "manage_project",
  "manage_members",
  "write_client",
  "rotate_secret",
  "revoke_authorizations",
  "revoke_secret",
  "disable_client",
] as const;

const OWNER_OR_ADMIN_ACTIONS = new Set<ProjectAction>([
  "revoke_secret",
  "disable_client",
]);
const OWNER_ONLY_ACTIONS = new Set<ProjectAction>([
  "manage_project",
  "manage_members",
]);
const ARCHIVED_ADMIN_ACTIONS = new Set<ProjectAction>([
  "revoke_authorizations",
  "revoke_secret",
  "disable_client",
]);

export type ProjectActor = {
  subjectId: string;
  isAdmin: boolean;
  sourceIp?: string;
};

export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

export type ProjectWriteAuthorization = {
  actor: ProjectActor;
  projectId: string;
  action: Exclude<ProjectAction, "view" | "manage_project" | "manage_members">;
};

function checkAccess(
  actor: ProjectActor,
  project: ProjectRecord,
  role: ProjectRole | null,
  action: ProjectAction,
): "ok" | "not_found" | "denied" | "archived" {
  if (!role && !actor.isAdmin) return "not_found";
  if (!allowed(actor, role, action)) return "denied";
  if (
    project.status === "archived" &&
    action !== "view" &&
    !(actor.isAdmin && ARCHIVED_ADMIN_ACTIONS.has(action))
  ) {
    return "archived";
  }
  return "ok";
}

export function assertProjectAccess(
  actor: ProjectActor,
  project: ProjectRecord | null,
  role: ProjectRole | null,
  action: ProjectAction,
) {
  if (!project) notFound();
  if (project.projectId === SYSTEM_PROJECT_ID) {
    if (!actor.isAdmin) notFound();
    return;
  }
  const decision = checkAccess(actor, project, role, action);
  if (decision === "not_found") notFound();
  if (decision === "denied") {
    throw new ClientManagementError(
      403,
      "access_denied",
      "project role is insufficient",
    );
  }
  if (decision === "archived") {
    throw new ClientManagementError(
      409,
      "project_archived",
      "archived projects are read-only",
    );
  }
}

export class ProjectAccessService {
  constructor(private readonly repository: ProjectRepository) {}

  async require(actor: ProjectActor, projectId: string, action: ProjectAction) {
    const project = await this.repository.findProject(projectId);
    if (!project) notFound();
    const role = await this.repository.findProjectRole(
      projectId,
      actor.subjectId,
    );
    assertProjectAccess(actor, project, role, action);
    return { project, role: projectId === SYSTEM_PROJECT_ID ? null : role };
  }

  capabilities(
    actor: ProjectActor,
    project: ProjectRecord,
    role: ProjectRole | null,
  ) {
    return PROJECT_ACTIONS.filter((action) =>
      can(actor, project, role, action),
    );
  }
}

export function can(
  actor: ProjectActor,
  project: ProjectRecord,
  role: ProjectRole | null,
  action: ProjectAction,
) {
  if (project.projectId === SYSTEM_PROJECT_ID) {
    return actor.isAdmin && action !== "manage_members";
  }
  return checkAccess(actor, project, role, action) === "ok";
}

function allowed(
  actor: ProjectActor,
  role: ProjectRole | null,
  action: ProjectAction,
) {
  if (action === "view") return !!role || actor.isAdmin;
  if (OWNER_OR_ADMIN_ACTIONS.has(action))
    return role === "owner" || actor.isAdmin;
  if (OWNER_ONLY_ACTIONS.has(action)) return role === "owner";
  return role === "owner" || role === "maintainer";
}

function notFound(): never {
  throw new ClientManagementError(404, "not_found", "project not found");
}
