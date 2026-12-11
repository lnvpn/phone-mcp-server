/**
 * Minimal first-party macaroons (libmacaroons / go-macaroon v2 binary
 * format) on Web Crypto, compatible with L402 clients.
 */

const KEY_GENERATOR = new TextEncoder().encode("macaroons-key-generator");

const FIELD_EOS = 0;
const FIELD_LOCATION = 1;
const FIELD_IDENTIFIER = 2;
const FIELD_VID = 4;
const FIELD_SIGNATURE = 6;
const VERSION_2 = 2;

export interface Macaroon {
  location: string;
  identifier: Uint8Array;
  caveats: string[];
  signature: Uint8Array;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

async function signatureFor(
  rootKey: Uint8Array,
  identifier: Uint8Array,
  caveats: string[],
): Promise<Uint8Array> {
  const encoder = new TextEncoder();
  let signature = await hmac(await hmac(KEY_GENERATOR, rootKey), identifier);
  for (const caveat of caveats) signature = await hmac(signature, encoder.encode(caveat));
  return signature;
}

export async function mintMacaroon(
  rootKey: Uint8Array,
  identifier: Uint8Array,
  location: string,
  caveats: string[],
): Promise<Macaroon> {
  return { location, identifier, caveats, signature: await signatureFor(rootKey, identifier, caveats) };
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export async function hasValidSignature(rootKey: Uint8Array, macaroon: Macaroon): Promise<boolean> {
  const expected = await signatureFor(rootKey, macaroon.identifier, macaroon.caveats);
  return timingSafeEqual(expected, macaroon.signature);
}

// ---------- binary v2 encoding ----------

function pushVarint(out: number[], value: number): void {
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function pushField(out: number[], type: number, data: Uint8Array): void {
  pushVarint(out, type);
  pushVarint(out, data.length);
  for (const byte of data) out.push(byte);
}

export function encodeMacaroon(macaroon: Macaroon): Uint8Array {
  const encoder = new TextEncoder();
  const out: number[] = [VERSION_2];
  if (macaroon.location) pushField(out, FIELD_LOCATION, encoder.encode(macaroon.location));
  pushField(out, FIELD_IDENTIFIER, macaroon.identifier);
  out.push(FIELD_EOS);
  for (const caveat of macaroon.caveats) {
    pushField(out, FIELD_IDENTIFIER, encoder.encode(caveat));
    out.push(FIELD_EOS);
  }
  out.push(FIELD_EOS);
  pushField(out, FIELD_SIGNATURE, macaroon.signature);
  return new Uint8Array(out);
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.bytes.length;
  }

  peek(): number | undefined {
    return this.bytes[this.offset];
  }

  byte(): number {
    const value = this.bytes[this.offset];
    if (value === undefined) throw new Error("truncated macaroon");
    this.offset++;
    return value;
  }

  varint(): number {
    let result = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      const b = this.byte();
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return result;
    }
    throw new Error("varint too long");
  }

  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new Error("truncated macaroon");
    const slice = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
}

/** Reads one section's fields (ascending types) up to and including its EOS. */
function readSection(reader: Reader): Map<number, Uint8Array> {
  const fields = new Map<number, Uint8Array>();
  let last = -1;
  for (;;) {
    const type = reader.varint();
    if (type === FIELD_EOS) return fields;
    if (type <= last) throw new Error("fields out of order");
    last = type;
    fields.set(type, reader.take(reader.varint()));
  }
}

/** Decodes a v2 binary macaroon. Third-party caveats are rejected. */
export function decodeMacaroon(bytes: Uint8Array): Macaroon {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  const reader = new Reader(bytes);
  if (reader.byte() !== VERSION_2) throw new Error("unsupported macaroon version");

  const header = readSection(reader);
  const identifier = header.get(FIELD_IDENTIFIER);
  if (!identifier || [...header.keys()].some((t) => t !== FIELD_LOCATION && t !== FIELD_IDENTIFIER)) {
    throw new Error("invalid macaroon header");
  }
  const locationBytes = header.get(FIELD_LOCATION);

  const caveats: string[] = [];
  while (reader.peek() !== FIELD_EOS) {
    if (caveats.length >= 32) throw new Error("too many caveats");
    const section = readSection(reader);
    const caveatId = section.get(FIELD_IDENTIFIER);
    if (!caveatId || section.size !== 1 || section.has(FIELD_VID)) {
      throw new Error("unsupported caveat");
    }
    caveats.push(decoder.decode(caveatId));
  }
  reader.byte();

  if (reader.varint() !== FIELD_SIGNATURE) throw new Error("missing signature");
  const signature = reader.take(reader.varint());
  if (signature.length !== 32 || !reader.done) throw new Error("invalid signature field");

  return {
    location: locationBytes ? decoder.decode(locationBytes) : "",
    identifier,
    caveats,
    signature,
  };
}

// ---------- base64 ----------

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Accepts standard and URL-safe base64, with or without padding. */
export function fromBase64(value: string): Uint8Array {
  let normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  while (normalized.length % 4 !== 0) normalized += "=";
  const binary = atob(normalized);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
