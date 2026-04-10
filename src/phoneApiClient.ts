import type { AppConfig } from "./config.js";

type JsonObject = Record<string, unknown>;

class UpstreamError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
  }
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export class PhoneApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(config: AppConfig) {
    this.baseUrl = config.phoneApiBaseUrl.replace(/\/+$/, "");
    this.timeoutMs = config.phoneApiTimeoutMs;
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    payload?: JsonObject,
    query?: URLSearchParams,
  ): Promise<unknown> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      url.search = query.toString();
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url.toString(), {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: controller.signal,
      });

      const json = await safeJson(response);
      if (!response.ok) {
        throw new UpstreamError("Phone API request failed", response.status, json);
      }
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  startPurchase(input: { userId?: string; refCode?: string }) {
    return this.request("POST", "/api/v2/phone/purchase", input);
  }

  completePurchase(input: { paymentHash: string; userId: string }) {
    return this.request("POST", "/api/v2/phone/complete", input);
  }

  startRenewal(input: {
    userId: string;
    userSecret: string;
    phoneNumber: string;
    refCode?: string;
  }) {
    return this.request("POST", "/api/v2/phone/renew", input);
  }

  completeRenewal(input: {
    paymentHash: string;
    userId: string;
    userSecret: string;
  }) {
    return this.request("POST", "/api/v2/phone/renew/complete", input);
  }

  listNumbers(input: { userId: string; userSecret: string }) {
    const query = new URLSearchParams({
      userId: input.userId,
      userSecret: input.userSecret,
    });
    return this.request("GET", "/api/v2/phone/numbers", undefined, query);
  }

  listMessages(input: {
    userId: string;
    userSecret: string;
    phoneNumber: string;
    limit?: number;
    offset?: number;
    markAsRead?: boolean;
  }) {
    const query = new URLSearchParams({
      userId: input.userId,
      userSecret: input.userSecret,
      limit: String(input.limit ?? 100),
      offset: String(input.offset ?? 0),
      markAsRead: String(input.markAsRead ?? true),
    });
    const phoneParam = encodeURIComponent(input.phoneNumber);
    return this.request(
      "GET",
      `/api/v2/phone/messages/${phoneParam}`,
      undefined,
      query,
    );
  }
}

export function normalizeToolError(error: unknown): { code: string; message: string } {
  if (error instanceof UpstreamError) {
    if (error.status === 401 || error.status === 403) {
      return { code: "UNAUTHORIZED", message: "Phone API authentication failed" };
    }
    if (error.status === 402) {
      return { code: "PAYMENT_REQUIRED", message: "Payment not settled or verification failed" };
    }
    if (error.status === 404) {
      return { code: "NOT_FOUND", message: "Resource not found" };
    }
    if (error.status === 400 || error.status === 422) {
      const bodyMsg =
        typeof error.body === "object" &&
        error.body !== null &&
        "error" in (error.body as Record<string, unknown>)
          ? String((error.body as Record<string, unknown>).error)
          : "Validation failed";
      return { code: "VALIDATION_ERROR", message: bodyMsg };
    }
    return { code: "UPSTREAM_ERROR", message: `Phone API returned ${error.status}` };
  }

  if (error instanceof Error && error.name === "AbortError") {
    return { code: "UPSTREAM_ERROR", message: "Phone API timeout" };
  }
  if (error instanceof Error) {
    return { code: "INTERNAL_ERROR", message: error.message };
  }
  return { code: "INTERNAL_ERROR", message: "Unknown error" };
}
