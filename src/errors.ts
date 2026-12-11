export type ErrorCode =
  | "VALIDATION_ERROR"
  | "PAYMENT_REQUIRED"
  | "CHECKOUT_EXPIRED"
  | "ALREADY_COMPLETED"
  | "BUSY"
  | "NOT_FOUND"
  | "SOLD_OUT"
  | "INVALID_TOKEN"
  | "INVALID_PREIMAGE"
  | "UPSTREAM_ERROR"
  | "CONFIG_ERROR";

const RETRYABLE: ReadonlySet<ErrorCode> = new Set([
  "PAYMENT_REQUIRED",
  "BUSY",
  "UPSTREAM_ERROR",
]);

const HTTP_STATUS: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  PAYMENT_REQUIRED: 402,
  CHECKOUT_EXPIRED: 410,
  ALREADY_COMPLETED: 409,
  BUSY: 409,
  NOT_FOUND: 404,
  SOLD_OUT: 503,
  INVALID_TOKEN: 401,
  INVALID_PREIMAGE: 401,
  UPSTREAM_ERROR: 502,
  CONFIG_ERROR: 500,
};

export class AgentError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.retryable = RETRYABLE.has(code);
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }

  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable };
  }
}

export function toAgentError(error: unknown): AgentError {
  if (error instanceof AgentError) return error;
  console.error(
    JSON.stringify({
      event: "unexpected_error",
      name: error instanceof Error ? error.name : typeof error,
    }),
  );
  return new AgentError("UPSTREAM_ERROR", "Unexpected error, try again later");
}
