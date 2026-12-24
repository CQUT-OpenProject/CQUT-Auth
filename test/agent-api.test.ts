import type { Express } from "express";
import { test } from "vite-plus/test";
import {
  assert,
  input,
  request,
  signedInAgent,
  withManagementApp,
} from "./management-api.helpers.js";

const withAgentApp = (
  fn: Parameters<typeof withManagementApp>[0],
  overrides: NodeJS.ProcessEnv = {},
  seedAdmin = false,
) =>
  withManagementApp(
    fn,
    { OIDC_AGENT_API_ENABLED: "true", ...overrides },
    { seedAdmin },
  );

async function agentLogin(app: Express, account: string) {
  const response = await request(app)
    .post("/api/agent/auth/login")
    .send({ account, password: "valid-password" });
  assert.equal(response.status, 200);
  return response;
}

const clientInput = {
  ...input,
  displayName: "Agent Web Client",
  description: "via agent api",
  redirectUris: ["http://localhost:3010/callback"],
};

test("Agent API CORS requires an exact configured origin", () =>
  withAgentApp(
    async ({ app }) => {
      const allowed = await request(app)
        .options("/api/agent/auth/login")
        .set("Origin", "https://docs.example.com")
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "authorization,content-type");
      assert.equal(allowed.status, 204);
      assert.equal(
        allowed.headers["access-control-allow-origin"],
        "https://docs.example.com",
      );
      assert.equal(
        allowed.headers["access-control-allow-headers"],
        "Authorization, Content-Type",
      );

      const denied = await request(app)
        .options("/api/agent/auth/login")
        .set("Origin", "https://attacker.example")
        .set("Access-Control-Request-Method", "POST")
        .set("Access-Control-Request-Headers", "authorization");
      assert.equal(denied.headers["access-control-allow-origin"], undefined);
    },
    { OIDC_AGENT_API_CORS_ORIGINS: "https://docs.example.com" },
  ));

test("agent login returns bearer token without csrf", () =>
  withAgentApp(
    async ({ app }) => {
      const login = await agentLogin(app, "admin-account");
      assert.equal(login.body.tokenType, "Bearer");
      assert.equal(typeof login.body.accessToken, "string");
      assert.equal(login.body.user.isAdmin, true);
      assert.equal("csrfToken" in login.body, false);
    },
    {},
    true,
  ));

test("agent protected routes require bearer token", () =>
  withAgentApp(async ({ app }) => {
    const response = await request(app).get("/api/agent/projects");
    assert.equal(response.status, 401);
    assert.equal(response.body.error, "login_required");
  }));

test("agent mutations work without csrf header", () =>
  withAgentApp(
    async ({ app }) => {
      const token = (await agentLogin(app, "admin-account")).body
        .accessToken as string;
      const created = await request(app)
        .post("/api/agent/projects")
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "Agent Project", description: "test" });
      assert.equal(created.status, 201);
      assert.equal(created.body.project.name, "Agent Project");
    },
    {},
    true,
  ));

test("management mutations still require csrf", () =>
  withAgentApp(
    async ({ app }) => {
      const admin = await signedInAgent(app, "admin-account");
      const withoutCsrf = await admin.agent
        .post("/api/management/projects")
        .send({ name: "Should fail", description: "" });
      assert.equal(withoutCsrf.status, 400);
      assert.equal(withoutCsrf.body.error, "invalid_request");
    },
    {},
    true,
  ));

test("agent client lifecycle create revision and rotate secret", () =>
  withAgentApp(
    async ({ app }) => {
      const token = (await agentLogin(app, "admin-account")).body
        .accessToken as string;
      const auth = (req: request.Test) =>
        req.set("Authorization", `Bearer ${token}`);

      const project = await auth(
        request(app)
          .post("/api/agent/projects")
          .send({ name: "Client Project", description: "" }),
      );
      assert.equal(project.status, 201);
      const projectId = project.body.project.projectId as string;

      const created = await auth(
        request(app)
          .post(`/api/agent/projects/${projectId}/clients`)
          .send(clientInput),
      );
      assert.equal(created.status, 201);
      assert.equal(typeof created.body.clientSecret, "string");
      const clientBase = `/api/agent/projects/${projectId}/clients/${created.body.client.clientId}`;

      const revised = await auth(
        request(app)
          .put(`${clientBase}/revision`)
          .send({
            redirectUris: ["http://localhost:3010/new-callback"],
            scopeWhitelist: ["openid", "profile", "email"],
          }),
      );
      assert.equal(revised.status, 200);
      assert.deepEqual(revised.body.client.activeRevision.redirectUris, [
        "http://localhost:3010/new-callback",
      ]);

      const rotated = await auth(
        request(app)
          .post(`${clientBase}/secrets/rotate`)
          .send({ clientVersion: revised.body.client.clientVersion }),
      );
      assert.equal(rotated.status, 201);
      assert.equal(typeof rotated.body.secret.value, "string");
    },
    {},
    true,
  ));

test("agent auth me and logout", () =>
  withAgentApp(
    async ({ app }) => {
      const token = (await agentLogin(app, "admin-account")).body
        .accessToken as string;
      const bearer = `Bearer ${token}`;

      const me = await request(app)
        .get("/api/agent/auth/me")
        .set("Authorization", bearer);
      assert.equal(me.status, 200);
      assert.equal(me.body.user.subjectId, "subj_admin");

      assert.equal(
        (
          await request(app)
            .post("/api/agent/auth/logout")
            .set("Authorization", bearer)
        ).status,
        204,
      );
      assert.equal(
        (
          await request(app)
            .get("/api/agent/projects")
            .set("Authorization", bearer)
        ).status,
        401,
      );
    },
    {},
    true,
  ));

test("agent openapi.json is served", () =>
  withAgentApp(async ({ app }) => {
    const spec = await request(app).get("/api/agent/openapi.json");
    assert.equal(spec.status, 200);
    assert.equal(spec.body.openapi, "3.1.0");
    assert.ok(spec.body.paths["/auth/login"]);
    assert.equal(spec.body.info["x-agent-instructions"], "/instructions");
  }));

test("agent instructions are served without auth", () =>
  withAgentApp(async ({ app }) => {
    const instructions = await request(app).get("/api/agent/instructions");
    assert.equal(instructions.status, 200);
    assert.equal(instructions.body.version, "1.0.0");
    assert.equal(instructions.body.contentType, "text/markdown");
    assert.match(
      instructions.body.baseUrl,
      /^http:\/\/127\.0\.0\.1:\d+\/api\/agent$/,
    );
    assert.equal(
      instructions.body.openapiUrl,
      `${instructions.body.baseUrl}/openapi.json`,
    );
    assert.doesNotMatch(instructions.body.prompt, /\{\{baseUrl\}\}/);
  }));

test("agent api disabled returns 404", () =>
  withAgentApp(
    async ({ app }) => {
      const response = await request(app)
        .post("/api/agent/auth/login")
        .send({ account: "admin-account", password: "valid-password" });
      assert.equal(response.status, 404);
    },
    { OIDC_AGENT_API_ENABLED: "false" },
  ));

test("agent login rejects invalid credentials", () =>
  withAgentApp(async ({ app }) => {
    const response = await request(app)
      .post("/api/agent/auth/login")
      .send({ account: "admin-account", password: "" });
    assert.equal(response.status, 401);
    assert.equal(response.body.error, "access_denied");
  }));
