import { afterEach, test, vi } from "vite-plus/test";
import {
  FakeEmailSender,
  assert,
  assertInlineScriptNonceMatchesCsp,
  extractCsrf,
  postForm,
  request,
  sendEmailVerificationCode,
  startEmailVerification,
  withRateLimitFault,
  withTestApp,
} from "./oidc-op.helpers.js";

const relaxedEmailLimits = (o: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  OIDC_EMAIL_VERIFY_RATE_LIMIT_SUBJECT_MAX: "10",
  OIDC_EMAIL_VERIFY_RATE_LIMIT_EMAIL_MAX: "10",
  OIDC_EMAIL_VERIFY_RATE_LIMIT_DOMAIN_MAX: "10",
  OIDC_EMAIL_VERIFY_RATE_LIMIT_IP_MAX: "10",
  ...o,
});

test("email verification save failure does not send email and rolls back rate limit", () =>
  withTestApp(
    async ({ app, state, emailSender }) => {
      const originalSave =
        state.persistence.artifacts.saveInteractionLogin.bind(
          state.persistence.artifacts,
        );
      let failSave = true;
      state.persistence.artifacts.saveInteractionLogin = async (uid, value) => {
        if (failSave && value.emailVerification) {
          throw new Error("persistence unavailable");
        }
        return originalSave(uid, value);
      };
      const agent = request.agent(app);
      try {
        const r1 = await sendEmailVerificationCode(
          agent,
          "s1",
          "save@example.com",
        );
        assert.equal(r1.sendCode.status, 500);
        assert.equal(emailSender.sentVerifications.length, 0);

        failSave = false;
        const r2 = await sendEmailVerificationCode(
          agent,
          "s2",
          "save@example.com",
        );
        assert.equal(r2.sendCode.status, 200);
        assert.equal(emailSender.sentVerifications.length, 1);
      } finally {
        state.persistence.artifacts.saveInteractionLogin = originalSave;
      }
    },
    { OIDC_EMAIL_VERIFY_RATE_LIMIT_IP_MAX: "1" },
  ));

test("profile verify keeps pending login when oidc finish fails", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const agent = request.agent(app);
    const { profileLocation, interactionUid, code, sendCode } =
      await startEmailVerification(
        agent,
        emailSender,
        "profile-finish-failure",
      );
    await state.persistence.artifacts.destroyArtifact(
      `Interaction:${interactionUid}`,
    );
    const verify = await postForm(agent, profileLocation, {
      csrf: extractCsrf(sendCode.text),
      action: "verify_code",
      code,
    });
    assert.equal(verify.status, 400);
    assert.ok(
      await state.persistence.artifacts.getInteractionLogin(interactionUid),
    );
  }));

test("email verification rejects wrong code after max attempts", () =>
  withTestApp(async ({ app, state, emailSender }) => {
    const agent = request.agent(app);
    const { profileLocation, interactionUid, code, sendCode } =
      await startEmailVerification(
        agent,
        emailSender,
        "email-verify-wrong-code",
      );
    let csrf = extractCsrf(sendCode.text);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const verify = await postForm(agent, profileLocation, {
        csrf,
        action: "verify_code",
        code: code === "000000" ? "111111" : "000000",
      });
      assert.equal(verify.status, 400);
      const pending =
        await state.persistence.artifacts.getInteractionLogin(interactionUid);
      assert.equal(
        pending?.emailVerification?.attempts,
        attempt < 5 ? attempt : undefined,
      );
      if (attempt < 5) csrf = extractCsrf(verify.text);
    }
  }));

test("email verification expires and requires resending code", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  return withTestApp(
    async ({ app, state, emailSender }) => {
      const agent = request.agent(app);
      const { profileLocation, interactionUid, code, sendCode } =
        await startEmailVerification(
          agent,
          emailSender,
          "email-verify-expired",
        );
      vi.setSystemTime(Date.now() + 1200);
      const verify = await postForm(agent, profileLocation, {
        csrf: extractCsrf(sendCode.text),
        action: "verify_code",
        code,
      });
      assert.equal(verify.status, 400);
      const pending =
        await state.persistence.artifacts.getInteractionLogin(interactionUid);
      assert.ok(pending);
      assert.equal(pending.emailVerification, undefined);
    },
    { OIDC_EMAIL_VERIFY_CODE_TTL_SECONDS: "1" },
  );
});

