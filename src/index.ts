import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { MAX_REQUEST_BYTES, PUBLIC_ORIGIN, SERVER_NAME, SERVER_VERSION } from "./config";
import { handleL402, isProduct, l402Index } from "./l402";
import { log } from "./log";
import { rootKeyFromSecret } from "./orderToken";
import { createServer, PURCHASE_TOOLS, type ServerDeps } from "./tools";
import { V2Client } from "./v2Client";

function json(body: unknown, status: number, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function rateLimited(): Response {
  return json(
    { error: { code: "RATE_LIMITED", message: "Too many requests, retry in a minute", retryable: true } },
    429,
    { "Retry-After": "60" },
  );
}

function allowedHostnames(env: Env): string[] {
  return env.ALLOWED_HOSTNAMES.split(",")
    .map((host) => host.trim())
    .filter(Boolean);
}

/** True when a JSON-RPC message (or batch) calls a tool that creates a checkout. */
export function callsPurchaseTool(message: unknown): boolean {
  const messages = Array.isArray(message) ? message : [message];
  return messages.some((m) => {
    if (!m || typeof m !== "object") return false;
    const { method, params } = m as { method?: unknown; params?: { name?: unknown } };
    return method === "tools/call" && typeof params?.name === "string" && params.name in PURCHASE_TOOLS;
  });
}

const handlers = new WeakMap<Env, StatelessMcpHandler>();

function mcpHandlerFor(env: Env, deps: ServerDeps): StatelessMcpHandler {
  let handler = handlers.get(env);
  if (!handler) {
    handler = createMcpHandler(() => createServer(deps), {
      route: "/mcp",
      allowedHostnames: allowedHostnames(env),
    });
    handlers.set(env, handler);
  }
  return handler;
}

async function readCappedBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_REQUEST_BYTES) return null;
  const text = await request.clone().text();
  return text.length > MAX_REQUEST_BYTES ? null : text;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const enabled = env.MCP_ENABLED === "true";

    if (path === "/healthz") {
      return json({ ok: enabled, enabled, version: SERVER_VERSION }, enabled ? 200 : 503);
    }

    if (path === "/") {
      return json(
        {
          name: SERVER_NAME,
          version: SERVER_VERSION,
          mcp: `${PUBLIC_ORIGIN}/mcp`,
          l402: `${PUBLIC_ORIGIN}/l402`,
          docs: "https://nadanada.me/for-ai-agents",
        },
        200,
      );
    }

    if (path !== "/mcp" && path !== "/l402" && !path.startsWith("/l402/")) {
      return json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    }

    if (!enabled) {
      return json({ error: { code: "DISABLED", message: "Temporarily unavailable" } }, 503, {
        "Retry-After": "3600",
      });
    }

    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (!(await env.REQUEST_LIMITER.limit({ key: ip })).success) {
      log({ event: "rate_limited", outcome: "request" });
      return rateLimited();
    }

    const deps: ServerDeps = {
      client: new V2Client(env.V2_BASE_URL),
      rootKey: () => rootKeyFromSecret(env.L402_ROOT_KEY),
    };
    const allowPurchase = async () => (await env.PURCHASE_LIMITER.limit({ key: ip })).success;

    if (path === "/l402") {
      return request.method === "GET" ? l402Index() : json({ error: { code: "METHOD_NOT_ALLOWED" } }, 405);
    }

    if (path.startsWith("/l402/")) {
      const product = path.slice("/l402/".length);
      if (!isProduct(product)) {
        return json({ error: { code: "NOT_FOUND", message: "Unknown product" } }, 404);
      }
      if (request.method !== "POST") {
        return json({ error: { code: "METHOD_NOT_ALLOWED" } }, 405, { Allow: "POST" });
      }
      const raw = await readCappedBody(request);
      if (raw === null) return json({ error: { code: "PAYLOAD_TOO_LARGE" } }, 413);
      return handleL402(request, product, deps, allowPurchase);
    }

    // /mcp
    const handler = mcpHandlerFor(env, deps);

    if (request.method !== "POST") return handler(request, env, ctx);

    const raw = await readCappedBody(request);
    if (raw === null) return json({ error: { code: "PAYLOAD_TOO_LARGE" } }, 413);

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(raw);
    } catch {
      // Let the MCP handler answer with a proper JSON-RPC parse error.
      return handler(request, env, ctx);
    }

    if (callsPurchaseTool(parsedBody) && !(await allowPurchase())) {
      log({ event: "rate_limited", outcome: "purchase" });
      return rateLimited();
    }

    return handler.fetch(request, { parsedBody });
  },
} satisfies ExportedHandler<Env>;
