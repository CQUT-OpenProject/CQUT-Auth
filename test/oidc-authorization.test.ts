import { test } from "vite-plus/test";
import {
  ClientManagementService,
  Pool,
  ProjectAccessService,
  SYSTEM_PROJECT_ID,
  TEST_LOGIN_ACCOUNT,
  TEST_POST_LOGOUT_REDIRECT_URI,
  TEST_REDIRECT_URI,
  assert,
  assertApplicationSecurityHeaders,
  authQuery,
  createHmac,
  createTestApp,
  decodeJwtPayload,
  extractCsrf,
  extractFormAction,
  extractHiddenFormInputs,
  followToRedirectUriOrigin,
  getSetCookieValue,
  normalizeActionPath,
  openLoginInteraction,
  postForm,
  postToken,
  randomUUID,
  request,
  runAuthorizationFlow,
  runAuthorizationToConsent,
  sendEmailVerificationCode,
  sha256Base64Url,
  submitLoginForm,
  upsertDemoClient,
  withTestApp,
} from "./oidc-op.helpers.js";

const exchangeCode = (app: any, code: string, codeVerifier: string) =>
  postToken(
    app,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: TEST_REDIRECT_URI,
      code_verifier: codeVerifier,
    },
    { basicAuth: true },
  );

const refreshTokens = (app: any, refreshToken: string) =>
  postToken(
    app,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    { basicAuth: true },
  );

const getUserinfo = (app: any, token: string) =>
  request(app).get("/userinfo").set("Authorization", `Bearer ${token}`);

async function revokeDemoAuthorizations(state: any) {
  const management = new ClientManagementService(
    state.persistence.clients,
    new ProjectAccessService(state.persistence.projects),
    "test",
  );
  const managed =
    await state.persistence.clients.findManagedOidcClient("demo-site");
  await management.revokeAuthorizations(
    { subjectId: "subj_admin", isAdmin: true },
    SYSTEM_PROJECT_ID,
    "demo-site",
    { clientVersion: managed!.client.version },
  );
}

async function submitLogoutForm(agent: any, query: Record<string, string>) {
  const page = await agent.get("/session/end").query(query);
  assert.equal(page.status, 200);
  assertApplicationSecurityHeaders(page);
  assert.doesNotMatch(page.text, /logout-auto-submit|<script/i);
  assert.equal(page.text.match(/name="logout"/g)?.length, 1);
  const action = extractFormAction(page.text);
  assert.equal(typeof action, "string");
  return postForm(
    agent,
    normalizeActionPath(action!),
    extractHiddenFormInputs(page.text),
  );
}

async function approveConsent(
  agent: any,
  state: any,
  emailSender: any,
  oauthState: string,
) {
  await upsertDemoClient(state);
  const { consentAction, consentCsrf } = await runAuthorizationToConsent(
    agent,
    emailSender,
    oauthState,
  );
  const approved = await postForm(agent, consentAction, {
    csrf: consentCsrf,
    action: "approve",
  });
  const callbackUrl = new URL(
    await followToRedirectUriOrigin(agent, approved, TEST_REDIRECT_URI),
  );
  return { consentAction, consentCsrf, callbackUrl };
}

