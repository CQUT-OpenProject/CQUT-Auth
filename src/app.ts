import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { readConfig, type PolicyValues, type StaticConfig } from "./config.js";
import type { EmailSender } from "./email/email-sender.js";
import { withAuthorizationContext } from "./oidc/authorization-context.js";
import { ClientRedirectUriCache } from "./oidc/client-redirect-uri-cache.js";
import { createOidcRuntime } from "./oidc/provider.js";
import {
  createPersistence,
  type PersistenceModules,
} from "./persistence/persistence.js";
import { RateLimitService } from "./persistence/rate-limit.service.js";
import { createAgentRouter } from "./routes/agent.js";
import {
  createInteractionRouter,
  CSRF_NONCE_COOKIE_NAME,
} from "./routes/interactions.js";
import { createManagementRouter } from "./routes/management.js";
import { defaultRuntimePolicy, RuntimePolicyModule } from "./runtime-policy.js";

type AppDependencies = {
  emailSender?: EmailSender;
  runtimePolicyOverrides?: Partial<PolicyValues>;
  requestRestart?: () => void;
};

const STATIC_SVGS: Array<[string, string]> = [
  ["/favicon.svg", "favicon.svg"],
  ["/manage/favicon.svg", "favicon.svg"],
  ["/logo-auth-color.svg", "logo-auth-color.svg"],
  ["/logo-auth-mono-light.svg", "logo-auth-mono-light.svg"],
];

function buildFormActionSources(config: StaticConfig, redirectUris: string[]) {
  const sources = new Set<string>(["'self'"]);
  for (const uri of [...redirectUris, config.issuer]) {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === "https:" || parsed.protocol === "http:")
        sources.add(parsed.origin);
    } catch {
      // Ignore non-URL entries.
    }
  }
  return [...sources];
}

export async function createOidcApp(
  env: NodeJS.ProcessEnv = process.env,
  deps: AppDependencies = {},
): Promise<{
  app: express.Express;
  state: {
    config: StaticConfig;
    persistence: PersistenceModules;
    rateLimitService: RateLimitService;
    close(): Promise<void>;
  };
}> {
  const staticConfig = readConfig(env);
  if (!staticConfig.adminSubjectIds.length) {
    console.warn(
      "[oidc-op] OIDC_ADMIN_SUBJECT_IDS is empty; admin-only management features are unavailable",
    );
  }
  const persistence = await createPersistence(staticConfig);
  const policyDefaults = defaultRuntimePolicy(staticConfig);
  Object.assign(policyDefaults.policy, deps.runtimePolicyOverrides);
  const runtimePolicy = new RuntimePolicyModule(
    persistence.settings,
    staticConfig.keyEncryptionSecret,
    policyDefaults,
  );
  const config: StaticConfig = Object.freeze({
    ...staticConfig,
    ...(await runtimePolicy.initialize()).policy,
  });
  const rateLimitService = new RateLimitService(config);
  await rateLimitService.init();
  const services = await createOidcRuntime(
    config,
    persistence,
    rateLimitService,
    deps.emailSender,
    runtimePolicy,
  );

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxyHops);

  const uriCache = new ClientRedirectUriCache(persistence.clients);
  const invalidateOrigins = () => uriCache.invalidate();
  let loadedUris: string[] | undefined;
  let formActionSources = buildFormActionSources(config, []);

  app.get("/health/live", (_req, res) => {
    res.json({ status: "live" });
  });
  app.use(async (_req, res, next) => {
    try {
      const uris = await uriCache.get();
      if (uris !== loadedUris) {
        formActionSources = buildFormActionSources(config, uris);
        loadedUris = uris;
      }
      const nonce = randomBytes(16).toString("base64");
      res.locals["cspScriptNonce"] = nonce;
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action ${formActionSources.join(" ")}; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}' 'self'; connect-src 'self'; img-src 'self' data:`,
      );
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      next();
    } catch (error) {
      next(error);
    }
  });
  app.use(withAuthorizationContext);

  app.get("/health/ready", async (_req, res) => {
    const dbReady = await persistence.runtime.checkReadiness();
    const redisReady = await rateLimitService.checkReadiness();
    const emailReady =
      !config.emailVerificationEnabled || runtimePolicy.isEmailConfigured();
    const ready = dbReady && redisReady && emailReady;
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "degraded",
      issuer: config.issuer,
      database: persistence.runtime.hasDatabase() ? "postgres" : "memory",
      redis: config.redisUrl
        ? redisReady
          ? "ready"
          : "unavailable"
        : "optional",
      email: emailReady ? "ready" : "unconfigured",
    });
  });

  app.use(
    "/api/management",
    createManagementRouter(
      config,
      services,
      persistence,
      rateLimitService,
      invalidateOrigins,
      deps.requestRestart,
    ),
  );
  if (config.agentApiEnabled) {
    app.use(
      "/api/agent",
      createAgentRouter(
        config,
        { interactiveAuthenticator: services.interactiveAuthenticator },
        persistence,
        rateLimitService,
        invalidateOrigins,
      ),
    );
  }
  const assets = resolve(process.cwd(), "dist/management");
  for (const [route, file] of STATIC_SVGS)
    app.get(route, (_req, res) => res.sendFile(resolve(assets, file)));
  app.use(
    "/manage/assets",
    express.static(resolve(assets, "assets"), {
      immutable: true,
      maxAge: "1y",
    }),
  );
  app.get(/^\/manage(?:\/.*)?$/, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(resolve(assets, "index.html"));
  });

  app.use(
    "/interaction",
    createInteractionRouter(
      config,
      services.interactions,
      services,
      persistence,
      rateLimitService,
    ),
  );
  app.use((req, res, next) => {
    if (req.path === "/session/end") {
      res.clearCookie(CSRF_NONCE_COOKIE_NAME, {
        httpOnly: true,
        secure: config.cookieSecure,
        sameSite: "lax",
        path: "/",
      });
    }
    next();
  });
  app.use(services.middleware);
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      console.error("[oidc-op] unhandled application error", error);
      res.status(500).setHeader("Cache-Control", "no-store").json({
        error: "server_error",
        error_description: "internal server error",
      });
    },
  );

  return {
    app,
    state: {
      config,
      persistence,
      rateLimitService,
      async close() {
        await services.close();
        await rateLimitService.close();
        await persistence.runtime.close();
      },
    },
  };
}
