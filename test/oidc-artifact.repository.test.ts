import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "vite-plus/test";
import type { Pool } from "pg";
import { ArtifactPayloadCipherServiceImpl } from "../src/persistence/artifact-payload-cipher.service.js";
import { OidcArtifactRepositoryImpl } from "../src/persistence/oidc-artifact.repository.js";
import { FakePool } from "./oidc-op.helpers.js";

const SECRET = "test-oidc-artifact-secret";
const cipher = new ArtifactPayloadCipherServiceImpl(SECRET);
const hash = (value: string) =>
  createHmac("sha256", SECRET).update(value).digest("hex");

const createRepo = (pool?: FakePool) =>
  new OidcArtifactRepositoryImpl(
    () => pool as unknown as Pool | undefined,
    900,
    { enabled: false, sampleRate: 0, batchSize: 100, minIntervalSeconds: 30 },
    cipher,
  );

const row = (overrides: Record<string, unknown>) => ({
  id: "AuthorizationCode:code-1",
  kind: "AuthorizationCode",
  grant_id_hash: null,
  uid_hash: hash("uid-1"),
  user_code_hash: null,
  expires_at: new Date(Date.now() + 60_000),
  consumed_at: null,
  created_at: new Date(),
  ...overrides,
});

const pendingLogin = (suffix: string) => ({
  principal: {
    subjectId: `subject-${suffix}`,
    schoolUid: `student-${suffix}`,
    school: "cqut",
    studentStatus: "active" as const,
    identitySource: "mock",
    identityKey: `mock:student-${suffix}`,
    emailVerified: false,
    preferredUsername: `student-${suffix}`,
  },
  authTime: 1,
  emailVerification: {
    email: "target@example.com",
    codeHash: "correct-hash",
    expiresAt: 10_000,
    attempts: 0,
    nextResendAt: 2_000,
  },
});

const isInvalidGrant = (e: unknown) =>
  e instanceof Error && e.message === "invalid_grant";

test("upsertArtifact stores encrypted envelope instead of plaintext payload", async () => {
  const pool = new FakePool((sql) =>
    sql.includes("select lifecycle_status")
      ? { rows: [{ lifecycle_status: "active", authorization_generation: 1 }] }
      : { rowCount: 1 },
  );
  await createRepo(pool).upsertArtifact(
    "AuthorizationCode:code-1",
    "AuthorizationCode",
    {
      uid: "uid-1",
      grantId: "grant-1",
      clientId: "client-a",
      value: "top-secret",
    },
    120,
  );
  const insert = pool.calls.find((c) =>
    c.sql.includes("insert into oidc_artifacts"),
  );
  assert.ok(insert);
  assert.deepEqual(insert.values?.slice(2, 7), [
    hash("grant-1"),
    hash("client-a"),
    1,
    hash("uid-1"),
    null,
  ]);
  const payload = JSON.parse(insert.values?.[7] as string) as Record<
    string,
    unknown
  >;
  const ct = payload["ciphertext"] as string;
  assert.equal(payload["version"], 1);
  assert.equal(typeof ct, "string");
  assert.equal(ct.startsWith("v2$scrypt$"), false);
  assert.equal(ct.includes("top-secret"), false);
  assert.equal(ct.includes("uid-1"), false);
});

test("revokeArtifactsByClientId deletes only revocable artifacts for one client", async () => {
  const repo = createRepo();
  const revocable = [
    "AuthorizationCode",
    "AccessToken",
    "RefreshToken",
    "Grant",
  ];
  for (const kind of [...revocable, "Session"]) {
    await repo.upsertArtifact(
      `${kind}:a`,
      kind,
      { clientId: "client-a", value: kind },
      120,
    );
    await repo.upsertArtifact(
      `${kind}:b`,
      kind,
      { clientId: "client-b", value: kind },
      120,
    );
  }
  await repo.revokeArtifactsByClientId("client-a");
  for (const kind of revocable) {
    assert.equal(await repo.findArtifact(`${kind}:a`), undefined);
    assert.ok(await repo.findArtifact(`${kind}:b`));
  }
  assert.ok(await repo.findArtifact("Session:a"));
  assert.ok(await repo.findArtifact("Session:b"));
});

test("findArtifact decrypts encrypted envelope from database", async () => {
  const payload = {
    version: 1,
    ciphertext: await cipher.encryptPayload({ uid: "uid-1", value: "ok" }),
  };
  const pool = new FakePool((sql) =>
    sql.includes("where id = $1")
      ? { rows: [row({ grant_id_hash: hash("grant-1"), payload })] }
      : { rows: [] },
  );
  const artifact = await createRepo(pool).findArtifact(
    "AuthorizationCode:code-1",
  );
  assert.equal(artifact?.["value"], "ok");
  assert.equal(artifact?.["uid"], "uid-1");
});

test("findArtifact returns undefined for invalid payload envelope", async () => {
  const pool = new FakePool((sql) =>
    sql.includes("where id = $1")
      ? {
          rows: [
            row({
              id: "AuthorizationCode:legacy-1",
              uid_hash: hash("uid-legacy"),
              payload: { uid: "uid-legacy", value: "plaintext" },
            }),
          ],
        }
      : { rows: [] },
  );
  assert.equal(
    await createRepo(pool).findArtifact("AuthorizationCode:legacy-1"),
    undefined,
  );
});