test("authorization code flow, userinfo, refresh rotation, and session reuse work", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const agent = request.agent(app);
    const { code, codeVerifier } = await runAuthorizationFlow(
      agent,
      emailSender,
      "state-1",
    );
    const token = await exchangeCode(app, code, codeVerifier);
    assert.equal(token.status, 200);
    for (const k of ["id_token", "access_token", "refresh_token"]) {
      assert.equal(typeof token.body[k], "string");
    }

    const userinfo = await getUserinfo(app, token.body.access_token);
    assert.equal(userinfo.status, 200);
    const principal = await state.persistence.identity.findPrincipalBySubjectId(
      userinfo.body.sub,
    );
    assert.equal(principal?.schoolUid, TEST_LOGIN_ACCOUNT);
    assert.equal(userinfo.body.name, `User-${TEST_LOGIN_ACCOUNT}`);
    assert.equal(userinfo.body.email, "demo@example.com");
    assert.equal(userinfo.body.email_verified, true);
    assert.equal(userinfo.body.status, "active");
    assert.equal(Object.hasOwn(userinfo.body, "school"), false);
    assert.equal(Object.hasOwn(userinfo.body, "student_status"), false);

    const second = await agent.get("/auth").query(
      authQuery({
        scope: "openid profile email student offline_access",
        prompt: "none",
        state: "state-2",
        nonce: "nonce-2",
      }),
    );
    assert.ok(second.status === 302 || second.status === 303);
    assert.match(
      await followToRedirectUriOrigin(agent, second, TEST_REDIRECT_URI),
      /^http:\/\/localhost:3002\/demo\/callback\?/,
    );

    const rotated = await refreshTokens(app, token.body.refresh_token);
    assert.equal(rotated.status, 200);
    assert.equal(typeof rotated.body.refresh_token, "string");
    assert.notEqual(rotated.body.refresh_token, token.body.refresh_token);

    const reuse = await refreshTokens(app, token.body.refresh_token);
    assert.equal(reuse.status, 400);
    assert.equal(reuse.body.error, "invalid_grant");

    await revokeDemoAuthorizations(state);
    assert.equal((await getUserinfo(app, token.body.access_token)).status, 401);
    const revokedRefresh = await refreshTokens(app, rotated.body.refresh_token);
    assert.equal(revokedRefresh.status, 400);
    assert.equal(revokedRefresh.body.error, "invalid_grant");
  }));

test("authorization code can be consumed by only one concurrent request", () =>
  withTestApp(
    async ({ app, emailSender }) => {
      const { code, codeVerifier } = await runAuthorizationFlow(
        request.agent(app),
        emailSender,
        "concurrent-code-consumption",
      );
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => exchangeCode(app, code, codeVerifier)),
      );
      assert.equal(responses.filter((r) => r.status === 200).length, 1);
      assert.equal(
        responses.filter(
          (r) => r.status === 400 && r.body.error === "invalid_grant",
        ).length,
        9,
      );
    },
    { OIDC_TOKEN_RATE_LIMIT_MAX: "20" },
  ));

test(
  "PostgreSQL application flow stores HMAC client indexes and enforces authorization generations",
  { skip: !process.env["TEST_DATABASE_URL"] },
  async () => {
    const databaseUrl = process.env["TEST_DATABASE_URL"]!;
    const adminPool = new Pool({ connectionString: databaseUrl });
    const schema = `oidc_app_${randomUUID().replaceAll("-", "_")}`;
    await adminPool.query(`create schema "${schema}"`);
    const scopedUrl = new URL(databaseUrl);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    let state: Awaited<ReturnType<typeof createTestApp>>["state"] | undefined;
    try {
      const created = await createTestApp({
        DATABASE_URL: scopedUrl.toString(),
        OIDC_ALLOW_IN_MEMORY_STORE: "false",
      });
      state = created.state;
      assert.equal(state.persistence.runtime.hasDatabase(), true);
      const agent = request.agent(created.app);
      const { code, codeVerifier } = await runAuthorizationFlow(
        agent,
        created.emailSender,
        "postgres-generation-state",
      );
      const token = await exchangeCode(created.app, code, codeVerifier);
      assert.equal(token.status, 200);
      const rows = await adminPool.query(
        `select client_id_hash, authorization_generation
         from "${schema}".oidc_artifacts
         where kind in ('AuthorizationCode', 'AccessToken', 'RefreshToken', 'Grant')`,
      );
      assert.ok(rows.rowCount && rows.rowCount >= 3);
      const expectedHash = createHmac("sha256", "test-oidc-artifact-secret")
        .update("demo-site")
        .digest("hex");
      assert.ok(
        rows.rows.every(
          (r) =>
            r["client_id_hash"] === expectedHash &&
            r["client_id_hash"] !== "demo-site" &&
            Number(r["authorization_generation"]) === 1,
        ),
      );

      let release!: () => void;
      const barrier = new Promise<void>((r) => {
        release = r;
      });
      const lateIssue = barrier.then(() =>
        state!.persistence.artifacts.upsertArtifact(
          "AccessToken:late-postgres-token",
          "AccessToken",
          { clientId: "demo-site", accountId: "late-subject" },
          300,
          1,
        ),
      );
      await revokeDemoAuthorizations(state);
      release();
      await lateIssue;
      assert.equal(
        await state.persistence.artifacts.findArtifact(
          "AccessToken:late-postgres-token",
        ),
        undefined,
      );
      assert.equal(
        (await getUserinfo(created.app, token.body.access_token)).status,
        401,
      );
      const revokedRefresh = await refreshTokens(
        created.app,
        token.body.refresh_token,
      );
      assert.equal(revokedRefresh.status, 400);
      assert.equal(revokedRefresh.body.error, "invalid_grant");

      const reuse = await agent.get("/auth").query(
        authQuery({
          prompt: "none",
          state: "postgres-session-preserved",
          nonce: "postgres-session-preserved",
        }),
      );
      assert.ok(reuse.status === 302 || reuse.status === 303);
      assert.equal(
        new URL(
          await followToRedirectUriOrigin(agent, reuse, TEST_REDIRECT_URI),
        ).searchParams.get("state"),
        "postgres-session-preserved",
      );
    } finally {
      await state?.persistence.runtime.close();
      await adminPool.query(`drop schema if exists "${schema}" cascade`);
      await adminPool.end();
    }
  },
);

