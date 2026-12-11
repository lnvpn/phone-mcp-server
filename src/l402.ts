import { z } from "zod";
import { PUBLIC_ORIGIN } from "./config";
import { AgentError, toAgentError } from "./errors";
import { log } from "./log";
import {
  PRODUCTS,
  mintOrderToken,
  verifyOrderToken,
  verifyPreimage,
  type ProductId,
} from "./orderToken";
import { completeOrder, productInputs, startPurchase } from "./products";
import type { ServerDeps } from "./tools";

const AUTH_RE = /^(?:L402|LSAT)\s+([A-Za-z0-9+/_=-]+):([0-9a-fA-F]{64})$/;

function json(body: unknown, status: number, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function errorResponse(error: AgentError): Response {
  // A 402 here would make L402 clients pay again; an unsettled upstream
  // payment after a valid preimage only needs a retry.
  if (error.code === "PAYMENT_REQUIRED") {
    return json({ error: { ...error.toJSON(), code: "PAYMENT_PENDING" } }, 503, {
      "Retry-After": "5",
    });
  }
  return json({ error: error.toJSON() }, error.httpStatus);
}

export function l402Index(): Response {
  return json(
    {
      protocol: "L402",
      description:
        "POST a JSON body to /l402/{product}. The 402 response carries a macaroon and a BOLT11 invoice; pay it and repeat the request with 'Authorization: L402 <macaroon>:<preimage>' to receive the product.",
      products: Object.fromEntries(
        PRODUCTS.map((product) => [
          product,
          {
            endpoint: `${PUBLIC_ORIGIN}/l402/${product}`,
            body: z.toJSONSchema(productInputs[product], { io: "input" }),
          },
        ]),
      ),
    },
    200,
  );
}

export function isProduct(value: string): value is ProductId {
  return (PRODUCTS as readonly string[]).includes(value);
}

export async function handleL402(
  request: Request,
  product: ProductId,
  deps: ServerDeps,
  allowPurchase: () => Promise<boolean>,
): Promise<Response> {
  const started = Date.now();
  const authorization = request.headers.get("Authorization");

  try {
    if (authorization) {
      const match = AUTH_RE.exec(authorization.trim());
      if (!match) throw new AgentError("INVALID_TOKEN", "Malformed L402 Authorization header");
      const claims = await verifyOrderToken(deps.rootKey(), match[1] as string);
      if (claims.product !== product || claims.paymentMethod !== "lightning" || !claims.paymentHash) {
        throw new AgentError("INVALID_TOKEN", "This token is not valid for this endpoint");
      }
      await verifyPreimage(match[2] as string, claims.paymentHash);
      const completion = await completeOrder(deps.client, claims);
      log({ event: "l402_complete", product, outcome: "ok", ms: Date.now() - started });
      return json(completion, 200);
    }

    if (!(await allowPurchase())) {
      return json(
        { error: { code: "RATE_LIMITED", message: "Too many purchases, retry in a minute", retryable: true } },
        429,
        { "Retry-After": "60" },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new AgentError("VALIDATION_ERROR", "Request body must be JSON");
    }
    const parsed = productInputs[product].safeParse(body);
    if (!parsed.success) {
      throw new AgentError("VALIDATION_ERROR", z.prettifyError(parsed.error).slice(0, 500));
    }

    const purchase = await startPurchase(
      deps.client,
      product,
      parsed.data as Record<string, unknown>,
      "lightning",
    );
    const lightning = purchase.lightning;
    if (!lightning) throw new AgentError("UPSTREAM_ERROR", "No Lightning invoice was created");

    const { token } = await mintOrderToken(deps.rootKey(), {
      product,
      checkoutId: purchase.checkoutId,
      paymentMethod: "lightning",
      paymentHash: lightning.paymentHash,
      params: purchase.completionParams,
    });

    // Workers merges repeated headers into one line, so no legacy LSAT challenge.
    const headers = new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "WWW-Authenticate": `L402 macaroon="${token}", invoice="${lightning.invoice}"`,
    });

    log({ event: "l402_challenge", product, outcome: "ok", ms: Date.now() - started });
    return new Response(
      JSON.stringify({
        error: { code: "PAYMENT_REQUIRED", message: "Pay the invoice, then retry with the L402 credential" },
        product,
        checkoutId: purchase.checkoutId,
        priceUsd: purchase.priceUsd,
        invoice: lightning.invoice,
        paymentHash: lightning.paymentHash,
        macaroon: token,
        checkoutExpiresAt: purchase.checkoutExpiresAt,
        summary: purchase.summary,
      }),
      { status: 402, headers },
    );
  } catch (error) {
    const agentError = toAgentError(error);
    log({
      event: authorization ? "l402_complete" : "l402_challenge",
      product,
      outcome: agentError.code,
      ms: Date.now() - started,
    });
    return errorResponse(agentError);
  }
}
