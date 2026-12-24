import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { ClientManagementService } from "../src/clients/client-management.service.js";
import { ClientManagementError } from "../src/management/management-error.js";
import { verifyClientSecretDigest } from "../src/crypto.js";
import { ProjectAccessService } from "../src/projects/project-access.js";
import { SYSTEM_PROJECT_ID } from "../src/persistence/contracts.js";
import { createTestPersistence } from "./oidc-op.helpers.js";

const SYS = SYSTEM_PROJECT_ID;
const owner = { subjectId: "subj_owner", isAdmin: true };
const webInput = {
  clientType: "web" as const,
  displayName: "Owner Portal",
  description: "OIDC portal",
  redirectUris: ["http://localhost:3002/callback"],
  postLogoutRedirectUris: ["http://localhost:3002/logout"],
  scopeWhitelist: ["openid", "profile"],
};

async function withService(
  fn: (ctx: {
    svc: ClientManagementService;
    store: Awaited<ReturnType<typeof createTestPersistence>>["clients"];
  }) => Promise<void>,
  deps?: ConstructorParameters<typeof ClientManagementService>[3],
) {
  const modules = await createTestPersistence();
  const svc = new ClientManagementService(
    modules.clients,
    new ProjectAccessService(modules.projects),
    "test",
    deps,
  );
  try {
    await fn({ svc, store: modules.clients });
  } finally {
    await modules.runtime.close();
  }
}

const hasCode = (code: string) => (e: unknown) =>
  e instanceof ClientManagementError && e.code === code;
const hasField = (field: string) => (e: unknown) =>
  e instanceof ClientManagementError && e.field === field;

const assertCleanAudits = (audits: unknown, secret: string) => {
  const serialized = JSON.stringify(audits);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes("scrypt$"), false);
};

test("client creation activates immediately and never exposes secrets in audit", () =>
  withService(
    async ({ svc, store }) => {
      const res = await svc.create(owner, SYS, webInput);
      assert.equal(res.client.lifecycleStatus, "active");
      assert.equal(res.client.activeRevision?.status, "approved");
      assert.equal(res.client.proposedRevision, null);
      assert.equal(res.clientSecret, "one-time-plaintext-secret");
      assert.equal("clientSecretDigest" in res.client, false);

      const stored = await store.findManagedOidcClient("client_fixed");
      assert.ok(stored?.secrets[0]?.secretDigest);
      assert.equal(
        await verifyClientSecretDigest(
          res.clientSecret!,
          stored.secrets[0]!.secretDigest,
        ),
        true,
      );
      const audit = await store.listOidcClientAuditLogs("client_fixed");
      assert.deepEqual(
        audit.map((e) => e.action),
        [
          "client.created",
          "revision.created",
          "revision.activated",
          "client.secret_generated",
        ],
      );
      assert.equal(
        audit.find((e) => e.action === "revision.created")?.revisionNumber,
        1,
      );
      assert.equal(
        audit.find((e) => e.action === "client.secret_generated")?.secretId,
        res.client.secrets[0]?.secretId,
      );
      assertCleanAudits(audit, res.clientSecret!);
    },
    {
      createClientId: () => "client_fixed",
      createSecret: () => "one-time-plaintext-secret",
    },
  ));

