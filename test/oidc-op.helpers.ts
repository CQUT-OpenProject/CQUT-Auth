import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import request from "supertest";
import { Pool } from "pg";
import { ClientManagementService } from "../src/clients/client-management.service.js";
import { ProjectAccessService } from "../src/projects/project-access.js";
import {
  SYSTEM_PROJECT_ID,
  type ActiveOidcClientRecord,
} from "../src/persistence/contracts.js";
import { createPersistence } from "../src/persistence/persistence.js";
import { createOidcApp } from "../src/app.js";
import { readConfig } from "../src/config.js";
import { POLICY_KEYS, type PolicyValues } from "../src/runtime-policy.js";
import {
  createClientSecretDigest,
  decryptJson,
  encryptJson,
  verifyClientSecretDigest,
} from "../src/crypto.js";
import type {
  EmailSender,
  SendVerificationCodeInput,
} from "../src/email/email-sender.js";
import {
  computeSessionTtlSeconds,
  generateSigningKey,
} from "../src/oidc/provider.js";
import { sha256Base64Url } from "../src/utils.js";
import { MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD } from "../src/identity/providers/mock.provider.js";
import { RateLimitUnavailableError } from "../src/persistence/rate-limit.service.js";

export const TEST_REDIRECT_URI = "http://localhost:3002/demo/callback";
export const TEST_POST_LOGOUT_REDIRECT_URI =
  "http://localhost:3002/demo/logout-complete";
export const TEST_DEMO_CLIENT_SECRET = "test-oidc-demo-client-secret";
export const TEST_LOGIN_ACCOUNT = `test-account-${randomUUID()}`;
export const TEST_LOGIN_PASSWORD = `test-password-${randomUUID()}`;
export const TEST_WRONG_LOGIN_PASSWORD = "";
export const PROD_KEY_SECRET = "prod-oidc-key-secret-0123456789abcdef";
export const PROD_ARTIFACT_SECRET = "prod-oidc-artifact-secret-0123456789abcd";
export const PROD_CSRF_SECRET = "prod-oidc-csrf-secret-0123456789abcdef";

const ALL_SCOPES = [
  "openid",
  "profile",
  "email",
  "student",
  "offline_access",
] as const;

export class FakeEmailSender implements EmailSender {
  readonly sentVerifications: SendVerificationCodeInput[] = [];
  constructor(public shouldFail = false) {}

  async sendVerificationCode(input: SendVerificationCodeInput): Promise<void> {
    if (this.shouldFail) throw new Error("email delivery unavailable");
    this.sentVerifications.push(input);
  }

  latestCode(uid: string, to: string): string | undefined {
    return [...this.sentVerifications]
      .reverse()
      .find((item) => item.interactionUid === uid && item.to === to)?.code;
  }
}

export type FakeQueryResult = {
  rows?: Record<string, unknown>[];
  rowCount?: number;
};

export class FakePool {
  readonly calls: Array<{ sql: string; values: unknown[] | undefined }> = [];
  constructor(
    private readonly responder: (
      sql: string,
      values: unknown[] | undefined,
    ) => FakeQueryResult,
  ) {}

  async query(sql: string, values?: unknown[]) {
    this.calls.push({ sql, values });
    const { rows = [], rowCount } = this.responder(sql, values);
    return { rows, rowCount: rowCount ?? rows.length };
  }

  async connect() {
    return {
      query: (sql: string, values?: unknown[]) => this.query(sql, values),
      release: () => undefined,
    };
  }
}

function requireMatch(text: string, pattern: RegExp) {
  const match = text.match(pattern);
  assert.ok(match?.[1]);
  return match[1];
}

export const extractInteractionUid = (location: string) =>
  decodeURIComponent(requireMatch(location, /^\/interaction\/([^/?#]+)/));
export const extractCsrf = (html: string) =>
  requireMatch(html, /name="csrf" value="([^"]+)"/);
export const extractConsentAction = (html: string) =>
  requireMatch(html, /action="([^"]*\/consent)"/);
export const extractFormAction = (html: string) =>
  html.match(/<form[^>]+action="([^"]+)"/i)?.[1];

export function extractHiddenFormInputs(html: string) {
  const inputs: Record<string, string> = {};
  for (const tag of html.match(/<input[^>]*type="hidden"[^>]*>/gi) ?? []) {
    const name = tag.match(/name="([^"]+)"/i)?.[1];
    if (name) inputs[name] = tag.match(/value="([^"]*)"/i)?.[1] ?? "";
  }
  return inputs;
}

