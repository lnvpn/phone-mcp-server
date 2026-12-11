import { z } from "zod";
import { getVpnCatalog } from "./catalog";
import { AgentError } from "./errors";
import type { OrderClaims, PaymentMethod, ProductId } from "./orderToken";
import { dataOf, type V2Client } from "./v2Client";

type Obj = Record<string, unknown>;

// ---------- shared input fields ----------

const slug = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9-]+$/, "lowercase letters, digits and dashes only");

const bundleName = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.-]+$/, "bundle names contain only letters, digits, _ . -");

const iccid = z.string().regex(/^89\d{16,18}$/, "ICCID must start with 89 and have 18-20 digits");

function isWireGuardKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  try {
    return atob(value).length === 32;
  } catch {
    return false;
  }
}

const wireGuardKey = z
  .string()
  .refine(isWireGuardKey, "must be a base64 WireGuard key (44 characters)");

const refCode = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional()
  .describe("Optional nadanada partner referral code");

export const paymentMethodField = z
  .enum(["lightning", "stripe"])
  .default("lightning")
  .describe(
    '"lightning" returns a BOLT11 invoice an agent wallet can pay; "stripe" returns a card checkout link for a human to open.',
  );

// ---------- product input schemas ----------

export const productInputs = {
  esim: z.object({
    slug: slug.describe('Destination slug from esim_search_bundles (e.g. "japan", "europe"), or "nadaeuro" for Nada-Euro'),
    bundleName: bundleName.describe('Bundle name from esim_search_bundles, e.g. "fixed_1GB_7D_JP"'),
    refCode,
  }),
  "esim-topup": z.object({
    iccid: iccid.describe("ICCID of the existing nadanada eSIM to top up"),
    slug: slug.describe("Destination slug of the bundle to add"),
    bundleName: bundleName.describe("Bundle name from esim_search_bundles"),
    refCode,
  }),
  nadaworld: z.object({
    bundleId: z
      .string()
      .regex(/^[a-z0-9-]{1,80}$/)
      .describe('Nadaworld bundle id from esim_search_bundles with plan "nadaworld"'),
    refCode,
  }),
  vpn: z
    .object({
      duration: z
        .number()
        .positive()
        .describe("Duration id from vpn_list_countries (equals the USD price, e.g. 3 for one month)"),
      country: z
        .string()
        .min(1)
        .max(8)
        .describe('VPN exit country: ISO code (e.g. "US") or the numeric code from vpn_list_countries'),
      publicKey: wireGuardKey
        .optional()
        .describe("Your WireGuard public key. Recommended, so your private key never leaves you."),
      presharedKey: wireGuardKey
        .optional()
        .describe("WireGuard preshared key, required together with publicKey"),
      refCode,
    })
    .refine((v) => Boolean(v.publicKey) === Boolean(v.presharedKey), {
      message: "publicKey and presharedKey must be provided together",
    }),
  "vpn-extend": z.object({
    publicKey: wireGuardKey.describe("WireGuard public key of the existing nadanada VPN subscription"),
    duration: z.number().positive().describe("Duration id from vpn_list_countries"),
    refCode,
  }),
  phone: z.object({
    durationMonths: z
      .union([z.literal(1), z.literal(3)])
      .default(3)
      .describe("Rental length in months"),
    refCode,
  }),
} satisfies Record<ProductId, z.ZodType>;

export type ProductInput<P extends ProductId> = z.output<(typeof productInputs)[P]>;

// ---------- purchase ----------

export interface PurchaseResult {
  product: ProductId;
  checkoutId: string;
  paymentMethod: PaymentMethod;
  priceUsd: number;
  checkoutExpiresAt: string | null;
  lightning: { invoice: string; paymentHash: string; uri: string } | null;
  stripe: { paymentUrl: string } | null;
  summary: Obj;
  /** Signed into the order token. */
  completionParams: Record<string, string>;
}

interface PurchasePlan {
  path: string;
  body: Obj;
  summary: (data: Obj) => Obj;
  completionParams: (data: Obj) => Record<string, string>;
}

