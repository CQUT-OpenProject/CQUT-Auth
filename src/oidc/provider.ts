import type { Request, RequestHandler, Response } from "express";
import { exportJWK, generateKeyPair } from "jose";
import Provider from "oidc-provider";
import type { StaticConfig } from "../config.js";
import { verifyClientSecretDigest } from "../crypto.js";
import type { EmailSender } from "../email/email-sender.js";
import { RuntimeEmailSender } from "../email/runtime-email-sender.js";
import { CqutCampusVerifierProvider } from "../identity/providers/cqut.provider.js";
import { MockCampusVerifierProvider } from "../identity/providers/mock.provider.js";
import { InteractiveAuthenticatorService } from "../identity/services/interactive-authenticator.service.js";
import type { CampusVerifierProvider } from "../identity/types.js";
import { renderBrandedPage } from "../pages/branded-page.js";
import type {
  OidcSigningKeyRecord,
  SigningKeyRepository,
} from "../persistence/contracts.js";
import type { PersistenceModules } from "../persistence/persistence.js";
import {
  consumeRateLimitChecks,
  RateLimitService,
  RateLimitUnavailableError,
} from "../persistence/rate-limit.service.js";
import { resolveTrustedKoaRequestIp } from "../request-ip.js";
import type { RuntimePolicyModule } from "../runtime-policy.js";
import { OIDC_CLAIMS, OIDC_SCOPES } from "../shared/oidc-contracts.js";
import { parseScope, randomId } from "../utils.js";
import { createAdapter } from "./adapter.js";
import { initializeOidcClientsFromConfig } from "./client-config.js";
import {
  decorateClientFinder,
  replaceSigningKeyset,
  wrapGrantHandlers,
  type RawOidcProvider,
} from "./provider-internals.adapter.js";

export type OidcInteractionDetails = {
  uid: string;
  prompt: {
    name: string;
    details: {
      missingOIDCScope?: string[];
      missingOIDCClaims?: string[];
      missingResourceScopes?: Record<string, string[]>;
    };
  };
  params: { client_id?: unknown; scope?: unknown };
  session: { accountId?: string };
  grantId?: string;
};

export type OidcInteractionPort = {
  details(
    request: Request,
    response: Response,
  ): Promise<OidcInteractionDetails>;
  finishLogin(
    request: Request,
    response: Response,
    login: { accountId: string; authTime: number },
  ): Promise<void>;
  finishConsent(
    request: Request,
    response: Response,
    details?: OidcInteractionDetails,
  ): Promise<boolean>;
  denyConsent(request: Request, response: Response): Promise<void>;
};

export type OidcRuntime = {
  middleware: RequestHandler;
  interactions: OidcInteractionPort;
  interactiveAuthenticator: InteractiveAuthenticatorService;
  emailSender: EmailSender;
  runtimePolicy: RuntimePolicyModule;
  close(): Promise<void>;
};

type SigningJwk = JsonWebKey & { kid: string; alg: string; use: string };
type SessionTtlState = { loginTs?: unknown; iat?: unknown };
type TokenRlId = {
  source: "client_secret_basic" | "none" | "anonymous";
  clientId: string;
  ip: string;
  subjectId?: string | undefined;
};

const PRIVATE_JWK_FIELDS = [
  "d",
  "p",
  "q",
  "dp",
  "dq",
  "qi",
  "oth",
  "priv",
  "k",
  "key_ops",
] as const;
const LOGOUT_HEADERS: ReadonlyArray<[string, string]> = [
  ["Cache-Control", "no-store"],
  [
    "Content-Security-Policy",
    "default-src 'none'; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'unsafe-inline'",
  ],
  ["X-Frame-Options", "DENY"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "no-referrer"],
];
const ERROR_EVENTS = [
  "authorization.error",
  "grant.error",
  "userinfo.error",
  "end_session.error",
  "server_error",
] as const;

