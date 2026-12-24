import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import type { StaticConfig } from "../src/config.js";
import {
  RateLimitService,
  RateLimitUnavailableError,
} from "../src/persistence/rate-limit.service.js";

async function withLimiter(
  overrides: Partial<StaticConfig>,
  fn: (service: RateLimitService) => Promise<void>,
) {
  const service = new RateLimitService({
    redisUrl: undefined,
    rateLimitFailClosed: false,
    rateLimitMemoryMaxKeys: 2,
    rateLimitMemoryCleanupIntervalSeconds: 3600,
    ...overrides,
  } as unknown as StaticConfig);
  await service.init();
  try {
    await fn(service);
  } finally {
    await service.close();
  }
}

test("memory fallback evicts oldest key when capacity is exceeded on new insert", () =>
  withLimiter({ rateLimitMemoryMaxKeys: 2 }, async (service) => {
    await service.consume("key-1", 10, 60);
    await service.consume("key-2", 10, 60);
    await service.consume("key-3", 10, 60);
    assert.equal((await service.consume("key-2", 1, 60)).allowed, false);
    assert.equal((await service.consume("key-1", 1, 60)).allowed, true);
  }));

test("memory fallback preserves accumulated counters over single-hit probes during eviction", () =>
  withLimiter({ rateLimitMemoryMaxKeys: 2 }, async (service) => {
    await service.consume("key-1", 10, 60);
    await service.consume("key-1", 10, 60);
    await service.consume("key-2", 10, 60);
    await service.consume("key-3", 10, 60);
    assert.equal((await service.consume("key-1", 2, 60)).allowed, false);
    assert.equal((await service.consume("key-2", 1, 60)).allowed, true);
  }));

test("expired counters and FIFO eviction can coexist without stale key retention", () =>
  withLimiter({ rateLimitMemoryMaxKeys: 1 }, async (service) => {
    const originalNow = Date.now;
    let now = 10_000;
    Date.now = () => now;
    try {
      await service.consume("expired", 10, 1);
      now = 12_500;
      await service.consume("live", 10, 60);
      assert.equal((await service.consume("live", 1, 60)).allowed, false);
      assert.equal((await service.consume("expired", 1, 60)).allowed, true);
    } finally {
      Date.now = originalNow;
    }
  }));

test("fail-closed mode throws RateLimitUnavailableError when redis is unavailable", () =>
  withLimiter(
    { rateLimitFailClosed: true, redisUrl: undefined },
    async (service) => {
      await assert.rejects(
        () => service.consume("key-1", 10, 60),
        RateLimitUnavailableError,
      );
      assert.equal(await service.checkReadiness(), false);
    },
  ));
