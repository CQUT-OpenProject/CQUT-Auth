import { test } from "vite-plus/test";
import {
  MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD,
  assert,
  getSetCookieValue,
  login,
  request,
  signedInAgent,
  submitManagementLogin,
  withManagementApp,
  withRateLimitFault,
} from "./management-api.helpers.js";

test("management logout clears the HttpOnly csrf nonce cookie", () =>
  withManagementApp(
    async ({ app }) => {
      const agent = request.agent(app);
      const context = await agent.get("/api/management/auth/context");
      assert.ok(getSetCookieValue(context, "cqut_manage_csrf"));
      const signedIn = await login(agent, "admin-account");
      const logout = await agent
        .post("/api/management/auth/logout")
        .set("X-CSRF-Token", signedIn.body.csrfToken);
      assert.equal(logout.status, 204);
      const clearHeader = (
        logout.headers["set-cookie"] as string[] | undefined
      )?.find((header) => header.startsWith("cqut_manage_csrf="));
      assert.ok(clearHeader);
      assert.match(clearHeader, /HttpOnly/i);
      assert.match(clearHeader, /Expires=/i);
    },
    {},
    { seedAdmin: true },
  ));

test("management login rotates pre-login csrf nonce cookie", () =>
  withManagementApp(
    async ({ app }) => {
      const agent = request.agent(app);
      const context = await agent.get("/api/management/auth/context");
      const preLoginCsrf = context.body.csrfToken;
      const preLoginNonce = getSetCookieValue(context, "cqut_manage_csrf");
      assert.ok(preLoginNonce);

      const signedIn = await login(agent, "admin-account");
      const postLoginNonce = getSetCookieValue(signedIn, "cqut_manage_csrf");
      assert.ok(postLoginNonce);
      assert.notEqual(postLoginNonce, preLoginNonce);

      const replay = await agent
        .post("/api/management/auth/login")
        .set("X-CSRF-Token", preLoginCsrf)
        .send({ account: "admin-account", password: "valid-password" });
      assert.equal(replay.status, 400);
      assert.equal(replay.body.error, "invalid_request");
    },
    {},
    { seedAdmin: true },
  ));

test("management login rejects oversized credentials", () =>
  withManagementApp(async ({ app }) => {
    const response = await submitManagementLogin(
      request.agent(app),
      "a".repeat(129),
      "p".repeat(257),
    );
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "invalid_request");
  }));

test("management login upstream outage rolls back consumed attempt rate-limit budget", () =>
  withManagementApp(
    async ({ app }) => {
      const agent = request.agent(app);
      for (let i = 0; i < 2; i += 1) {
        const res = await submitManagementLogin(
          agent,
          "outage-account",
          MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD,
        );
        assert.equal(res.status, 503);
        assert.equal(res.headers["retry-after"], "60");
      }
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "1" },
  ));

test("management login rolls back attempt budget when failure rate limiter is unavailable", () =>
  withManagementApp(
    async ({ app, state }) => {
      const agent = request.agent(app);
      await withRateLimitFault(
        state,
        ":failure:",
        "unavailable",
        async (setActive) => {
          assert.equal(
            (await submitManagementLogin(agent, "failure-limit-outage", ""))
              .status,
            401,
          );
          setActive(true);
          const second = await submitManagementLogin(
            agent,
            "failure-limit-outage",
            "",
          );
          assert.equal(second.status, 503);
          assert.equal(second.headers["retry-after"], "60");

          setActive(false);
          assert.equal(
            (await submitManagementLogin(agent, "failure-limit-outage", ""))
              .status,
            401,
          );
        },
      );
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "2" },
  ));

test("management login attempt rate limit outage rolls back partial consume", () =>
  withManagementApp(
    async ({ app, state }) => {
      const agent = request.agent(app);
      await withRateLimitFault(
        state,
        ":attempt:ip:",
        "unavailable",
        async (setActive) => {
          setActive(true);
          const outage = await submitManagementLogin(
            agent,
            "partial-outage-account",
            "",
          );
          assert.equal(outage.status, 503);
          assert.equal(outage.headers["retry-after"], "60");

          setActive(false);
          assert.equal(
            (await submitManagementLogin(agent, "partial-outage-account", ""))
              .status,
            401,
          );
        },
      );
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "1" },
  ));

test("management re-login invalidates prior session tokens", () =>
  withManagementApp(
    async ({ app }) => {
      const first = await signedInAgent(app, "admin-account");
      await signedInAgent(app, "admin-account");
      const stale = await first.agent
        .get("/api/management/projects")
        .set("X-CSRF-Token", first.csrf);
      assert.equal(stale.status, 401);
      assert.equal(stale.body.error, "login_required");
    },
    {},
    { seedAdmin: true },
  ));

test("management project quota rejection does not consume creation rate limit", () =>
  withManagementApp(
    async ({ app }) => {
      const admin = await signedInAgent(app, "admin-account");
      assert.equal(
        (
          await admin.post("/api/management/projects", {
            name: "Only project",
            description: "",
          })
        ).status,
        201,
      );
      for (let i = 0; i < 6; i += 1) {
        const rejected = await admin.post("/api/management/projects", {
          name: `Too many ${i}`,
          description: "",
        });
        assert.equal(rejected.status, 409);
        assert.equal(rejected.body.error, "project_quota_exceeded");
      }
    },
    {
      OIDC_MANAGEMENT_PROJECT_QUOTA_ADMIN_EXEMPT: "false",
      OIDC_MANAGEMENT_PROJECT_MAX_ACTIVE_PER_SUBJECT: "1",
      OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_SUBJECT_MAX: "5",
      OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_IP_MAX: "5",
    },
    { seedAdmin: true },
  ));

test("management login normalizes account rate-limit keys", () =>
  withManagementApp(
    async ({ app }) => {
      assert.equal(
        (await submitManagementLogin(request.agent(app), "Student001")).status,
        200,
      );
      assert.equal(
        (await submitManagementLogin(request.agent(app), "STUDENT001")).status,
        429,
      );
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "1" },
  ));

test("management login blocks account spraying from one ip", () =>
  withManagementApp(
    async ({ app }) => {
      const statuses: number[] = [];
      for (const account of ["spray-a", "spray-b", "spray-c"]) {
        statuses.push(
          (await submitManagementLogin(request.agent(app), account)).status,
        );
      }
      assert.deepEqual(statuses, [200, 200, 429]);
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "2" },
  ));
