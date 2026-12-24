import { test } from "vite-plus/test";
import {
  MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD,
  TEST_LOGIN_ACCOUNT,
  TEST_LOGIN_PASSWORD,
  TEST_REDIRECT_URI,
  TEST_WRONG_LOGIN_PASSWORD,
  assert,
  attemptLogin,
  authQuery,
  extractCsrf,
  followToRedirectUriOrigin,
  openLoginInteraction,
  postForm,
  request,
  runAuthorizationToConsent,
  submitLoginForm,
  upsertDemoClient,
  withRateLimitFault,
  withTestApp,
} from "./oidc-op.helpers.js";

test("login without email scope skips profile completion", () =>
  withTestApp(async ({ app, emailSender }) => {
    const agent = request.agent(app);
    const login = await attemptLogin(agent, {
      state: "login-without-email-scope",
      scope: "openid profile",
    });
    assert.ok(login.status === 302 || login.status === 303);
    assert.doesNotMatch(login.headers["location"] as string, /\/profile/);
    const url = new URL(
      await followToRedirectUriOrigin(agent, login, TEST_REDIRECT_URI),
    );
    assert.equal(url.searchParams.get("state"), "login-without-email-scope");
    assert.equal(typeof url.searchParams.get("code"), "string");
    assert.equal(emailSender.sentVerifications.length, 0);
  }));

test.each([
  [
    "treats upstream outages as retryable 503 without consuming the failure budget",
    "100",
    8,
    "outage-1",
  ],
  [
    "upstream outage rolls back consumed attempt rate-limit budget",
    "1",
    2,
    "outage-2",
  ],
])("interactive login %s", (_l, limitMax, attempts, state) =>
  withTestApp(
    async ({ app }) => {
      const agent = request.agent(app);
      const { interactionLocation, loginPage } = await openLoginInteraction(
        agent,
        state,
      );
      for (let i = 0; i < attempts; i += 1) {
        const page = i === 0 ? loginPage : await agent.get(interactionLocation);
        const login = await submitLoginForm(
          agent,
          interactionLocation,
          extractCsrf(page.text),
          { password: MOCK_SIMULATE_UPSTREAM_OUTAGE_PASSWORD },
        );
        assert.equal(login.status, 503);
        assert.equal(login.headers["retry-after"], "60");
      }
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: limitMax },
  ),
);

test("interactive login rolls back attempt budget when failure rate limiter is unavailable", () =>
  withTestApp(
    async ({ app, state }) => {
      const agent = request.agent(app);
      const { interactionLocation: loc, loginPage } =
        await openLoginInteraction(agent, "login-failure-rate-limit-outage");
      const tryWrong = async (page?: typeof loginPage) =>
        submitLoginForm(
          agent,
          loc,
          extractCsrf((page ?? (await agent.get(loc))).text),
          { password: TEST_WRONG_LOGIN_PASSWORD },
        );
      await withRateLimitFault(
        state,
        ":failure:",
        "unavailable",
        async (on) => {
          assert.equal((await tryWrong(loginPage)).status, 401);
          on(true);
          const second = await tryWrong();
          assert.equal(second.status, 503);
          assert.equal(second.headers["retry-after"], "60");
          on(false);
          assert.equal((await tryWrong()).status, 401);
        },
      );
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "2" },
  ));

test.each<[string, "deny" | "unavailable", number]>([
  ["does not bleed across dimensions on deny", "deny", 429],
  ["outage rolls back partial consume", "unavailable", 503],
])("interactive login attempt rate limit %s", (_l, mode, status) =>
  withTestApp(
    async ({ app, state }) => {
      const agent = request.agent(app);
      const { interactionLocation: loc, loginPage } =
        await openLoginInteraction(agent, `login-attempt-${mode}`);
      const wrong = { password: TEST_WRONG_LOGIN_PASSWORD };
      await withRateLimitFault(state, ":attempt:ip:", mode, async (on) => {
        on(true);
        const blocked = await submitLoginForm(
          agent,
          loc,
          extractCsrf(loginPage.text),
          wrong,
        );
        assert.equal(blocked.status, status);
        if (status === 503) assert.equal(blocked.headers["retry-after"], "60");
        on(false);
        const retry = await submitLoginForm(
          agent,
          loc,
          extractCsrf((await agent.get(loc)).text),
          wrong,
        );
        assert.equal(retry.status, 401);
      });
    },
    { OIDC_LOGIN_RATE_LIMIT_MAX: "1" },
  ),
);

