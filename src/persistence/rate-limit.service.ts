import Redis from "ioredis";
import type { StaticConfig } from "../config.js";
import { sha256 } from "../utils.js";

type MemoryCounter = { count: number; expiresAt: number };
export type RateLimitDecision = { allowed: boolean; retryAfterSeconds: number };
type RateLimitMode = "redis" | "memory" | "fail-closed";

export class RateLimitUnavailableError extends Error {
  constructor(message = "rate limit backend unavailable") {
    super(message);
  }
}

// Shared key space between OIDC interaction login and management/agent login.
export function loginRateLimitKeys(
  stage: "attempt" | "failure",
  account: string,
  ip: string,
) {
  const prefix = `oidc:login:${stage}`;
  const hash = sha256(account);
  return [
    `${prefix}:account:${hash}`,
    `${prefix}:ip:${ip}`,
    `${prefix}:account-ip:${hash}:${ip}`,
  ];
}

export async function consumeRateLimitChecks(
  svc: RateLimitService,
  checks: Array<{ key: string; max: number; windowSeconds: number }>,
): Promise<{
  decision: RateLimitDecision | undefined;
  consumedKeys: string[];
}> {
  const consumedKeys: string[] = [];
  try {
    for (const c of checks) {
      const decision = await svc.consume(c.key, c.max, c.windowSeconds);
      consumedKeys.push(c.key);
      if (!decision.allowed) {
        await resetRateLimitKeys(svc, consumedKeys.slice(0, -1));
        return { decision, consumedKeys: [] };
      }
    }
    return { decision: undefined, consumedKeys };
  } catch (error) {
    await resetRateLimitKeys(svc, consumedKeys).catch((e) => {
      if (!(e instanceof RateLimitUnavailableError)) throw e;
    });
    throw error;
  }
}

export async function resetRateLimitKeys(
  svc: RateLimitService,
  keys: string[],
) {
  if (!keys.length) return;
  await Promise.all(
    keys.map((k) =>
      svc.reset(k).catch((e) => {
        if (!(e instanceof RateLimitUnavailableError)) throw e;
      }),
    ),
  );
}

const INCR_EXPIRE_LUA =
  'local c = redis.call("INCR", KEYS[1]); if c == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end; return { c, redis.call("TTL", KEYS[1]) }';

export class RateLimitService {
  private readonly memory = new Map<string, MemoryCounter>();
  private redis: Redis | undefined;
  private mode: RateLimitMode = "memory";
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly config: StaticConfig) {}

  async init() {
    if (!this.config.redisUrl) {
      this.enterFallback(
        this.config.rateLimitFailClosed
          ? "redis unavailable for oidc rate limiting, entering fail-closed mode: REDIS_URL is not configured"
          : undefined,
      );
      return;
    }
    try {
      this.redis = new Redis(this.config.redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
      });
      this.redis.on("error", () => undefined);
      await this.redis.connect();
      await this.redis.ping();
      this.mode = "redis";
    } catch (error) {
      this.redis?.disconnect(false);
      this.redis = undefined;
      const reason = error instanceof Error ? error.message : "unknown error";
      this.enterFallback(
        `redis unavailable for oidc rate limiting, ${this.config.rateLimitFailClosed ? "entering fail-closed mode" : "falling back to memory"}: ${reason}`,
      );
    }
  }

  async consume(
    key: string,
    max: number,
    windowSeconds: number,
  ): Promise<RateLimitDecision> {
    if (this.mode === "redis" && this.redis) {
      try {
        const [count, ttl] = (await this.redis.eval(
          INCR_EXPIRE_LUA,
          1,
          key,
          windowSeconds,
        )) as [number | string, number | string];
        return {
          allowed: Number(count) <= max,
          retryAfterSeconds: Math.max(1, Number(ttl)),
        };
      } catch (error) {
        this.enterFallback(
          `redis rate limiting unavailable during consume: ${error instanceof Error ? error.message : "unknown error"}`,
        );
      }
    }
    if (this.mode === "fail-closed") throw new RateLimitUnavailableError();

    const now = Date.now();
    const cur = this.memory.get(key);
    if (!cur || cur.expiresAt <= now) {
      if (cur) this.memory.delete(key);
      this.memory.set(key, { count: 1, expiresAt: now + windowSeconds * 1000 });
      this.evictIfOverCapacity();
      return { allowed: true, retryAfterSeconds: windowSeconds };
    }
    cur.count += 1;
    this.evictIfOverCapacity();
    return {
      allowed: cur.count <= max,
      retryAfterSeconds: Math.max(1, Math.ceil((cur.expiresAt - now) / 1000)),
    };
  }

  async reset(key: string) {
    if (this.mode === "redis" && this.redis) {
      await this.redis.del(key);
      return;
    }
    if (this.mode === "fail-closed") throw new RateLimitUnavailableError();
    this.memory.delete(key);
  }

  async checkReadiness() {
    if (this.mode === "fail-closed") return false;
    if (!this.redis || this.mode !== "redis") return true;
    try {
      await this.redis.ping();
      return true;
    } catch {
      return false;
    }
  }

  async close() {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
    this.redis?.disconnect(false);
    this.redis = undefined;
  }

  private enterFallback(warning?: string) {
    if (warning) console.warn(warning);
    if (this.config.rateLimitFailClosed) {
      this.mode = "fail-closed";
      this.memory.clear();
      return;
    }
    this.mode = "memory";
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => {
        this.pruneExpired(Date.now());
        this.evictIfOverCapacity();
      }, this.config.rateLimitMemoryCleanupIntervalSeconds * 1000);
      this.cleanupTimer.unref?.();
    }
  }

  private pruneExpired(now: number) {
    for (const [k, c] of this.memory)
      if (c.expiresAt <= now) this.memory.delete(k);
  }

  private evictIfOverCapacity() {
    if (this.memory.size <= this.config.rateLimitMemoryMaxKeys) return;
    this.pruneExpired(Date.now());
    let rem = this.memory.size - this.config.rateLimitMemoryMaxKeys;
    if (rem <= 0) return;
    for (const [k, c] of this.memory) {
      if (c.count <= 1) {
        this.memory.delete(k);
        if (--rem <= 0) return;
      }
    }
    for (const k of this.memory.keys()) {
      this.memory.delete(k);
      if (--rem <= 0) break;
    }
  }
}
