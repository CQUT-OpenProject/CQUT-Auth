import { test } from "vite-plus/test";
import {
  PROD_ARTIFACT_SECRET,
  PROD_CSRF_SECRET,
  PROD_KEY_SECRET,
  TEST_DEMO_CLIENT_SECRET,
  TEST_REDIRECT_URI,
  assert,
  computeSessionTtlSeconds,
  createProductionConfigEnv,
  postToken,
  readConfig,
  request,
  upsertPublicNoneClient,
  withRateLimitFault,
  withTestApp,
} from "./oidc-op.helpers.js";

const testEnv = (o: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  APP_ENV: "test",
  OIDC_KEY_ENCRYPTION_SECRET: "test-oidc-key-secret",
  OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-oidc-artifact-secret",
  OIDC_ARTIFACT_CLEANUP_ENABLED: "true",
  ...o,
});

const devEnv = (o: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  APP_ENV: "development",
  OIDC_ISSUER: "https://localhost:3003",
  OIDC_KEY_ENCRYPTION_SECRET: PROD_KEY_SECRET,
  OIDC_ARTIFACT_ENCRYPTION_SECRET: PROD_ARTIFACT_SECRET,
  OIDC_ARTIFACT_CLEANUP_ENABLED: "true",
  ...o,
});

const tokenLimitEnv = (o: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  REDIS_URL: "",
  OIDC_RATE_LIMIT_FAIL_CLOSED: "false",
  OIDC_TOKEN_RATE_LIMIT_WINDOW_SECONDS: "60",
  ...o,
});

const authCodeBody = (client_id: string, code: string) => ({
  grant_type: "authorization_code",
  code,
  redirect_uri: TEST_REDIRECT_URI,
  code_verifier: "missing-verifier",
  client_id,
});

test("OIDC error page returns generic message only", () =>
  withTestApp(async ({ app }) => {
    const res = await request(app).get("/auth");
    assert.ok(res.status >= 400);
    assert.doesNotMatch(res.text, /client_id|required|invalid_request/i);
  }));

test.each([
  ["redis is unavailable", "redis://127.0.0.1:1"],
  ["REDIS_URL is missing", ""],
])("token endpoint returns 503 when fail-closed and %s", (_l, REDIS_URL) =>
  withTestApp(
    async ({ app }) => {
      const res = await postToken(
        app,
        { grant_type: "refresh_token", refresh_token: "missing-token" },
        { basicAuth: true },
      );
      assert.equal(res.status, 503);
      assert.equal(res.body.error, "service_unavailable");
    },
    { REDIS_URL, OIDC_RATE_LIMIT_FAIL_CLOSED: "true" },
  ),
);

test("token endpoint rate limit outage rolls back partial consume", () =>
  withTestApp(
    async ({ app, state }) => {
      await withRateLimitFault(
        state,
        ":client-ip:",
        "unavailable",
        async (on) => {
          const body = {
            grant_type: "refresh_token",
            refresh_token: "missing",
          };
          on(true);
          const outage = await postToken(app, body, { basicAuth: true });
          assert.equal(outage.status, 503);
          assert.equal(outage.body.error, "service_unavailable");
          on(false);
          assert.notEqual(
            (await postToken(app, body, { basicAuth: true })).status,
            429,
          );
        },
      );
    },
    { OIDC_TOKEN_RATE_LIMIT_MAX: "1" },
  ));

test.each<[string, string[], Array<[string, string]>]>([
  [
    "blocks the same none-auth client_id across trusted proxy ips",
    ["public-a"],
    [
      ["public-a", "198.51.100.61"],
      ["public-a", "198.51.100.62"],
      ["public-a", "198.51.100.63"],
    ],
  ],
  [
    "blocks multiple none-auth client_ids from the same trusted proxy ip",
    ["public-a", "public-b", "public-c"],
    [
      ["public-a", "198.51.100.70"],
      ["public-b", "198.51.100.70"],
      ["public-c", "198.51.100.70"],
    ],
  ],
])("token endpoint rate limit %s", (_label, clients, calls) =>
  withTestApp(
    async ({ app, state }) => {
      for (const id of clients) await upsertPublicNoneClient(state, id);
      const statuses: number[] = [];
      for (const [i, [id, ip]] of calls.entries()) {
        const res = await postToken(app, authCodeBody(id, `missing-${i}`), {
          headers: { "X-Forwarded-For": ip },
        });
        statuses.push(res.status);
      }
      assert.notEqual(statuses[0], 429);
      assert.notEqual(statuses[1], 429);
      assert.equal(statuses[2], 429);
    },
    tokenLimitEnv({ TRUST_PROXY_HOPS: "1", OIDC_TOKEN_RATE_LIMIT_MAX: "2" }),
  ),
);