test("userinfo normalizes legacy active_student status to active", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const { code, codeVerifier } = await runAuthorizationFlow(
      request.agent(app),
      emailSender,
      "state-legacy-status",
    );
    const token = await exchangeCode(app, code, codeVerifier);
    assert.equal(token.status, 200);
    const identity = await state.persistence.identity.findIdentity(
      "mock",
      `mock:${TEST_LOGIN_ACCOUNT}`,
    );
    const principal = await state.persistence.identity.findPrincipalBySubjectId(
      identity!.subjectId,
    );
    await state.persistence.identity.updateIdentity(
      principal!.identitySource,
      principal!.identityKey,
      {
        schoolUid: principal!.schoolUid,
        currentStudentStatus: "active_student" as any,
        school: principal!.school,
        updatedAt: new Date().toISOString(),
      },
    );

    const userinfo = await getUserinfo(app, token.body.access_token);
    assert.equal(userinfo.status, 200);
    assert.equal(userinfo.body.status, "active");
    assert.equal(Object.hasOwn(userinfo.body, "school"), false);
    assert.equal(Object.hasOwn(userinfo.body, "student_status"), false);
  }));

test("unverified email stays in profile but is omitted from oidc claims when verification is disabled", () =>
  withTestApp(
    async ({ app, state }) => {
      const agent = request.agent(app);
      const verifier = "unverified-email-verifier-1234567890-unverified-email";
      const authorize = await agent.get("/auth").query(
        authQuery({
          scope: "openid profile email",
          state: "state-unverified-email",
          code_challenge: sha256Base64Url(verifier),
        }),
      );
      assert.ok(authorize.status === 302 || authorize.status === 303);
      const loc = authorize.headers["location"] as string;
      const login = await submitLoginForm(
        agent,
        loc,
        extractCsrf((await agent.get(loc)).text),
      );
      assert.equal(login.status, 302);
      const profileLocation = login.headers["location"] as string;
      assert.match(profileLocation, /\/interaction\/.+\/profile/);

      const chosenEmail = "victim@example.com";
      const profilePage = await agent.get(profileLocation);
      assert.equal(profilePage.status, 200);
      const submitProfile = await postForm(agent, profileLocation, {
        csrf: extractCsrf(profilePage.text),
        email: chosenEmail,
      });
      const code = new URL(
        await followToRedirectUriOrigin(
          agent,
          submitProfile,
          TEST_REDIRECT_URI,
        ),
      ).searchParams.get("code");
      assert.equal(typeof code, "string");

      const token = await exchangeCode(app, code!, verifier);
      assert.equal(token.status, 200);
      const idTokenClaims = decodeJwtPayload(token.body.id_token);
      const userinfo = await getUserinfo(app, token.body.access_token);
      assert.equal(userinfo.status, 200);
      for (const claims of [userinfo.body as object, idTokenClaims]) {
        assert.equal(Object.hasOwn(claims, "email"), false);
        assert.equal(Object.hasOwn(claims, "email_verified"), false);
      }
      const principal =
        await state.persistence.identity.findPrincipalBySubjectId(
          userinfo.body.sub,
        );
      assert.equal(principal?.email, chosenEmail);
      assert.equal(principal?.emailVerified, false);
    },
    { OIDC_EMAIL_VERIFICATION_ENABLED: "false" },
  ));

