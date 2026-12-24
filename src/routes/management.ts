import express, { type Response, type Router } from "express";
import type { StaticConfig } from "../config.js";
import type {
  AuthenticatedPrincipal,
  InteractiveAuthenticatorService,
} from "../identity/index.js";
import {
  clearManagementNonceCookie,
  clearManagementSessionCookie,
  ensureManagementNonce,
  issueManagementCsrf,
  readManagementNonce,
  readManagementSessionToken,
  rotateManagementNonceCookie,
  setManagementSessionCookie,
  validateManagementCsrf,
} from "../management/management-security.js";
import { RateLimitService } from "../persistence/rate-limit.service.js";
import { resolveTrustedExpressRequestIp } from "../request-ip.js";
import type { RuntimePolicyModule } from "../runtime-policy.js";
import { performInteractiveLogin } from "./management-login.js";
import { registerManagementOperations } from "./management-operations.js";
import {
  authUserPayload,
  createActorGuard,
  createManagementDomainServices,
  jsonBodyErrorHandler,
  type ManagementPersistence,
  type ManagementRouteGuard,
} from "./management-shared.js";

function writeCsrfFailure(response: Response) {
  response.status(400).json({
    error: "invalid_request",
    error_description: "CSRF validation failed",
  });
}

export function createManagementRouter(
  config: StaticConfig,
  services: {
    interactiveAuthenticator: InteractiveAuthenticatorService;
    runtimePolicy: RuntimePolicyModule;
  },
  persistence: ManagementPersistence,
  rateLimitService: RateLimitService,
  onClientsChanged: () => void,
  onRestartRequested?: () => void,
): Router {
  const router = express.Router();
  const jsonParser = express.json({ limit: "64kb", strict: true });
  const { sessions, projects, clients, adminIds } =
    createManagementDomainServices(config, persistence);

  const contextPayload = (
    principal: AuthenticatedPrincipal,
    isAdmin: boolean,
    token: string,
  ) => ({
    authenticated: true,
    csrfToken: issueManagementCsrf(config, token),
    ...authUserPayload(config, principal, isAdmin),
  });

  const withActor = createActorGuard(async (request) => {
    const token = readManagementSessionToken(request, config);
    const principal = await sessions.authenticate(token);
    if (!principal || !token) return null;
    return {
      token,
      principal,
      actor: {
        subjectId: principal.subjectId,
        isAdmin: adminIds.has(principal.subjectId),
        sourceIp: resolveTrustedExpressRequestIp(config, request),
      },
    };
  }, "management login is required");

  const withMutation: ManagementRouteGuard = (req, res, next, handler) =>
    withActor(req, res, next, async (auth) => {
      if (!validateManagementCsrf(req, config, auth.token)) {
        writeCsrfFailure(res);
        return;
      }
      await handler(auth);
    });

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/auth/context", async (request, response, next) => {
    try {
      const token = readManagementSessionToken(request, config);
      const principal = await sessions.authenticate(token);
      if (!principal || !token) {
        const nonce = ensureManagementNonce(request, response, config);
        response.json({
          authenticated: false,
          csrfToken: issueManagementCsrf(config, nonce),
        });
        return;
      }
      response.json(
        contextPayload(principal, adminIds.has(principal.subjectId), token),
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/login", jsonParser, async (request, response, next) => {
    try {
      const nonce = readManagementNonce(request, config);
      if (!nonce || !validateManagementCsrf(request, config, nonce)) {
        writeCsrfFailure(response);
        return;
      }
      await performInteractiveLogin(
        {
          config,
          rateLimitService,
          interactiveAuthenticator: services.interactiveAuthenticator,
          request,
          response,
          logLabel: "management",
        },
        async (principal) => {
          const session = await sessions.create(principal.subjectId);
          rotateManagementNonceCookie(response, config);
          setManagementSessionCookie(response, config, session.token);
          response.json(
            contextPayload(
              principal,
              adminIds.has(principal.subjectId),
              session.token,
            ),
          );
        },
      );
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/logout", async (request, response, next) => {
    await withMutation(request, response, next, async (auth) => {
      await sessions.revoke(auth.token);
      clearManagementSessionCookie(response, config);
      clearManagementNonceCookie(response, config);
      response.status(204).end();
    });
  });

  registerManagementOperations({
    router,
    config,
    jsonParser,
    projects,
    clients,
    rateLimitService,
    onClientsChanged,
    withActor,
    withMutation,
    scope: {
      includeAuditLogs: true,
      includeClientSafety: true,
      includeSettings: true,
    },
    emailSettings: services.runtimePolicy,
    onRestartRequested,
  });

  router.use(jsonBodyErrorHandler);
  return router;
}
