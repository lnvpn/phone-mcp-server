export const SERVER_NAME = "nadanada-mcp";
export const SERVER_VERSION = "2.0.0";
export const PUBLIC_ORIGIN = "https://mcp.nadanada.me";

export const UPSTREAM_TIMEOUT_MS = 15_000;
/** The eSIM portfolio response is ~650 KB; anything far beyond that is not ours. */
export const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 32 * 1024;

/** Catalog responses are cached per isolate; prices change rarely. */
export const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Order tokens only protect integrity, unpaid checkouts already expire
 * upstream after 24h. A long lifetime lets an agent that paid late still
 * collect what it bought.
 */
export const ORDER_TOKEN_TTL_SEC = 30 * 24 * 60 * 60;
