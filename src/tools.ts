import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  coversCountry,
  getEsimDestinations,
  getPhoneInfo,
  getSpecialPlans,
  getVpnCatalog,
  searchEsimBundles,
} from "./catalog";
import { SERVER_NAME, SERVER_VERSION } from "./config";
import { AgentError, toAgentError } from "./errors";
import { CATALOG_OVERVIEW, GUIDE_MARKDOWN, SERVER_INSTRUCTIONS } from "./guide";
import { log } from "./log";
import { mintOrderToken, verifyOrderToken, verifyPreimage, type ProductId } from "./orderToken";
import {
  completeOrder,
  paymentMethodField,
  productInputs,
  startPurchase,
  type PurchaseResult,
} from "./products";
import type { V2Client } from "./v2Client";

export interface ServerDeps {
  client: V2Client;
  /** Lazily resolved so catalog tools keep working if the secret is missing. */
  rootKey: () => Uint8Array;
}

/** Tools that create a checkout upstream; rate limited separately. */
export const PURCHASE_TOOLS: Record<string, ProductId> = {
  esim_buy: "esim",
  esim_topup: "esim-topup",
  nadaworld_buy: "nadaworld",
  vpn_buy: "vpn",
  vpn_extend: "vpn-extend",
  phone_rent: "phone",
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
const PURCHASE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(structured: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function fail(error: AgentError): ToolResult {
  return {
    content: [{ type: "text", text: `${error.code}: ${error.message}` }],
    structuredContent: { error: error.toJSON() },
    isError: true,
  };
}

async function run(
  tool: string,
  product: string | undefined,
  body: () => Promise<Record<string, unknown>>,
): Promise<ToolResult> {
  const started = Date.now();
  try {
    const result = ok(await body());
    log({ event: "tool_call", tool, product, outcome: "ok", ms: Date.now() - started });
    return result;
  } catch (error) {
    const agentError = toAgentError(error);
    log({ event: "tool_call", tool, product, outcome: agentError.code, ms: Date.now() - started });
    return fail(agentError);
  }
}

const purchaseOutput = z.object({
  orderToken: z.string(),
  product: z.string(),
  checkoutId: z.string(),
  paymentMethod: z.enum(["lightning", "stripe"]),
  priceUsd: z.number(),
  checkoutExpiresAt: z.string().nullable(),
  orderTokenExpiresAt: z.string(),
  lightning: z
    .object({ invoice: z.string(), paymentHash: z.string(), uri: z.string() })
    .nullable(),
  stripe: z.object({ paymentUrl: z.string() }).nullable(),
  summary: z.record(z.string(), z.unknown()),
  nextStep: z.string(),
});

const completionOutput = z.object({
  product: z.string(),
  checkoutId: z.string(),
  result: z.record(z.string(), z.unknown()),
  notes: z.array(z.string()),
});

async function purchaseResponse(deps: ServerDeps, purchase: PurchaseResult) {
  const { token, expiresAt } = await mintOrderToken(deps.rootKey(), {
    product: purchase.product,
    checkoutId: purchase.checkoutId,
    paymentMethod: purchase.paymentMethod,
    paymentHash: purchase.lightning?.paymentHash ?? null,
    params: purchase.completionParams,
  });
  const nextStep =
    purchase.paymentMethod === "lightning"
      ? "Pay lightning.invoice with a Lightning wallet, then call complete_order with orderToken and the payment preimage."
      : "Have a human open stripe.paymentUrl and pay by card, then call complete_order with orderToken.";
  return {
    orderToken: token,
    product: purchase.product,
    checkoutId: purchase.checkoutId,
    paymentMethod: purchase.paymentMethod,
    priceUsd: purchase.priceUsd,
    checkoutExpiresAt: purchase.checkoutExpiresAt,
    orderTokenExpiresAt: new Date(expiresAt * 1000).toISOString(),
    lightning: purchase.lightning,
    stripe: purchase.stripe,
    summary: purchase.summary,
    nextStep,
  };
}

const BUY_TOOLS: { name: string; title: string; description: string }[] = [
  {
    name: "esim_buy",
    title: "Buy an eSIM",
    description:
      'Start buying a new data eSIM (or a Nada-Euro eSIM with slug "nadaeuro"). Use slug and bundleName from esim_search_bundles. Returns an invoice or payment link plus an orderToken for complete_order.',
  },
  {
    name: "esim_topup",
    title: "Top up an eSIM",
    description:
      "Start buying an additional bundle for an existing nadanada eSIM, identified by its ICCID. Nada-Euro eSIMs only accept Nada-Euro bundles.",
  },
  {
    name: "nadaworld_buy",
    title: "Buy a Nadaworld eSIM",
    description:
      'Start buying a Nadaworld global eSIM (data, minutes and SMS). Use a bundleId from esim_search_bundles with plan "nadaworld".',
  },
  {
    name: "vpn_buy",
    title: "Buy a WireGuard VPN",
    description:
      "Start buying a WireGuard VPN subscription. Supply your own publicKey and presharedKey so your private key never leaves you; otherwise keys are generated server-side and returned once in the config.",
  },
  {
    name: "vpn_extend",
    title: "Extend a VPN",
    description:
      "Start extending an existing nadanada VPN subscription, identified by its WireGuard public key.",
  },
  {
    name: "phone_rent",
    title: "Rent a phone number",
    description:
      "Start renting a new receive-only UK phone number for SMS verification (1 or 3 months). Not refundable. Each purchase creates a new, separate account.",
  },
];

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, websiteUrl: "https://nadanada.me" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  server.registerResource(
    "guide",
    "nadanada://guide",
    {
      title: "How to buy from nadanada",
      description: "Purchase flow, payment options and product notes for agents",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "text/markdown", text: GUIDE_MARKDOWN }],
    }),
  );

  // ---------- catalog ----------

  server.registerTool(
    "get_catalog",
    {
      title: "nadanada catalog overview",
      description:
        "Overview of everything purchasable here (eSIM, Nadaworld, Nada-Euro, VPN, phone numbers), payment methods and the buy flow. Start here.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => run("get_catalog", undefined, async () => CATALOG_OVERVIEW),
  );

  server.registerTool(
    "esim_list_destinations",
    {
      title: "List eSIM destinations",
      description:
        "List eSIM countries (ISO code, name, slug) and regions (name, slug). Optionally filter by a name or code fragment.",
      inputSchema: z.object({
        query: z.string().max(60).optional().describe('Filter, e.g. "japan", "JP" or "euro"'),
      }),
      annotations: READ_ONLY,
    },
    async ({ query }) =>
      run("esim_list_destinations", undefined, async () => {
        const all = await getEsimDestinations(deps.client);
        if (!query) return { ...all };
        const q = query.trim().toLowerCase();
        return {
          countries: all.countries.filter(
            (c) =>
              c.name.toLowerCase().includes(q) || c.code.toLowerCase() === q || c.slug.includes(q),
          ),
          regions: all.regions.filter((r) => r.name.toLowerCase().includes(q) || r.slug.includes(q)),
        };
      }),
  );

  server.registerTool(
    "esim_search_bundles",
    {
      title: "Search eSIM bundles",
      description:
        'Get eSIM bundles and prices for one country (ISO code), one region (slug), or a special plan ("nadaworld" or "nadaeuro"). Buy with esim_buy using the returned slug and a bundle name.',
      inputSchema: z
        .object({
          country: z
            .string()
            .regex(/^[A-Za-z]{2}$/)
            .optional()
            .describe('ISO 3166-1 alpha-2 code, e.g. "JP"'),
          region: z
            .string()
            .regex(/^[a-z0-9-]{1,60}$/)
            .optional()
            .describe('Region slug from esim_list_destinations, e.g. "europe"'),
          plan: z.enum(["nadaworld", "nadaeuro"]).optional(),
        })
        .refine((v) => [v.country, v.region, v.plan].filter(Boolean).length === 1, {
          message: "Provide exactly one of country, region or plan",
        }),
      annotations: READ_ONLY,
    },
    async ({ country, region, plan }) =>
      run("esim_search_bundles", undefined, async () => {
        if (plan) {
          const special = await getSpecialPlans(deps.client);
          return { ...special[plan] };
        }
        const result = await searchEsimBundles(deps.client, { country, region });
        if (country) {
          const special = await getSpecialPlans(deps.client).catch(() => null);
          if (special) {
            const alsoAvailable = (["nadaeuro", "nadaworld"] as const)
              .filter((key) => coversCountry(special[key], country))
              .map((key) => ({
                plan: key,
                name: special[key].name,
                description: special[key].description,
              }));
            if (alsoAvailable.length > 0) return { ...result, alsoAvailable };
          }
        }
        return result;
      }),
  );

  server.registerTool(
    "vpn_list_countries",
    {
      title: "List VPN countries and durations",
      description:
        "List WireGuard VPN exit countries and durations with USD prices. The duration value is what vpn_buy and vpn_extend expect.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () =>
      run("vpn_list_countries", undefined, async () => ({ ...(await getVpnCatalog(deps.client)) })),
  );

  server.registerTool(
    "phone_get_info",
    {
      title: "Phone number rental info",
      description: "Pricing, durations and rules for renting a receive-only phone number.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => run("phone_get_info", undefined, async () => getPhoneInfo(deps.client)),
  );

  // ---------- buy ----------

  for (const tool of BUY_TOOLS) {
    const product = PURCHASE_TOOLS[tool.name] as ProductId;
    const base = productInputs[product];
    const inputSchema =
      base instanceof z.ZodObject
        ? base.extend({ paymentMethod: paymentMethodField })
        : z.intersection(base, z.object({ paymentMethod: paymentMethodField }));

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema,
        outputSchema: purchaseOutput,
        annotations: PURCHASE,
      },
      async (args: Record<string, unknown>) =>
        run(tool.name, product, async () => {
          const { paymentMethod, ...input } = args as {
            paymentMethod: "lightning" | "stripe";
          } & Record<string, unknown>;
          const purchase = await startPurchase(deps.client, product, input, paymentMethod);
          return purchaseResponse(deps, purchase);
        }),
    );
  }

  // ---------- fulfil ----------

  server.registerTool(
    "complete_order",
    {
      title: "Complete an order",
      description:
        "After paying, exchange the orderToken for the product (eSIM install details, VPN config, phone number). For Lightning, pass the payment preimage for instant verification. Returns PAYMENT_REQUIRED while unpaid, so retry after paying.",
      inputSchema: z.object({
        orderToken: z.string().min(1).max(4096).describe("orderToken returned by the buy tool"),
        preimage: z
          .string()
          .regex(/^[0-9a-fA-F]{64}$/)
          .optional()
          .describe("Lightning payment preimage (64 hex) from your wallet"),
      }),
      outputSchema: completionOutput,
      annotations: { ...PURCHASE, idempotentHint: true },
    },
    async ({ orderToken, preimage }) =>
      run("complete_order", undefined, async () => {
        const claims = await verifyOrderToken(deps.rootKey(), orderToken);
        if (preimage) {
          if (!claims.paymentHash) {
            throw new AgentError(
              "VALIDATION_ERROR",
              "This order was not paid with Lightning; omit preimage",
            );
          }
          await verifyPreimage(preimage, claims.paymentHash);
        }
        return { ...(await completeOrder(deps.client, claims)) };
      }),
  );

  return server;
}
