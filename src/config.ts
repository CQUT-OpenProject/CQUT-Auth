export const DEFAULT_POLICY_VALUES = {
  csrfTokenTtlSeconds: 600,
  sessionTtlSeconds: 60 * 60 * 8,
  sessionIdleTtlSeconds: 60 * 60 * 2,
  interactionTtlSeconds: 60 * 15,
  authorizationCodeTtlSeconds: 60,
  accessTokenTtlSeconds: 60 * 5,
  idTokenTtlSeconds: 60 * 5,
  // The Grant anchors consent and outlives individual refresh tokens; under
  // refresh-token rotation it defaults to (and is enforced >=) the refresh TTL.
  refreshTokenTtlSeconds: 60 * 60 * 24 * 30,
  grantTtlSeconds: 60 * 60 * 24 * 90,
  emailVerifyCodeTtlSeconds: 600,
  emailVerifyResendCooldownSeconds: 60,
  emailVerifyMaxAttempts: 5,
  emailVerifyRateLimitSubjectMax: 4,
  emailVerifyRateLimitSubjectWindowSeconds: 600,
  emailVerifyRateLimitEmailMax: 2,
  emailVerifyRateLimitEmailWindowSeconds: 600,
  emailVerifyRateLimitDomainMax: 12,
  emailVerifyRateLimitDomainWindowSeconds: 600,
  emailVerifyRateLimitIpMax: 12,
  emailVerifyRateLimitIpWindowSeconds: 600,
  loginRateLimitMax: 10,
  loginRateLimitWindowSeconds: 60,
  loginFailureLimit: 5,
  loginFailureWindowSeconds: 60 * 5,
  tokenRateLimitMax: 20,
  tokenRateLimitWindowSeconds: 60,
  managementProjectMaxActivePerSubject: 5,
  managementProjectCreateRateLimitSubjectMax: 3,
  managementProjectCreateRateLimitIpMax: 10,
  managementProjectCreateRateLimitWindowSeconds: 3600,
  managementProjectQuotaAdminExempt: true,
  managementClientMaxPerProject: 10,
  managementClientMaxPerSubject: 30,
  managementClientCreateRateLimitSubjectMax: 5,
  managementClientCreateRateLimitIpMax: 20,
  managementClientCreateRateLimitWindowSeconds: 3600,
  managementClientQuotaAdminExempt: true,
  clientSecretDefaultGraceSeconds: 86_400,
  clientSecretMaxGraceSeconds: 604_800,
  clientSecretRotateRateLimitSubjectMax: 10,
  clientSecretRotateRateLimitClientMax: 5,
  clientSecretRotateRateLimitIpMax: 20,
  clientSecretRotateRateLimitWindowSeconds: 3600,
  clientSecretRotateMinimumIntervalSeconds: 60,
};

export type PolicyValues = typeof DEFAULT_POLICY_VALUES;

export type StaticConfig = PolicyValues & {
  port: number;
  appEnv: string;
  isProduction: boolean;
  trustProxyHops: number;
  trustedProxyCidrs: string[];
  issuer: string;
  schoolCode: string;
  authProvider: string;
  emailVerificationEnabled: boolean;
  providerTimeoutMs: number;
  providerTotalTimeoutMs: number;
  cqutUisBaseUrl: string;
  cqutCasApplicationCode: string;
  cqutCasServiceUrl: string;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
  allowInMemoryStore: boolean;
  cookieKeys: string[];
  keyEncryptionSecret: string;
  artifactEncryptionSecret: string;
  cookieSecure: boolean;
  csrfSigningSecret: string;
  artifactCleanupCron: string;
  artifactCleanupBatchSize: number;
  rateLimitFailClosed: boolean;
  rateLimitMemoryMaxKeys: number;
  rateLimitMemoryCleanupIntervalSeconds: number;
  artifactOpportunisticCleanupEnabled: boolean;
  artifactOpportunisticCleanupSampleRate: number;
  artifactOpportunisticCleanupBatchSize: number;
  artifactOpportunisticCleanupIntervalSeconds: number;
  signingKeyRefreshIntervalSeconds: number;
  oidcClientsConfigPath: string;
  autoSeedSigningKey: boolean;
  adminSubjectIds: string[];
  agentApiEnabled: boolean;
  agentApiCorsOrigins: string[];
  smallDeployment: boolean;
};

const DEFAULT_TRUSTED_PROXY_CIDRS =
  "127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

function assertConfig(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const parseCsv = (value: string | undefined) =>
  value
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

function parseCorsOrigins(
  value: string | undefined,
  key: string,
  isProduction: boolean,
) {
  const origins = parseCsv(value);
  for (const origin of origins) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`${key} must contain valid HTTP origins`);
    }
    assertConfig(
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.origin === origin &&
        !parsed.username &&
        !parsed.password &&
        (!isProduction || parsed.protocol === "https:"),
      `${key} must contain valid HTTP origins`,
    );
  }
  return origins;
}

