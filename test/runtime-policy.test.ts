import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { readConfig } from "../src/config.js";
import { encryptJson } from "../src/crypto.js";
import { emptyEmailSettings } from "../src/email/email-settings.js";
import { AppSettingsRepositoryImpl } from "../src/persistence/app-settings.repository.js";
import {
  defaultRuntimePolicy,
  RuntimePolicyModule,
  type PolicyValues,
} from "../src/runtime-policy.js";
import { ClientManagementError } from "../src/management/management-error.js";
import { FakeEmailSender } from "./oidc-op.helpers.js";

const secret = "test-runtime-policy-key";
const admin = { subjectId: "admin" };

const config = () =>
  readConfig({
    APP_ENV: "test",
    OIDC_KEY_ENCRYPTION_SECRET: secret,
    OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-runtime-artifact-key",
  });

async function initPolicy(
  store = new AppSettingsRepositoryImpl(() => undefined),
) {
  const defaults = defaultRuntimePolicy(config());
  const service = new RuntimePolicyModule(store, secret, defaults);
  const active = await service.initialize();
  const update = (
    policyPatch: Partial<PolicyValues> = {},
    email: unknown = emptyEmailSettings(),
    expectedVersion = 0,
    actor = admin,
  ) =>
    service.update(
      {
        expectedVersion,
        policy: { ...defaults.policy, ...policyPatch },
        email,
      },
      actor,
    );
  return { store, defaults, service, active, update };
}

test("runtime policy rejects default secret grace above the maximum without saving", async () => {
  const { service, update } = await initPolicy();
  await assert.rejects(
    update({
      clientSecretDefaultGraceSeconds: 10,
      clientSecretMaxGraceSeconds: 9,
    }),
    (e: unknown) =>
      e instanceof ClientManagementError &&
      e.field === "clientSecretDefaultGraceSeconds",
  );
  assert.equal((await service.getView()).version, 0);
});

test("runtime policy rejects non-positive email verification rate limits without saving", async () => {
  const { service, update } = await initPolicy();
  const keys = [
    "emailVerifyRateLimitSubjectMax",
    "emailVerifyRateLimitSubjectWindowSeconds",
    "emailVerifyRateLimitEmailMax",
    "emailVerifyRateLimitEmailWindowSeconds",
    "emailVerifyRateLimitDomainMax",
    "emailVerifyRateLimitDomainWindowSeconds",
    "emailVerifyRateLimitIpMax",
    "emailVerifyRateLimitIpWindowSeconds",
  ] as const;
  for (const key of keys) {
    for (const value of [0, -1]) {
      await assert.rejects(
        update({ [key]: value }),
        (e: unknown) => e instanceof ClientManagementError && e.field === key,
      );
      assert.equal((await service.getView()).version, 0);
    }
  }
});

test("runtime policy saves a pending version without changing the active snapshot", async () => {
  const { store, active, update } = await initPolicy();
  const saved = await update({ accessTokenTtlSeconds: 901 });
  assert.equal(saved.version, 1);
  assert.equal(saved.loadedVersion, 0);
  assert.equal(saved.restartRequired, true);
  assert.equal(active.policy.accessTokenTtlSeconds, 300);

  const restarted = await initPolicy(store);
  assert.equal(restarted.active.policy.accessTokenTtlSeconds, 901);
  assert.equal((await restarted.service.getView()).restartRequired, false);
});

test("runtime policy rejects cross-field violations atomically", async () => {
  const { defaults, service, update } = await initPolicy();
  await assert.rejects(
    update({ sessionIdleTtlSeconds: defaults.policy.sessionTtlSeconds + 1 }),
    /session idle TTL must not exceed session TTL/,
  );
  assert.equal((await service.getView()).version, 0);
});

test("runtime policy normalizes the sender and rejects malformed from addresses", async () => {
  const { update } = await initPolicy();
  const saved = await update(
    {},
    {
      provider: "resend",
      resend: { apiKey: "re_test", from: "Cialli Dev<noreply@example.com>" },
    },
  );
  assert.equal(saved.email.resend.from, "Cialli Dev <noreply@example.com>");

  await assert.rejects(
    update(
      {},
      { provider: "resend", resend: { apiKey: "re_test", from: "CQUT-Auth" } },
      saved.version,
    ),
    /sender must be 'email@example\.com' or 'Name <email@example\.com>'/,
  );
});