test("token endpoint rate limit isolates Basic client bucket from none client bucket", () =>
  withTestApp(
    async ({ app, state }) => {
      await upsertPublicNoneClient(state, "public-b");
      const r1 = await postToken(
        app,
        { grant_type: "refresh_token", refresh_token: "basic-1" },
        { basicAuth: true },
      );
      const r2 = await postToken(
        app,
        { grant_type: "refresh_token", refresh_token: "basic-2" },
        { basicAuth: true },
      );
      const r3 = await postToken(app, {
        grant_type: "refresh_token",
        refresh_token: "none-1",
        client_id: "public-b",
      });
      assert.notEqual(r1.status, 429);
      assert.equal(r2.status, 429);
      assert.notEqual(r3.status, 429);
    },
    tokenLimitEnv({ OIDC_TOKEN_RATE_LIMIT_MAX: "1" }),
  ));

test("token endpoint rate limit uses anonymous fallback bucket when client identity is missing", () =>
  withTestApp(
    async ({ app }) => {
      const r1 = await postToken(app, { grant_type: "refresh_token" });
      const r2 = await postToken(app, { grant_type: "refresh_token" });
      assert.equal(r1.status, 400);
      assert.equal(r1.body.error, "invalid_request");
      assert.equal(r2.status, 429);
      assert.equal(r2.body.error, "rate_limited");
    },
    tokenLimitEnv({ OIDC_TOKEN_RATE_LIMIT_MAX: "1" }),
  ));

test("token endpoint trusted proxy resolution ignores spoofed leading forwarded ips", () =>
  withTestApp(
    async ({ app }) => {
      const r1 = await postToken(
        app,
        { grant_type: "refresh_token" },
        { headers: { "X-Forwarded-For": "203.0.113.10, 198.51.100.80" } },
      );
      const r2 = await postToken(
        app,
        { grant_type: "refresh_token" },
        { headers: { "X-Forwarded-For": "203.0.113.99, 198.51.100.80" } },
      );
      assert.equal(r1.status, 400);
      assert.equal(r2.status, 429);
    },
    tokenLimitEnv({ TRUST_PROXY_HOPS: "1", OIDC_TOKEN_RATE_LIMIT_MAX: "1" }),
  ));

test.each([
  [
    "uses idle ttl when absolute ttl has more remaining time",
    { loginTs: 1000, iat: 900 },
    120,
    600,
    1050,
    120,
  ],
  [
    "is capped by absolute ttl remaining from login time",
    { loginTs: 1000, iat: 900 },
    600,
    600,
    1400,
    200,
  ],
  [
    "falls back to iat when loginTs is missing",
    { iat: 1000 },
    300,
    300,
    1301,
    0,
  ],
])("session ttl %s", (_l, session, idle, abs, now, expected) => {
  assert.equal(
    computeSessionTtlSeconds(
      session,
      { sessionIdleTtlSeconds: idle, sessionTtlSeconds: abs },
      now,
    ),
    expected,
  );
});

test("session ttl absolute window resets after re-login", () => {
  const limits = { sessionIdleTtlSeconds: 300, sessionTtlSeconds: 300 };
  assert.equal(
    computeSessionTtlSeconds({ loginTs: 1000, iat: 900 }, limits, 1300),
    0,
  );
  assert.equal(
    computeSessionTtlSeconds({ loginTs: 1280, iat: 900 }, limits, 1300),
    280,
  );
});

const assertConfigSubset = (
  cfg: Record<string, unknown>,
  expected: Record<string, unknown>,
) => {
  for (const [k, v] of Object.entries(expected)) assert.deepEqual(cfg[k], v);
};