test("secret rotation enforces grace, expiry, revocation, and optimistic concurrency", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  let n = 0;
  return withService(
    async ({ svc, store }) => {
      const created = await svc.create(owner, SYS, webInput);
      const id = created.client.clientId;
      const orig = created.clientSecret!;
      assert.equal(created.client.secrets.length, 1);
      assert.equal("secretDigest" in created.client.secrets[0]!, false);

      const rotated = await svc.rotateSecret(owner, SYS, id, {
        clientVersion: created.client.clientVersion,
        gracePeriodSeconds: 1,
      });
      assert.equal(rotated.secret.value, "plaintext_secret_2");
      assert.deepEqual(rotated.client.secrets.map((s) => s.status).sort(), [
        "active",
        "retiring",
      ]);
      const during = await store.findOidcClient(id);
      assert.equal(during?.clientSecretDigests.length, 2);
      assert.ok(
        (
          await Promise.all(
            during!.clientSecretDigests.map((d) =>
              verifyClientSecretDigest(orig, d),
            ),
          )
        ).includes(true),
      );

      await assert.rejects(
        () =>
          svc.rotateSecret(owner, SYS, id, {
            clientVersion: rotated.client.clientVersion,
            gracePeriodSeconds: 60,
          }),
        hasCode("secret_limit_exceeded"),
      );

      vi.setSystemTime(Date.now() + 1100);
      const after = await store.findOidcClient(id);
      assert.equal(after?.clientSecretDigests.length, 1);
      assert.equal(
        await verifyClientSecretDigest(orig, after!.clientSecretDigests[0]!),
        false,
      );

      const rotBody = {
        clientVersion: rotated.client.clientVersion,
        gracePeriodSeconds: 0,
      };
      const attempts = await Promise.allSettled([
        svc.rotateSecret(owner, SYS, id, rotBody),
        svc.rotateSecret(owner, SYS, id, rotBody),
      ]);
      assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);

      const cur = await svc.get(owner, SYS, id);
      const active = cur.secrets.find((s) => s.status === "active")!;
      const revoked = await svc.revokeSecret(owner, SYS, id, active.secretId, {
        clientVersion: cur.clientVersion,
        secretVersion: active.version,
      });
      assert.equal(
        revoked.secrets.find((s) => s.secretId === active.secretId)?.status,
        "revoked",
      );
      assert.equal(
        (await store.findOidcClient(id))?.clientSecretDigests.length,
        0,
      );

      const audits = await store.listOidcClientAuditLogs(id);
      assert.ok(
        audits.some(
          (e) =>
            e.action === "client.secret_retired" &&
            e.secretId === created.client.secrets[0]?.secretId,
        ),
      );
      assertCleanAudits(audits, "plaintext_secret");
    },
    {
      createClientId: () => "client_secret_lifecycle",
      createSecretId: () => `secret_${n + 1}`,
      createSecret: () => `plaintext_secret_${++n}`,
    },
  );
});

test("secret rotation preflight and cooldown run before scrypt digest work", () => {
  let now = new Date("2026-07-13T00:00:00.000Z");
  let digestCalls = 0;
  return withService(
    async ({ svc }) => {
      const created = await svc.create(owner, SYS, webInput);
      const id = created.client.clientId;
      const body = {
        clientVersion: created.client.clientVersion,
        gracePeriodSeconds: 0,
      };
      assert.equal(digestCalls, 1);
      await assert.rejects(
        () => svc.rotateSecret(owner, SYS, id, body),
        hasCode("rate_limited"),
      );
      assert.equal(digestCalls, 1);

      now = new Date("2026-07-13T00:01:01.000Z");
      const rotated = await svc.rotateSecret(owner, SYS, id, body);
      assert.equal(digestCalls, 2);
      await assert.rejects(
        () => svc.rotateSecret(owner, SYS, id, body),
        hasCode("version_conflict"),
      );
      assert.equal(digestCalls, 2);
      assert.equal(rotated.client.secrets[0]?.status, "active");
    },
    {
      now: () => now,
      createClientId: () => "client_rotation_amplification",
      createSecret: () => `secret-value-${digestCalls + 1}`,
      createSecretId: () => `secret-id-${digestCalls + 1}`,
      digestSecret: async () => `scrypt$test-${++digestCalls}`,
      minimumSecretRotationIntervalSeconds: 60,
    },
  );
});

