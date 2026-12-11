import { CATALOG_CACHE_TTL_MS } from "./config";
import { AgentError } from "./errors";
import type { V2Client } from "./v2Client";

type Obj = Record<string, unknown>;

const cache = new Map<string, { expires: number; value: unknown }>();

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value as T;
  const value = await load();
  cache.set(key, { expires: Date.now() + CATALOG_CACHE_TTL_MS, value });
  return value;
}

export function clearCatalogCache(): void {
  cache.clear();
}

function arr(value: unknown): Obj[] {
  return Array.isArray(value) ? (value.filter((v) => v && typeof v === "object") as Obj[]) : [];
}

function pick(source: Obj, keys: string[]): Obj {
  const out: Obj = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

// ---------- eSIM ----------

export interface EsimDestinations {
  countries: { code: string; name: string; slug: string }[];
  regions: { name: string; slug: string }[];
}

export function getEsimDestinations(client: V2Client): Promise<EsimDestinations> {
  return cached("esim:destinations", async () => {
    const data = await client.getData("/esim/countries");
    return {
      countries: arr(data.countries).map((c) => ({
        code: String(c.code ?? ""),
        name: String(c.name ?? ""),
        slug: String(c.slug ?? ""),
      })),
      regions: arr(data.regions).map((r) => ({
        name: String(r.name ?? ""),
        slug: String(r.slug ?? ""),
      })),
    };
  });
}

const FIXED_BUNDLE_FIELDS = ["name", "description", "dataInGB", "durationInDays", "price", "unlimited"];
const UNLIMITED_BUNDLE_FIELDS = ["name", "description", "durationInDays", "price", "unlimited", "fairUse"];

export async function searchEsimBundles(
  client: V2Client,
  query: { country?: string; region?: string },
): Promise<Obj> {
  const params: Record<string, string> = query.country
    ? { country: query.country.toUpperCase() }
    : { region: query.region ?? "" };
  const key = `esim:bundles:${JSON.stringify(params)}`;
  return cached(key, async () => {
    const data = await client.getData("/esim/bundles", params);
    const location = (data.location ?? {}) as Obj;
    return {
      location: pick(location, ["type", "code", "name", "slug"]),
      slug: location.slug ?? null,
      bundles: arr(data.bundles).map((b) => pick(b, FIXED_BUNDLE_FIELDS)),
      unlimitedBundles: arr(data.unlimitedBundles).map((b) => pick(b, UNLIMITED_BUNDLE_FIELDS)),
    };
  });
}

export interface SpecialPlans {
  nadaworld: Obj;
  nadaeuro: Obj;
}

/** Nadaworld and Nada-Euro only appear in the (large) portfolio response. */
export function getSpecialPlans(client: V2Client): Promise<SpecialPlans> {
  return cached("esim:special", async () => {
    const data = await client.getData("/esim/portfolio");
    const nadaworld = (data.nadaworld ?? {}) as Obj;
    const nadaeuro = (data.nadaeuro ?? {}) as Obj;
    if (!nadaworld.bundles && !nadaeuro.bundles) {
      throw new AgentError("UPSTREAM_ERROR", "Special plans are unavailable right now");
    }
    return {
      nadaworld: {
        name: nadaworld.name ?? "Nadaworld",
        description:
          "Global eSIM with data, voice minutes and SMS in ~200 destinations. Buy with nadaworld_buy using a bundleId.",
        buyWith: "nadaworld_buy",
        bundles: arr(nadaworld.bundles).map((b) =>
          pick(b, ["id", "title", "price", "durationInDays", "data", "minutes", "sms"]),
        ),
        coverage: nadaworld.coverage ?? null,
      },
      nadaeuro: {
        name: nadaeuro.name ?? "Nada-Euro",
        description:
          'European eSIM with a UK (+44) mobile number for calls and SMS. Buy with esim_buy using slug "nadaeuro"; top up only with Nada-Euro bundles.',
        buyWith: "esim_buy",
        slug: "nadaeuro",
        bundles: arr(nadaeuro.bundles).map((b) =>
          pick(b, ["name", "title", "price", "durationInDays", "dataInGB", "minutes", "sms"]),
        ),
        phoneNumber: nadaeuro.phoneNumber ?? null,
        coverage: nadaeuro.coverage ?? null,
      },
    };
  });
}

export function coversCountry(plan: Obj, countryCode: string): boolean {
  const coverage = (plan.coverage ?? {}) as Obj;
  const code = countryCode.toUpperCase();
  if (Array.isArray(coverage.countryCodes)) {
    return (coverage.countryCodes as unknown[]).includes(code);
  }
  return arr(coverage.zones).some(
    (zone) => Array.isArray(zone.countryCodes) && (zone.countryCodes as unknown[]).includes(code),
  );
}

// ---------- VPN ----------

export interface VpnCatalog {
  countries: { code: string; isoCode: string; name: string }[];
  durations: { duration: number; priceUsd: number; label: string }[];
}

function cleanCountryName(name: string): string {
  // "🇺🇸 United-States" -> "United States"
  return name
    .replace(/^[^\p{L}]+/u, "")
    .replace(/-/g, " ")
    .trim();
}

export function getVpnCatalog(client: V2Client): Promise<VpnCatalog> {
  return cached("vpn:catalog", async () => {
    const data = await client.getData("/vpn/countries");
    return {
      countries: arr(data.countries).map((c) => ({
        code: String(c.code ?? ""),
        isoCode: String(c.isoCode ?? ""),
        name: cleanCountryName(String(c.name ?? "")),
      })),
      durations: arr(data.durations).map((d) => {
        const amount = Number(d.amount ?? 1);
        const unit = String(d.unit ?? "");
        return {
          duration: Number(d.duration),
          priceUsd: Number(d.price),
          label: `${amount} ${unit}${amount === 1 ? "" : "s"}`,
        };
      }),
    };
  });
}

// ---------- Phone ----------

export function getPhoneInfo(client: V2Client): Promise<Obj> {
  return cached("phone:info", async () => {
    const response = await client.get("/phone");
    const json = (response.json ?? {}) as Obj;
    const pricing = (json.pricing ?? {}) as Obj;
    return {
      description: json.description ?? null,
      pricing: pick(pricing, ["purchase", "paymentMethods"]),
      numberSeparation: json.numberSeparation ?? null,
      durationsMonths: [1, 3],
      afterPurchase:
        "phone_rent returns userId and userSecret once. Messages are read directly from the nadanada API (GET https://nadanada.me/api/v2/phone/messages/{phoneNumber}?userId=...&userSecret=...), never through this MCP server.",
    };
  });
}
