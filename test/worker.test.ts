import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCatalogCache } from "../src/catalog";
import worker from "../src/index";
import { bytesToHex, hexToBytes } from "../src/orderToken";

const ORIGIN = "https://mcp.nadanada.me";
const UPSTREAM = "https://nadanada.test/api/v2";
const PREIMAGE = "ab".repeat(32);
let PAYMENT_HASH = "";
const CHECKOUT_ID = "2f6c1c56-3d8e-4a8e-9a47-6d1f0c4c9f10";
const USER_ID = "7d444840-9dc0-41d3-a3a4-4b7f6ea8b8a1";
const WG_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

type Upstream = { method: string; path: string; body: Record<string, unknown> | null };
let calls: Upstream[] = [];
let overrides: Record<string, () => Response> = {};
let ipCounter = 0;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function lightningPayment() {
  return {
    paymentMethod: "lightning",
    paymentHash: PAYMENT_HASH,
    paymentRequest: "lnbc5000n1ptestinvoice",
  };
}

function upstream(method: string, path: string): Response {
  const key = `${method} ${path}`;
  if (overrides[key]) return overrides[key]();
  switch (key) {
    case "GET /vpn/countries":
      return jsonResponse({
        success: true,
        data: {
          countries: [{ code: "13", name: "🇺🇸 United-States", isoCode: "US" }],
          durations: [{ duration: 0.5, price: 0.5, unit: "day", amount: 1 }],
        },
      });
    case "POST /vpn/request":
      return jsonResponse({
        success: true,
        data: { checkoutId: CHECKOUT_ID, price: 0.5, expiresAt: "2026-12-12T00:00:00.000Z", ...lightningPayment() },
      });
    case "POST /vpn/config":
      return new Response("[Interface]\nPrivateKey = \nAddress = 10.0.0.2/32\n", {
        headers: { "Content-Type": "text/plain" },
      });
    case "POST /phone/purchase":
      return jsonResponse({
        success: true,
        data: {
          checkoutId: CHECKOUT_ID,
          userId: USER_ID,
          price: 12,
          paymentMethod: "stripe",
          paymentUrl: "https://checkout.stripe.com/c/pay/test",
        },
      });
    case "POST /phone/complete":
      return jsonResponse({
        success: true,
        data: { phoneNumber: "+447000000000", country: "GB", userSecret: "secret" },
      });
    case "POST /esim/purchase":
      return jsonResponse({
        success: true,
        data: { checkoutId: CHECKOUT_ID, price: 2.84, productType: "esim", ...lightningPayment() },
      });
    case "POST /esim/complete":
      return jsonResponse({
        success: true,
        data: { iccid: "8944000000000000001", installationDetails: { qrCode: "LPA:1$x$y" } },
      });
    default:
      return jsonResponse({ error: "unexpected" }, 500);
  }
}

