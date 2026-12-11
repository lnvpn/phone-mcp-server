import { ORDER_TOKEN_TTL_SEC } from "./config";
import { AgentError } from "./errors";
import {
  decodeMacaroon,
  encodeMacaroon,
  fromBase64,
  hasValidSignature,
  mintMacaroon,
  toBase64,
  type Macaroon,
} from "./macaroon";

export const PRODUCTS = ["esim", "esim-topup", "nadaworld", "vpn", "vpn-extend", "phone"] as const;
export type ProductId = (typeof PRODUCTS)[number];
export type PaymentMethod = "lightning" | "stripe";

export interface OrderClaims {
  product: ProductId;
  checkoutId: string;
  paymentMethod: PaymentMethod;
  /** Lightning payment hash (hex), null for Stripe. */
  paymentHash: string | null;
  /** Values the matching v2 complete route needs (iccid, VPN country, phone userId, ...). */
  params: Record<string, string>;
  /** Unix seconds. */
  expiresAt: number;
}

const LOCATION = "mcp.nadanada.me";
const SERVICE = "nadanada";
const IDENTIFIER_VERSION = 0;
const IDENTIFIER_LENGTH = 2 + 32 + 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;

/**
 * Caveats every token carries, exactly once, in this order. Anyone holding a
 * macaroon can append first-party caveats without the root key, so anything
 * beyond this list must invalidate the token instead of overriding a signed
 * value.
 */
const CAVEAT_KEYS = ["service", "product", "checkout_id", "payment_method", "params", "expires_at"] as const;

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new AgentError("VALIDATION_ERROR", "Invalid hex value");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function rootKeyFromSecret(secret: string | undefined): Uint8Array {
  if (!secret || !/^[0-9a-f]{64,}$/i.test(secret) || secret.length % 2 !== 0) {
    throw new AgentError("CONFIG_ERROR", "Ordering is temporarily unavailable");
  }
  return hexToBytes(secret);
}

/** L402 identifier layout: uint16 version | payment hash (32) | token id (32). */
function buildIdentifier(paymentHash: string | null): Uint8Array {
  const identifier = new Uint8Array(IDENTIFIER_LENGTH);
  new DataView(identifier.buffer).setUint16(0, IDENTIFIER_VERSION);
  if (paymentHash) identifier.set(hexToBytes(paymentHash), 2);
  identifier.set(crypto.getRandomValues(new Uint8Array(32)), 34);
  return identifier;
}

export async function mintOrderToken(
  rootKey: Uint8Array,
  claims: Omit<OrderClaims, "expiresAt">,
  now = Date.now(),
): Promise<{ token: string; expiresAt: number }> {
  if (claims.paymentHash !== null && !HEX64_RE.test(claims.paymentHash)) {
    throw new AgentError("UPSTREAM_ERROR", "Unexpected payment hash from nadanada API");
  }
  const expiresAt = Math.floor(now / 1000) + ORDER_TOKEN_TTL_SEC;
  const values: Record<(typeof CAVEAT_KEYS)[number], string> = {
    service: SERVICE,
    product: claims.product,
    checkout_id: claims.checkoutId,
    payment_method: claims.paymentMethod,
    params: JSON.stringify(claims.params),
    expires_at: String(expiresAt),
  };
  const macaroon = await mintMacaroon(
    rootKey,
    buildIdentifier(claims.paymentHash),
    LOCATION,
    CAVEAT_KEYS.map((key) => `${key}=${values[key]}`),
  );
  return { token: toBase64(encodeMacaroon(macaroon)), expiresAt };
}

function invalid(): AgentError {
  return new AgentError("INVALID_TOKEN", "orderToken is invalid or was modified");
}

export async function verifyOrderToken(
  rootKey: Uint8Array,
  token: string,
  now = Date.now(),
): Promise<OrderClaims> {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) throw invalid();

  let macaroon: Macaroon;
  try {
    macaroon = decodeMacaroon(fromBase64(token.trim()));
  } catch {
    throw invalid();
  }
  if (!(await hasValidSignature(rootKey, macaroon))) throw invalid();

  const identifier = macaroon.identifier;
  if (
    identifier.length !== IDENTIFIER_LENGTH ||
    new DataView(identifier.buffer, identifier.byteOffset).getUint16(0) !== IDENTIFIER_VERSION
  ) {
    throw invalid();
  }

  if (macaroon.caveats.length !== CAVEAT_KEYS.length) throw invalid();
  const caveats = new Map<string, string>();
  macaroon.caveats.forEach((condition, index) => {
    const prefix = `${CAVEAT_KEYS[index]}=`;
    if (!condition.startsWith(prefix)) throw invalid();
    caveats.set(CAVEAT_KEYS[index] as string, condition.slice(prefix.length));
  });

  const product = caveats.get("product") as ProductId;
  const checkoutId = caveats.get("checkout_id") ?? "";
  const paymentMethod = caveats.get("payment_method");
  const expiresAt = Number(caveats.get("expires_at"));

  if (caveats.get("service") !== SERVICE) throw invalid();
  if (!PRODUCTS.includes(product)) throw invalid();
  if (!UUID_RE.test(checkoutId)) throw invalid();
  if (paymentMethod !== "lightning" && paymentMethod !== "stripe") throw invalid();
  if (!Number.isInteger(expiresAt)) throw invalid();

  let params: Record<string, string>;
  try {
    const parsed: unknown = JSON.parse(caveats.get("params") ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    if (!Object.values(parsed).every((v) => typeof v === "string")) throw new Error();
    params = parsed as Record<string, string>;
  } catch {
    throw invalid();
  }

  if (expiresAt * 1000 < now) {
    throw new AgentError("INVALID_TOKEN", "orderToken expired");
  }

  const hashBytes = identifier.slice(2, 34);
  const paymentHash = hashBytes.every((b) => b === 0) ? null : bytesToHex(hashBytes);
  if (paymentMethod === "lightning" && !paymentHash) throw invalid();

  return { product, checkoutId, paymentMethod, paymentHash, params, expiresAt };
}

/** A Lightning preimage proves payment: sha256(preimage) must equal the payment hash. */
export async function verifyPreimage(preimageHex: string, paymentHash: string): Promise<void> {
  if (!HEX64_RE.test(preimageHex)) {
    throw new AgentError("INVALID_PREIMAGE", "preimage must be 64 hex characters");
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", hexToBytes(preimageHex)));
  if (bytesToHex(digest) !== paymentHash.toLowerCase()) {
    throw new AgentError("INVALID_PREIMAGE", "preimage does not match this order's invoice");
  }
}