export function getSetCookieValue(res: request.Response, name: string) {
  const prefix = `${name}=`;
  const header = (res.headers["set-cookie"] as string[] | undefined)?.find(
    (entry) => entry.startsWith(prefix),
  );
  if (!header) return undefined;
  const end = header.indexOf(";");
  return header.slice(prefix.length, end >= 0 ? end : undefined);
}

export function assertApplicationSecurityHeaders(
  res: request.Response,
  expectClientRedirect = false,
) {
  const csp = res.headers["content-security-policy"] as string;
  for (const re of [
    /default-src 'none'/,
    /base-uri 'none'/,
    /object-src 'none'/,
    /frame-ancestors 'none'/,
    /form-action 'self'/,
  ]) {
    assert.match(csp, re);
  }
  if (expectClientRedirect) {
    assert.match(csp, /form-action [^;]*http:\/\/localhost:3002/);
  }
  assert.doesNotMatch(csp, /form-action [^;]*\*/);
  assert.equal(res.headers["x-frame-options"], "DENY");
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
}

export function assertInlineScriptNonceMatchesCsp(res: request.Response) {
  const nonce = res.text.match(/<script nonce="([^"]+)">/)?.[1];
  const cspNonce = (res.headers["content-security-policy"] as string).match(
    /script-src 'nonce-([^']+)'/,
  )?.[1];
  assert.ok(nonce);
  assert.equal(nonce, cspNonce);
}

export const tamperToken = (token: string) =>
  token.length
    ? `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`
    : token;

export function decodeJwtPayload(token: string) {
  const [, payload] = token.split(".");
  assert.equal(typeof payload, "string", "JWT payload segment is missing");
  return JSON.parse(
    Buffer.from(payload!, "base64url").toString("utf8"),
  ) as Record<string, unknown>;
}

