import type { Request, RequestHandler, Response, Router } from "express";
import { ClientManagementService } from "../clients/client-management.service.js";
import type { StaticConfig } from "../config.js";
import { ClientManagementError } from "../management/management-error.js";
import {
  consumeRateLimitChecks,
  RateLimitService,
  resetRateLimitKeys,
} from "../persistence/rate-limit.service.js";
import { ProjectManagementService } from "../projects/project-management.service.js";
import type { RuntimePolicyModule } from "../runtime-policy.js";
import { sha256 } from "../utils.js";
import {
  routeParam,
  writeRateLimited,
  type ManagementAuth,
  type ManagementRouteGuard,
} from "./management-shared.js";

export type ManagementOperationsScope = {
  includeAuditLogs?: boolean;
  includeClientSafety?: boolean;
  includeSettings?: boolean;
};

export type ManagementOperationsDeps = {
  router: Router;
  config: StaticConfig;
  jsonParser: RequestHandler;
  projects: ProjectManagementService;
  clients: ClientManagementService;
  rateLimitService: RateLimitService;
  onClientsChanged: () => void;
  withActor: ManagementRouteGuard;
  withMutation: ManagementRouteGuard;
  scope?: ManagementOperationsScope;
  emailSettings?: RuntimePolicyModule;
  onRestartRequested?: (() => void) | undefined;
};

const P = "/projects/:projectId";
const C = `${P}/clients/:clientId`;

function requireAdmin(actor: { isAdmin: boolean }) {
  if (!actor.isAdmin)
    throw new ClientManagementError(
      403,
      "access_denied",
      "administrator access is required",
    );
}
const parseLimit = (req: Request) =>
  Math.min(100, Math.max(1, Number(req.query["limit"] ?? 50) || 50));

