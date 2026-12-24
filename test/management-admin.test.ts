import { test, vi } from "vite-plus/test";
import {
  assert,
  request,
  signedInAgent,
  withManagementApp,
} from "./management-api.helpers.js";

test("legacy email settings API has been removed", () =>
  withManagementApp(async ({ app }) => {
    for (const path of [
      "/api/management/settings/email",
      "/api/management/settings/email/audit-logs",
      "/api/management/settings/email/test",
    ]) {
      assert.equal((await request(app).get(path)).status, 404);
    }
  }));

test("runtime policy restart is admin-only and runs after the response", async () => {
  let restartRequests = 0;
  await withManagementApp(
    async ({ app }) => {
      const outsider = await signedInAgent(app, "restart-outsider");
      const path = "/api/management/settings/runtime-policy/restart";
      assert.equal((await outsider.post(path)).status, 403);
      assert.equal(restartRequests, 0);

      const admin = await signedInAgent(app, "admin-account");
      const accepted = await admin.post(path);
      assert.equal(accepted.status, 202);
      assert.deepEqual(accepted.body, { restarting: true });
      assert.equal(restartRequests, 1);
    },
    {},
    {
      seedAdmin: true,
      dependencies: {
        requestRestart: () => {
          restartRequests += 1;
        },
      },
    },
  );
});

test("liveness does not depend on dynamic client CSP lookup", () =>
  withManagementApp(async ({ app, state }) => {
    const lookup = vi.fn<() => Promise<string[]>>(async () => {
      throw new Error("database unavailable");
    });
    state.persistence.clients.listActiveOidcClientRedirectUris = lookup;
    assert.deepEqual((await request(app).get("/health/live")).body, {
      status: "live",
    });
    assert.equal(lookup.mock.calls.length, 0);
  }));