test("consent denial returns access_denied to client redirect uri", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    await upsertDemoClient(state);
    const agent = request.agent(app);
    const { consentAction, consentCsrf } = await runAuthorizationToConsent(
      agent,
      emailSender,
      "manual-state-deny",
    );
    const denied = await postForm(agent, consentAction, {
      csrf: consentCsrf,
      action: "deny",
    });
    const url = new URL(
      await followToRedirectUriOrigin(agent, denied, TEST_REDIRECT_URI),
    );
    assert.equal(url.origin + url.pathname, TEST_REDIRECT_URI);
    assert.equal(url.searchParams.get("state"), "manual-state-deny");
    assert.equal(url.searchParams.get("error"), "access_denied");
    assert.equal(url.searchParams.get("code"), null);
  }));

test("prompt=none does not silently grant newly requested scopes", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    await upsertDemoClient(state);
    const agent = request.agent(app);
    const { consentAction, consentCsrf } = await runAuthorizationToConsent(
      agent,
      emailSender,
      "manual-state-initial",
      "openid profile",
    );
    await postForm(agent, consentAction, {
      csrf: consentCsrf,
      action: "approve",
    });
    const second = await agent.get("/auth").query(
      authQuery({
        scope: "openid profile email",
        prompt: "none",
        state: "manual-state-none",
        nonce: "manual-nonce-2",
      }),
    );
    const url = new URL(
      await followToRedirectUriOrigin(agent, second, TEST_REDIRECT_URI),
    );
    assert.equal(url.origin + url.pathname, TEST_REDIRECT_URI);
    assert.equal(url.searchParams.get("state"), "manual-state-none");
    assert.ok(
      ["consent_required", "interaction_required"].includes(
        url.searchParams.get("error") ?? "",
      ),
    );
    assert.equal(url.searchParams.get("code"), null);
  }));

test("interactive login failure does not expose internal error details", () =>
  withTestApp(async ({ app }) => {
    const login = await attemptLogin(request.agent(app), {
      state: "login-fail-state",
      password: TEST_WRONG_LOGIN_PASSWORD,
    });
    assert.equal(login.status, 401);
    assert.doesNotMatch(login.text, /IdentityCoreError|invalid credentials/i);
  }));

const W = TEST_WRONG_LOGIN_PASSWORD;
test.each<[string, string, Array<[string, string, string]>, number[]]>([
  [
    "failure rate limit blocks repeated attempts for the same account across trusted proxy ips",
    "2",
    [
      ["198.51.100.1", "rate-limit-account", W],
      ["198.51.100.2", "rate-limit-account", W],
      ["198.51.100.3", "rate-limit-account", W],
    ],
    [401, 401, 429],
  ],
  [
    "failure rate limit blocks sprays from the same trusted proxy ip across accounts",
    "2",
    [
      ["198.51.100.10", "spray-account-a", W],
      ["198.51.100.10", "spray-account-b", W],
      ["198.51.100.10", "spray-account-c", W],
    ],
    [401, 401, 429],
  ],
  [
    "failure rate limit blocks repeated attempts for the same account and trusted proxy ip",
    "1",
    [
      ["198.51.100.20", "combo-account", W],
      ["198.51.100.20", "combo-account", W],
    ],
    [401, 429],
  ],
  [
    "success clears account failure buckets but keeps shared ip protection",
    "2",
    [
      ["198.51.100.30", TEST_LOGIN_ACCOUNT, W],
      ["198.51.100.30", "other-account-before-success", W],
      ["198.51.100.30", TEST_LOGIN_ACCOUNT, TEST_LOGIN_PASSWORD],
      ["198.51.100.30", "other-account-after-success", W],
    ],
    [401, 401, 302, 429],
  ],
])("interactive login %s", (_label, limit, steps, expected) =>
  withTestApp(
    async ({ app }) => {
      const agent = request.agent(app);
      const statuses: number[] = [];
      for (const [idx, [ip, account, password]] of steps.entries()) {
        statuses.push(
          (
            await attemptLogin(agent, {
              state: `login-limit-${idx}`,
              headers: { "X-Forwarded-For": ip },
              account,
              password,
            })
          ).status,
        );
      }
      assert.deepEqual(statuses, expected);
    },
    { TRUST_PROXY_HOPS: "1", OIDC_LOGIN_FAILURE_LIMIT: limit },
  ),
);