function createInteractionPort(provider: RawOidcProvider): OidcInteractionPort {
  return {
    details: (req, res) => provider.interactionDetails(req, res),
    finishLogin: (req, res, login) =>
      provider.interactionFinished(
        req,
        res,
        {
          login: {
            accountId: login.accountId,
            acr: "urn:cqut:loa:1",
            amr: ["pwd"],
            remember: false,
            ts: login.authTime,
          },
        },
        { mergeWithLastSubmission: false },
      ),
    async finishConsent(req, res, provided) {
      const details: OidcInteractionDetails =
        provided ?? (await provider.interactionDetails(req, res));
      const { prompt, params, session, grantId } = details;
      if (prompt.name !== "consent") return false;
      const grant = grantId
        ? await provider.Grant.find(grantId)
        : new provider.Grant({
            accountId: session.accountId,
            clientId: String(params.client_id),
          });
      if (prompt.details.missingOIDCScope)
        grant.addOIDCScope(prompt.details.missingOIDCScope.join(" "));
      if (prompt.details.missingOIDCClaims)
        grant.addOIDCClaims(prompt.details.missingOIDCClaims);
      for (const [indicator, scope] of Object.entries(
        prompt.details.missingResourceScopes ?? {},
      )) {
        grant.addResourceScope(indicator, scope.join(" "));
      }
      await provider.interactionFinished(
        req,
        res,
        { consent: { grantId: await grant.save() } },
        { mergeWithLastSubmission: true },
      );
      return true;
    },
    denyConsent: (req, res) =>
      provider.interactionFinished(
        req,
        res,
        {
          error: "access_denied",
          error_description: "resource owner denied consent",
        },
        { mergeWithLastSubmission: false },
      ),
  };
}

function normalizeClientId(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  return Array.isArray(value) && value.length > 0
    ? normalizeClientId(value[0])
    : undefined;
}

function resolveBasicClientId(ctx: any): string | undefined {
  const auth =
    typeof ctx.get === "function" ? ctx.get("authorization") : undefined;
  if (typeof auth !== "string" || !auth.startsWith("Basic ")) return undefined;
  try {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    return sep > 0 ? normalizeClientId(decoded.slice(0, sep)) : undefined;
  } catch {
    return undefined;
  }
}

function installTokenRateLimiting(
  provider: RawOidcProvider,
  config: StaticConfig,
  rateLimitService: RateLimitService,
) {
  const tokenPath = provider.pathFor("token");
  const replyError = (
    ctx: any,
    status: number,
    code: "service_unavailable" | "rate_limited",
    description: string,
    retryAfter: number,
  ) => {
    ctx.status = status;
    ctx.set("Retry-After", String(retryAfter));
    ctx.set("Cache-Control", "no-store");
    ctx.body = { error: code, error_description: description };
  };

  const enforce = async (ctx: any, id: TokenRlId): Promise<boolean> => {
    const applied: Set<string> = (ctx.state.tokenRateLimitAppliedKeys ??=
      new Set<string>());
    const scope = `oidc:token:${id.source}`;
    const keys = [
      `${scope}:client:${id.clientId}`,
      `${scope}:ip:${id.ip}`,
      `${scope}:client-ip:${id.clientId}:${id.ip}`,
      ...(id.subjectId ? [`${scope}:subject:${id.subjectId}`] : []),
    ].filter((k) => !applied.has(k));
    if (!keys.length) return false;
    try {
      const { decision, consumedKeys } = await consumeRateLimitChecks(
        rateLimitService,
        keys.map((key) => ({
          key,
          max: config.tokenRateLimitMax,
          windowSeconds: config.tokenRateLimitWindowSeconds,
        })),
      );
      if (decision) {
        replyError(
          ctx,
          429,
          "rate_limited",
          "token endpoint rate limit exceeded",
          decision.retryAfterSeconds,
        );
        return true;
      }
      for (const k of consumedKeys) applied.add(k);
      return false;
    } catch (error) {
      if (error instanceof RateLimitUnavailableError) {
        replyError(
          ctx,
          503,
          "service_unavailable",
          "rate limiting backend is unavailable",
          60,
        );
        return true;
      }
      throw error;
    }
  };

  provider.use(async (ctx: any, next: () => Promise<unknown>) => {
    if (
      ctx.method !== "POST" ||
      (ctx.path !== tokenPath && !ctx.path.endsWith(tokenPath))
    ) {
      await next();
      return;
    }
    const ip = resolveTrustedKoaRequestIp(config, ctx);
    const basicClientId = resolveBasicClientId(ctx);
    if (basicClientId) {
      if (
        await enforce(ctx, {
          source: "client_secret_basic",
          clientId: basicClientId,
          ip,
        })
      )
        return;
      ctx.state.tokenRateLimitClientIdentitySeen = true;
    }
    await next();
    const err =
      typeof ctx.body?.error === "string" ? ctx.body.error : undefined;
    if (
      ctx.state.tokenRateLimitClientIdentitySeen ||
      normalizeClientId(ctx.oidc?.client?.clientId) ||
      (ctx.status !== 400 && ctx.status !== 401) ||
      (err !== "invalid_request" && err !== "invalid_client")
    ) {
      return;
    }
    await enforce(ctx, {
      source: "anonymous",
      clientId: "unauthenticated",
      ip,
    });
  });

  wrapGrantHandlers(provider, async (handler, ctx) => {
    const clientId = normalizeClientId(ctx.oidc?.client?.clientId);
    if (clientId) {
      const accountId = ctx.oidc?.session?.accountId;
      const subjectId =
        typeof accountId === "string" && accountId.trim()
          ? accountId
          : undefined;
      if (
        await enforce(ctx, {
          source:
            ctx.oidc.client.clientAuthMethod === "none"
              ? "none"
              : "client_secret_basic",
          clientId,
          ip: resolveTrustedKoaRequestIp(config, ctx),
          subjectId,
        })
      ) {
        return;
      }
    }
    return handler(ctx);
  });
}

