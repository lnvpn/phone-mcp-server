import {
  MAX_UPSTREAM_BYTES,
  SERVER_NAME,
  SERVER_VERSION,
  UPSTREAM_TIMEOUT_MS,
} from "./config";
import { AgentError } from "./errors";

export interface UpstreamResponse {
  status: number;
  contentType: string;
  text: string;
  json: unknown;
}

type JsonBody = Record<string, unknown>;

function upstreamMessage(json: unknown, fallback: string): string {
  if (json && typeof json === "object" && "error" in json) {
    const error = (json as { error: unknown }).error;
    if (typeof error === "string" && error.length > 0) {
      return error.slice(0, 300);
    }
  }
  return fallback;
}

function upstreamCode(json: unknown): string | undefined {
  if (json && typeof json === "object" && "code" in json) {
    const code = (json as { code: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_UPSTREAM_BYTES) {
    throw new AgentError("UPSTREAM_ERROR", "Upstream response too large");
  }
  const text = await response.text();
  if (text.length > MAX_UPSTREAM_BYTES) {
    throw new AgentError("UPSTREAM_ERROR", "Upstream response too large");
  }
  return text;
}

export function mapUpstreamError(status: number, json: unknown): AgentError {
  const code = upstreamCode(json);
  switch (status) {
    case 400:
    case 422:
      return new AgentError("VALIDATION_ERROR", upstreamMessage(json, "Invalid request"));
    case 402:
      return new AgentError(
        "PAYMENT_REQUIRED",
        "Payment not received yet. Pay the invoice or payment link, then call complete_order again.",
      );
    case 404:
      return new AgentError("NOT_FOUND", upstreamMessage(json, "Not found"));
    case 409:
      if (code === "SESSION_LOCKED") {
        return new AgentError("BUSY", "This order is being processed, retry in a few seconds");
      }
      return new AgentError(
        "ALREADY_COMPLETED",
        upstreamMessage(json, "This order was already completed"),
      );
    case 410:
      return new AgentError(
        "CHECKOUT_EXPIRED",
        "Checkout expired without payment. Start a new purchase.",
      );
    case 503: {
      const message = upstreamMessage(json, "Service temporarily unavailable");
      return /sold out/i.test(message)
        ? new AgentError("SOLD_OUT", message)
        : new AgentError("UPSTREAM_ERROR", message);
    }
    default:
      return new AgentError("UPSTREAM_ERROR", `nadanada API returned ${status}`);
  }
}

/**
 * Client for the public nadanada v2 API. The base URL comes from Worker
 * config only, never from agent input.
 */
export class V2Client {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init),
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async get(path: string, query?: Record<string, string>): Promise<UpstreamResponse> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    }
    return this.request(url, { method: "GET" });
  }

  async post(path: string, body: JsonBody): Promise<UpstreamResponse> {
    return this.request(new URL(`${this.baseUrl}${path}`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** Returns the `data` object of a `{ success: true, data }` JSON response. */
  async getData(path: string, query?: Record<string, string>): Promise<Record<string, unknown>> {
    return dataOf(await this.get(path, query));
  }

  async postData(path: string, body: JsonBody): Promise<Record<string, unknown>> {
    return dataOf(await this.post(path, body));
  }

  private async request(url: URL, init: RequestInit): Promise<UpstreamResponse> {
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        ...init,
        headers: {
          Accept: "application/json, text/plain",
          "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`,
          ...(init.headers as Record<string, string> | undefined),
        },
        redirect: "manual",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      console.error(
        JSON.stringify({
          event: "upstream_fetch_failed",
          name: error instanceof Error ? error.name : typeof error,
          message: error instanceof Error ? error.message.slice(0, 200) : "",
        }),
      );
      throw new AgentError(
        "UPSTREAM_ERROR",
        timedOut ? "nadanada API timed out" : "nadanada API unreachable",
      );
    }

    if (response.status >= 300 && response.status < 400) {
      throw new AgentError("UPSTREAM_ERROR", `nadanada API redirected (${response.status})`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    const text = await readCapped(response);
    let json: unknown = null;
    if (contentType.includes("application/json")) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!response.ok) throw mapUpstreamError(response.status, json);
    return { status: response.status, contentType, text, json };
  }
}

export function dataOf(response: UpstreamResponse): Record<string, unknown> {
  const json = response.json;
  if (
    json &&
    typeof json === "object" &&
    "data" in json &&
    (json as { data: unknown }).data &&
    typeof (json as { data: unknown }).data === "object"
  ) {
    return (json as { data: Record<string, unknown> }).data;
  }
  throw new AgentError("UPSTREAM_ERROR", "Unexpected response from nadanada API");
}