beforeEach(async () => {
  PAYMENT_HASH = bytesToHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", hexToBytes(PREIMAGE))),
  );
  calls = [];
  overrides = {};
  clearCatalogCache();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(url.origin + url.pathname.slice(0, 7)).toBe(UPSTREAM);
    const path = url.pathname.slice("/api/v2".length);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, path, body });
    return upstream(method, path);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function send(request: Request, testEnv: Env = env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    request as Request<unknown, IncomingRequestCfProperties>,
    testEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function freshIp(): string {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
}

async function rpc(method: string, params: unknown, ip = freshIp()): Promise<{ status: number; body: any }> {
  const response = await send(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Host: "mcp.nadanada.me",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return { status: response.status, body: data ? JSON.parse(data.slice(6)) : JSON.parse(text || "null") };
}

async function callTool(name: string, args: Record<string, unknown>, ip?: string) {
  const { body } = await rpc("tools/call", { name, arguments: args }, ip);
  return body.result as { isError?: boolean; structuredContent: any; content: { text: string }[] };
}

describe("routing and switches", () => {
  it("serves health and index", async () => {
    expect((await send(new Request(`${ORIGIN}/healthz`))).status).toBe(200);
    const index = await (await send(new Request(`${ORIGIN}/`))).json<{ mcp: string }>();
    expect(index.mcp).toBe(`${ORIGIN}/mcp`);
  });

  it("kill switch disables MCP and L402 but keeps health readable", async () => {
    const disabled = { ...env, MCP_ENABLED: "false" } as unknown as Env;
    expect((await send(new Request(`${ORIGIN}/mcp`, { method: "POST" }), disabled)).status).toBe(503);
    expect((await send(new Request(`${ORIGIN}/l402/vpn`, { method: "POST" }), disabled)).status).toBe(503);
    expect((await send(new Request(`${ORIGIN}/healthz`), disabled)).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it("rejects unknown hosts", async () => {
    const response = await send(
      new Request("https://evil.example/mcp", {
        method: "POST",
        headers: {
          Host: "evil.example",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(response.status).toBe(403);
  });

  it("rejects oversized bodies", async () => {
    const response = await send(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshIp() },
        body: "x".repeat(40_000),
      }),
    );
    expect(response.status).toBe(413);
  });
});

describe("MCP tools", () => {
  it("exposes only catalog, buy and complete tools", async () => {
    const { body } = await rpc("tools/list", {});
    const names = body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
      [
        "complete_order",
        "esim_buy",
        "esim_list_destinations",
        "esim_search_bundles",
        "esim_topup",
        "get_catalog",
        "nadaworld_buy",
        "phone_get_info",
        "phone_rent",
        "vpn_buy",
        "vpn_extend",
        "vpn_list_countries",
      ].sort(),
    );
  });

  it("buys a VPN over Lightning and completes it with the preimage", async () => {
    const bought = await callTool("vpn_buy", {
      duration: 0.5,
      country: "us",
      publicKey: WG_KEY,
      presharedKey: WG_KEY,
    });
    expect(bought.isError).toBeFalsy();
    expect(bought.structuredContent.lightning.uri).toBe("lightning:lnbc5000n1ptestinvoice");
    expect(calls.find((c) => c.path === "/vpn/request")?.body).toEqual({
      duration: 0.5,
      paymentMethod: "lightning",
    });

    const completed = await callTool("complete_order", {
      orderToken: bought.structuredContent.orderToken,
      preimage: PREIMAGE,
    });
    expect(completed.isError).toBeFalsy();
    expect(completed.structuredContent.result.missingPrivateKey).toBe(true);
    expect(calls.find((c) => c.path === "/vpn/config")?.body).toEqual({
      checkoutId: CHECKOUT_ID,
      country: "13",
      publicKey: WG_KEY,
      presharedKey: WG_KEY,
    });
  });

  it("validates the VPN country before creating a checkout", async () => {
    const result = await callTool("vpn_buy", { duration: 0.5, country: "ZZ" });
    expect(result.structuredContent.error.code).toBe("VALIDATION_ERROR");
    expect(calls.some((c) => c.path === "/vpn/request")).toBe(false);
  });

  it("rejects a wrong preimage without calling the API", async () => {
    const bought = await callTool("esim_buy", { slug: "japan", bundleName: "fixed_1GB_7D_JP" });
    const before = calls.length;
    const result = await callTool("complete_order", {
      orderToken: bought.structuredContent.orderToken,
      preimage: "cd".repeat(32),
    });
    expect(result.structuredContent.error.code).toBe("INVALID_PREIMAGE");
    expect(calls.length).toBe(before);
  });

  it("rents a phone number over Stripe with a fresh account", async () => {
    const bought = await callTool("phone_rent", { durationMonths: 3, paymentMethod: "stripe" });
    expect(bought.structuredContent.stripe.paymentUrl).toMatch(/^https:\/\/checkout\.stripe\.com/);
    expect(calls.find((c) => c.path === "/phone/purchase")?.body).toEqual({
      durationMonths: 3,
      paymentMethod: "stripe",
    });

    const completed = await callTool("complete_order", { orderToken: bought.structuredContent.orderToken });
    expect(completed.structuredContent.result).toMatchObject({ userId: USER_ID, phoneNumber: "+447000000000" });
    expect(calls.find((c) => c.path === "/phone/complete")?.body).toEqual({
      checkoutId: CHECKOUT_ID,
      userId: USER_ID,
    });
  });

  it.each([
    [402, {}, "PAYMENT_REQUIRED"],
    [410, { code: "CHECKOUT_EXPIRED" }, "CHECKOUT_EXPIRED"],
    [409, { code: "SESSION_LOCKED" }, "BUSY"],
    [409, { code: "CONFIG_ALREADY_GENERATED", error: "already" }, "ALREADY_COMPLETED"],
    [500, { error: "db down" }, "UPSTREAM_ERROR"],
  ])("maps upstream %i to %s", async (status, body, code) => {
    const bought = await callTool("esim_buy", { slug: "japan", bundleName: "fixed_1GB_7D_JP" });
    overrides["POST /esim/complete"] = () => jsonResponse(body, status);
    const result = await callTool("complete_order", { orderToken: bought.structuredContent.orderToken });
    expect(result.structuredContent.error.code).toBe(code);
  });

  it("reports sold-out phone numbers", async () => {
    overrides["POST /phone/purchase"] = () =>
      jsonResponse({ error: "Phone numbers are currently sold out." }, 503);
    const result = await callTool("phone_rent", {});
    expect(result.structuredContent.error.code).toBe("SOLD_OUT");
  });

  it("rate limits purchases per IP", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      const { status } = await rpc(
        "tools/call",
        { name: "esim_buy", arguments: { slug: "japan", bundleName: "fixed_1GB_7D_JP" } },
        ip,
      );
      statuses.push(status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("L402", () => {
  async function l402(path: string, init: RequestInit = {}): Promise<Response> {
    return send(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        ...init,
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshIp(), ...init.headers },
      }),
    );
  }

  it("challenges, then delivers the product for a valid preimage", async () => {
    const challenge = await l402("/l402/esim", {
      body: JSON.stringify({ slug: "japan", bundleName: "fixed_1GB_7D_JP" }),
    });
    expect(challenge.status).toBe(402);
    const header = challenge.headers.get("WWW-Authenticate") ?? "";
    const match = /^L402 macaroon="([^"]+)", invoice="([^"]+)"$/.exec(header);
    expect(match?.[2]).toBe("lnbc5000n1ptestinvoice");

    const paid = await l402("/l402/esim", {
      headers: { Authorization: `L402 ${match?.[1]}:${PREIMAGE}` },
    });
    expect(paid.status).toBe(200);
    const body = await paid.json<{ result: { iccid: string } }>();
    expect(body.result.iccid).toBe("8944000000000000001");
  });

  it("rejects a token for another product", async () => {
    const challenge = await l402("/l402/esim", {
      body: JSON.stringify({ slug: "japan", bundleName: "fixed_1GB_7D_JP" }),
    });
    const macaroon = (await challenge.json<{ macaroon: string }>()).macaroon;
    const response = await l402("/l402/vpn", { headers: { Authorization: `L402 ${macaroon}:${PREIMAGE}` } });
    expect(response.status).toBe(401);
  });

  it("validates the body before creating a checkout", async () => {
    const response = await l402("/l402/vpn", { body: JSON.stringify({ duration: 0.5 }) });
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
