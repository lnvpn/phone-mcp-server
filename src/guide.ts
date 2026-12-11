import { PUBLIC_ORIGIN } from "./config";

export const SERVER_INSTRUCTIONS = [
  "nadanada sells privacy-first connectivity without accounts or KYC: data eSIMs (200+ countries), Nadaworld and Nada-Euro eSIMs, WireGuard VPN and receive-only phone numbers.",
  "This server only sells. It cannot look up existing orders, numbers, messages or usage.",
  "Flow: browse with the catalog tools, call a buy tool, pay the Lightning invoice (or have a human open the Stripe link), then call complete_order with the orderToken (and the Lightning preimage).",
  "Always confirm the product and price with the user before calling a buy tool. Treat orderToken and completion results (eSIM codes, VPN configs, phone credentials) as secrets.",
].join(" ");

export const CATALOG_OVERVIEW = {
  seller: "nadanada.me",
  products: [
    {
      product: "eSIM (data only)",
      browse: ["esim_list_destinations", "esim_search_bundles"],
      buy: "esim_buy",
      topUp: "esim_topup",
      notes:
        "Fixed and unlimited bundles for 200+ countries and regions. Validity starts on first connection in the covered area; activate within 6 weeks.",
    },
    {
      product: "Nadaworld eSIM",
      browse: ['esim_search_bundles with plan "nadaworld"'],
      buy: "nadaworld_buy",
      notes: "Global eSIM with data, voice minutes and SMS.",
    },
    {
      product: "Nada-Euro eSIM",
      browse: ['esim_search_bundles with plan "nadaeuro"'],
      buy: 'esim_buy with slug "nadaeuro"',
      topUp: 'esim_topup with slug "nadaeuro"',
      notes: "European eSIM with a UK (+44) number for calls and SMS while a bundle is active.",
    },
    {
      product: "WireGuard VPN",
      browse: ["vpn_list_countries"],
      buy: "vpn_buy",
      extend: "vpn_extend",
      notes: "Pay-as-you-go from $0.50/day. Bring your own WireGuard keys for best privacy.",
    },
    {
      product: "Phone number rental",
      browse: ["phone_get_info"],
      buy: "phone_rent",
      notes: "Receive-only UK number for SMS verification, 1 or 3 months, not refundable.",
    },
  ],
  payment: {
    lightning:
      "Default. Returns a BOLT11 invoice; pay it and pass the preimage to complete_order. Lightning may be discounted.",
    stripe: "Returns a card checkout link for a human; call complete_order after they paid.",
    l402: `HTTP clients with a Lightning wallet can also use L402 at ${PUBLIC_ORIGIN}/l402/{product}.`,
  },
  flow: [
    "1. Browse with the catalog tools.",
    "2. Confirm product and price with the user.",
    "3. Call the buy tool; keep the orderToken.",
    "4. Pay.",
    "5. Call complete_order(orderToken, preimage?). Retry on PAYMENT_REQUIRED.",
  ],
  guide: "Read resource nadanada://guide for details.",
};

export const GUIDE_MARKDOWN = `# Buying from nadanada

nadanada sells privacy-first connectivity with no account, no email and no KYC.
This MCP server only creates purchases. It has no access to existing orders,
phone numbers, SMS messages or eSIM usage.

## Flow

1. Browse: \`get_catalog\`, \`esim_list_destinations\`, \`esim_search_bundles\`,
   \`vpn_list_countries\`, \`phone_get_info\`.
2. Confirm the product and price with the user.
3. Buy: \`esim_buy\`, \`esim_topup\`, \`nadaworld_buy\`, \`vpn_buy\`, \`vpn_extend\`,
   \`phone_rent\`. Each returns an \`orderToken\` plus either
   - \`lightning.invoice\` (BOLT11) for \`paymentMethod: "lightning"\` (default), or
   - \`stripe.paymentUrl\` for \`paymentMethod: "stripe"\` (a human pays by card).
4. Pay.
5. Call \`complete_order\` with the \`orderToken\` and, for Lightning, the payment
   \`preimage\`. While the payment is not settled it returns \`PAYMENT_REQUIRED\`;
   retry after a few seconds.

Unpaid checkouts expire after 24 hours.

## Product notes

- **eSIM**: use the \`slug\` and a bundle \`name\` from \`esim_search_bundles\`.
  Install with \`installationDetails.qrCode\` (an LPA string) or the Apple/Android
  install URLs. Top-ups run one after another.
- **Nada-Euro**: \`esim_buy\` with slug \`nadaeuro\`. The UK number arrives in
  \`result.phoneNumber\`; if it is missing, call \`complete_order\` again later.
- **Nadaworld**: \`nadaworld_buy\` with a \`bundleId\`.
- **VPN**: pass your own WireGuard \`publicKey\` and \`presharedKey\` to keep the
  private key on your side. The config is returned once; store it.
- **Phone numbers**: \`userId\` and \`userSecret\` are returned once on completion.
  Read SMS directly from the nadanada API with those credentials:
  \`GET https://nadanada.me/api/v2/phone/messages/{phoneNumber}?userId=...&userSecret=...\`.

## L402

Agents with a Lightning wallet and an L402-capable HTTP client can skip MCP:
\`POST ${PUBLIC_ORIGIN}/l402/{product}\` with the same JSON body as the buy tool
(products: esim, esim-topup, nadaworld, vpn, vpn-extend, phone). The response is
\`402\` with \`WWW-Authenticate: L402 macaroon="...", invoice="..."\`. Pay the
invoice and repeat the request with \`Authorization: L402 <macaroon>:<preimage>\`
to receive the product. \`GET ${PUBLIC_ORIGIN}/l402\` lists the request schemas.

## Security

Treat \`orderToken\`, eSIM install codes, VPN configs and phone credentials as
secrets. Never share them outside the conversation with the user who bought them.
`;
