import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express, { type Request, type Router } from "express";
import { authenticateAgentRequest } from "../agent/agent-auth.js";
import type { StaticConfig } from "../config.js";
import type {
  AuthenticatedPrincipal,
  InteractiveAuthenticatorService,
} from "../identity/index.js";
import { RateLimitService } from "../persistence/rate-limit.service.js";
import { performInteractiveLogin } from "./management-login.js";
import { registerManagementOperations } from "./management-operations.js";
import {
  authUserPayload,
  createActorGuard,
  createManagementDomainServices,
  jsonBodyErrorHandler,
  type ManagementPersistence,
} from "./management-shared.js";

const agentOpenApiSpec = JSON.parse(
  readFileSync(resolve(process.cwd(), "openapi/agent.json"), "utf8"),
) as Record<string, unknown>;
const agentInstructionsTemplate = readFileSync(
  resolve(process.cwd(), "openapi/agent-instructions.md"),
  "utf8",
);
const agentInstructionsVersion = "1.0.0";

export function createAgentRouter(
  config: StaticConfig,
  services: { interactiveAuthenticator: InteractiveAuthenticatorService },
  persistence: ManagementPersistence,
  rateLimitService: RateLimitService,
  onClientsChanged: () => void,
): Router {
  const router = express.Router();
  const jsonParser = express.json({ limit: "64kb", strict: true });
  const { sessions, projects, clients, adminIds } =
    createManagementDomainServices(config, persistence);
  const corsOrigins = new Set(config.agentApiCorsOrigins);

  const agentPayload = (
    principal: AuthenticatedPrincipal,
    isAdmin: boolean,
    token: string,
  ) => ({
    accessToken: token,
    tokenType: "Bearer",
    expiresIn: config.sessionTtlSeconds,
    ...authUserPayload(config, principal, isAdmin),
  });

  const withActor = createActorGuard(
    (request) => authenticateAgentRequest(request, config, sessions, adminIds),
    "agent login is required",
  );

  router.use((request, response, next) => {
    const origin = request.get("origin");
    if (origin) {
      response.vary("Origin");
      if (corsOrigins.has(origin)) {
        response.setHeader("Access-Control-Allow-Origin", origin);
        if (request.method === "OPTIONS") {
          response.setHeader(
            "Access-Control-Allow-Methods",
            "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          );
          response.setHeader(
            "Access-Control-Allow-Headers",
            "Authorization, Content-Type",
          );
          response.setHeader("Access-Control-Max-Age", "600");
          response.status(204).end();
          return;
        }
      }
    }
    next();
  });

  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/openapi.json", (_req, res) => {
    res.json(agentOpenApiSpec);
  });

  router.get("/instructions", (request, response) => {
    const baseUrl = agentBaseUrl(request);
    response.json({
      version: agentInstructionsVersion,
      baseUrl,
      openapiUrl: `${baseUrl}/openapi.json`,
      contentType: "text/markdown",
      prompt: agentInstructionsTemplate.replaceAll("{{baseUrl}}", baseUrl),
    });
  });

  router.post("/auth/login", jsonParser, async (request, response, next) => {
    try {
      await performInteractiveLogin(
        {
          config,
          rateLimitService,
          interactiveAuthenticator: services.interactiveAuthenticator,
          request,
          response,
          logLabel: "agent",
        },
        async (principal) => {
          const session = await sessions.create(principal.subjectId);
          response.json(
            agentPayload(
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

  router.get("/auth/me", async (request, response, next) => {
    await withActor(request, response, next, async (auth) => {
      response.json(
        agentPayload(auth.principal, auth.actor.isAdmin, auth.token),
      );
    });
  });

  router.post("/auth/logout", async (request, response, next) => {
    await withActor(request, response, next, async (auth) => {
      await sessions.revoke(auth.token);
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
    withMutation: withActor,
  });

  router.use(jsonBodyErrorHandler);
  return router;
}

function agentBaseUrl(request: Request) {
  const protocol =
    request.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? request.protocol;
  return `${protocol}://${request.get("host")}/api/agent`;
}