export function registerManagementOperations(deps: ManagementOperationsDeps) {
  const {
    router,
    config,
    jsonParser,
    projects,
    clients,
    rateLimitService,
    onClientsChanged,
    withActor,
    withMutation,
    emailSettings,
    onRestartRequested,
  } = deps;
  const scope = deps.scope ?? {};
  const pid = (req: Request) => routeParam(req, "projectId");
  const cid = (req: Request) => routeParam(req, "clientId");

  const read = (
    path: string,
    handler: (auth: ManagementAuth, req: Request) => Promise<unknown>,
    adminOnly = false,
  ) => {
    router.get(path, (req, res, next) =>
      withActor(req, res, next, async (auth) => {
        if (adminOnly) requireAdmin(auth.actor);
        res.json(await handler(auth, req));
      }),
    );
  };

  const mutate = (
    method: "post" | "put" | "patch" | "delete",
    path: string,
    handler: (
      auth: ManagementAuth,
      req: Request,
      res: Response,
    ) => Promise<unknown>,
    opts: {
      status?: number;
      adminOnly?: boolean;
      notifyClients?: boolean;
      parseJson?: boolean;
    } = {},
  ) => {
    const run: RequestHandler = (req, res, next) =>
      withMutation(req, res, next, async (auth) => {
        if (opts.adminOnly) requireAdmin(auth.actor);
        const body = await handler(auth, req, res);
        if (res.headersSent) return;
        if (opts.notifyClients) onClientsChanged();
        res.status(opts.status ?? 200).json(body);
      });
    if (opts.parseJson === false) router[method](path, run);
    else router[method](path, jsonParser, run);
  };

  const withRateLimit = async <T>(
    res: Response,
    prefix: string,
    pairs: Array<[string, number]>,
    windowSeconds: number,
    message: string,
    fn: () => Promise<T>,
  ): Promise<T | undefined> => {
    const { decision, consumedKeys } = await consumeRateLimitChecks(
      rateLimitService,
      pairs.map(([k, max]) => ({
        key: `oidc:management:${prefix}:${k}`,
        max,
        windowSeconds,
      })),
    );
    if (decision) {
      writeRateLimited(res, decision, message);
      return undefined;
    }
    try {
      return await fn();
    } catch (error) {
      await resetRateLimitKeys(rateLimitService, consumedKeys);
      throw error;
    }
  };

  read("/projects", async ({ actor }) => ({
    projects: await projects.list(actor),
  }));
  mutate(
    "post",
    "/projects",
    async ({ actor }, req, res) => {
      const create = async () => ({
        project: await projects.create(actor, req.body),
      });
      if (actor.isAdmin && config.managementProjectQuotaAdminExempt)
        return create();
      return withRateLimit(
        res,
        "project-create",
        [
          [
            `subject:${sha256(actor.subjectId)}`,
            config.managementProjectCreateRateLimitSubjectMax,
          ],
          [
            `ip:${actor.sourceIp ?? "unknown"}`,
            config.managementProjectCreateRateLimitIpMax,
          ],
        ],
        config.managementProjectCreateRateLimitWindowSeconds,
        "project creation rate limit exceeded",
        create,
      );
    },
    { status: 201 },
  );
  read(P, async ({ actor }, req) => ({
    project: await projects.get(actor, pid(req)),
  }));
  mutate("patch", P, async ({ actor }, req) => ({
    project: await projects.update(actor, pid(req), req.body),
  }));
  read(`${P}/members`, async ({ actor }, req) => ({
    members: await projects.members(actor, pid(req)),
  }));
  mutate(
    "post",
    `${P}/members`,
    async ({ actor }, req) => ({
      project: await projects.addMember(actor, pid(req), req.body),
    }),
    { status: 201 },
  );
  mutate("patch", `${P}/members/:subjectId`, async ({ actor }, req) => ({
    project: await projects.updateMember(
      actor,
      pid(req),
      routeParam(req, "subjectId"),
      req.body,
    ),
  }));
  mutate("delete", `${P}/members/:subjectId`, async ({ actor }, req) => ({
    project: await projects.removeMember(
      actor,
      pid(req),
      routeParam(req, "subjectId"),
      req.body,
    ),
  }));
  mutate("post", `${P}/ownership/transfer`, async ({ actor }, req) => ({
    project: await projects.transfer(actor, pid(req), req.body),
  }));

  if (scope.includeAuditLogs) {
    read(`${P}/audit-logs`, async ({ actor }, req) => {
      const raw = req.query["beforeId"];
      const beforeId = raw === undefined ? undefined : Number(raw);
      if (
        beforeId !== undefined &&
        (!Number.isInteger(beforeId) || beforeId <= 0)
      ) {
        throw new ClientManagementError(
          400,
          "invalid_request",
          "beforeId must be a positive integer",
        );
      }
      return {
        auditLogs: await projects.audits(
          actor,
          pid(req),
          parseLimit(req),
          beforeId,
        ),
      };
    });
  }

  read(`${P}/clients`, async ({ actor }, req) => ({
    clients: await clients.list(actor, pid(req)),
  }));
  mutate(
    "post",
    `${P}/clients`,
    ({ actor }, req, res) =>
      withRateLimit(
        res,
        "client-create",
        [
          [
            `subject:${sha256(actor.subjectId)}`,
            config.managementClientCreateRateLimitSubjectMax,
          ],
          [
            `ip:${actor.sourceIp ?? "unknown"}`,
            config.managementClientCreateRateLimitIpMax,
          ],
        ],
        config.managementClientCreateRateLimitWindowSeconds,
        "client creation rate limit exceeded",
        () => clients.create(actor, pid(req), req.body),
      ),
    { status: 201, notifyClients: true },
  );
  read(C, async ({ actor }, req) => ({
    client: await clients.get(actor, pid(req), cid(req)),
  }));
  mutate(
    "put",
    `${C}/revision`,
    async ({ actor }, req) => ({
      client: await clients.saveRevision(actor, pid(req), cid(req), req.body),
    }),
    {
      notifyClients: true,
    },
  );
  mutate("patch", C, async ({ actor }, req) => ({
    client: await clients.update(actor, pid(req), cid(req), req.body),
  }));
  mutate(
    "post",
    `${C}/secrets/rotate`,
    ({ actor }, req, res) => {
      const clientId = cid(req);
      return withRateLimit(
        res,
        "secret-rotate",
        [
          [
            `subject:${sha256(actor.subjectId)}`,
            config.clientSecretRotateRateLimitSubjectMax,
          ],
          [
            `client:${sha256(clientId)}`,
            config.clientSecretRotateRateLimitClientMax,
          ],
          [
            `ip:${actor.sourceIp ?? "unknown"}`,
            config.clientSecretRotateRateLimitIpMax,
          ],
        ],
        config.clientSecretRotateRateLimitWindowSeconds,
        "secret rotation rate limit exceeded",
        () => clients.rotateSecret(actor, pid(req), clientId, req.body),
      );
    },
    { status: 201 },
  );

  if (scope.includeClientSafety) {
    mutate("post", `${C}/secrets/:secretId/revoke`, async ({ actor }, req) => ({
      client: await clients.revokeSecret(
        actor,
        pid(req),
        cid(req),
        routeParam(req, "secretId"),
        req.body,
      ),
    }));
    mutate("post", `${C}/authorizations/revoke`, async ({ actor }, req) => ({
      client: await clients.revokeAuthorizations(
        actor,
        pid(req),
        cid(req),
        req.body,
      ),
    }));
    mutate(
      "post",
      `${C}/disable`,
      async ({ actor }, req) => ({
        client: await clients.disable(actor, pid(req), cid(req), req.body),
      }),
      {
        notifyClients: true,
      },
    );
  }

  if (scope.includeSettings && emailSettings) {
    const S = "/settings/runtime-policy";
    read(S, async () => ({ settings: await emailSettings.getView() }), true);
    read(
      `${S}/audit-logs`,
      async (_auth, req) => ({
        auditLogs: await emailSettings.listAuditLogs(parseLimit(req)),
      }),
      true,
    );
    mutate(
      "put",
      S,
      async ({ actor }, req) => ({
        settings: await emailSettings.update(req.body ?? {}, actor),
      }),
      { adminOnly: true },
    );
    mutate(
      "post",
      `${S}/email/test`,
      async ({ actor }, req) => ({
        settings: await emailSettings.sendTest(req.body ?? {}, actor),
      }),
      {
        adminOnly: true,
      },
    );
    mutate(
      "post",
      `${S}/restart`,
      async (_auth, _req, res) => {
        if (!onRestartRequested) {
          throw new ClientManagementError(
            503,
            "restart_unavailable",
            "service restart is not available in this deployment",
          );
        }
        res.status(202).json({ restarting: true });
        res.once("finish", onRestartRequested);
      },
      { adminOnly: true, parseJson: false },
    );
  }
}