test("client type is immutable and revision changes activate immediately", () =>
  withService(
    async ({ svc, store }) => {
      const { client } = await svc.create(owner, SYS, webInput);
      await assert.rejects(
        () =>
          svc.update(owner, SYS, client.clientId, {
            clientVersion: client.clientVersion,
            clientType: "spa",
          }),
        /unsupported request field: clientType/,
      );
      const updated = await svc.saveRevision(owner, SYS, client.clientId, {
        redirectUris: ["http://localhost:3002/new-callback"],
      });
      assert.equal(updated.proposedRevision, null);
      assert.deepEqual(updated.activeRevision?.redirectUris, [
        "http://localhost:3002/new-callback",
      ]);
      assert.deepEqual(
        (await store.findOidcClient(client.clientId))?.redirectUris,
        ["http://localhost:3002/new-callback"],
      );
    },
    { createClientId: () => "client_active" },
  ));

test("revision save stacks approved active configurations", () =>
  withService(
    async ({ svc, store }) => {
      const { client } = await svc.create(owner, SYS, webInput);
      const r1 = await svc.saveRevision(owner, SYS, client.clientId, {
        scopeWhitelist: ["openid", "email"],
      });
      assert.equal(r1.proposedRevision, null);
      assert.deepEqual(r1.activeRevision?.scopeWhitelist, ["openid", "email"]);
      const r2 = await svc.saveRevision(owner, SYS, client.clientId, {
        redirectUris: ["http://localhost:3002/revision-3"],
      });
      assert.equal(r2.activeRevision?.revisionNumber, 3);
      assert.deepEqual(r2.activeRevision?.scopeWhitelist, ["openid", "email"]);
      assert.deepEqual(
        (await store.findOidcClient(client.clientId))?.redirectUris,
        ["http://localhost:3002/revision-3"],
      );
    },
    { createClientId: () => "client_revision" },
  ));

test("configuration validation requires openid and forbids SPA offline_access", () =>
  withService(async ({ svc }) => {
    await assert.rejects(
      () =>
        svc.create(owner, SYS, { ...webInput, scopeWhitelist: ["profile"] }),
      /must include openid/,
    );
    await assert.rejects(
      () =>
        svc.create(owner, SYS, {
          ...webInput,
          clientType: "spa",
          scopeWhitelist: ["openid", "offline_access"],
        }),
      /SPA clients cannot request offline_access/,
    );
  }));

test("client quotas cannot be bypassed", () => {
  let id = 0;
  return withService(
    async ({ svc }) => {
      const spa = { ...webInput, clientType: "spa" as const };
      await svc.create(owner, SYS, spa);
      await assert.rejects(
        () => svc.create(owner, SYS, spa),
        hasCode("client_quota_exceeded"),
      );
    },
    {
      createClientId: () => `total_${++id}`,
      maxClientsPerProject: 1,
      adminQuotaExempt: false,
    },
  );
});

test("web clients can disable PKCE on creation and toggle it via update", () =>
  withService(async ({ svc, store }) => {
    const created = await svc.create(owner, SYS, {
      ...webInput,
      requirePkce: false,
    });
    assert.equal(created.client.requirePkce, false);
    const updated = await svc.update(owner, SYS, created.client.clientId, {
      clientVersion: created.client.clientVersion,
      requirePkce: true,
    });
    assert.equal(updated.requirePkce, true);
    assert.ok(
      (await store.listOidcClientAuditLogs(created.client.clientId)).some(
        (e) =>
          e.action === "client.updated" &&
          e.changedFields.includes("requirePkce"),
      ),
    );
  }));

test("SPA clients cannot disable PKCE on creation or update", () =>
  withService(async ({ svc }) => {
    await assert.rejects(
      () =>
        svc.create(owner, SYS, {
          ...webInput,
          clientType: "spa",
          requirePkce: false,
        }),
      hasField("requirePkce"),
    );
    const created = await svc.create(owner, SYS, {
      ...webInput,
      clientType: "spa",
    });
    assert.equal(created.client.requirePkce, true);
    await assert.rejects(
      () =>
        svc.update(owner, SYS, created.client.clientId, {
          clientVersion: created.client.clientVersion,
          requirePkce: false,
        }),
      hasField("requirePkce"),
    );
  }));

afterEach(() => vi.useRealTimers());