async function resolveVpnDuration(client: V2Client, duration: number): Promise<number> {
  const catalog = await getVpnCatalog(client);
  if (!catalog.durations.some((d) => d.duration === duration)) {
    throw new AgentError(
      "VALIDATION_ERROR",
      `Invalid duration. Use one of: ${catalog.durations.map((d) => `${d.duration} (${d.label})`).join(", ")}`,
    );
  }
  return duration;
}

/**
 * The country is only sent to the API after payment (on /vpn/config), so it
 * must be validated before an invoice is created.
 */
async function resolveVpnCountry(client: V2Client, country: string): Promise<string> {
  const catalog = await getVpnCatalog(client);
  const wanted = country.trim().toUpperCase();
  const match = catalog.countries.find(
    (c) => c.code === wanted || c.isoCode.toUpperCase() === wanted,
  );
  if (!match) {
    throw new AgentError(
      "VALIDATION_ERROR",
      `Unknown VPN country. Use one of: ${catalog.countries.map((c) => c.isoCode).join(", ")}`,
    );
  }
  return match.code;
}

async function planPurchase(client: V2Client, product: ProductId, input: Obj): Promise<PurchasePlan> {
  const ref = input.refCode ? { refCode: input.refCode } : {};
  switch (product) {
    case "esim": {
      const { slug, bundleName } = input as ProductInput<"esim">;
      return {
        path: "/esim/purchase",
        body: { slug, bundleName, ...ref },
        summary: (d) => ({ bundleName, slug, productType: d.productType ?? "esim" }),
        completionParams: () => ({}),
      };
    }
    case "esim-topup": {
      const { iccid, slug, bundleName } = input as ProductInput<"esim-topup">;
      return {
        path: `/esim/${encodeURIComponent(iccid)}/purchase`,
        body: { slug, bundleName, ...ref },
        summary: () => ({ iccid, bundleName, slug }),
        completionParams: () => ({ iccid }),
      };
    }
    case "nadaworld": {
      const { bundleId } = input as ProductInput<"nadaworld">;
      return {
        path: "/nadaworld/purchase",
        body: { bundleId, ...ref },
        summary: (d) => ({
          bundleId,
          title: d.title,
          data: d.data,
          minutes: d.minutes,
          sms: d.sms,
          durationInDays: d.durationInDays,
        }),
        completionParams: () => ({}),
      };
    }
    case "vpn": {
      const vpn = input as ProductInput<"vpn">;
      const duration = await resolveVpnDuration(client, vpn.duration);
      const country = await resolveVpnCountry(client, vpn.country);
      return {
        path: "/vpn/request",
        body: { duration, ...ref },
        summary: () => ({ duration, country, ownKeys: Boolean(vpn.publicKey) }),
        completionParams: () => ({
          country,
          ...(vpn.publicKey && vpn.presharedKey
            ? { publicKey: vpn.publicKey, presharedKey: vpn.presharedKey }
            : {}),
        }),
      };
    }
    case "vpn-extend": {
      const { publicKey, duration } = input as ProductInput<"vpn-extend">;
      await resolveVpnDuration(client, duration);
      return {
        path: "/vpn/extend",
        body: { publicKey, duration, ...ref },
        summary: (d) => ({ duration, country: d.country, countryName: d.countryName }),
        completionParams: (d) => {
          if (typeof d.country !== "string" || !d.country) {
            throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
          }
          return { country: d.country };
        },
      };
    }
    case "phone": {
      const { durationMonths } = input as ProductInput<"phone">;
      return {
        path: "/phone/purchase",
        body: { durationMonths, ...ref },
        summary: () => ({ durationMonths, country: "GB" }),
        completionParams: (d) => {
          if (typeof d.userId !== "string" || !d.userId) {
            throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
          }
          return { userId: d.userId };
        },
      };
    }
  }
}