export function computeSessionTtlSeconds(
  session: SessionTtlState | undefined,
  config: Pick<StaticConfig, "sessionIdleTtlSeconds" | "sessionTtlSeconds">,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  const epoch = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v > 0
      ? Math.floor(v)
      : undefined;
  const anchor = epoch(session?.loginTs) ?? epoch(session?.iat) ?? nowSeconds;
  return Math.min(
    config.sessionIdleTtlSeconds,
    Math.max(0, config.sessionTtlSeconds - Math.max(0, nowSeconds - anchor)),
  );
}

function asPublicSigningJwk(jwk: SigningJwk): SigningJwk {
  const clone = structuredClone(jwk) as unknown as Record<string, unknown>;
  for (const field of PRIVATE_JWK_FIELDS) delete clone[field];
  return clone as unknown as SigningJwk;
}

const jwksFingerprint = (jwks: SigningJwk[]) =>
  jwks
    .map((j) => JSON.stringify(j))
    .sort()
    .join("|");

function installClientSecretDigestValidation(provider: RawOidcProvider) {
  decorateClientFinder(provider, (client) => {
    if (!client || !Array.isArray(client.clientSecretDigests)) return;
    const digests = client.clientSecretDigests.filter(
      (d: unknown): d is string =>
        typeof d === "string" && d.startsWith("scrypt$"),
    );
    client.compareClientSecret = async (actual: string) => {
      for (const digest of digests)
        if (await verifyClientSecretDigest(actual, digest)) return true;
      return false;
    };
  });
}

function startSigningKeyRefreshLoop(
  provider: RawOidcProvider,
  store: SigningKeyRepository,
  refreshIntervalSeconds: number,
  initial: SigningJwk[],
) {
  let fingerprint = jwksFingerprint(initial);
  const timer = setInterval(async () => {
    try {
      const next = (await store.loadPrivateSigningJwks([
        "active",
        "retiring",
      ])) as SigningJwk[];
      if (!next.length) {
        console.error(
          "[oidc-op] signing key refresh skipped: no active or retiring keys available",
        );
        return;
      }
      const nextFp = jwksFingerprint(next);
      if (nextFp === fingerprint) return;
      replaceSigningKeyset(provider, next, next.map(asPublicSigningJwk));
      fingerprint = nextFp;
      console.warn("[oidc-op] signing keyset reloaded without restart");
    } catch (error) {
      console.error(
        "[oidc-op] signing key refresh failed; keeping previous keyset",
        error,
      );
    }
  }, refreshIntervalSeconds * 1000);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
  };
}

function setLogoutSecurityHeaders(ctx: any) {
  for (const [k, v] of LOGOUT_HEADERS) ctx.set(k, v);
}

export async function generateSigningKey(
  persistence: Pick<PersistenceModules, "signingKeys">,
): Promise<OidcSigningKeyRecord> {
  const meta = { kid: randomId("kid"), alg: "RS256", use: "sig" };
  const { privateKey, publicKey } = await generateKeyPair("RS256", {
    extractable: true,
  });
  const [publicJwk, privateJwk] = await Promise.all([
    exportJWK(publicKey),
    exportJWK(privateKey),
  ]);
  const now = new Date().toISOString();
  const record: OidcSigningKeyRecord = {
    ...meta,
    publicJwk: { ...publicJwk, ...meta } as SigningJwk,
    privateJwkCiphertext: await persistence.signingKeys.encryptPrivateJwk({
      ...privateJwk,
      ...meta,
    } as SigningJwk),
    status: "active",
    createdAt: now,
    activatedAt: now,
  };
  await persistence.signingKeys.upsertSigningKey(record);
  return record;
}

