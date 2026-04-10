import { z } from "zod";

const clientConfigSchema = z.object({
  secret: z.string().min(16),
  allowedTools: z.array(z.string()).min(1),
  rateLimitPerMinute: z.number().int().positive().default(60),
});

const clientsSchema = z.record(z.string(), clientConfigSchema);

export interface ClientConfig {
  secret: string;
  allowedTools: Set<string>;
  rateLimitPerMinute: number;
}

export interface AppConfig {
  authMode: "hmac" | "open";
  host: string;
  port: number;
  phoneApiBaseUrl: string;
  phoneApiTimeoutMs: number;
  allowedSkewMs: number;
  nonceTtlSec: number;
  redisUrl?: string;
  clients: Map<string, ClientConfig>;
}

function parseNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${name}: expected positive number`);
  }
  return value;
}

function parseClients(): Map<string, ClientConfig> {
  const raw = process.env.MCP_CLIENTS_JSON;
  if (!raw) {
    throw new Error("MCP_CLIENTS_JSON is required");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MCP_CLIENTS_JSON is not valid JSON");
  }

  const validated = clientsSchema.parse(parsed);
  const map = new Map<string, ClientConfig>();
  for (const [clientId, cfg] of Object.entries(validated)) {
    map.set(clientId, {
      secret: cfg.secret,
      allowedTools: new Set(cfg.allowedTools),
      rateLimitPerMinute: cfg.rateLimitPerMinute,
    });
  }
  return map;
}

function parseAuthMode(): "hmac" | "open" {
  const raw = (process.env.MCP_AUTH_MODE || "hmac").toLowerCase();
  if (raw === "hmac" || raw === "open") {
    return raw;
  }
  throw new Error("MCP_AUTH_MODE must be 'hmac' or 'open'");
}

export function loadConfig(): AppConfig {
  const phoneApiBaseUrl = process.env.PHONE_API_BASE_URL;
  if (!phoneApiBaseUrl) {
    throw new Error("PHONE_API_BASE_URL is required");
  }

  const authMode = parseAuthMode();

  return {
    authMode,
    host: process.env.HOST || "127.0.0.1",
    port: parseNumberEnv("PORT", 4100),
    phoneApiBaseUrl,
    phoneApiTimeoutMs: parseNumberEnv("PHONE_API_TIMEOUT_MS", 15000),
    allowedSkewMs: parseNumberEnv("HMAC_ALLOWED_SKEW_MS", 300000),
    nonceTtlSec: parseNumberEnv("NONCE_TTL_SEC", 600),
    redisUrl: process.env.REDIS_URL,
    clients: authMode === "hmac" ? parseClients() : new Map(),
  };
}
