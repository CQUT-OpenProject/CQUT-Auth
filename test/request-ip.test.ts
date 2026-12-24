import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { resolveTrustedRequestIp } from "../src/request-ip.js";

const resolve = (
  trustedProxyCidrs: string[],
  remoteAddress: string,
  xff?: string,
  trustProxyHops = 1,
) =>
  resolveTrustedRequestIp(
    { trustProxyHops, trustedProxyCidrs },
    { headers: xff ? { "x-forwarded-for": xff } : {}, remoteAddress },
  );

test("resolveTrustedRequestIp trusts forwarded-for only from configured proxy cidrs", () => {
  const cidrs = ["127.0.0.1/32", "10.0.0.0/8", "::1/128"];
  assert.equal(resolve(cidrs, "127.0.0.1", "198.51.100.10"), "198.51.100.10");
  assert.equal(
    resolve(cidrs, "203.0.113.250", "198.51.100.10"),
    "203.0.113.250",
  );
  assert.equal(resolve(cidrs, "127.0.0.1", "not-an-ip"), "127.0.0.1");
});

test("resolveTrustedRequestIp still uses the configured trusted hop", () => {
  assert.equal(
    resolve(["127.0.0.1/32"], "127.0.0.1", "203.0.113.1, 198.51.100.50"),
    "198.51.100.50",
  );
});

test("resolveTrustedRequestIp supports ipv6 trusted proxy cidrs", () => {
  assert.equal(
    resolve(["::1/128", "fc00::/7"], "::1", "198.51.100.20"),
    "198.51.100.20",
  );
});

test("resolveTrustedRequestIp canonicalizes ipv4-mapped addresses for rate-limit keys", () => {
  assert.equal(
    resolve(["127.0.0.1/32"], "127.0.0.1", "::ffff:198.51.100.10"),
    "198.51.100.10",
  );
  assert.equal(resolve([], "::ffff:127.0.0.1", undefined, 0), "127.0.0.1");
});