export async function startPurchase(
  client: V2Client,
  product: ProductId,
  input: Obj,
  paymentMethod: PaymentMethod,
): Promise<PurchaseResult> {
  const plan = await planPurchase(client, product, input);
  const data = await client.postData(plan.path, { ...plan.body, paymentMethod });

  const checkoutId = data.checkoutId;
  const price = Number(data.price);
  if (typeof checkoutId !== "string" || !Number.isFinite(price)) {
    throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
  }

  let lightning: PurchaseResult["lightning"] = null;
  let stripe: PurchaseResult["stripe"] = null;
  if (paymentMethod === "lightning") {
    const invoice = data.paymentRequest;
    const paymentHash = data.paymentHash;
    if (typeof invoice !== "string" || typeof paymentHash !== "string" || !/^ln/i.test(invoice)) {
      throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
    }
    lightning = { invoice, paymentHash: paymentHash.toLowerCase(), uri: `lightning:${invoice}` };
  } else {
    const paymentUrl = data.paymentUrl;
    if (typeof paymentUrl !== "string" || !paymentUrl.startsWith("https://")) {
      throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
    }
    stripe = { paymentUrl };
  }

  return {
    product,
    checkoutId,
    paymentMethod,
    priceUsd: price,
    checkoutExpiresAt: typeof data.expiresAt === "string" ? data.expiresAt : null,
    lightning,
    stripe,
    summary: plan.summary(data),
    completionParams: plan.completionParams(data),
  };
}

// ---------- completion ----------

export interface CompletionResult {
  product: ProductId;
  checkoutId: string;
  result: Obj;
  notes: string[];
}

function requireParam(params: Record<string, string>, key: string): string {
  const value = params[key];
  if (!value) throw new AgentError("INVALID_TOKEN", "orderToken is missing order details");
  return value;
}

export async function completeOrder(client: V2Client, claims: OrderClaims): Promise<CompletionResult> {
  const { product, checkoutId, params } = claims;
  const done = (result: Obj, notes: string[]): CompletionResult => ({
    product,
    checkoutId,
    result,
    notes,
  });

  switch (product) {
    case "esim":
    case "esim-topup":
    case "nadaworld": {
      const path =
        product === "esim"
          ? "/esim/complete"
          : product === "esim-topup"
            ? `/esim/${encodeURIComponent(requireParam(params, "iccid"))}/complete`
            : "/nadaworld/complete";
      const data = await client.postData(path, { checkoutId });
      const notes = [
        "Safe to call again with the same orderToken; it returns the same eSIM.",
      ];
      if (product !== "esim-topup") {
        notes.push(
          "Install with installationDetails.qrCode (LPA string, also usable as manual code) or the Apple/Android install URLs.",
          "Data validity starts when the eSIM first connects in a covered country; activate within 6 weeks.",
        );
      } else {
        notes.push("Bundles run one after another; the new bundle starts when the current one ends.");
      }
      if (data.productType === "nadaeuro" && !data.phoneNumber) {
        notes.push("The UK phone number is still being assigned; call complete_order again in a minute to read it.");
      }
      return done(data, notes);
    }

    case "vpn": {
      const country = requireParam(params, "country");
      const response = await client.post("/vpn/config", {
        checkoutId,
        country,
        ...(params.publicKey && params.presharedKey
          ? { publicKey: params.publicKey, presharedKey: params.presharedKey }
          : {}),
      });
      if (!response.contentType.includes("text/plain") || !response.text.includes("[Interface]")) {
        throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
      }
      const missingPrivateKey = /^PrivateKey = *$/m.test(response.text);
      return done(
        { config: response.text, filename: "nadanada.conf", country, missingPrivateKey },
        [
          "The WireGuard config is returned only once. Store it now.",
          ...(missingPrivateKey
            ? ["Fill in PrivateKey with the private key that belongs to the publicKey you supplied."]
            : []),
        ],
      );
    }

    case "vpn-extend": {
      const data = dataOf(
        await client.post("/vpn/config", { checkoutId, country: requireParam(params, "country") }),
      );
      return done(data, ["The existing WireGuard config keeps working; no new config is needed."]);
    }

    case "phone": {
      const userId = requireParam(params, "userId");
      const data = await client.postData("/phone/complete", { checkoutId, userId });
      return done({ ...data, userId }, [
        "Store userId and userSecret now: userSecret is returned only on the first completion.",
        "Read SMS directly from the nadanada API: GET https://nadanada.me/api/v2/phone/messages/{phoneNumber}?userId=...&userSecret=... (not available through this MCP server).",
        "Numbers are receive-only and not refundable.",
      ]);
    }
  }
}
