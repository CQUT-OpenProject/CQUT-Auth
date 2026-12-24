import { afterEach, test, vi } from "vite-plus/test";
import {
  ClientManagementService,
  ProjectAccessService,
  SYSTEM_PROJECT_ID,
  TEST_DEMO_CLIENT_SECRET,
  TEST_REDIRECT_URI,
  assert,
  assertApplicationSecurityHeaders,
  assertAuthorizationRequestRejected,
  assertInlineScriptNonceMatchesCsp,
  authQuery,
  createClientSecretDigest,
  decryptJson,
  encryptJson,
  extractConsentAction,
  extractCsrf,
  followToConsentPage,
  followToRedirectUriOrigin,
  generateSigningKey,
  getSetCookieValue,
  normalizeActionPath,
  openLoginInteraction,
  postForm,
  postToken,
  request,
  sha256Base64Url,
  submitLoginForm,
  tamperToken,
  upsertDemoClient,
  upsertPublicNoneClient,
  verifyClientSecretDigest,
  waitFor,
  withTestApp,
} from "./oidc-op.helpers.js";

test("discovery and jwks endpoints are available", () =>
  withTestApp(async ({ app }) => {
    const http = request(app);
    const d = await http.get("/.well-known/openid-configuration");
    assert.equal(d.status, 200);
    assert.equal(d.body.issuer, "http://127.0.0.1:3003");
    assert.equal(new URL(d.body.authorization_endpoint).pathname, "/auth");
    assert.equal(new URL(d.body.userinfo_endpoint).pathname, "/userinfo");
    assert.deepEqual(d.body.response_types_supported, ["code"]);
    assert.deepEqual(d.body.grant_types_supported, [
      "authorization_code",
      "refresh_token",
    ]);
    assert.deepEqual(d.body.subject_types_supported, ["public"]);
    assert.deepEqual(d.body.code_challenge_methods_supported, ["S256"]);
    for (const k of [
      "registration_endpoint",
      "introspection_endpoint",
      "revocation_endpoint",
      "device_authorization_endpoint",
    ]) {
      assert.equal(Object.hasOwn(d.body, k), false);
    }

    const jwks = await http.get("/jwks");
    assert.equal(jwks.status, 200);
    assert.equal(Array.isArray(jwks.body.keys), true);
    assert.equal(jwks.body.keys[0]?.alg, "RS256");
    for (const key of jwks.body.keys) {
      for (const f of ["d", "p", "q", "dp", "dq", "qi", "oth", "priv", "k"]) {
        assert.equal(Object.hasOwn(key, f), false);
      }
    }
  }));

test("disabled OIDC feature endpoints reject requests", () =>
  withTestApp(async ({ app }) => {
    const http = request(app);
    assert.ok((await http.get("/reg")).status >= 400);
    for (const [path, body] of [
      ["/token/introspection", { token: "test-token" }],
      ["/token/revocation", { token: "test-token" }],
      ["/device/auth", { scope: "openid" }],
    ] as const) {
      const res = await http
        .post(path)
        .auth("demo-site", TEST_DEMO_CLIENT_SECRET, { type: "basic" })
        .type("form")
        .send(body);
      assert.ok(res.status >= 400);
    }
  }));

test("authorization endpoint only accepts response_type=code", () =>
  withTestApp(async ({ app }) => {
    await assertAuthorizationRequestRejected(
      request.agent(app),
      authQuery({ response_type: "token", prompt: undefined }),
    );
  }));

test("authorization endpoint requires PKCE S256", () =>
  withTestApp(async ({ app }) => {
    const agent = request.agent(app);
    await assertAuthorizationRequestRejected(
      agent,
      authQuery({
        prompt: undefined,
        code_challenge: undefined,
        code_challenge_method: undefined,
      }),
    );
    await assertAuthorizationRequestRejected(
      agent,
      authQuery({
        prompt: undefined,
        code_challenge: "plain-challenge",
        code_challenge_method: "plain",
      }),
    );
  }));

test("application sets security headers on interactive and provider pages", () =>
  withTestApp(async ({ app }) => {
    const agent = request.agent(app);
    const { loginPage } = await openLoginInteraction(agent, "security-headers");
    assertApplicationSecurityHeaders(loginPage, true);
    assertInlineScriptNonceMatchesCsp(loginPage);

    const errorPage = await request(app).get("/auth");
    assert.ok(errorPage.status >= 400);
    assertApplicationSecurityHeaders(errorPage, true);

    const logoutPage = await agent
      .get("/session/end")
      .query({ client_id: "demo-site" });
    assert.equal(logoutPage.status, 200);
    assertApplicationSecurityHeaders(logoutPage);
  }));

test("interaction page sets HttpOnly csrf nonce cookie with SameSite Lax", () =>
  withTestApp(async ({ app }) => {
    const { loginPage } = await openLoginInteraction(
      request.agent(app),
      "csrf-cookie-attrs",
    );
    extractCsrf(loginPage.text);
    const cookie = (
      loginPage.headers["set-cookie"] as string[] | undefined
    )?.find((c) => c.startsWith("op_csrf_nonce="));
    assert.ok(cookie);
    assert.match(cookie, /;\s*HttpOnly/i);
    assert.match(cookie, /;\s*SameSite=Lax/i);
    assert.doesNotMatch(cookie, /;\s*Secure/i);
  }));

