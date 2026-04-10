import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AppConfig } from "./config.js";
import type { SecurityStore } from "./securityStore.js";

const TOOL_CALL_METHOD = "tools/call";

interface AuthContext {
  clientId: string;
  allowedTools: Set<string>;
  rateLimitPerMinute: number;
}

declare module "express-serve-static-core" {
  interface Request {
    authContext?: AuthContext;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

function getHeader(req: Request, name: string): string | null {
  const value = req.header(name);
  return value ? value.trim() : null;
}

function fail(res: Response, code: number, message: string): void {
  res.status(code).json({
    jsonrpc: "2.0",
    error: { code: -32001, message },
    id: null,
  });
}

function checkToolPermission(req: Request, allowedTools: Set<string>): boolean {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || body.method !== TOOL_CALL_METHOD) {
    return true;
  }
  const params = body.params as Record<string, unknown> | undefined;
  const requestedTool = params?.name;
  if (typeof requestedTool !== "string") {
    return false;
  }
  return allowedTools.has(requestedTool);
}

function safeEqualHex(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "hex");
  const bBuf = Buffer.from(b, "hex");
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function createHmacMiddleware(config: AppConfig, store: SecurityStore) {
  return async function hmacMiddleware(req: Request, res: Response, next: NextFunction) {
    try {
      const clientId = getHeader(req, "X-Client-Id");
      const timestampRaw = getHeader(req, "X-Timestamp");
      const nonce = getHeader(req, "X-Nonce");
      const bodyHash = getHeader(req, "X-Body-SHA256");
      const signatureRaw = getHeader(req, "X-Signature");

      if (!clientId || !timestampRaw || !nonce || !bodyHash || !signatureRaw) {
        return fail(res, 401, "Missing required auth headers");
      }

      const client = config.clients.get(clientId);
      if (!client) {
        return fail(res, 401, "Unknown client");
      }

      const timestamp = Number(timestampRaw);
      if (!Number.isFinite(timestamp)) {
        return fail(res, 401, "Invalid timestamp");
      }

      const skew = Math.abs(Date.now() - timestamp);
      if (skew > config.allowedSkewMs) {
        return fail(res, 401, "Timestamp outside allowed skew window");
      }

      const nonceOk = await store.useNonce(clientId, nonce, config.nonceTtlSec);
      if (!nonceOk) {
        return fail(res, 409, "Replay detected (nonce already used)");
      }

      const computedBodyHash = crypto
        .createHash("sha256")
        .update(stableStringify(req.body ?? {}))
        .digest("hex");

      if (!safeEqualHex(computedBodyHash, bodyHash.toLowerCase())) {
        return fail(res, 401, "Body hash mismatch");
      }

      const signature = signatureRaw.startsWith("v1=")
        ? signatureRaw.slice(3)
        : signatureRaw;

      const canonicalPath = req.path;
      const canonical = [
        req.method.toUpperCase(),
        canonicalPath,
        timestampRaw,
        nonce,
        bodyHash.toLowerCase(),
      ].join("\n");

      const expected = crypto
        .createHmac("sha256", client.secret)
        .update(canonical)
        .digest("hex");

      if (!safeEqualHex(expected, signature.toLowerCase())) {
        return fail(res, 401, "Invalid signature");
      }

      const rate = await store.consumeRateLimit(clientId, client.rateLimitPerMinute);
      if (!rate.allowed) {
        res.setHeader("Retry-After", "60");
        return fail(res, 429, "Rate limit exceeded");
      }

      if (!checkToolPermission(req, client.allowedTools)) {
        return fail(res, 403, "Tool not allowed for this client");
      }

      req.authContext = {
        clientId,
        allowedTools: client.allowedTools,
        rateLimitPerMinute: client.rateLimitPerMinute,
      };

      next();
    } catch (error) {
      console.error("[auth] hmac middleware failed", error);
      fail(res, 500, "Internal authentication error");
    }
  };
}