test("email verification resend is blocked during cooldown window", () =>
  withTestApp(async ({ app, emailSender }) => {
    const agent = request.agent(app);
    const { profileLocation, sendCode } = await startEmailVerification(
      agent,
      emailSender,
      "email-verify-cooldown",
    );
    assertInlineScriptNonceMatchesCsp(sendCode);
    const resend = await postForm(agent, profileLocation, {
      csrf: extractCsrf(sendCode.text),
      action: "send_code",
      email: "demo@example.com",
    });
    assert.equal(resend.status, 429);
  }));

test.each<
  [string, NodeJS.ProcessEnv, string, string, boolean, [string, string]?]
>([
  [
    "global rate limit blocks by subjectId across interactions",
    { OIDC_EMAIL_VERIFY_RATE_LIMIT_SUBJECT_MAX: "1" },
    "first@alpha.example.com",
    "second@beta.example.com",
    true,
  ],
  [
    "global rate limit blocks by target email across interactions",
    { OIDC_EMAIL_VERIFY_RATE_LIMIT_EMAIL_MAX: "1" },
    "victim@example.com",
    "victim@example.com",
    true,
  ],
  [
    "global rate limit blocks by target domain across interactions",
    { OIDC_EMAIL_VERIFY_RATE_LIMIT_DOMAIN_MAX: "1" },
    "first@target.example.com",
    "second@target.example.com",
    true,
  ],
  [
    "global rate limit blocks by source ip across interactions",
    { TRUST_PROXY_HOPS: "1", OIDC_EMAIL_VERIFY_RATE_LIMIT_IP_MAX: "1" },
    "first@ip-a.example.com",
    "second@ip-b.example.com",
    true,
    ["198.51.100.40", "198.51.100.40"],
  ],
  [
    "trusted proxy resolution ignores spoofed leading forwarded ips",
    { TRUST_PROXY_HOPS: "1", OIDC_EMAIL_VERIFY_RATE_LIMIT_IP_MAX: "1" },
    "first@spoofed.example.com",
    "second@spoofed.example.com",
    false,
    ["203.0.113.1, 198.51.100.50", "203.0.113.99, 198.51.100.50"],
  ],
])(
  "email verification %s",
  (_label, overrides, email1, email2, checkRetryAfter, xff) =>
    withTestApp(async ({ app, emailSender }) => {
      const agent = request.agent(app);
      const h1 = xff ? { "X-Forwarded-For": xff[0] } : undefined;
      const h2 = xff ? { "X-Forwarded-For": xff[1] } : undefined;
      const first = await sendEmailVerificationCode(agent, "s1", email1, h1);
      assert.equal(first.sendCode.status, 200);
      assert.equal(emailSender.sentVerifications.length, 1);

      const second = await sendEmailVerificationCode(agent, "s2", email2, h2);
      assert.equal(second.sendCode.status, 429);
      if (checkRetryAfter)
        assert.equal(second.sendCode.headers["retry-after"], "600");
      assert.equal(emailSender.sentVerifications.length, 1);
    }, relaxedEmailLimits(overrides)),
);

test("email verification send failure rolls back consumed rate-limit budget", () =>
  withTestApp(
    async ({ app, emailSender }) => {
      const agent = request.agent(app);
      assert.equal(
        (await sendEmailVerificationCode(agent, "s1", "retry@example.com"))
          .sendCode.status,
        503,
      );
      emailSender.shouldFail = false;
      const second = await sendEmailVerificationCode(
        agent,
        "s2",
        "retry@example.com",
      );
      assert.equal(second.sendCode.status, 200);
      assert.equal(emailSender.sentVerifications.length, 1);
    },
    relaxedEmailLimits({ OIDC_EMAIL_VERIFY_RATE_LIMIT_IP_MAX: "1" }),
    { emailSender: new FakeEmailSender(true) },
  ));

test("email verification rate limit outage rolls back partially consumed budget", () =>
  withTestApp(async ({ app, state }) => {
    const agent = request.agent(app);
    await withRateLimitFault(
      state,
      ":email-verify:email:",
      "unavailable",
      async (on) => {
        on(true);
        const first = await sendEmailVerificationCode(
          agent,
          "s1",
          "partial@example.com",
        );
        assert.equal(first.sendCode.status, 503);
        assert.equal(first.sendCode.headers["retry-after"], "60");
        on(false);
        assert.equal(
          (await sendEmailVerificationCode(agent, "s2", "partial@example.com"))
            .sendCode.status,
          200,
        );
      },
    );
  }, relaxedEmailLimits()));

afterEach(() => vi.useRealTimers());