export async function createOidcRuntime(
  config: StaticConfig,
  persistence: PersistenceModules,
  rateLimitService: RateLimitService,
  providedEmailSender?: EmailSender,
  runtimePolicy?: RuntimePolicyModule,
): Promise<OidcRuntime> {
  await initializeOidcClientsFromConfig(persistence.clients, config);
  if (
    !(await persistence.signingKeys.listSigningKeys(["active", "retiring"]))
      .length
  ) {
    if (!config.autoSeedSigningKey)
      throw new Error("no signing keys available; run pnpm seed:key");
    await generateSigningKey(persistence);
  }
  if (!runtimePolicy) throw new Error("runtime policy service is required");

  const providers = new Map<string, CampusVerifierProvider>([
    ["mock", new MockCampusVerifierProvider({ schoolCode: config.schoolCode })],
    [
      "cqut",
      new CqutCampusVerifierProvider({
        schoolCode: config.schoolCode,
        providerTimeoutMs: config.providerTimeoutMs,
        providerTotalTimeoutMs: config.providerTotalTimeoutMs,
        uisBaseUrl: config.cqutUisBaseUrl,
        casApplicationCode: config.cqutCasApplicationCode,
        casServiceUrl: config.cqutCasServiceUrl,
      }),
    ],
  ]);
  const emailSender =
    providedEmailSender ?? new RuntimeEmailSender(runtimePolicy);
  const interactiveAuthenticator = new InteractiveAuthenticatorService(
    providers,
    persistence.identity,
  );
  const initialJwks = await persistence.signingKeys.loadPrivateSigningJwks([
    "active",
    "retiring",
  ]);
  if (!initialJwks.length)
    throw new Error("no signing keys available after initialization");

  const cookieOptions = {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: config.cookieSecure,
  };
  const provider = new Provider(config.issuer.replace(/\/$/, ""), {
    adapter: createAdapter(persistence),
    jwks: { keys: initialJwks },
    clientAuthMethods: ["client_secret_basic", "none"],
    responseTypes: ["code"],
    pkce: {
      required: (_ctx: any, client: any) =>
        client?.tokenEndpointAuthMethod === "none"
          ? true
          : client?.metadata().requirePkce !== false,
    },
    claims: {
      openid: ["sub"],
      profile: ["preferred_username", "name"],
      email: ["email", "email_verified"],
      student: ["status"],
    },
    // OpenList 等 RP 只解析 ID Token，不拉 UserInfo。
    conformIdTokenClaims: false,
    clientDefaults: { token_endpoint_auth_method: "client_secret_basic" },
    cookies: {
      keys: config.cookieKeys,
      names: {
        session: config.cookieSecure ? "__Host-op_sid" : "op_sid",
        interaction: "_interaction",
        resume: "_interaction_resume",
      },
      long: cookieOptions,
      short: cookieOptions,
    },
    discovery: { claims_supported: [...OIDC_CLAIMS] },
    features: {
      devInteractions: { enabled: false },
      claimsParameter: { enabled: false },
      clientCredentials: { enabled: false },
      deviceFlow: { enabled: false },
      introspection: { enabled: false },
      registration: { enabled: false },
      revocation: { enabled: false },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource(ctx: any, form: string) {
          ctx.type = "html";
          setLogoutSecurityHeaders(ctx);
          const formHtml = form.includes('name="logout"')
            ? form
            : form.replace(
                "</form>",
                '<input type="hidden" name="logout" value="yes"/></form>',
              );
          ctx.body = renderBrandedPage(
            "确认退出登录",
            `<h1>确认退出登录</h1><p class="hint">退出后，再次访问需要认证的应用时可能需要重新登录。</p>${formHtml}<button form="op.logoutForm" type="submit">退出登录</button>`,
            false,
          );
        },
        postLogoutSuccessSource(ctx: any) {
          setLogoutSecurityHeaders(ctx);
          const redirectUri =
            typeof ctx.oidc?.params?.post_logout_redirect_uri === "string"
              ? ctx.oidc.params.post_logout_redirect_uri
              : undefined;
          if (redirectUri) {
            try {
              const target = new URL(redirectUri);
              if (typeof ctx.oidc?.params?.state === "string")
                target.searchParams.set("state", ctx.oidc.params.state);
              ctx.redirect(target.toString());
              return;
            } catch {
              // Fall back to generic logout page on malformed redirect URI.
            }
          }
          ctx.type = "html";
          ctx.body = renderBrandedPage(
            "已退出登录",
            `<h1>已退出登录</h1><p class="hint">可以关闭此页面。</p>`,
            false,
          );
        },
      },
    },
    extraClientMetadata: {
      properties: [
        "clientSecretDigests",
        "allowRefreshTokenForPublicClient",
        "requirePkce",
      ],
      validator() {},
    },
    findAccount: async (_ctx: any, sub: string) => {
      const principal =
        await persistence.identity.findPrincipalBySubjectId(sub);
      if (!principal) return undefined;
      return {
        accountId: sub,
        async claims(_use: any, scope: string) {
          const granted = new Set(parseScope(scope));
          const claims: Record<string, unknown> = { sub };
          if (granted.has("profile")) {
            claims["preferred_username"] = principal.preferredUsername;
            claims["name"] = `User-${principal.schoolUid}`;
          }
          if (
            granted.has("email") &&
            principal.email &&
            principal.emailVerified
          ) {
            claims["email"] = principal.email;
            claims["email_verified"] = true;
          }
          if (granted.has("student")) {
            claims["status"] =
              (principal.studentStatus as string) === "active_student"
                ? "active"
                : principal.studentStatus;
          }
          return claims;
        },
      };
    },
    interactions: {
      url: (_ctx: any, interaction: { uid: string }) =>
        `/interaction/${interaction.uid}`,
    },
    issueRefreshToken: (_ctx: any, client: any, code: any) =>
      client.grantTypeAllowed("refresh_token") &&
      (client.tokenEndpointAuthMethod !== "none" ||
        client.metadata().allowRefreshTokenForPublicClient === true) &&
      code.scopes.has("offline_access"),
    loadExistingGrant: async (ctx: any) => {
      const grantId =
        ctx.oidc.result?.consent?.grantId ??
        ctx.oidc.session?.grantIdFor(ctx.oidc.client.clientId);
      return grantId ? ctx.oidc.provider.Grant.find(grantId) : undefined;
    },
    renderError(ctx: any, out: Record<string, unknown>) {
      console.error("[oidc-op] provider renderError", out);
      ctx.type = "html";
      ctx.set("Cache-Control", "no-store");
      ctx.body = renderBrandedPage(
        "认证请求失败",
        `<h1>认证请求失败</h1><p class="error" role="alert">请返回原应用，重新发起登录。</p>`,
      );
    },
    rotateRefreshToken: () => true,
    routes: {
      authorization: "/auth",
      token: "/token",
      userinfo: "/userinfo",
      jwks: "/jwks",
      end_session: "/session/end",
    },
    scopes: [...OIDC_SCOPES],
    subjectTypes: ["public"],
    ttl: {
      AccessToken: config.accessTokenTtlSeconds,
      AuthorizationCode: config.authorizationCodeTtlSeconds,
      Grant: config.grantTtlSeconds,
      IdToken: config.idTokenTtlSeconds,
      Interaction: config.interactionTtlSeconds,
      RefreshToken: config.refreshTokenTtlSeconds,
      Session: (_ctx: any, session: SessionTtlState) =>
        computeSessionTtlSeconds(session, config),
    },
  });
  provider.proxy = true;
  for (const eventName of ERROR_EVENTS) {
    provider.on(eventName, (ctx: any, error: any) => {
      console.error(`[oidc-op] ${eventName}`, {
        error: error?.error ?? error?.name,
        description: error?.error_description ?? error?.message,
        detail: error?.error_detail,
        status: error?.statusCode ?? error?.status,
        clientId: ctx?.oidc?.params?.client_id ?? ctx?.oidc?.client?.clientId,
        grantType: ctx?.oidc?.params?.grant_type,
        endpoint: ctx?.oidc?.route,
      });
    });
  }
  installClientSecretDigestValidation(provider);
  const close = startSigningKeyRefreshLoop(
    provider,
    persistence.signingKeys,
    config.signingKeyRefreshIntervalSeconds,
    initialJwks as SigningJwk[],
  );
  installTokenRateLimiting(provider, config, rateLimitService);

  return {
    middleware: provider.callback(),
    interactions: createInteractionPort(provider),
    interactiveAuthenticator,
    emailSender,
    runtimePolicy,
    close,
  };
}