test.each<[string, NodeJS.ProcessEnv, Record<string, unknown>]>([
  [
    "ignores migrated runtime-policy env variables",
    testEnv({
      OIDC_SESSION_TTL_SECONDS: "60",
      OIDC_SESSION_IDLE_TTL_SECONDS: "120",
      OIDC_REFRESH_TTL_SECONDS: "1000",
      OIDC_GRANT_TTL_SECONDS: "500",
      OIDC_CSRF_TOKEN_TTL_SECONDS: "900",
    }),
    {
      sessionTtlSeconds: 28_800,
      sessionIdleTtlSeconds: 7_200,
      refreshTokenTtlSeconds: 2_592_000,
      grantTtlSeconds: 7_776_000,
      csrfTokenTtlSeconds: 600,
    },
  ],
  [
    "ignores deprecated OIDC_DEMO_* variables",
    testEnv({
      OIDC_DEMO_CLIENT_SECRET: TEST_DEMO_CLIENT_SECRET,
      OIDC_DEMO_REDIRECT_URI: "https://deprecated.example.com/callback",
      OIDC_DEMO_POST_LOGOUT_REDIRECT_URI:
        "https://deprecated.example.com/logout",
      OIDC_DEMO_CLIENT_ENABLED: "true",
      OIDC_DEMO_CLIENT_ID: "deprecated-client-id",
    }),
    { oidcClientsConfigPath: "/app/config/oidc-clients.json" },
  ],
  [
    "accepts explicit OIDC_CLIENTS_CONFIG_PATH",
    testEnv({ OIDC_CLIENTS_CONFIG_PATH: "/tmp/custom-oidc-clients.json" }),
    { oidcClientsConfigPath: "/tmp/custom-oidc-clients.json" },
  ],
  [
    "defaults AUTH_PROVIDER to cqut",
    testEnv(),
    {
      authProvider: "cqut",
      oidcClientsConfigPath: "/app/config/oidc-clients.json",
      cookieKeys: ["test-oidc-key-secret"],
      csrfSigningSecret: "test-oidc-key-secret",
      signingKeyRefreshIntervalSeconds: 30,
      artifactOpportunisticCleanupEnabled: false,
    },
  ],
  [
    "allows AUTH_PROVIDER=mock in test",
    testEnv({ AUTH_PROVIDER: "mock" }),
    { authProvider: "mock" },
  ],
  [
    "defaults email verification global rate limits to strict profile",
    testEnv(),
    {
      emailVerifyRateLimitSubjectMax: 4,
      emailVerifyRateLimitSubjectWindowSeconds: 600,
      emailVerifyRateLimitEmailMax: 2,
      emailVerifyRateLimitEmailWindowSeconds: 600,
      emailVerifyRateLimitDomainMax: 12,
      emailVerifyRateLimitDomainWindowSeconds: 600,
      emailVerifyRateLimitIpMax: 12,
      emailVerifyRateLimitIpWindowSeconds: 600,
    },
  ],
  [
    "defaults client creation quotas and rate limits",
    testEnv(),
    {
      managementClientMaxPerProject: 10,
      managementClientMaxPerSubject: 30,
      managementProjectMaxActivePerSubject: 5,
      managementProjectCreateRateLimitSubjectMax: 3,
      managementProjectCreateRateLimitIpMax: 10,
      managementProjectCreateRateLimitWindowSeconds: 3600,
      managementProjectQuotaAdminExempt: true,
      managementClientCreateRateLimitSubjectMax: 5,
      managementClientCreateRateLimitIpMax: 20,
      managementClientCreateRateLimitWindowSeconds: 3600,
      managementClientQuotaAdminExempt: true,
      clientSecretDefaultGraceSeconds: 86_400,
      clientSecretMaxGraceSeconds: 604_800,
      clientSecretRotateRateLimitSubjectMax: 10,
      clientSecretRotateRateLimitClientMax: 5,
      clientSecretRotateRateLimitIpMax: 20,
      clientSecretRotateRateLimitWindowSeconds: 3_600,
      clientSecretRotateMinimumIntervalSeconds: 60,
    },
  ],
  [
    "allows explicitly enabling opportunistic cleanup",
    testEnv({ OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_ENABLED: "true" }),
    { artifactOpportunisticCleanupEnabled: true },
  ],
  [
    "allows loopback http issuer in test",
    testEnv({ OIDC_ISSUER: "http://127.0.0.1:3003" }),
    { issuer: "http://127.0.0.1:3003" },
  ],
  [
    "allows TRUST_PROXY_HOPS=0 in test",
    testEnv({ TRUST_PROXY_HOPS: "0" }),
    { trustProxyHops: 0 },
  ],
  [
    "allows small production deployment without redis",
    createProductionConfigEnv({
      OIDC_SMALL_DEPLOYMENT: "true",
      REDIS_URL: undefined,
      OIDC_RATE_LIMIT_FAIL_CLOSED: "false",
    }),
    { smallDeployment: true, redisUrl: undefined, rateLimitFailClosed: false },
  ],
])("config %s", (_label, env, expected) => {
  assertConfigSubset(
    readConfig(env) as unknown as Record<string, unknown>,
    expected,
  );
});