test.each<
  [string, (app: any, agent: any, loc: string, csrf: string) => Promise<void>]
>([
  [
    "tampered token",
    async (_app, agent, loc, csrf) => {
      assert.equal(
        (await submitLoginForm(agent, loc, tamperToken(csrf))).status,
        400,
      );
    },
  ],
  [
    "missing or mismatched nonce cookie",
    async (app, _agent, loc, csrf) => {
      assert.equal(
        (await submitLoginForm(request(app), loc, csrf)).status,
        400,
      );
      assert.equal(
        (
          await submitLoginForm(
            request(app),
            loc,
            csrf,
            {},
            {
              Cookie: "op_csrf_nonce=invalid",
            },
          )
        ).status,
        400,
      );
    },
  ],
  [
    "malformed percent-encoded cookies without 500",
    async (app, _agent, loc, csrf) => {
      assert.equal(
        (
          await submitLoginForm(
            request(app),
            loc,
            csrf,
            {},
            {
              Cookie: "op_csrf_nonce=%E0%A4%A",
            },
          )
        ).status,
        400,
      );
    },
  ],
])("csrf rejects %s", (_label, run) =>
  withTestApp(async ({ app }) => {
    const agent = request.agent(app);
    const { interactionLocation, loginPage } = await openLoginInteraction(
      agent,
      "csrf-check",
    );
    await run(app, agent, interactionLocation, extractCsrf(loginPage.text));
  }),
);

test("csrf rejects token reuse across interaction uid", () =>
  withTestApp(async ({ app }) => {
    const agent = request.agent(app);
    const { interactionLocation, loginPage } = await openLoginInteraction(
      agent,
      "csrf-uid-a",
    );
    const csrf = extractCsrf(loginPage.text);
    assert.ok(getSetCookieValue(loginPage, "op_csrf_nonce"));
    const second = await agent
      .get("/auth")
      .query(authQuery({ state: "uid-b" }));
    assert.ok(second.status === 302 || second.status === 303);
    const loc2 = second.headers["location"] as string;
    assert.match(loc2, /^\/interaction\//);
    assert.notEqual(loc2, interactionLocation);
    assert.equal((await submitLoginForm(agent, loc2, csrf)).status, 400);
  }));

test("csrf rejects expired token", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  return withTestApp(
    async ({ app }) => {
      const agent = request.agent(app);
      const { interactionLocation, loginPage } = await openLoginInteraction(
        agent,
        "csrf-expired",
      );
      vi.setSystemTime(Date.now() + 2100);
      assert.equal(
        (
          await submitLoginForm(
            agent,
            interactionLocation,
            extractCsrf(loginPage.text),
          )
        ).status,
        400,
      );
    },
    { OIDC_CSRF_TOKEN_TTL_SECONDS: "1" },
  );
});

test("client secret digest uses scrypt and rejects non-scrypt legacy format", async () => {
  const digest = await createClientSecretDigest(TEST_DEMO_CLIENT_SECRET);
  assert.match(digest, /^scrypt\$/);
  assert.equal(
    await verifyClientSecretDigest(TEST_DEMO_CLIENT_SECRET, digest),
    true,
  );
  assert.equal(await verifyClientSecretDigest("wrong-secret", digest), false);
  assert.equal(
    await verifyClientSecretDigest(TEST_DEMO_CLIENT_SECRET, "legacy-sha256"),
    false,
  );
});

test("encryptJson uses versioned scrypt envelope and rejects tampered version", async () => {
  const ct = await encryptJson(TEST_DEMO_CLIENT_SECRET, {
    value: "top-secret",
  });
  assert.match(ct, /^v2\$scrypt\$/);
  assert.equal(
    (await decryptJson<{ value: string }>(TEST_DEMO_CLIENT_SECRET, ct)).value,
    "top-secret",
  );
  await assert.rejects(
    () => decryptJson(TEST_DEMO_CLIENT_SECRET, ct.replace(/^v2\$/, "v1$")),
    /unsupported ciphertext version/,
  );
  await assert.rejects(() => decryptJson("wrong-secret", ct));
});

test("seeded demo client is confidential web client", () =>
  withTestApp(async ({ state }) => {
    const client = await state.persistence.clients.findOidcClient("demo-site");
    assert.ok(client);
    assert.equal(client.applicationType, "web");
    assert.equal(client.tokenEndpointAuthMethod, "client_secret_basic");
    assert.equal(client.clientSecretDigests.length, 1);
    assert.equal(client.allowRefreshTokenForPublicClient, false);
    assert.equal(
      await verifyClientSecretDigest(
        TEST_DEMO_CLIENT_SECRET,
        client.clientSecretDigests[0]!,
      ),
      true,
    );
    assert.equal(client.autoConsent, true);
  }));