export function normalizeActionPath(action: string) {
  if (!/^https?:\/\//.test(action)) return action;
  const url = new URL(action);
  return `${url.pathname}${url.search}`;
}

export function withHeaders(
  req: request.Test,
  headers?: Record<string, string>,
) {
  for (const [k, v] of Object.entries(headers ?? {})) req.set(k, v);
  return req;
}

export const postForm = (
  target: any,
  path: string,
  form: Record<string, unknown>,
  headers?: Record<string, string>,
): request.Test =>
  withHeaders(target.post(path), headers).type("form").send(form);

export function testPolicyOverrides(
  env: NodeJS.ProcessEnv,
): Partial<PolicyValues> {
  const result: Record<string, number | boolean> = {};
  for (const key of POLICY_KEYS) {
    const val =
      env[`OIDC_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`];
    if (val !== undefined) {
      result[key] =
        val === "true" || val === "false" ? val === "true" : Number(val);
    }
  }
  return result as Partial<PolicyValues>;
}

export function writeClientsConfigFile(document: object, prefix = "oidc-") {
  const filePath = join(mkdtempSync(join(tmpdir(), prefix)), "clients.json");
  writeFileSync(filePath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
  return filePath;
}

export type TestAppContext<T extends EmailSender = FakeEmailSender> = {
  app: Awaited<ReturnType<typeof createOidcApp>>["app"];
  state: Awaited<ReturnType<typeof createOidcApp>>["state"];
  emailSender: T;
};

let cachedDemoDigest: Promise<string> | undefined;
const demoDigest = () =>
  (cachedDemoDigest ??= createClientSecretDigest(TEST_DEMO_CLIENT_SECRET));

export async function createTestApp<T extends EmailSender = FakeEmailSender>(
  overrides: NodeJS.ProcessEnv = {},
  options: { emailSender?: T } = {},
): Promise<TestAppContext<T>> {
  const emailSender = (options.emailSender ?? new FakeEmailSender()) as T;
  const clientsPath =
    overrides["OIDC_CLIENTS_CONFIG_PATH"] ??
    writeClientsConfigFile({
      clients: [
        {
          clientId: "demo-site",
          clientSecretDigest: await demoDigest(),
          grantTypes: ["authorization_code", "refresh_token"],
          scopeWhitelist: [...ALL_SCOPES],
          redirectUris: [TEST_REDIRECT_URI],
          postLogoutRedirectUris: [TEST_POST_LOGOUT_REDIRECT_URI],
          autoConsent: true,
          status: "active",
        },
      ],
    });
  const appWithState = await createOidcApp(
    {
      ...process.env,
      APP_ENV: "test",
      AUTH_PROVIDER: "mock",
      OIDC_COOKIE_SECURE: "false",
      OIDC_ISSUER: "http://127.0.0.1:3003",
      OIDC_KEY_ENCRYPTION_SECRET: "test-oidc-key-secret",
      OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-oidc-artifact-secret",
      OIDC_CLIENT_SECRET_ROTATE_MINIMUM_INTERVAL_SECONDS: "0",
      OIDC_CLIENTS_CONFIG_PATH: clientsPath,
      ...overrides,
    },
    {
      emailSender,
      runtimePolicyOverrides: {
        clientSecretRotateMinimumIntervalSeconds: 0,
        ...testPolicyOverrides(overrides),
      },
    },
  );
  return { ...appWithState, emailSender };
}

export async function withTestApp<T extends EmailSender = FakeEmailSender>(
  fn: (ctx: TestAppContext<T>) => Promise<void>,
  overrides: NodeJS.ProcessEnv = {},
  options: { emailSender?: T } = {},
) {
  const ctx = await createTestApp(overrides, options);
  try {
    await fn(ctx);
  } finally {
    await ctx.state.persistence.runtime.close();
  }
}

export async function withRateLimitFault(
  state: { rateLimitService: { consume: (...args: any[]) => Promise<any> } },
  matcher: string,
  mode: "unavailable" | "deny",
  fn: (setActive: (active: boolean) => void) => Promise<void>,
) {
  const original = state.rateLimitService.consume.bind(state.rateLimitService);
  let active = false;
  state.rateLimitService.consume = async (
    key: string,
    max: number,
    win: number,
  ) => {
    if (active && key.includes(matcher)) {
      if (mode === "unavailable") throw new RateLimitUnavailableError();
      return { allowed: false, retryAfterSeconds: 60 };
    }
    return original(key, max, win);
  };
  try {
    await fn((next) => {
      active = next;
    });
  } finally {
    state.rateLimitService.consume = original;
  }
}

export const createTestPersistence = (overrides: NodeJS.ProcessEnv = {}) =>
  createPersistence(
    readConfig({
      APP_ENV: "test",
      AUTH_PROVIDER: "mock",
      OIDC_COOKIE_SECURE: "false",
      OIDC_ISSUER: "http://127.0.0.1:3003",
      OIDC_KEY_ENCRYPTION_SECRET: "test-oidc-key-secret",
      OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-oidc-artifact-secret",
      OIDC_ARTIFACT_CLEANUP_ENABLED: "true",
      ...overrides,
    }),
  );

export async function seedTestSubject(
  identity: {
    createSubjectWithIdentity: (s: any, i: any) => Promise<unknown>;
    upsertProfile?: (p: any) => Promise<unknown>;
  },
  subjectId: string,
  opts: {
    schoolUid?: string;
    identityKey?: string;
    now?: string;
    displayName?: string;
  } = {},
) {
  const now = opts.now ?? new Date().toISOString();
  const schoolUid = opts.schoolUid ?? subjectId;
  await identity.createSubjectWithIdentity(
    { subjectId, status: "active", createdAt: now, updatedAt: now },
    {
      subjectId,
      provider: "mock",
      schoolUid,
      identityKey: opts.identityKey ?? `mock:${schoolUid}`,
      currentStudentStatus: "active",
      school: "cqut",
      createdAt: now,
      updatedAt: now,
    },
  );
  if (opts.displayName !== undefined && identity.upsertProfile) {
    await identity.upsertProfile({
      subjectId,
      preferredUsername: schoolUid,
      displayName: opts.displayName,
      emailVerified: false,
      updatedAt: now,
    });
  }
}

export const createProductionConfigEnv = (
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv => ({
  APP_ENV: "production",
  AUTH_PROVIDER: "cqut",
  OIDC_ISSUER: "https://auth.example.com",
  OIDC_CLIENTS_CONFIG_PATH: "/app/config/oidc-clients.json",
  OIDC_KEY_ENCRYPTION_SECRET: PROD_KEY_SECRET,
  OIDC_ARTIFACT_ENCRYPTION_SECRET: PROD_ARTIFACT_SECRET,
  OIDC_COOKIE_KEYS:
    "prod-oidc-cookie-key-a-0123456789,prod-oidc-cookie-key-b-0123456789",
  OIDC_CSRF_SIGNING_SECRET: PROD_CSRF_SECRET,
  OIDC_ARTIFACT_CLEANUP_ENABLED: "true",
  DATABASE_URL: "postgres://127.0.0.1:5432/oidc",
  REDIS_URL: "redis://127.0.0.1:6379",
  OIDC_ALLOW_IN_MEMORY_STORE: "false",
  OIDC_RATE_LIMIT_FAIL_CLOSED: "true",
  ...overrides,
});

export function authQuery(overrides: Record<string, string | undefined> = {}) {
  const query: Record<string, string | undefined> = {
    client_id: "demo-site",
    redirect_uri: TEST_REDIRECT_URI,
    response_type: "code",
    scope: "openid profile",
    prompt: "consent",
    state: "test-state",
    nonce: "test-nonce",
    code_challenge: sha256Base64Url(
      "default-verifier-1234567890-default-verifier-1234567890",
    ),
    code_challenge_method: "S256",
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(query).filter(([, v]) => v !== undefined),
  ) as Record<string, string>;
}

export function postToken(
  app: Parameters<typeof request>[0],
  body: Record<string, unknown>,
  options: {
    basicAuth?: [string, string] | true;
    headers?: Record<string, string>;
  } = {},
) {
  let req = withHeaders(request(app).post("/token"), options.headers);
  if (options.basicAuth) {
    const [id, secret] =
      options.basicAuth === true
        ? ["demo-site", TEST_DEMO_CLIENT_SECRET]
        : options.basicAuth;
    req = req.auth(id, secret, { type: "basic" });
  }
  return req.type("form").send(body);
}

export function buildTestClientRecord(
  clientId: string,
  overrides: Partial<ActiveOidcClientRecord> = {},
): ActiveOidcClientRecord {
  const now = new Date().toISOString();
  const redirectUris = overrides.redirectUris ?? [TEST_REDIRECT_URI];
  const postLogoutRedirectUris = overrides.postLogoutRedirectUris ?? [
    TEST_POST_LOGOUT_REDIRECT_URI,
  ];
  const scopeWhitelist = overrides.scopeWhitelist ?? [...ALL_SCOPES];
  return {
    clientId,
    clientSecretDigests: [],
    displayName: clientId,
    description: "",
    projectId: "system",
    createdBySubjectId: null,
    clientType: "web",
    lifecycleStatus: "active",
    activeRevisionId: 0,
    authorizationGeneration: 1,
    activeRevision: {
      revisionId: 0,
      clientId,
      revisionNumber: 1,
      status: "approved",
      redirectUris,
      postLogoutRedirectUris,
      scopeWhitelist,
      createdAt: now,
      updatedAt: now,
      version: 1,
    },
    applicationType: "web",
    tokenEndpointAuthMethod: "client_secret_basic",
    redirectUris,
    postLogoutRedirectUris,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    scopeWhitelist,
    requirePkce: true,
    allowRefreshTokenForPublicClient: false,
    autoConsent: false,
    createdAt: now,
    updatedAt: now,
    version: 1,
    ...overrides,
  };
}

type ClientStoreState = {
  persistence: {
    clients: { upsertOidcClient: (client: any) => Promise<unknown> };
  };
};

export async function upsertDemoClient(
  state: ClientStoreState,
  patch: Partial<{
    clientSecretDigest: string;
    redirectUris: string[];
    postLogoutRedirectUris: string[];
    status: "active" | "disabled";
    autoConsent: boolean;
  }> = {},
) {
  await state.persistence.clients.upsertOidcClient(
    buildTestClientRecord("demo-site", {
      displayName: "Demo Site",
      clientSecretDigests: [patch.clientSecretDigest ?? (await demoDigest())],
      lifecycleStatus: patch.status ?? "active",
      autoConsent: patch.autoConsent ?? false,
      ...(patch.redirectUris ? { redirectUris: patch.redirectUris } : {}),
      ...(patch.postLogoutRedirectUris
        ? { postLogoutRedirectUris: patch.postLogoutRedirectUris }
        : {}),
    }),
  );
}

export async function upsertPublicNoneClient(
  state: ClientStoreState,
  clientId: string,
  patch: Partial<ActiveOidcClientRecord> = {},
) {
  await state.persistence.clients.upsertOidcClient(
    buildTestClientRecord(clientId, {
      clientType: "spa",
      tokenEndpointAuthMethod: "none",
      scopeWhitelist: ["openid", "profile", "email", "student"],
      grantTypes: ["refresh_token"],
      allowRefreshTokenForPublicClient: true,
      ...patch,
    }),
  );
}

export async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 150,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error("timeout waiting for condition");
}

async function followRedirects(
  agent: any,
  response: request.Response,
  expectedOrigin?: string,
) {
  let current = response;
  for (let hops = 1; current.status >= 300 && current.status < 400; hops += 1) {
    assert.ok(hops <= 20, "too many redirect hops");
    const location = current.headers["location"];
    assert.ok(location);
    if (
      expectedOrigin &&
      /^https?:\/\//.test(location) &&
      new URL(location).origin === expectedOrigin
    ) {
      return location;
    }
    current = await agent.get(normalizeActionPath(location));
  }
  if (expectedOrigin) throw new Error("expected external redirect");
  assert.equal(current.status, 200);
  return current.text;
}

export const followToRedirectUriOrigin = (
  agent: any,
  res: request.Response,
  redirectUri: string,
) => followRedirects(agent, res, new URL(redirectUri).origin);

export const followToConsentPage = (agent: any, res: request.Response) =>
  followRedirects(agent, res);

export async function openLoginInteraction(
  agent: any,
  state = "login-state-1",
  headers?: Record<string, string>,
  scope = "openid profile email",
): Promise<{ interactionLocation: string; loginPage: request.Response }> {
  const authorize = await withHeaders(agent.get("/auth"), headers).query(
    authQuery({ scope, state, nonce: "nonce-login-1" }),
  );
  assert.ok(authorize.status === 302 || authorize.status === 303);
  const interactionLocation = authorize.headers["location"] as string;
  const loginPage = await withHeaders(agent.get(interactionLocation), headers);
  assert.equal(loginPage.status, 200);
  return { interactionLocation, loginPage };
}

export const submitLoginForm = (
  agent: any,
  interactionLocation: string,
  csrf: string,
  creds: { account?: string; password?: string } = {},
  headers?: Record<string, string>,
) =>
  postForm(
    agent,
    `${interactionLocation}/login`,
    {
      csrf,
      account: creds.account ?? TEST_LOGIN_ACCOUNT,
      password: creds.password ?? TEST_LOGIN_PASSWORD,
    },
    headers,
  );

export async function attemptLogin(
  agent: any,
  options: {
    state?: string;
    headers?: Record<string, string>;
    scope?: string;
    account?: string;
    password?: string;
  } = {},
): Promise<request.Response> {
  const { interactionLocation, loginPage } = await openLoginInteraction(
    agent,
    options.state,
    options.headers,
    options.scope,
  );
  return submitLoginForm(
    agent,
    interactionLocation,
    extractCsrf(loginPage.text),
    options,
    options.headers,
  );
}

export async function sendEmailVerificationCode(
  agent: any,
  state: string,
  email: string,
  headers?: Record<string, string>,
  scope = "openid profile email",
  codeChallenge?: string,
): Promise<{
  interactionUid: string;
  profileLocation: string;
  sendCode: request.Response;
}> {
  const authorize = await withHeaders(agent.get("/auth"), headers).query(
    authQuery({
      scope,
      state,
      nonce: "nonce-login-1",
      ...(codeChallenge ? { code_challenge: codeChallenge } : {}),
    }),
  );
  assert.ok(authorize.status === 302 || authorize.status === 303);
  const loc = authorize.headers["location"] as string;
  assert.match(loc, /^\/interaction\//);
  const loginPage = await withHeaders(agent.get(loc), headers);
  assert.equal(loginPage.status, 200);
  const login = await submitLoginForm(
    agent,
    loc,
    extractCsrf(loginPage.text),
    {},
    headers,
  );
  assert.equal(login.status, 302);
  const profileLocation = login.headers["location"] as string;
  assert.match(profileLocation, /\/interaction\/.+\/profile/);
  const profilePage = await withHeaders(agent.get(profileLocation), headers);
  assert.equal(profilePage.status, 200);
  const sendCode = await postForm(
    agent,
    profileLocation,
    { csrf: extractCsrf(profilePage.text), action: "send_code", email },
    headers,
  );
  return {
    interactionUid: extractInteractionUid(loc),
    profileLocation,
    sendCode,
  };
}

export async function startEmailVerification(
  agent: any,
  emailSender: FakeEmailSender,
  state: string,
  email = "demo@example.com",
): Promise<{
  profileLocation: string;
  interactionUid: string;
  code: string;
  sendCode: request.Response;
}> {
  const { interactionUid, profileLocation, sendCode } =
    await sendEmailVerificationCode(agent, state, email);
  assert.equal(sendCode.status, 200);
  const code = emailSender.latestCode(interactionUid, email);
  assert.equal(typeof code, "string");
  return { profileLocation, interactionUid, code: code!, sendCode };
}

export async function authorizeThroughProfile(
  agent: any,
  emailSender: FakeEmailSender,
  state: string,
  scope = "openid profile",
): Promise<{ response: request.Response; codeVerifier: string }> {
  const codeVerifier = "manual-verifier-1234567890-manual-verifier-1234567890";
  const challenge = sha256Base64Url(codeVerifier);
  if (!scope.split(/\s+/).includes("email")) {
    const authorize = await agent
      .get("/auth")
      .query(authQuery({ scope, state, code_challenge: challenge }));
    assert.ok(authorize.status === 302 || authorize.status === 303);
    const loc = authorize.headers["location"] as string;
    const loginPage = await agent.get(loc);
    assert.equal(loginPage.status, 200);
    const response = await submitLoginForm(
      agent,
      loc,
      extractCsrf(loginPage.text),
    );
    assert.ok(response.status === 302 || response.status === 303);
    return { response, codeVerifier };
  }
  const { interactionUid, profileLocation, sendCode } =
    await sendEmailVerificationCode(
      agent,
      state,
      "demo@example.com",
      undefined,
      scope,
      challenge,
    );
  assert.equal(sendCode.status, 200);
  const code = emailSender.latestCode(interactionUid, "demo@example.com");
  assert.equal(typeof code, "string");
  const response = await postForm(agent, profileLocation, {
    csrf: extractCsrf(sendCode.text),
    action: "verify_code",
    code,
  });
  return { response, codeVerifier };
}

export async function runAuthorizationFlow(
  agent: any,
  emailSender: FakeEmailSender,
  state = "state-1",
) {
  const { response, codeVerifier } = await authorizeThroughProfile(
    agent,
    emailSender,
    state,
    ALL_SCOPES.join(" "),
  );
  const callbackUrl = new URL(
    await followToRedirectUriOrigin(agent, response, TEST_REDIRECT_URI),
  );
  assert.equal(callbackUrl.origin + callbackUrl.pathname, TEST_REDIRECT_URI);
  assert.equal(callbackUrl.searchParams.get("state"), state);
  const code = callbackUrl.searchParams.get("code");
  assert.ok(code);
  return { code, codeVerifier };
}

export async function runAuthorizationToConsent(
  agent: any,
  emailSender: FakeEmailSender,
  state: string,
  scope = "openid profile",
) {
  const { response, codeVerifier } = await authorizeThroughProfile(
    agent,
    emailSender,
    state,
    scope,
  );
  const html = await followToConsentPage(agent, response);
  return {
    consentAction: extractConsentAction(html),
    consentCsrf: extractCsrf(html),
    codeVerifier,
  };
}

export async function assertAuthorizationRequestRejected(
  agent: any,
  query: Record<string, string>,
) {
  const res = await agent.get("/auth").query(query);
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers["location"] as string | undefined;
    assert.ok(location);
    if (!/^https?:\/\//.test(location)) {
      assert.doesNotMatch(location, /^\/interaction\//);
      return;
    }
    const redirect = new URL(location);
    const hash = new URLSearchParams(redirect.hash.replace(/^#/, ""));
    assert.equal(redirect.origin + redirect.pathname, TEST_REDIRECT_URI);
    assert.equal(redirect.searchParams.get("code") ?? hash.get("code"), null);
    assert.equal(
      typeof (redirect.searchParams.get("error") ?? hash.get("error")),
      "string",
    );
    return;
  }
  assert.ok(res.status >= 400);
}

export {
  assert,
  createHmac,
  randomUUID,
  request,
  Pool,
  ClientManagementService,
  ProjectAccessService,
  SYSTEM_PROJECT_ID,
  readConfig,
  createClientSecretDigest,
  decryptJson,
  encryptJson,
  verifyClientSecretDigest,
  computeSessionTtlSeconds,
  generateSigningKey,
  sha256Base64Url,
  MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD,
  RateLimitUnavailableError,
};
