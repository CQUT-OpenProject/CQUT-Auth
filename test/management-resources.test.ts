import { test } from "vite-plus/test";
import {
  assert,
  input,
  request,
  signedInAgent,
  withManagementApp,
} from "./management-api.helpers.js";

const PROJECTS = "/api/management/projects";
const SYS_CLIENTS = `${PROJECTS}/system/clients`;

test("management API activates clients and revisions immediately", () =>
  withManagementApp(
    async ({ app }) => {
      const admin = await signedInAgent(app, "admin-account");
      const created = await admin.post(SYS_CLIENTS, input);
      assert.equal(created.status, 201);
      assert.equal(created.body.client.lifecycleStatus, "active");
      assert.equal(created.body.client.activeRevision.status, "approved");
      assert.equal(created.body.client.proposedRevision, null);
      assert.equal(typeof created.body.clientSecret, "string");
      assert.equal("clientSecretDigest" in created.body.client, false);

      const clientId = created.body.client.clientId as string;
      const base = `${SYS_CLIENTS}/${clientId}`;
      assert.equal(
        (
          await admin.patch(base, {
            clientVersion: created.body.client.clientVersion,
            clientType: "spa",
          })
        ).status,
        400,
      );

      const auth = {
        client_id: clientId,
        response_type: "code",
        scope: "openid profile",
        state: "revision-state",
        nonce: "revision-nonce",
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256",
      };
      const live1 = await request(app)
        .get("/auth")
        .query({ ...auth, redirect_uri: input.redirectUris[0] });
      assert.ok(live1.status === 302 || live1.status === 303);

      const newUri = "http://localhost:3004/new-callback";
      const updated = await admin.put(`${base}/revision`, {
        redirectUris: [newUri],
        scopeWhitelist: ["openid", "profile", "email"],
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.body.client.proposedRevision, null);
      assert.deepEqual(updated.body.client.activeRevision.redirectUris, [
        newUri,
      ]);
      const live2 = await request(app)
        .get("/auth")
        .query({ ...auth, redirect_uri: newUri });
      assert.ok(live2.status === 302 || live2.status === 303);
      assert.equal(
        (
          await request(app)
            .get("/auth")
            .query({ ...auth, redirect_uri: input.redirectUris[0] })
        ).status,
        400,
      );

      const outsider = await signedInAgent(app, "other-account");
      assert.equal((await outsider.get(base)).status, 404);
    },
    {},
    { seedAdmin: true },
  ));

test("project API enforces roles, last-owner protection, and immediate removal", () =>
  withManagementApp(async ({ app }) => {
    const owner = await signedInAgent(app, "project-owner");
    const maintainer = await signedInAgent(app, "project-maintainer");
    const viewer = await signedInAgent(app, "project-viewer");
    const outsider = await signedInAgent(app, "project-outsider");

    const created = await owner.post(PROJECTS, {
      name: "API Project",
      description: "",
    });
    assert.equal(created.status, 201);
    const pBase = `${PROJECTS}/${created.body.project.projectId}`;
    let version = created.body.project.version as number;

    const addMaint = await owner.post(`${pBase}/members`, {
      subjectId: maintainer.subjectId,
      role: "maintainer",
      expectedProjectVersion: version,
    });
    assert.equal(addMaint.status, 201);
    version = addMaint.body.project.version;
    version = (
      await owner.post(`${pBase}/members`, {
        subjectId: viewer.subjectId,
        role: "viewer",
        expectedProjectVersion: version,
      })
    ).body.project.version;

    const spa = { ...input, clientType: "spa" };
    const client = await maintainer.post(`${pBase}/clients`, spa);
    assert.equal(client.status, 201);
    const cUrl = `${pBase}/clients/${client.body.client.clientId}`;
    assert.equal((await viewer.get(cUrl)).status, 200);
    assert.equal((await viewer.post(`${pBase}/clients`, spa)).status, 403);
    assert.equal((await outsider.get(cUrl)).status, 404);

    const removed = await owner.del(
      `${pBase}/members/${maintainer.subjectId}`,
      {
        expectedProjectVersion: version,
      },
    );
    assert.equal(removed.status, 200);
    assert.equal((await maintainer.get(cUrl)).status, 404);

    const lastOwner = await owner.del(`${pBase}/members/${owner.subjectId}`, {
      expectedProjectVersion: removed.body.project.version,
    });
    assert.equal(lastOwner.status, 409);
    assert.equal(lastOwner.body.error, "last_owner_required");
  }));

test("management API rotates secrets and isolates authorization revocation", () =>
  withManagementApp(
    async ({ app, state }) => {
      const admin = await signedInAgent(app, "admin-account");
      const created = await admin.post(SYS_CLIENTS, input);
      const clientId = created.body.client.clientId as string;
      const base = `${SYS_CLIENTS}/${clientId}`;
      const v0 = created.body.client.clientVersion;
      assert.equal(created.body.client.secrets.length, 1);
      assert.equal("secretDigest" in created.body.client.secrets[0], false);

      assert.equal(
        (
          await admin.agent
            .post(`${base}/secrets/rotate`)
            .send({ clientVersion: v0 })
        ).status,
        400,
      );
      assert.equal(
        (
          await admin.post(`${base}/secrets/rotate`, {
            clientVersion: v0,
            clientSecretDigest: "scrypt$submitted",
          })
        ).status,
        400,
      );
      const outsider = await signedInAgent(app, "secret-outsider");
      assert.equal(
        (await outsider.post(`${base}/secrets/rotate`, { clientVersion: v0 }))
          .status,
        404,
      );

      const rotated = await admin.post(`${base}/secrets/rotate`, {
        clientVersion: v0,
        gracePeriodSeconds: 60,
      });
      assert.equal(rotated.status, 201);
      assert.equal(typeof rotated.body.secret.value, "string");
      assert.equal(rotated.body.client.secrets.length, 2);

      const retiring = rotated.body.client.secrets.find(
        (s: { status: string }) => s.status === "retiring",
      );
      const revokePath = `${base}/secrets/${retiring.secretId}/revoke`;
      assert.equal(
        (
          await admin.post(revokePath, {
            clientVersion: v0,
            secretVersion: retiring.version,
          })
        ).status,
        409,
      );
      const revoked = await admin.post(revokePath, {
        clientVersion: rotated.body.client.clientVersion,
        secretVersion: retiring.version,
      });
      assert.equal(revoked.status, 200);
      assert.equal(
        revoked.body.client.secrets.find(
          (s: { secretId: string }) => s.secretId === retiring.secretId,
        ).status,
        "revoked",
      );

      for (const [id, kind, cid, val] of [
        ["Grant:owned", "Grant", clientId, "owned"],
        ["Grant:other", "Grant", "bootstrap-site", "other"],
        ["Session:shared", "Session", clientId, "session"],
      ] as const) {
        await state.persistence.artifacts.upsertArtifact(
          id,
          kind,
          { clientId: cid, value: val },
          120,
        );
      }
      const authRevoked = await admin.post(`${base}/authorizations/revoke`, {
        clientVersion: revoked.body.client.clientVersion,
      });
      assert.equal(authRevoked.status, 200);
      assert.equal(
        await state.persistence.artifacts.findArtifact("Grant:owned"),
        undefined,
      );
      assert.ok(await state.persistence.artifacts.findArtifact("Grant:other"));
      assert.ok(
        await state.persistence.artifacts.findArtifact("Session:shared"),
      );

      const disabled = await admin.post(`${base}/disable`, {
        clientVersion: authRevoked.body.client.clientVersion,
      });
      assert.equal(disabled.status, 200);
      assert.equal(disabled.body.client.lifecycleStatus, "disabled");
      assert.ok(
        disabled.body.client.secrets.every(
          (s: { status: string }) => s.status === "revoked",
        ),
      );
      const audits = JSON.stringify(
        await state.persistence.clients.listOidcClientAuditLogs(clientId),
      );
      assert.equal(audits.includes(rotated.body.secret.value), false);
      assert.equal(audits.includes("scrypt$"), false);
    },
    {},
    { seedAdmin: true },
  ));

test("management API rate limits repeated zero-grace secret rotation", () =>
  withManagementApp(
    async ({ app }) => {
      const admin = await signedInAgent(app, "admin-account");
      const created = await admin.post(SYS_CLIENTS, input);
      const path = `${SYS_CLIENTS}/${created.body.client.clientId}/secrets/rotate`;
      const first = await admin.post(path, {
        clientVersion: created.body.client.clientVersion,
        gracePeriodSeconds: 0,
      });
      assert.equal(first.status, 201);
      const blocked = await admin.post(path, {
        clientVersion: first.body.client.clientVersion,
        gracePeriodSeconds: 0,
      });
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers["retry-after"], "3600");
    },
    {
      OIDC_CLIENT_SECRET_ROTATE_RATE_LIMIT_SUBJECT_MAX: "10",
      OIDC_CLIENT_SECRET_ROTATE_RATE_LIMIT_CLIENT_MAX: "1",
      OIDC_CLIENT_SECRET_ROTATE_RATE_LIMIT_IP_MAX: "10",
      OIDC_CLIENT_SECRET_ROTATE_RATE_LIMIT_WINDOW_SECONDS: "3600",
      OIDC_CLIENT_SECRET_ROTATE_MINIMUM_INTERVAL_SECONDS: "0",
    },
    { seedAdmin: true },
  ));

