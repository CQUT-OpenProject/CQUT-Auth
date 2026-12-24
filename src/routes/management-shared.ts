import type { NextFunction, Request, Response } from "express";
import { ClientManagementService } from "../clients/client-management.service.js";
import type { StaticConfig } from "../config.js";
import type { AuthenticatedPrincipal } from "../identity/index.js";
import { ClientManagementError } from "../management/management-error.js";
import { ManagementSessionService } from "../management/management-session.service.js";
import type { PersistenceModules } from "../persistence/persistence.js";
import { RateLimitUnavailableError } from "../persistence/rate-limit.service.js";
import type { ProjectActor } from "../projects/project-access.js";
import { ProjectManagementService } from "../projects/project-management.service.js";

export type ManagementAuth = {
  token: string;
  principal: AuthenticatedPrincipal;
  actor: ProjectActor;
};

export type ManagementRouteGuard = (
  request: Request,
  response: Response,
  next: NextFunction,
  handler: (auth: ManagementAuth) => Promise<void>,
) => Promise<void>;

export type ManagementPersistence = Pick<
  PersistenceModules,
  "identity" | "projects" | "clients" | "sessions" | "runtime"
>;

export function createManagementDomainServices(
  config: StaticConfig,
  persistence: ManagementPersistence,
) {
  const sessions = new ManagementSessionService(
    persistence.sessions,
    persistence.identity,
    config.sessionTtlSeconds,
    config.sessionIdleTtlSeconds,
  );
  const projects = new ProjectManagementService(persistence.projects, {
    limits: {
      maxActiveProjects: config.managementProjectMaxActivePerSubject,
      adminQuotaExempt: config.managementProjectQuotaAdminExempt,
    },
    ...(persistence.runtime.hasDatabase()
      ? {}
      : { clientAudits: persistence.clients }),
  });
  const clients = new ClientManagementService(
    persistence.clients,
    projects.access,
    config.appEnv,
    {
      maxClientsPerProject: config.managementClientMaxPerProject,
      maxClientsPerSubject: config.managementClientMaxPerSubject,
      adminQuotaExempt: config.managementClientQuotaAdminExempt,
      defaultSecretGraceSeconds: config.clientSecretDefaultGraceSeconds,
      maxSecretGraceSeconds: config.clientSecretMaxGraceSeconds,
      minimumSecretRotationIntervalSeconds:
        config.clientSecretRotateMinimumIntervalSeconds,
    },
  );
  return {
    sessions,
    projects,
    clients,
    adminIds: new Set(config.adminSubjectIds),
  };
}

export function createActorGuard(
  authenticate: (request: Request) => Promise<ManagementAuth | null>,
  missingMessage: string,
): ManagementRouteGuard {
  return async (request, response, next, handler) => {
    try {
      const auth = await authenticate(request);
      if (!auth) {
        response.status(401).json({
          error: "login_required",
          error_description: missingMessage,
        });
        return;
      }
      await handler(auth);
    } catch (error) {
      handleManagementError(error, response, next);
    }
  };
}

export function authUserPayload(
  config: StaticConfig,
  principal: AuthenticatedPrincipal,
  isAdmin: boolean,
) {
  return {
    user: {
      subjectId: principal.subjectId,
      preferredUsername: principal.preferredUsername,
      displayName: principal.displayName ?? principal.preferredUsername,
      isAdmin,
    },
    clientSecretPolicy: {
      defaultGraceSeconds: config.clientSecretDefaultGraceSeconds,
      maxGraceSeconds: config.clientSecretMaxGraceSeconds,
    },
  };
}

export function routeParam(request: Request, name: string) {
  const value = request.params[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

export function writeRateLimited(
  response: Response,
  decision: { retryAfterSeconds: number },
  description: string,
) {
  response.setHeader("Retry-After", String(decision.retryAfterSeconds));
  response.status(429).json({
    error: "rate_limited",
    error_description: description,
  });
}

export function writeServiceUnavailable(response: Response) {
  response.setHeader("Retry-After", "60");
  response.status(503).json({
    error: "service_unavailable",
    error_description: "try again later",
  });
}

export function handleManagementError(
  error: unknown,
  response: Response,
  next: NextFunction,
) {
  if (error instanceof ClientManagementError) {
    if (error.retryAfterSeconds !== undefined) {
      response.setHeader("Retry-After", String(error.retryAfterSeconds));
    }
    response.status(error.status).json({
      error: error.code,
      error_description: error.message,
      ...(error.field
        ? { field_errors: { [error.field]: error.message } }
        : {}),
    });
    return;
  }
  if (error instanceof RateLimitUnavailableError) {
    writeServiceUnavailable(response);
    return;
  }
  next(error);
}

export function jsonBodyErrorHandler(
  error: unknown,
  _request: Request,
  response: Response,
  next: NextFunction,
) {
  if ((error as { status?: unknown }).status === 400) {
    response.status(400).json({
      error: "invalid_request",
      error_description: "invalid JSON request body",
    });
    return;
  }
  handleManagementError(error, response, next);
}
