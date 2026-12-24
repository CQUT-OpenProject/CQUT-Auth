import assert from "node:assert/strict";
import type { Express } from "express";
import request from "supertest";
import { createOidcApp } from "../src/app.js";
import { createClientSecretDigest } from "../src/crypto.js";
import type { EmailSender } from "../src/email/email-sender.js";
import { MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD } from "../src/identity/providers/mock.provider.js";
import { RateLimitUnavailableError } from "../src/persistence/rate-limit.service.js";
import {
  getSetCookieValue,
  seedTestSubject,
  testPolicyOverrides,
  withRateLimitFault,
  writeClientsConfigFile,
} from "./oidc-op.helpers.js";

let bootstrapDigest: Promise<string> | undefined;
const getBootstrapDigest = () =>
  (bootstrapDigest ??= createClientSecretDigest("bootstrap-secret"));

export async function createApp(
  overrides: NodeJS.ProcessEnv = {},
  dependencies: { emailSender?: EmailSender; requestRestart?: () => void } = {},
) {
  const clientsPath = writeClientsConfigFile(
    {
      clients: [
        {
          clientId: "bootstrap-site",
          clientSecretDigest: await getBootstrapDigest(),
          redirectUris: ["http://localhost:3002/callback"],
          scopeWhitelist: ["openid", "profile"],
        },
      ],
    },
    "management-api-",
  );
  return createOidcApp(
    {
      APP_ENV: "test",
      AUTH_PROVIDER: "mock",
      OIDC_COOKIE_SECURE: "false",
      OIDC_ISSUER: "http://127.0.0.1:3003",
      OIDC_KEY_ENCRYPTION_SECRET: "test-management-key",
      OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-management-artifact",
      OIDC_CLIENTS_CONFIG_PATH: clientsPath,
      OIDC_ADMIN_SUBJECT_IDS: "subj_admin",
      OIDC_CLIENT_SECRET_ROTATE_MINIMUM_INTERVAL_SECONDS: "0",
      ...overrides,
    },
    {
      ...dependencies,
      runtimePolicyOverrides: {
        clientSecretRotateMinimumIntervalSeconds: 0,
        ...testPolicyOverrides(overrides),
      },
    },
  );
}

export type ManagementAppContext = Awaited<ReturnType<typeof createApp>>;
export type AuthedAgent = {
  agent: request.Agent;
  csrf: string;
  subjectId: string;
  response: request.Response;
  get: (path: string) => request.Test;
  post: (path: string, body?: object) => request.Test;
  put: (path: string, body?: object) => request.Test;
  patch: (path: string, body?: object) => request.Test;
  del: (path: string, body?: object) => request.Test;
};

export const seedAdmin = (state: ManagementAppContext["state"]) =>
  seedTestSubject(state.persistence.identity, "subj_admin", {
    schoolUid: "admin-account",
    displayName: "Admin",
  });

export async function withManagementApp(
  fn: (ctx: ManagementAppContext) => Promise<void>,
  overrides: NodeJS.ProcessEnv = {},
  options: {
    seedAdmin?: boolean;
    dependencies?: Parameters<typeof createApp>[1];
  } = {},
) {
  const ctx = await createApp(overrides, options.dependencies);
  if (options.seedAdmin) await seedAdmin(ctx.state);
  try {
    await fn(ctx);
  } finally {
    await ctx.state.close();
  }
}

export async function submitManagementLogin(
  agent: request.Agent,
  account: string,
  password = "valid-password",
): Promise<request.Response> {
  const context = await agent.get("/api/management/auth/context");
  return agent
    .post("/api/management/auth/login")
    .set("X-CSRF-Token", context.body.csrfToken)
    .send({ account, password });
}

export async function login(
  agent: request.Agent,
  account: string,
): Promise<request.Response> {
  const response = await submitManagementLogin(agent, account);
  assert.equal(response.status, 200);
  return response;
}

export async function signedInAgent(
  app: Express,
  account: string,
): Promise<AuthedAgent> {
  const agent = request.agent(app);
  const response = await login(agent, account);
  const csrf = response.body.csrfToken as string;
  const req =
    (m: "post" | "put" | "patch" | "delete") => (p: string, b?: object) =>
      agent[m](p).set("X-CSRF-Token", csrf).send(b);
  return {
    agent,
    csrf,
    subjectId: response.body.user.subjectId as string,
    response,
    get: (p) => agent.get(p),
    post: req("post"),
    put: req("put"),
    patch: req("patch"),
    del: req("delete"),
  };
}

export const input = {
  clientType: "web",
  displayName: "New Web",
  description: "",
  redirectUris: ["http://localhost:3004/callback"],
  postLogoutRedirectUris: [],
  scopeWhitelist: ["openid", "profile"],
};

export {
  assert,
  request,
  getSetCookieValue,
  withRateLimitFault,
  MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD,
  RateLimitUnavailableError,
};
