import { describe, expect, it } from "vitest";
import { decodeMacaroon, encodeMacaroon, fromBase64, toBase64 } from "../src/macaroon";
import {
  bytesToHex,
  hexToBytes,
  mintOrderToken,
  rootKeyFromSecret,
  verifyOrderToken,
  verifyPreimage,
  type OrderClaims,
} from "../src/orderToken";

const ROOT_KEY = rootKeyFromSecret("11".repeat(32));
const OTHER_KEY = rootKeyFromSecret("22".repeat(32));
const PREIMAGE = "ab".repeat(32);

async function sha256Hex(hex: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", hexToBytes(hex))));
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

async function lightningClaims(): Promise<Omit<OrderClaims, "expiresAt">> {
  return {
    product: "vpn",
    checkoutId: "2f6c1c56-3d8e-4a8e-9a47-6d1f0c4c9f10",
    paymentMethod: "lightning",
    paymentHash: await sha256Hex(PREIMAGE),
    params: { country: "13" },
  };
}

/** What any holder can do without the root key: extend the HMAC chain. */
async function attenuate(token: string, caveat: string): Promise<string> {
  const macaroon = decodeMacaroon(fromBase64(token));
  const signature = await hmac(macaroon.signature, new TextEncoder().encode(caveat));
  return toBase64(encodeMacaroon({ ...macaroon, caveats: [...macaroon.caveats, caveat], signature }));
}

describe("order token", () => {
  it("round-trips the signed claims", async () => {
    const claims = await lightningClaims();
    const { token, expiresAt } = await mintOrderToken(ROOT_KEY, claims);
    expect(await verifyOrderToken(ROOT_KEY, token)).toEqual({ ...claims, expiresAt });
  });

  it("uses the L402 identifier layout with the payment hash", async () => {
    const claims = await lightningClaims();
    const { token } = await mintOrderToken(ROOT_KEY, claims);
    const identifier = decodeMacaroon(fromBase64(token)).identifier;
    expect(identifier.length).toBe(66);
    expect([identifier[0], identifier[1]]).toEqual([0, 0]);
    expect(bytesToHex(identifier.slice(2, 34))).toBe(claims.paymentHash);
  });

  it("supports Stripe orders without a payment hash", async () => {
    const { token } = await mintOrderToken(ROOT_KEY, {
      product: "phone",
      checkoutId: "2f6c1c56-3d8e-4a8e-9a47-6d1f0c4c9f10",
      paymentMethod: "stripe",
      paymentHash: null,
      params: { userId: "c0a80101-0000-4000-8000-000000000000" },
    });
    expect((await verifyOrderToken(ROOT_KEY, token)).paymentHash).toBeNull();
  });

  it("rejects a token signed with another key", async () => {
    const { token } = await mintOrderToken(OTHER_KEY, await lightningClaims());
    await expect(verifyOrderToken(ROOT_KEY, token)).rejects.toThrow(/invalid/);
  });

  it("rejects an expired token", async () => {
    const { token, expiresAt } = await mintOrderToken(ROOT_KEY, await lightningClaims());
    await expect(verifyOrderToken(ROOT_KEY, token, (expiresAt + 1) * 1000)).rejects.toThrow(/expired/);
  });

  it("rejects caveats appended by the holder", async () => {
    const { token } = await mintOrderToken(ROOT_KEY, await lightningClaims());
    for (const caveat of ['params={"country":"4"}', "product=esim", "note=hello"]) {
      await expect(verifyOrderToken(ROOT_KEY, await attenuate(token, caveat))).rejects.toThrow(/invalid/);
    }
  });

  it("rejects garbage and modified tokens", async () => {
    const { token } = await mintOrderToken(ROOT_KEY, await lightningClaims());
    await expect(verifyOrderToken(ROOT_KEY, "not-a-token")).rejects.toThrow(/invalid/);
    await expect(verifyOrderToken(ROOT_KEY, "")).rejects.toThrow(/invalid/);

    const bytes = fromBase64(token);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    await expect(verifyOrderToken(ROOT_KEY, toBase64(bytes))).rejects.toThrow(/invalid/);

    const macaroon = decodeMacaroon(fromBase64(token));
    const swapped = { ...macaroon, caveats: macaroon.caveats.map((c) => c.replace('"13"', '"4"')) };
    await expect(verifyOrderToken(ROOT_KEY, toBase64(encodeMacaroon(swapped)))).rejects.toThrow(/invalid/);
  });

  it("accepts URL-safe base64 without padding", async () => {
    const { token } = await mintOrderToken(ROOT_KEY, await lightningClaims());
    const urlSafe = token.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await verifyOrderToken(ROOT_KEY, urlSafe)).product).toBe("vpn");
  });
});

describe("macaroon encoding", () => {
  it("round-trips and rejects trailing bytes", async () => {
    const { token } = await mintOrderToken(ROOT_KEY, await lightningClaims());
    const bytes = fromBase64(token);
    expect(encodeMacaroon(decodeMacaroon(bytes))).toEqual(bytes);
    expect(() => decodeMacaroon(new Uint8Array([...bytes, 0]))).toThrow();
    expect(() => decodeMacaroon(bytes.slice(0, bytes.length - 5))).toThrow();
  });
});

describe("preimage", () => {
  it("accepts the matching preimage", async () => {
    await expect(verifyPreimage(PREIMAGE, await sha256Hex(PREIMAGE))).resolves.toBeUndefined();
  });

  it("rejects a wrong or malformed preimage", async () => {
    const hash = await sha256Hex(PREIMAGE);
    await expect(verifyPreimage("cd".repeat(32), hash)).rejects.toThrow(/does not match/);
    await expect(verifyPreimage("xyz", hash)).rejects.toThrow(/64 hex/);
  });
});

describe("root key", () => {
  it("refuses a missing or short secret", () => {
    expect(() => rootKeyFromSecret(undefined)).toThrow();
    expect(() => rootKeyFromSecret("abcd")).toThrow();
  });
});