test("config accepts exact Agent API CORS origins and requires HTTPS in production", () => {
  const cfg = readConfig(
    devEnv({
      OIDC_ISSUER: "https://verify.local",
      OIDC_AGENT_API_CORS_ORIGINS:
        "http://localhost:5173,https://docs.example.com",
    }),
  );
  assert.deepEqual(cfg.agentApiCorsOrigins, [
    "http://localhost:5173",
    "https://docs.example.com",
  ]);
  for (const env of [
    devEnv({
      OIDC_ISSUER: "https://verify.local",
      OIDC_AGENT_API_CORS_ORIGINS: "https://docs.example.com/path",
    }),
    createProductionConfigEnv({
      OIDC_AGENT_API_CORS_ORIGINS: "http://docs.example.com",
    }),
  ]) {
    assert.throws(
      () => readConfig(env),
      /OIDC_AGENT_API_CORS_ORIGINS must contain valid HTTP origins/,
    );
  }
});

test("config rejects AUTH_PROVIDER=mock outside test", () => {
  for (const APP_ENV of ["development", "production"]) {
    assert.throws(
      () => readConfig(devEnv({ APP_ENV, AUTH_PROVIDER: "mock" })),
      /AUTH_PROVIDER=mock is only allowed when APP_ENV=test/,
    );
  }
});

const envBuilders = {
  test: testEnv,
  dev: devEnv,
  prod: createProductionConfigEnv,
};

