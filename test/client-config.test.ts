import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { readConfig } from "../src/config.js";
import { createClientSecretDigest } from "../src/crypto.js";
import {
  initializeOidcClientsFromConfig,
  loadOidcClientsFromConfig,
} from "../src/oidc/client-config.js";
import { createPersistence } from "../src/persistence/persistence.js";
import { writeClientsConfigFile } from "./oidc-op.helpers.js";

let cachedDigest: Promise<string> | undefined;
const digest = () =>
  (cachedDigest ??= createClientSecretDigest("test-client-secret"));

const writeConfig = (clients: object[]) =>
  writeClientsConfigFile({ clients }, "oidc-client-config-");

const load = (clients: object[], appEnv = "test") =>
  loadOidcClientsFromConfig({
    appEnv,
    oidcClientsConfigPath: writeConfig(clients),
  });

const baseWeb = async (extra: Record<string, unknown> = {}) => ({
  clientId: "site-a",
  clientSecretDigest: await digest(),
  redirectUris: ["http://localhost:3002/callback"],
  postLogoutRedirectUris: ["http://localhost:3002/logout"],
  ...extra,
});

const basePublic = (extra: Record<string, unknown> = {}) => ({
  clientId: "public-site",
  tokenEndpointAuthMethod: "none",
  redirectUris: ["http://localhost:3002/callback"],
  postLogoutRedirectUris: ["http://localhost:3002/logout"],
  ...extra,
});

test("loadOidcClientsFromConfig applies defaults for minimal client config", async () => {
  const clients = await load([await baseWeb()]);
  assert.equal(clients.length, 1);
  assert.equal(clients[0]?.clientId, "site-a");
  assert.equal(clients[0]?.tokenEndpointAuthMethod, "client_secret_basic");
  assert.deepEqual(clients[0]?.grantTypes, [
    "authorization_code",
    "refresh_token",
  ]);
  assert.deepEqual(clients[0]?.scopeWhitelist, ["openid", "profile"]);
  assert.deepEqual(clients[0]?.responseTypes, ["code"]);
  assert.equal(clients[0]?.requirePkce, true);
  assert.equal(clients[0]?.allowRefreshTokenForPublicClient, false);
  assert.equal(clients[0]?.autoConsent, false);
  assert.equal(clients[0]?.lifecycleStatus, "active");
});

test("loadOidcClientsFromConfig applies safer defaults for public client config", async () => {
  const clients = await load([basePublic()]);
  assert.equal(clients.length, 1);
  assert.equal(clients[0]?.tokenEndpointAuthMethod, "none");
  assert.deepEqual(clients[0]?.grantTypes, ["authorization_code"]);
  assert.deepEqual(clients[0]?.scopeWhitelist, ["openid", "profile"]);
  assert.equal(clients[0]?.allowRefreshTokenForPublicClient, false);
  assert.equal(clients[0]?.requirePkce, true);
});

test("loadOidcClientsFromConfig allows disabling PKCE for web clients", async () => {
  const clients = await load([
    await baseWeb({ clientId: "legacy-web", requirePkce: false }),
  ]);
  assert.equal(clients.length, 1);
  assert.equal(clients[0]?.clientType, "web");
  assert.equal(clients[0]?.requirePkce, false);
});

test.each<[string, () => Promise<object[]>, RegExp, string?]>([
  [
    "rejects disabling PKCE for SPA clients",
    async () => [basePublic({ requirePkce: false })],
    /SPA clients must keep PKCE enabled/,
  ],
  [
    "rejects refresh tokens for SPA clients",
    async () => [
      basePublic({
        grantTypes: ["authorization_code", "refresh_token"],
        scopeWhitelist: ["openid", "profile", "offline_access"],
      }),
    ],
    /SPA clients cannot request offline_access/,
  ],
  [
    "rejects SPA refresh tokens even when legacy confirmation is present",
    async () => [
      basePublic({
        grantTypes: ["authorization_code", "refresh_token"],
        scopeWhitelist: ["openid", "profile", "offline_access"],
        allowRefreshTokenForPublicClient: true,
      }),
    ],
    /SPA clients cannot request offline_access/,
  ],
  [
    "requires the openid scope",
    async () => [
      await baseWeb({
        clientId: "site-without-openid",
        scopeWhitelist: ["profile"],
      }),
    ],
    /scopeWhitelist must include openid/,
  ],
  [
    "rejects duplicate clientId",
    async () => [
      await baseWeb(),
      await baseWeb({
        redirectUris: ["http://localhost:3003/callback"],
        postLogoutRedirectUris: ["http://localhost:3003/logout"],
      }),
    ],
    /duplicate oidc client clientId/,
  ],
  [
    "rejects non-https redirect outside test",
    async () => [
      await baseWeb({
        postLogoutRedirectUris: ["https://site-a.example.com/logout"],
      }),
    ],
    /redirectUris must use https:\/\//,
    "production",
  ],
])("loadOidcClientsFromConfig %s", async (_label, build, pattern, appEnv) => {
  const clients = await build();
  await assert.rejects(() => load(clients, appEnv), pattern);
});

test("loadOidcClientsFromConfig allows missing or empty bootstrap config", async () => {
  assert.deepEqual(
    await loadOidcClientsFromConfig({
      appEnv: "test",
      oidcClientsConfigPath: "/tmp/non-existent-oidc-clients.json",
    }),
    [],
  );
  assert.deepEqual(await load([]), []);
});

test("initializeOidcClientsFromConfig inserts configured client records", async () => {
  const config = readConfig({
    APP_ENV: "test",
    OIDC_KEY_ENCRYPTION_SECRET: "test-oidc-key-secret",
    OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-oidc-artifact-secret",
    OIDC_CLIENTS_CONFIG_PATH: writeConfig([await baseWeb()]),
    OIDC_ARTIFACT_CLEANUP_ENABLED: "true",
  });
  const modules = await createPersistence(config);
  try {
    await initializeOidcClientsFromConfig(modules.clients, config);
    const activeClients = await modules.clients.listActiveOidcClients();
    assert.equal(activeClients.length, 1);
    assert.equal(activeClients[0]?.clientId, "site-a");
    assert.equal(activeClients[0]?.allowRefreshTokenForPublicClient, false);
  } finally {
    await modules.runtime.close();
  }
});

test("client config initialization skips file access and never overwrites a non-empty store", async () => {
  const config = readConfig({
    APP_ENV: "test",
    OIDC_KEY_ENCRYPTION_SECRET: "test-oidc-key-secret",
    OIDC_ARTIFACT_ENCRYPTION_SECRET: "test-oidc-artifact-secret",
    OIDC_CLIENTS_CONFIG_PATH: writeConfig([
      await baseWeb({ displayName: "Original name" }),
    ]),
  });
  const modules = await createPersistence(config);
  try {
    assert.deepEqual(
      await initializeOidcClientsFromConfig(modules.clients, config),
      { imported: true, count: 1 },
    );
    assert.deepEqual(
      await initializeOidcClientsFromConfig(modules.clients, {
        appEnv: "test",
        oidcClientsConfigPath: "/definitely/missing/clients.json",
      }),
      { imported: false, count: 0 },
    );
    assert.equal(
      (await modules.clients.findOidcClient("site-a"))?.displayName,
      "Original name",
    );
  } finally {
    await modules.runtime.close();
  }
});
