import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { decorateClientFinder } from "../src/oidc/provider-internals.adapter.js";

test("oidc private adapter decorates dynamically loaded clients", async () => {
  const client = { clientId: "client-1" };
  const provider = {
    Client: {
      find: async (id: string) => (id === client.clientId ? client : undefined),
    },
  };
  decorateClientFinder(provider, (loaded) => {
    loaded.decorated = true;
  });
  assert.deepEqual(await provider.Client.find("client-1"), {
    clientId: "client-1",
    decorated: true,
  });
});