test.each<[string, keyof typeof envBuilders, NodeJS.ProcessEnv, RegExp]>([
  [
    "missing OIDC_ARTIFACT_ENCRYPTION_SECRET outside test",
    "dev",
    { OIDC_ARTIFACT_ENCRYPTION_SECRET: undefined },
    /OIDC_ARTIFACT_ENCRYPTION_SECRET is required/,
  ],
  [
    "short encryption secret outside test",
    "dev",
    { OIDC_KEY_ENCRYPTION_SECRET: "short-secret" },
    /OIDC_KEY_ENCRYPTION_SECRET must be at least 32 characters/,
  ],
  [
    "identical artifact and key encryption secrets",
    "test",
    {
      OIDC_KEY_ENCRYPTION_SECRET: "same-secret",
      OIDC_ARTIFACT_ENCRYPTION_SECRET: "same-secret",
    },
    /OIDC_ARTIFACT_ENCRYPTION_SECRET must be different from OIDC_KEY_ENCRYPTION_SECRET/,
  ],
  [
    "non-positive signing key refresh interval",
    "test",
    { OIDC_SIGNING_KEY_REFRESH_INTERVAL_SECONDS: "0" },
    /OIDC_SIGNING_KEY_REFRESH_INTERVAL_SECONDS must be a positive integer/,
  ],
  [
    "non-https issuer outside test",
    "dev",
    { OIDC_ISSUER: "http://localhost:3003" },
    /OIDC_ISSUER must use https:\/\//,
  ],
  [
    "small deployment flag outside production",
    "test",
    { OIDC_SMALL_DEPLOYMENT: "true" },
    /OIDC_SMALL_DEPLOYMENT is only allowed when APP_ENV=production/,
  ],
  [
    "missing OIDC_COOKIE_KEYS in production",
    "prod",
    { OIDC_COOKIE_KEYS: undefined },
    /OIDC_COOKIE_KEYS is required when APP_ENV=production/,
  ],
  [
    "missing OIDC_CSRF_SIGNING_SECRET in production",
    "prod",
    { OIDC_CSRF_SIGNING_SECRET: undefined },
    /OIDC_CSRF_SIGNING_SECRET is required when APP_ENV=production/,
  ],
  [
    "csrf signing secret reused as key encryption secret in production",
    "prod",
    { OIDC_CSRF_SIGNING_SECRET: PROD_KEY_SECRET },
    /OIDC_CSRF_SIGNING_SECRET must be different from OIDC_KEY_ENCRYPTION_SECRET/,
  ],
  [
    "cookie key reused as key encryption secret in production",
    "prod",
    { OIDC_COOKIE_KEYS: `${PROD_KEY_SECRET},prod-cookie-b-0123456789` },
    /OIDC_COOKIE_KEYS entries must be different from OIDC_KEY_ENCRYPTION_SECRET/,
  ],
  [
    "cookie key reused as csrf signing secret in production",
    "prod",
    { OIDC_COOKIE_KEYS: `${PROD_CSRF_SECRET},prod-cookie-b-0123456789` },
    /OIDC_COOKIE_KEYS entries must be different from OIDC_CSRF_SIGNING_SECRET/,
  ],
  [
    "OIDC_ALLOW_IN_MEMORY_STORE=true in production",
    "prod",
    { OIDC_ALLOW_IN_MEMORY_STORE: "true" },
    /OIDC_ALLOW_IN_MEMORY_STORE=true is not allowed when APP_ENV=production/,
  ],
  [
    "missing DATABASE_URL in production",
    "prod",
    { DATABASE_URL: undefined },
    /DATABASE_URL is required when APP_ENV=production/,
  ],
  [
    "missing REDIS_URL in production",
    "prod",
    { REDIS_URL: undefined },
    /REDIS_URL is required when APP_ENV=production/,
  ],
  [
    "small production deployment with fail-closed and no redis",
    "prod",
    {
      OIDC_SMALL_DEPLOYMENT: "true",
      REDIS_URL: undefined,
      OIDC_RATE_LIMIT_FAIL_CLOSED: "true",
    },
    /OIDC_RATE_LIMIT_FAIL_CLOSED cannot be true without REDIS_URL when OIDC_SMALL_DEPLOYMENT=true/,
  ],
  [
    "OIDC_RATE_LIMIT_FAIL_CLOSED=false in production",
    "prod",
    { OIDC_RATE_LIMIT_FAIL_CLOSED: "false" },
    /OIDC_RATE_LIMIT_FAIL_CLOSED must be true when APP_ENV=production/,
  ],
  [
    "TRUST_PROXY_HOPS=0 in production",
    "prod",
    { TRUST_PROXY_HOPS: "0" },
    /TRUST_PROXY_HOPS must be 1 when APP_ENV=production/,
  ],
  [
    "TRUST_PROXY_HOPS=2 in production",
    "prod",
    { TRUST_PROXY_HOPS: "2" },
    /TRUST_PROXY_HOPS must be 1 when APP_ENV=production/,
  ],
  [
    "empty TRUSTED_PROXY_CIDRS when proxy trust is enabled",
    "prod",
    { TRUSTED_PROXY_CIDRS: "" },
    /TRUSTED_PROXY_CIDRS must contain at least one CIDR/,
  ],
  [
    "disabling email verification in production",
    "prod",
    { OIDC_EMAIL_VERIFICATION_ENABLED: "false" },
    /OIDC_EMAIL_VERIFICATION_ENABLED must remain enabled when APP_ENV=production/,
  ],
])("config rejects %s", (_l, base, overrides, pattern) => {
  assert.throws(() => readConfig(envBuilders[base](overrides)), pattern);
});
