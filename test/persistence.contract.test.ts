import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  createTestPersistence,
  seedTestSubject,
  upsertDemoClient,
} from "./oidc-op.helpers.js";

test("persistence modules preserve the memory-mode contract", async () => {
  const persistence = await createTestPersistence();
  try {
    assert.equal(persistence.runtime.hasDatabase(), false);
    assert.equal(await persistence.runtime.checkReadiness(), true);

    const now = new Date().toISOString();
    await seedTestSubject(persistence.identity, "subj_demo", {
      schoolUid: "20240001",
      identityKey: "cqut:20240001",
      now,
    });
    assert.equal(
      (await persistence.identity.findIdentity("mock", "cqut:20240001"))
        ?.schoolUid,
      "20240001",
    );

    await persistence.identity.upsertProfile({
      subjectId: "subj_demo",
      preferredUsername: "20240001",
      displayName: "CQUT User 20240001",
      email: "demo@example.com",
      emailVerified: false,
      updatedAt: now,
    });
    const principal =
      await persistence.identity.findPrincipalBySubjectId("subj_demo");
    assert.equal(principal?.preferredUsername, "20240001");

    await upsertDemoClient(
      { persistence },
      {
        postLogoutRedirectUris: ["http://localhost:3002/demo"],
        autoConsent: true,
      },
    );
    const clients = await persistence.clients.listActiveOidcClients();
    assert.equal(clients.length, 1);
    assert.equal(clients[0]?.clientId, "demo-site");
    assert.equal(clients[0]?.allowRefreshTokenForPublicClient, false);
    assert.deepEqual(
      await persistence.clients.listActiveOidcClientRedirectUris(),
      ["http://localhost:3002/demo/callback"],
    );

    let releaseLateIssue!: () => void;
    const revocationCommitted = new Promise<void>((r) => {
      releaseLateIssue = r;
    });
    const lateIssue = (async () => {
      await revocationCommitted;
      await persistence.artifacts.upsertArtifact(
        "AccessToken:late-token",
        "AccessToken",
        { clientId: "demo-site", accountId: "subj_demo" },
        120,
        1,
      );
    })();
    const afterRevocation =
      await persistence.clients.revokeOidcClientAuthorizations(
        "demo-site",
        1,
        now,
        {
          clientId: "demo-site",
          actorSubjectId: "subj_demo",
          action: "client.authorizations_revoked",
          changedFields: ["authorizations"],
          createdAt: now,
        },
        {
          actor: { subjectId: "subj_demo", isAdmin: true },
          projectId: "system",
          action: "revoke_authorizations",
        },
      );
    assert.ok(afterRevocation);
    releaseLateIssue();
    await lateIssue;
    assert.equal(
      await persistence.artifacts.findArtifact("AccessToken:late-token"),
      undefined,
    );
    await persistence.artifacts.upsertArtifact(
      "AccessToken:new-generation",
      "AccessToken",
      { clientId: "demo-site", accountId: "subj_demo" },
      120,
    );
    assert.ok(
      await persistence.artifacts.findArtifact("AccessToken:new-generation"),
    );

    const disabled = await persistence.clients.disableOidcClient(
      "demo-site",
      afterRevocation.client.version,
      now,
      [
        {
          clientId: "demo-site",
          actorSubjectId: "subj_demo",
          action: "client.emergency_disabled",
          changedFields: ["lifecycleStatus", "authorizations"],
          createdAt: now,
        },
      ],
      {
        actor: { subjectId: "subj_demo", isAdmin: true },
        projectId: "system",
        action: "disable_client",
      },
    );
    assert.ok(disabled);
    assert.deepEqual(
      await persistence.clients.listActiveOidcClientRedirectUris(),
      [],
    );
    assert.equal(
      await persistence.artifacts.findArtifact("AccessToken:new-generation"),
      undefined,
    );
    await persistence.artifacts.upsertArtifact(
      "AccessToken:after-disable",
      "AccessToken",
      { clientId: "demo-site", accountId: "subj_demo" },
      120,
      2,
    );
    assert.equal(
      await persistence.artifacts.findArtifact("AccessToken:after-disable"),
      undefined,
    );

    await persistence.artifacts.upsertArtifact(
      "AuthorizationCode:code-1",
      "AuthorizationCode",
      {
        uid: "uid-1",
        userCode: "uc-1",
        grantId: "grant-1",
        accountId: "subj_demo",
        value: "ok",
      },
      120,
    );
    await persistence.artifacts.upsertArtifact(
      "Session:session-1",
      "Session",
      { uid: "uid-1", accountId: "subj_demo", value: "session-payload" },
      120,
    );
    assert.equal(
      (await persistence.artifacts.findArtifact("AuthorizationCode:code-1"))?.[
        "value"
      ],
      "ok",
    );
    assert.equal(
      (await persistence.artifacts.findArtifactByUid("uid-1"))?.["value"],
      "ok",
    );
    assert.equal(
      (
        await persistence.artifacts.findArtifactByUid(
          "uid-1",
          "AuthorizationCode",
        )
      )?.["value"],
      "ok",
    );
    assert.equal(
      (await persistence.artifacts.findArtifactByUid("uid-1", "Session"))?.[
        "value"
      ],
      "session-payload",
    );
    assert.equal(
      (await persistence.artifacts.findArtifactByUserCode("uc-1"))?.["value"],
      "ok",
    );
    await persistence.artifacts.consumeArtifact("AuthorizationCode:code-1");
    assert.equal(
      typeof (
        await persistence.artifacts.findArtifact("AuthorizationCode:code-1")
      )?.["consumed"],
      "number",
    );
    await persistence.artifacts.revokeArtifactsByGrantId("grant-1");
    assert.equal(
      await persistence.artifacts.findArtifact("AuthorizationCode:code-1"),
      undefined,
    );

    await persistence.artifacts.saveInteractionLogin("uid-login", {
      principal: principal!,
      authTime: Math.floor(Date.now() / 1000),
    });
    assert.ok(await persistence.artifacts.getInteractionLogin("uid-login"));
    await persistence.artifacts.deleteInteractionLogin("uid-login");
    assert.equal(
      await persistence.artifacts.getInteractionLogin("uid-login"),
      undefined,
    );

    const encryptedPrivate = await persistence.signingKeys.encryptPrivateJwk({
      kty: "RSA",
      n: "n",
      e: "AQAB",
      d: "d",
    });
    await persistence.signingKeys.upsertSigningKey({
      kid: "kid-1",
      alg: "RS256",
      use: "sig",
      publicJwk: { kty: "RSA", n: "n", e: "AQAB" } as JsonWebKey,
      privateJwkCiphertext: encryptedPrivate,
      status: "active",
      createdAt: now,
      activatedAt: now,
    });
    assert.equal(
      (await persistence.signingKeys.listSigningKeys(["active"])).length,
      1,
    );
    const jwks = await persistence.signingKeys.loadPrivateSigningJwks([
      "active",
    ]);
    assert.equal(jwks.length, 1);
    assert.equal(jwks[0]?.kid, "kid-1");
  } finally {
    await persistence.runtime.close();
  }
});