function assertHttpsOrTestLoopbackHttp(
  value: string,
  key: string,
  appEnv: string,
) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute URL`);
  }
  if (parsed.protocol === "https:") return;
  if (
    appEnv === "test" &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return;
  }
  throw new Error(
    appEnv === "test"
      ? `${key} must use https:// or loopback http://localhost|127.0.0.1 in test`
      : `${key} must use https:// when APP_ENV is not test`,
  );
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): StaticConfig {
  const appEnv = env["APP_ENV"] ?? env["NODE_ENV"] ?? "development";
  const isProduction = appEnv === "production";
  const isTest = appEnv === "test";
  const intEnv = (key: string, fallback: number, min = 1) => {
    const v = Number(env[key] ?? fallback);
    assertConfig(
      Number.isInteger(v) && v >= min,
      `${key} must be a ${min === 0 ? "non-negative" : "positive"} integer`,
    );
    return v;
  };
  const boolEnv = (key: string, fallback: boolean) =>
    env[key] !== undefined ? env[key] === "true" : fallback;
  const reqSecret = (key: string) => {
    const v = env[key] || (isTest ? `test-${key.toLowerCase()}` : "");
    assertConfig(v, `${key} is required`);
    assertConfig(
      isTest || v.length >= 32,
      `${key} must be at least 32 characters and generated from high-entropy randomness`,
    );
    return v;
  };

  const smallDeployment = env["OIDC_SMALL_DEPLOYMENT"] === "true";
  assertConfig(
    !smallDeployment || isProduction,
    "OIDC_SMALL_DEPLOYMENT is only allowed when APP_ENV=production",
  );

  const trustProxyHops = intEnv("TRUST_PROXY_HOPS", isProduction ? 1 : 0, 0);
  const trustedProxyCidrs = parseCsv(
    env["TRUSTED_PROXY_CIDRS"] ??
      (trustProxyHops > 0 ? DEFAULT_TRUSTED_PROXY_CIDRS : ""),
  );
  assertConfig(
    trustProxyHops === 0 || trustedProxyCidrs.length > 0,
    "TRUSTED_PROXY_CIDRS must contain at least one CIDR when TRUST_PROXY_HOPS is enabled",
  );

  const emailVerificationEnabled =
    env["OIDC_EMAIL_VERIFICATION_ENABLED"] !== "false";
  assertConfig(
    !isProduction || emailVerificationEnabled,
    "OIDC_EMAIL_VERIFICATION_ENABLED must remain enabled when APP_ENV=production",
  );

  const keyEncryptionSecret = reqSecret("OIDC_KEY_ENCRYPTION_SECRET");
  const artifactEncryptionSecret = reqSecret("OIDC_ARTIFACT_ENCRYPTION_SECRET");
  assertConfig(
    artifactEncryptionSecret !== keyEncryptionSecret,
    "OIDC_ARTIFACT_ENCRYPTION_SECRET must be different from OIDC_KEY_ENCRYPTION_SECRET",
  );

  const port = Number(env["PORT"] ?? 3003);
  const databaseUrl = env["DATABASE_URL"];
  const redisUrl = env["REDIS_URL"]?.trim() || undefined;
  const allowInMemoryStore =
    env["OIDC_ALLOW_IN_MEMORY_STORE"] === "true" || isTest;
  const issuer =
    env["OIDC_ISSUER"] ??
    (isTest ? `http://127.0.0.1:${port}` : `https://localhost:${port}`);
  assertHttpsOrTestLoopbackHttp(issuer, "OIDC_ISSUER", appEnv);

  const parsedCookieKeys = parseCsv(env["OIDC_COOKIE_KEYS"]);
  const cookieKeys = parsedCookieKeys.length
    ? parsedCookieKeys
    : [keyEncryptionSecret];
  const csrfSigningSecretRaw = env["OIDC_CSRF_SIGNING_SECRET"]?.trim();
  const csrfSigningSecret = csrfSigningSecretRaw || keyEncryptionSecret;
  const rateLimitFailClosed = boolEnv(
    "OIDC_RATE_LIMIT_FAIL_CLOSED",
    Boolean(redisUrl) && !isTest,
  );
  const artifactOpportunisticCleanupSampleRate = Number(
    env["OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_SAMPLE_RATE"] ?? 0.05,
  );
  assertConfig(
    Number.isFinite(artifactOpportunisticCleanupSampleRate) &&
      artifactOpportunisticCleanupSampleRate >= 0 &&
      artifactOpportunisticCleanupSampleRate <= 1,
    "OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_SAMPLE_RATE must be between 0 and 1",
  );
  const authProvider = env["AUTH_PROVIDER"] ?? "cqut";
  assertConfig(
    authProvider !== "mock" || isTest,
    "AUTH_PROVIDER=mock is only allowed when APP_ENV=test",
  );

  if (isProduction) {
    assertConfig(
      parsedCookieKeys.length > 0,
      "OIDC_COOKIE_KEYS is required when APP_ENV=production",
    );
    assertConfig(
      csrfSigningSecretRaw,
      "OIDC_CSRF_SIGNING_SECRET is required when APP_ENV=production",
    );
    assertConfig(
      csrfSigningSecret !== keyEncryptionSecret,
      "OIDC_CSRF_SIGNING_SECRET must be different from OIDC_KEY_ENCRYPTION_SECRET",
    );
    assertConfig(
      !cookieKeys.includes(keyEncryptionSecret),
      "OIDC_COOKIE_KEYS entries must be different from OIDC_KEY_ENCRYPTION_SECRET",
    );
    assertConfig(
      !cookieKeys.includes(csrfSigningSecret),
      "OIDC_COOKIE_KEYS entries must be different from OIDC_CSRF_SIGNING_SECRET",
    );
    assertConfig(
      !allowInMemoryStore,
      "OIDC_ALLOW_IN_MEMORY_STORE=true is not allowed when APP_ENV=production",
    );
    assertConfig(
      databaseUrl,
      "DATABASE_URL is required when APP_ENV=production",
    );
    if (smallDeployment) {
      assertConfig(
        redisUrl || !rateLimitFailClosed,
        "OIDC_RATE_LIMIT_FAIL_CLOSED cannot be true without REDIS_URL when OIDC_SMALL_DEPLOYMENT=true",
      );
    } else {
      assertConfig(redisUrl, "REDIS_URL is required when APP_ENV=production");
      assertConfig(
        rateLimitFailClosed,
        "OIDC_RATE_LIMIT_FAIL_CLOSED must be true when APP_ENV=production",
      );
    }
    assertConfig(
      trustProxyHops === 1,
      "TRUST_PROXY_HOPS must be 1 when APP_ENV=production",
    );
    assertConfig(
      trustedProxyCidrs.length > 0,
      "TRUSTED_PROXY_CIDRS must contain at least one CIDR when APP_ENV=production",
    );
  }

  return {
    ...DEFAULT_POLICY_VALUES,
    port,
    appEnv,
    isProduction,
    trustProxyHops,
    trustedProxyCidrs,
    issuer,
    schoolCode: env["SCHOOL_CODE"] ?? "cqut",
    authProvider,
    emailVerificationEnabled,
    providerTimeoutMs: Number(env["PROVIDER_TIMEOUT_MS"] ?? 10000),
    providerTotalTimeoutMs: Number(env["PROVIDER_TOTAL_TIMEOUT_MS"] ?? 20000),
    cqutUisBaseUrl: (
      env["CQUT_UIS_BASE_URL"] ?? "https://uis.cqut.edu.cn"
    ).replace(/\/$/, ""),
    cqutCasApplicationCode:
      env["CQUT_CAS_APPLICATION_CODE"] ?? "officeHallApplicationCode",
    cqutCasServiceUrl:
      env["CQUT_CAS_SERVICE_URL"] ??
      "https://uis.cqut.edu.cn/ump/common/login/authSourceAuth/auth?applicationCode=officeHallApplicationCode",
    databaseUrl,
    redisUrl,
    allowInMemoryStore,
    cookieKeys,
    keyEncryptionSecret,
    artifactEncryptionSecret,
    cookieSecure:
      env["OIDC_COOKIE_SECURE"] !== undefined
        ? env["OIDC_COOKIE_SECURE"] !== "false"
        : !isTest,
    csrfSigningSecret,
    artifactCleanupCron: env["OIDC_ARTIFACT_CLEANUP_CRON"] ?? "*/5 * * * *",
    artifactCleanupBatchSize: intEnv("OIDC_ARTIFACT_CLEANUP_BATCH_SIZE", 5000),
    rateLimitFailClosed,
    rateLimitMemoryMaxKeys: intEnv("OIDC_RATE_LIMIT_MEMORY_MAX_KEYS", 10000),
    rateLimitMemoryCleanupIntervalSeconds: intEnv(
      "OIDC_RATE_LIMIT_MEMORY_CLEANUP_INTERVAL_SECONDS",
      60,
    ),
    artifactOpportunisticCleanupEnabled: boolEnv(
      "OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_ENABLED",
      false,
    ),
    artifactOpportunisticCleanupSampleRate,
    artifactOpportunisticCleanupBatchSize: intEnv(
      "OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_BATCH_SIZE",
      1000,
    ),
    artifactOpportunisticCleanupIntervalSeconds: intEnv(
      "OIDC_ARTIFACT_OPPORTUNISTIC_CLEANUP_INTERVAL_SECONDS",
      10,
    ),
    signingKeyRefreshIntervalSeconds: intEnv(
      "OIDC_SIGNING_KEY_REFRESH_INTERVAL_SECONDS",
      30,
    ),
    oidcClientsConfigPath:
      env["OIDC_CLIENTS_CONFIG_PATH"]?.trim() ||
      "/app/config/oidc-clients.json",
    adminSubjectIds: parseCsv(env["OIDC_ADMIN_SUBJECT_IDS"]),
    autoSeedSigningKey: boolEnv("OIDC_AUTO_SEED_SIGNING_KEY", isTest),
    agentApiEnabled: boolEnv("OIDC_AGENT_API_ENABLED", !isProduction),
    agentApiCorsOrigins: parseCorsOrigins(
      env["OIDC_AGENT_API_CORS_ORIGINS"],
      "OIDC_AGENT_API_CORS_ORIGINS",
      isProduction,
    ),
    smallDeployment,
  };
}