test("rp initiated logout clears the HttpOnly interaction csrf nonce cookie", () =>
  withTestApp(async ({ app }) => {
    const agent = request.agent(app);
    const { loginPage } = await openLoginInteraction(
      agent,
      "logout-csrf-nonce",
    );
    assert.ok(getSetCookieValue(loginPage, "op_csrf_nonce"));
    const logoutPage = await agent.get("/session/end").query({
      client_id: "demo-site",
      post_logout_redirect_uri: TEST_POST_LOGOUT_REDIRECT_URI,
    });
    const clear = (
      logoutPage.headers["set-cookie"] as string[] | undefined
    )?.find((h) => h.startsWith("op_csrf_nonce="));
    assert.ok(clear);
    assert.match(clear, /HttpOnly/i);
    assert.match(clear, /Expires=/i);
  }));

test("rp initiated logout redirects to post_logout_redirect_uri", () =>
  withTestApp(async ({ app, emailSender }) => {
    const agent = request.agent(app);
    await runAuthorizationFlow(agent, emailSender, "logout-state-session");
    const submit = await submitLogoutForm(agent, {
      client_id: "demo-site",
      post_logout_redirect_uri: TEST_POST_LOGOUT_REDIRECT_URI,
      state: "logout-state-1",
    });
    const redirect = new URL(
      await followToRedirectUriOrigin(
        agent,
        submit,
        TEST_POST_LOGOUT_REDIRECT_URI,
      ),
    );
    assert.equal(
      redirect.origin + redirect.pathname,
      TEST_POST_LOGOUT_REDIRECT_URI,
    );
    assert.equal(redirect.searchParams.get("state"), "logout-state-1");
  }));

test("rp initiated logout shows success page when no redirect uri is provided", () =>
  withTestApp(async ({ app, emailSender }) => {
    const agent = request.agent(app);
    await runAuthorizationFlow(agent, emailSender, "logout-success-session");
    const submit = await submitLogoutForm(agent, { client_id: "demo-site" });
    const success =
      submit.status >= 300 && submit.status < 400
        ? await agent.get(normalizeActionPath(submit.headers["location"]!))
        : submit;
    assert.equal(success.status, 200);
  }));

test("rp initiated logout rejects unregistered post_logout_redirect_uri", () =>
  withTestApp(async ({ app }) => {
    const res = await request(app).get("/session/end").query({
      client_id: "demo-site",
      post_logout_redirect_uri: "http://localhost:3002/demo",
    });
    assert.equal(res.status, 400);
  }));

test("non-whitelisted clients require explicit consent approval", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const { callbackUrl } = await approveConsent(
      request.agent(app),
      state,
      emailSender,
      "manual-state-allow",
    );
    assert.equal(callbackUrl.origin + callbackUrl.pathname, TEST_REDIRECT_URI);
    assert.equal(callbackUrl.searchParams.get("state"), "manual-state-allow");
    assert.equal(typeof callbackUrl.searchParams.get("code"), "string");
  }));

test("stale interaction requests return an expired-flow page instead of server_error", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const agent = request.agent(app);
    const { consentAction, consentCsrf, callbackUrl } = await approveConsent(
      agent,
      state,
      emailSender,
      "manual-state-stale-interaction",
    );
    assert.equal(
      callbackUrl.searchParams.get("state"),
      "manual-state-stale-interaction",
    );
    const staleGet = await agent.get(consentAction.replace(/\/consent$/, ""));
    assert.equal(staleGet.status, 400);
    assert.doesNotMatch(staleGet.text, /server_error/);
    const stalePost = await postForm(agent, consentAction, {
      csrf: consentCsrf,
      action: "approve",
    });
    assert.equal(stalePost.status, 400);
    assert.doesNotMatch(stalePost.text, /server_error/);
  }));

test("profile routes reject requests without the interaction session cookie", () =>
  withTestApp(async ({ app, emailSender }) => {
    const { profileLocation } = await sendEmailVerificationCode(
      request.agent(app),
      "manual-state-profile-binding",
      "victim@example.com",
    );
    const attacker = request(app);
    const attackerGet = await attacker.get(profileLocation);
    assert.equal(attackerGet.status, 400);
    assert.doesNotMatch(attackerGet.text, /name="csrf"/);
    const attackerPost = await postForm(attacker, profileLocation, {
      csrf: "forged-token",
      action: "send_code",
      email: "attacker@evil.com",
    });
    assert.equal(attackerPost.status, 400);
    assert.equal(
      emailSender.sentVerifications.some((e) => e.to === "attacker@evil.com"),
      false,
    );
  }));
