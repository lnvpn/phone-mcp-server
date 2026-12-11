# nadanada MCP

Purchase-only MCP server and L402 endpoints for agents, running as a
Cloudflare Worker at `https://mcp.nadanada.me`.

## Security model

- Runs on Cloudflare, fully separate from the Next.js app and the VPS.
- Talks only to the public API at `https://nadanada.me/api/v2` (`V2_BASE_URL`),
  with the same rights as any anonymous client. No database URL, no Alby or
  Stripe keys, no app code.
- Sells only. There are no tools to list phone numbers, read SMS, look up
  eSIM or VPN status, renew phone numbers, or read partner data. The phone
  `userSecret` never passes through it.
- Stores nothing. Purchase results go straight back to the buying agent.
  Logs contain only tool name, product, outcome and latency; invocation logs
  (which would include request headers) are disabled.
- Its only secret is `L402_ROOT_KEY`, which signs order tokens.
- Per-IP rate limits: 120 requests/min overall, 10 checkout-creating calls/min.

## Kill switch

Fastest first:

1. Set `MCP_ENABLED` to anything other than `"true"` in `wrangler.jsonc` and
   `npm run deploy` (or change the variable in the dashboard). `/mcp` and
   `/l402` return 503.
2. Remove the `mcp.nadanada.me` custom domain from the Worker.
3. `npx wrangler delete`.

## Tools

| Kind | Tools |
| --- | --- |
| Catalog | `get_catalog`, `esim_list_destinations`, `esim_search_bundles`, `vpn_list_countries`, `phone_get_info` |
| Buy | `esim_buy`, `esim_topup`, `nadaworld_buy`, `vpn_buy`, `vpn_extend`, `phone_rent` |
| Fulfil | `complete_order` |

Buy tools call the matching v2 purchase route and return a Lightning invoice
(default) or a Stripe payment link, plus an `orderToken`. After paying, the
agent calls `complete_order(orderToken, preimage?)`, which calls the matching
v2 complete route. The resource `nadanada://guide` explains the flow.

## Order tokens and L402

An order token is a v2 macaroon (libmacaroons binary format, implemented on
Web Crypto in `src/macaroon.ts`) with the L402 identifier layout
`version | payment hash | token id`. Its caveats sign the product, checkout id,
payment method, the parameters needed for completion and an expiry. The Worker
needs no storage, and changing any value, or appending a caveat, invalidates
the token.

L402 clients use plain HTTP:

1. `POST /l402/{product}` with the buy tool's JSON body
   (`esim`, `esim-topup`, `nadaworld`, `vpn`, `vpn-extend`, `phone`).
2. The response is `402` with `WWW-Authenticate: L402 macaroon="…", invoice="…"`.
3. Pay the invoice and repeat the request with
   `Authorization: L402 <macaroon>:<preimage>` to receive the product.

`GET /l402` lists the request schemas. A preimage is checked locally
(`sha256(preimage) == payment hash`) before the API is called; the API still
verifies the payment itself.

## Development

Requires Node 24 (`nvm use`).

```bash
npm install
cp .dev.vars.example .dev.vars   # then set L402_ROOT_KEY=$(openssl rand -hex 32)
npm run dev                      # http://127.0.0.1:8787/mcp
npm test
npm run check
```

`wrangler dev` calls the real production API, so buy tools create real
(unpaid) checkouts that expire after 24 hours.

Try it with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:8787/mcp --transport http --method tools/list
```

After changing bindings in `wrangler.jsonc`, run `npm run types`.

## Deploy

```bash
npx wrangler login
# 1. Delete the old mcp.nadanada.me DNS record (it pointed at the PM2/nginx origin).
npm run deploy
openssl rand -hex 32 | npx wrangler secret put L402_ROOT_KEY
curl https://mcp.nadanada.me/healthz
```

Rotating `L402_ROOT_KEY` invalidates outstanding order tokens. Paid orders can
still be completed through the v2 API with their `checkoutId`.
