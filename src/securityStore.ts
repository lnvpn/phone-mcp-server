import { Redis } from "ioredis";

export interface SecurityStore {
  useNonce(clientId: string, nonce: string, ttlSec: number): Promise<boolean>;
  consumeRateLimit(
    clientId: string,
    maxPerMinute: number,
  ): Promise<{ allowed: boolean; remaining: number }>;
}

class InMemorySecurityStore implements SecurityStore {
  private readonly nonces = new Map<string, number>();
  private readonly minuteCounts = new Map<string, number>();

  async useNonce(clientId: string, nonce: string, ttlSec: number): Promise<boolean> {
    const key = `${clientId}:${nonce}`;
    const now = Date.now();

    this.cleanup(now);
    if (this.nonces.has(key)) {
      return false;
    }

    this.nonces.set(key, now + ttlSec * 1000);
    return true;
  }

  async consumeRateLimit(
    clientId: string,
    maxPerMinute: number,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const minuteBucket = Math.floor(Date.now() / 60000);
    const key = `${clientId}:${minuteBucket}`;
    const count = (this.minuteCounts.get(key) || 0) + 1;
    this.minuteCounts.set(key, count);

    const allowed = count <= maxPerMinute;
    return { allowed, remaining: Math.max(0, maxPerMinute - count) };
  }

  private cleanup(now: number): void {
    for (const [key, expiresAt] of this.nonces.entries()) {
      if (expiresAt <= now) {
        this.nonces.delete(key);
      }
    }
    const currentMinute = Math.floor(now / 60000);
    for (const key of this.minuteCounts.keys()) {
      const minute = Number(key.split(":").pop());
      if (!Number.isFinite(minute) || minute < currentMinute - 1) {
        this.minuteCounts.delete(key);
      }
    }
  }
}

class RedisSecurityStore implements SecurityStore {
  constructor(private readonly redis: Redis) {}

  async useNonce(clientId: string, nonce: string, ttlSec: number): Promise<boolean> {
    const key = `mcp:nonce:${clientId}:${nonce}`;
    const result = await this.redis.set(key, "1", "EX", ttlSec, "NX");
    return result === "OK";
  }

  async consumeRateLimit(
    clientId: string,
    maxPerMinute: number,
  ): Promise<{ allowed: boolean; remaining: number }> {
    const minuteBucket = Math.floor(Date.now() / 60000);
    const key = `mcp:rl:${clientId}:${minuteBucket}`;
    const count = await this.redis.incr(key);
    if (count === 1) {
      await this.redis.expire(key, 70);
    }
    const allowed = count <= maxPerMinute;
    return { allowed, remaining: Math.max(0, maxPerMinute - count) };
  }
}

export function createSecurityStore(redisUrl?: string): SecurityStore {
  if (!redisUrl) {
    return new InMemorySecurityStore();
  }

  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
  });

  redis.on("error", (error: unknown) => {
    console.error("[security-store] redis error", error);
  });

  return new RedisSecurityStore(redis);
}