test("public client without explicit refresh confirmation does not receive refresh token", () =>
  withTestApp(async ({ app, state }) => {
    await upsertPublicNoneClient(state, "public-unconfirmed", {
      allowRefreshTokenForPublicClient: false,
    });
    const agent = request.agent(app);
    const verifier = "public-verifier-1234567890-public-verifier-1234567890";
    const authorize = await agent.get("/auth").query(
      authQuery({
        client_id: "public-unconfirmed",
        scope: "openid profile offline_access",
        state: "public-unconfirmed-state",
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
    assert.ok(login.status === 302 || login.status === 303);
    assert.doesNotMatch(login.headers["location"] as string, /\/profile/);
    const html = await followToConsentPage(agent, login);
    const consent = await postForm(
      agent,
      normalizeActionPath(extractConsentAction(html)),
      { csrf: extractCsrf(html), action: "approve" },
    );
    const code = new URL(
      await followToRedirectUriOrigin(agent, consent, TEST_REDIRECT_URI),
    ).searchParams.get("code");
    assert.equal(typeof code, "string");

    const token = await postToken(app, {
      grant_type: "authorization_code",
      client_id: "public-unconfirmed",
      code,
      redirect_uri: TEST_REDIRECT_URI,
      code_verifier: verifier,
    });
    assert.equal(token.status, 200);
    assert.equal(typeof token.body.access_token, "string");
    assert.equal(token.body.refresh_token, undefined);
  }));

test("client disable takes effect immediately without restart", () =>
  withTestApp(async ({ app, state }) => {
    await upsertDemoClient(state, { status: "disabled" });
    const res = await postToken(
      app,
      { grant_type: "refresh_token", refresh_token: "missing-disabled" },
      { basicAuth: true },
    );
    assert.ok(res.status === 400 || res.status === 401);
    assert.equal(res.body.error, "invalid_client");
  }));

test("redirect uri updates take effect immediately without restart", () =>
  withTestApp(async ({ app, state }) => {
    const updated = "http://localhost:3002/demo/callback-updated";
    await upsertDemoClient(state, { redirectUris: [updated] });
    await assertAuthorizationRequestRejected(
      request.agent(app),
      authQuery({ prompt: undefined, state: "stale-redirect-uri" }),
    );
    const authorize = await request(app)
      .get("/auth")
      .query(authQuery({ redirect_uri: updated, state: "updated-redirect" }));
    assert.ok(authorize.status === 302 || authorize.status === 303);
    assert.match(authorize.headers["location"] as string, /^\/interaction\//);
  }));

test("client secret rotation honors dual-secret grace and expiry without restart", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  return withTestApp(async ({ app, state }) => {
    const probe = (secret: string, token: string) =>
      postToken(
        app,
        { grant_type: "refresh_token", refresh_token: token },
        { basicAuth: ["demo-site", secret] },
      );

    assert.notEqual(
      (await probe(TEST_DEMO_CLIENT_SECRET, "before")).body.error,
      "invalid_client",
    );
    const rotatedSecret = `rotated-${Date.now()}-secret`;
    const management = new ClientManagementService(
      state.persistence.clients,
      new ProjectAccessService(state.persistence.projects),
      "test",
      { createSecret: () => rotatedSecret },
    );
    const managed =
      await state.persistence.clients.findManagedOidcClient("demo-site");
    await management.rotateSecret(
      { subjectId: "subj_admin", isAdmin: true },
      SYSTEM_PROJECT_ID,
      "demo-site",
      { clientVersion: managed!.client.version, gracePeriodSeconds: 1 },
    );

    assert.notEqual(
      (await probe(TEST_DEMO_CLIENT_SECRET, "old")).body.error,
      "invalid_client",
    );
    assert.notEqual(
      (await probe(rotatedSecret, "new")).body.error,
      "invalid_client",
    );
    vi.setSystemTime(Date.now() + 1_100);
    assert.equal(
      (await probe(TEST_DEMO_CLIENT_SECRET, "expired")).body.error,
      "invalid_client",
    );
  });
});

test("signing key refresh updates jwks within configured interval", () =>
  withTestApp(
    async ({ app, state }) => {
      const fetchKids = async () => {
        const res = await request(app).get("/jwks");
        assert.equal(res.status, 200);
        return (res.body.keys as Array<{ kid?: string }>)
          .map((k) => k.kid)
          .filter(Boolean);
      };
      const initialKids = await fetchKids();
      const addedKey = await generateSigningKey(state.persistence);
      await waitFor(async () => (await fetchKids()).includes(addedKey.kid));
      await state.persistence.signingKeys.upsertSigningKey({
        ...addedKey,
        status: "retired",
        retiredAt: new Date().toISOString(),
      });
      await waitFor(async () => {
        const kids = await fetchKids();
        return (
          initialKids.every((kid) => kids.includes(kid)) &&
          !kids.includes(addedKey.kid)
        );
      });
    },
    { OIDC_SIGNING_KEY_REFRESH_INTERVAL_SECONDS: "1" },
  ));

afterEach(() => vi.useRealTimers());