const projQuotaBase = {
  OIDC_MANAGEMENT_PROJECT_QUOTA_ADMIN_EXEMPT: "false",
  OIDC_MANAGEMENT_PROJECT_MAX_ACTIVE_PER_SUBJECT: "10",
};

test.each<[string, NodeJS.ProcessEnv, string, object, object, number, string?]>(
  [
    [
      "rate limits client creation by subject",
      { OIDC_MANAGEMENT_CLIENT_CREATE_RATE_LIMIT_SUBJECT_MAX: "1" },
      SYS_CLIENTS,
      input,
      input,
      429,
    ],
    [
      "rate limits project creation by subject",
      {
        ...projQuotaBase,
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_SUBJECT_MAX: "1",
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_IP_MAX: "10",
      },
      PROJECTS,
      { name: "First", description: "" },
      { name: "Second", description: "" },
      429,
    ],
    [
      "rate limits project creation by source IP",
      {
        ...projQuotaBase,
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_SUBJECT_MAX: "5",
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_IP_MAX: "1",
      },
      PROJECTS,
      { name: "First", description: "" },
      { name: "Second", description: "" },
      429,
    ],
    [
      "enforces active project quota",
      {
        ...projQuotaBase,
        OIDC_MANAGEMENT_PROJECT_MAX_ACTIVE_PER_SUBJECT: "1",
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_SUBJECT_MAX: "5",
        OIDC_MANAGEMENT_PROJECT_CREATE_RATE_LIMIT_IP_MAX: "5",
      },
      PROJECTS,
      { name: "Only", description: "" },
      { name: "Too many", description: "" },
      409,
      "project_quota_exceeded",
    ],
    [
      "rate limits client creation by source IP",
      {
        OIDC_MANAGEMENT_CLIENT_CREATE_RATE_LIMIT_SUBJECT_MAX: "5",
        OIDC_MANAGEMENT_CLIENT_CREATE_RATE_LIMIT_IP_MAX: "1",
      },
      SYS_CLIENTS,
      input,
      input,
      429,
    ],
  ],
)("management API %s", (_l, env, path, b1, b2, status, err) =>
  withManagementApp(
    async ({ app }) => {
      const admin = await signedInAgent(app, "admin-account");
      assert.equal((await admin.post(path, b1)).status, 201);
      const limited = await admin.post(path, b2);
      assert.equal(limited.status, status);
      if (status === 429) assert.ok(limited.headers["retry-after"]);
      if (err) assert.equal(limited.body.error, err);
    },
    env,
    { seedAdmin: true },
  ),
);