test("findArtifactByUid includes kind filter when provided", async () => {
  const payload = {
    version: 1,
    ciphertext: await cipher.encryptPayload({
      kind: "Session",
      uid: "shared-uid",
      value: "session-payload",
    }),
  };
  const pool = new FakePool((sql, values) => {
    if (!sql.includes("where uid_hash = $1")) return { rows: [] };
    assert.match(sql, /and kind = \$2/);
    assert.equal(values?.[0], hash("shared-uid"));
    assert.equal(values?.[1], "Session");
    return {
      rows: [
        row({
          id: "Session:session-1",
          kind: "Session",
          uid_hash: hash("shared-uid"),
          payload,
        }),
      ],
    };
  });
  assert.equal(
    (await createRepo(pool).findArtifactByUid("shared-uid", "Session"))?.[
      "value"
    ],
    "session-payload",
  );
});

test("findArtifactByUid applies kind filter in memory mode", async () => {
  const repo = createRepo();
  await repo.upsertArtifact(
    "AuthorizationCode:code-1",
    "AuthorizationCode",
    { uid: "shared-uid", value: "code-payload" },
    120,
  );
  await repo.upsertArtifact(
    "Session:session-1",
    "Session",
    { uid: "shared-uid", value: "session-payload" },
    120,
  );
  assert.equal(
    (await repo.findArtifactByUid("shared-uid", "AuthorizationCode"))?.[
      "value"
    ],
    "code-payload",
  );
  assert.equal(
    (await repo.findArtifactByUid("shared-uid", "Session"))?.["value"],
    "session-payload",
  );
});

test("consumeArtifact allows only one consumer in memory mode", async () => {
  const repo = createRepo();
  await repo.upsertArtifact(
    "AuthorizationCode:single-use",
    "AuthorizationCode",
    { value: "code" },
    120,
  );
  const attempts = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      repo.consumeArtifact("AuthorizationCode:single-use"),
    ),
  );
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((a) => a.status === "rejected").length, 19);
});

test("consumeArtifact rejects when the database update loses the race", async () => {
  const pool = new FakePool((sql) => ({
    rowCount: sql.includes("update oidc_artifacts") ? 0 : 1,
  }));
  await assert.rejects(
    createRepo(pool).consumeArtifact("RefreshToken:already-consumed"),
    isInvalidGrant,
  );
});

test("email verification counts concurrent attempts atomically", async () => {
  const repo = createRepo();
  await repo.saveInteractionLogin("interaction-1", pendingLogin("1"));
  const attempts = await Promise.all(
    Array.from({ length: 20 }, () =>
      repo.verifyInteractionEmailCode(
        "interaction-1",
        "correct-hash",
        "wrong-hash",
        1_000,
        5,
      ),
    ),
  );
  assert.equal(attempts.filter((a) => a.status === "incorrect").length, 4);
  assert.equal(attempts.filter((a) => a.status === "locked").length, 1);
  assert.equal(attempts.filter((a) => a.status === "missing").length, 15);
  assert.equal(
    (await repo.getInteractionLogin("interaction-1"))?.emailVerification,
    undefined,
  );
});

test("email verification accepts a concurrent correct code only once", async () => {
  const repo = createRepo();
  await repo.saveInteractionLogin("interaction-2", pendingLogin("2"));
  const attempts = await Promise.all(
    Array.from({ length: 20 }, () =>
      repo.verifyInteractionEmailCode(
        "interaction-2",
        "correct-hash",
        "correct-hash",
        1_000,
        5,
      ),
    ),
  );
  assert.equal(attempts.filter((a) => a.status === "verified").length, 1);
  assert.equal(attempts.filter((a) => a.status === "missing").length, 19);
});

test("upsertArtifact preserves consumed_at on re-upsert", async () => {
  const repo = createRepo();
  await repo.upsertArtifact(
    "AuthorizationCode:replay",
    "AuthorizationCode",
    { value: "code" },
    120,
  );
  await repo.consumeArtifact("AuthorizationCode:replay");
  await repo.upsertArtifact(
    "AuthorizationCode:replay",
    "AuthorizationCode",
    { value: "code" },
    120,
  );
  await assert.rejects(
    repo.consumeArtifact("AuthorizationCode:replay"),
    isInvalidGrant,
  );
});

test("login gate admits exactly one concurrent holder in memory mode", async () => {
  const repo = createRepo();
  const attempts = await Promise.all(
    Array.from({ length: 20 }, () =>
      repo.tryAcquireLoginGate("interaction-gate-1", 30),
    ),
  );
  assert.equal(attempts.filter(Boolean).length, 1);
  await repo.releaseLoginGate("interaction-gate-1");
  assert.equal(await repo.tryAcquireLoginGate("interaction-gate-1", 30), true);
});

test("login gate is exclusive and releasable in database mode", async () => {
  let held = false;
  const pool = new FakePool((sql) => {
    if (sql.includes("for update")) {
      return {
        rows: held ? [{ id: "interaction_login_gate:interaction-gate-2" }] : [],
      };
    }
    if (sql.includes("insert into oidc_artifacts")) {
      held = true;
      return { rowCount: 1 };
    }
    if (sql.includes("delete from oidc_artifacts")) {
      held = false;
      return { rowCount: 1 };
    }
    return {};
  });
  const repo = createRepo(pool);
  assert.equal(await repo.tryAcquireLoginGate("interaction-gate-2", 30), true);
  assert.equal(await repo.tryAcquireLoginGate("interaction-gate-2", 30), false);
  await repo.releaseLoginGate("interaction-gate-2");
  assert.equal(await repo.tryAcquireLoginGate("interaction-gate-2", 30), true);
});
