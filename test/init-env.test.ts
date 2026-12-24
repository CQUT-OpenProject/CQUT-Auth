import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "vite-plus/test";

test.each(["constructor", "__proto__"])(
  "init-env rejects inherited profile name %s before printing secrets",
  (profile) => {
    const result = spawnSync(
      process.execPath,
      ["scripts/init-env.mjs", "--profile", profile, "--stdout"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--profile must be one of/);
    assert.equal(result.stdout.length, 0);
  },
);
