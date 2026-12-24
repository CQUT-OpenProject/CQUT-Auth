import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createAdapter } from "../src/oidc/adapter.js";
import type {
  ActiveOidcClientRecord,
  OidcArtifactRepository,
  OidcClientRepository,
} from "../src/persistence/contracts.js";
import { buildTestClientRecord } from "./oidc-op.helpers.js";

const mockAdapter = (
  findArtifactByUid: (
    uid: string,
    kind?: string,
  ) => Promise<Record<string, unknown> | undefined>,
  findOidcClient: (
    clientId: string,
  ) => Promise<ActiveOidcClientRecord | null> = async () => null,
) =>
  createAdapter({
    artifacts: { findArtifactByUid } as unknown as OidcArtifactRepository,
    clients: { findOidcClient } as OidcClientRepository,
  });

test("adapter findByUid requests uid with current model kind", async () => {
  const calls: Array<{ uid: string; kind: string | undefined }> = [];
  const Adapter = mockAdapter(async (uid, kind) => {
    calls.push({ uid, kind });
    return undefined;
  });
  await new Adapter("Session").findByUid("shared-uid");
  assert.deepEqual(calls, [{ uid: "shared-uid", kind: "Session" }]);
});

test("adapter findByUid returns undefined when payload kind mismatches current model", async () => {
  const Adapter = mockAdapter(async () => ({
    kind: "AuthorizationCode",
    uid: "shared-uid",
    value: "payload",
  }));
  assert.equal(await new Adapter("Session").findByUid("shared-uid"), undefined);
});

test("adapter findByUid returns payload when payload kind matches current model", async () => {
  const Adapter = mockAdapter(async () => ({
    kind: "Session",
    uid: "session-uid",
    value: "ok",
  }));
  assert.equal(
    (await new Adapter("Session").findByUid("session-uid"))?.["value"],
    "ok",
  );
});

test("adapter Client.find returns provider metadata for active client only", async () => {
  let enabled = true;
  const Adapter = mockAdapter(
    async () => undefined,
    async (clientId) =>
      clientId === "client-a" && enabled
        ? buildTestClientRecord("client-a", {
            clientSecretDigests: ["scrypt$test"],
            displayName: "Client A",
            createdBySubjectId: "subj_owner",
            activeRevisionId: 1,
            scopeWhitelist: ["openid", "profile"],
          })
        : null,
  );
  const clientAdapter = new Adapter("Client");
  const active = await clientAdapter.find("client-a");
  enabled = false;
  assert.equal(active?.["client_id"], "client-a");
  assert.equal(active?.["client_secret"], "placeholder:client-a");
  assert.equal(active?.["scope"], "openid profile");
  assert.equal(active?.["allowRefreshTokenForPublicClient"], false);
  assert.equal(await clientAdapter.find("client-a"), undefined);
  assert.equal(await clientAdapter.find("client-b"), undefined);
});