test("send test exercises the submitted draft without stamping the stored config", async () => {
  const { service, update } = await initPolicy();
  await update(
    {},
    {
      provider: "resend",
      resend: { apiKey: "re_saved", from: "Saved <saved@example.com>" },
    },
  );
  const sender = new FakeEmailSender();

  const draftView = await service.sendTest(
    {
      expectedVersion: 1,
      recipient: "Admin@Example.com",
      email: {
        provider: "resend",
        resend: { apiKey: "", from: "Draft <draft@example.com>" },
      },
    },
    admin,
    sender,
  );
  assert.equal(sender.sentVerifications.length, 1);
  assert.equal(sender.sentVerifications[0]?.to, "admin@example.com");
  assert.equal(draftView.version, 1);
  assert.equal(draftView.email.verification.status, "unverified");

  await assert.rejects(
    service.sendTest(
      {
        expectedVersion: 1,
        recipient: "admin@example.com",
        email: { provider: "smtp", smtp: {} },
      },
      admin,
      sender,
    ),
    /SMTP host, port and sender are required/,
  );

  const sameView = await service.sendTest(
    {
      expectedVersion: 1,
      recipient: "admin@example.com",
      email: {
        provider: "resend",
        resend: { apiKey: "", from: "Saved <saved@example.com>" },
      },
    },
    admin,
    sender,
  );
  assert.equal(sameView.version, 2);
  assert.equal(sameView.email.verification.status, "verified");
});

test("send test works against a draft before anything is saved", async () => {
  const { service } = await initPolicy();
  const sender = new FakeEmailSender();
  const view = await service.sendTest(
    {
      expectedVersion: 0,
      recipient: "admin@example.com",
      email: {
        provider: "resend",
        resend: { apiKey: "re_draft", from: "Draft <draft@example.com>" },
      },
    },
    admin,
    sender,
  );
  assert.equal(sender.sentVerifications.length, 1);
  assert.equal(view.version, 0);
  assert.equal(view.email.provider, "disabled");
});

test("runtime policy ignores the removed legacy email row", async () => {
  const store = new AppSettingsRepositoryImpl(() => undefined);
  const now = new Date().toISOString();
  await store.saveAppSetting({
    key: "email",
    valueCiphertext: await encryptJson(secret, {
      provider: "resend",
      resend: { apiKey: "re_legacy", from: "legacy@example.com" },
      smtp: {},
      lastVerifiedAt: now,
    }),
    expectedVersion: 0,
    updatedAt: now,
    audit: {
      actorSubjectId: "admin",
      action: "runtime_policy.updated",
      changedFields: ["email"],
      previousValues: {},
      newValues: {},
      secretsReplaced: {},
      createdAt: now,
    },
  });
  const view = await (await initPolicy(store)).service.getView();
  assert.equal(view.email.provider, "disabled");
  assert.equal(view.email.resend.apiKeyConfigured, false);
  assert.equal(view.version, 0);
  assert.equal(view.restartRequired, false);
});

test("listAuditLogs returns app setting audit logs", async () => {
  const { service, update } = await initPolicy();
  await update({}, emptyEmailSettings(), 0, { subjectId: "admin-1" });
  const logs = await service.listAuditLogs();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.actorSubjectId, "admin-1");
  assert.equal(logs[0]?.action, "runtime_policy.updated");
});

test("runtime policy validates SMTP host safety and rejects metadata addresses or malformed hosts", async () => {
  const { update } = await initPolicy();
  for (const host of [
    "169.254.169.254",
    "0.0.0.0",
    "255.255.255.255",
    "metadata.google.internal",
    "instance-data",
    "::",
    "[::]",
    "fd00:ec2::254",
    "[fd00:ec2::254]",
    "http://smtp.example.com",
    "smtp.example.com/path",
    "user@smtp.example.com",
  ]) {
    await assert.rejects(
      update(
        {},
        {
          provider: "smtp",
          smtp: { host, port: 587, from: "noreply@example.com" },
        },
      ),
      /SMTP host is invalid or not permitted/,
      `Expected host "${host}" to be rejected`,
    );
  }
  const saved = await update(
    {},
    {
      provider: "smtp",
      smtp: {
        host: "smtp.cqut.edu.cn",
        port: 465,
        secure: true,
        from: "CQUT Auth <auth@cqut.edu.cn>",
      },
    },
  );
  assert.equal(saved.email.provider, "smtp");
  assert.equal(saved.email.smtp.host, "smtp.cqut.edu.cn");
});
