# Making a Flitt shop agent-ready (proposal)

> **Status: proposal.** Nothing here is agreed with Flitt, TBC, Megatechnica or iSpace. The reference
> implementation is this repository's merchants service (`services/merchants`); the real shops in the demo
> run from a read-only snapshot of their public product pages, and their orders are simulated.

AI shopping agents will buy from shops that are easy for them to read and safe for their users to pay.
A shop that already takes cards through Flitt needs **four endpoints and one key pair** to become one of them.
The shop keeps its own checkout, prices and Flitt merchant account; the agent never sees a card.

## Who does what

| Party | Holds | Does |
|---|---|---|
| User | passkey on their device | signs an **Intent Mandate**: budget, auto-approve limit, shops, categories, expiry |
| Agent | nothing that can pay | searches, compares, asks for a checkout, explains its choice |
| Praice Gateway | the user's payment token (Flitt `rectoken`), policy, audit log | checks every cart against the mandate, asks the human when needed, issues a **Payment Mandate** |
| Shop | its catalog, prices, an ES256 key | signs the exact cart (**Cart Mandate**), fulfils the order after a valid Payment Mandate |
| Flitt / TBC | the card | moves the money |

## The four endpoints

The shop exposes an MCP server (Streamable HTTP) with three tools, plus one REST endpoint that only the Gateway calls.

### 1. `search_products` (MCP tool)

```json
{ "query": "ლეპტოპის ჩანთა", "category": "laptop_bags", "max_price_gel": 150 }
```

Returns products with `product_id`, `title`, `category`, `price_gel`, `in_stock`, `image_url`, `product_url`.
Prices are the shop's real prices; the Gateway remembers what the agent was shown (see "price promises").

### 2. `get_product` (MCP tool)

`{ "product_id": "mt-12345" }` → the full product, with the current price.

### 3. `create_checkout` (MCP tool) → a signed Cart Mandate

```json
{ "items": [{ "product_id": "mt-12345", "quantity": 1 }], "shipping": "standard" }
```

The shop computes the cart and returns it **signed** as a compact JWS (`typ: cart-mandate+jws`, ES256):

```json
{
  "type": "cart_mandate",
  "checkout_id": "chk_9f2c…",
  "merchant_id": "megatechnica",
  "merchant_name": "Megatechnica",
  "lines": [{ "product_id": "mt-12345", "title": "…", "category": "laptop_bags",
              "quantity": 1, "unit_price_tetri": 9900, "line_total_tetri": 9900 }],
  "shipping": "standard", "shipping_tetri": 500, "total_tetri": 10400,
  "currency": "GEL", "created_at": "…", "expires_at": "…"
}
```

The public key is published at `/.well-known/jwks.json` (one `kid` per shop). The Gateway verifies the
signature, hashes the canonical JSON of the cart (`cart_hash`) and only ever pays that exact hash.

### 4. `POST /checkouts/{checkout_id}/complete` (REST, Gateway only)

```json
{ "payment_mandate_jws": "eyJ…", "payment_ref": "flitt order id" }
```

The Payment Mandate is signed by the Gateway (`typ: payment-mandate+jws`, Gateway JWKS at
`{gateway}/.well-known/jwks.json`) and names `checkout_id`, `cart_hash`, `amount_tetri`, `merchant_id`,
`intent_mandate_id` and `approved_by` (`policy` or `human`). The shop:

1. verifies the signature and `typ`;
2. checks `checkout_id`, `merchant_id` and `amount_tetri` match the cart it signed;
3. creates the order (idempotent: the same checkout returns the same `order_id`) and returns `{ "order_id": "…" }`.

Optional: `POST /orders/{order_id}/refunded`, so the Gateway can tell the shop a refund went through the bank.

## A minimal Node shop (about 30 lines)

```js
import { CompactSign, compactVerify, importJWK } from "jose";
import { createHash } from "node:crypto";

const canonical = (v) => v === null || typeof v !== "object" ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
  : `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;

// create_checkout: price the cart from YOUR database, then sign it
export async function createCheckout(items, shipping, shopKey) {
  const lines = items.map(({ product_id, quantity }) => {
    const p = db.product(product_id);                       // your catalog
    return { product_id, title: p.title, category: p.category, quantity,
             unit_price_tetri: p.price_tetri, line_total_tetri: p.price_tetri * quantity };
  });
  const shipping_tetri = shipping === "express" ? 1500 : 500;
  const cart = { type: "cart_mandate", checkout_id: `chk_${crypto.randomUUID()}`, merchant_id: "myshop",
    merchant_name: "My Shop", lines, shipping, shipping_tetri, currency: "GEL",
    total_tetri: lines.reduce((s, l) => s + l.line_total_tetri, 0) + shipping_tetri,
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 15 * 60_000).toISOString() };
  db.saveCheckout(cart);
  const jws = await new CompactSign(new TextEncoder().encode(canonical(cart)))
    .setProtectedHeader({ alg: "ES256", typ: "cart-mandate+jws", kid: shopKey.kid }).sign(shopKey.privateKey);
  return { checkout_id: cart.checkout_id, total_gel: cart.total_tetri / 100, cart_mandate_jws: jws };
}

// complete: only a valid Payment Mandate for THIS cart creates an order
export async function complete(checkoutId, paymentMandateJws, gatewayJwk) {
  const { payload, protectedHeader } = await compactVerify(paymentMandateJws, await importJWK(gatewayJwk, "ES256"));
  if (protectedHeader.typ !== "payment-mandate+jws") throw new Error("wrong type");
  const pm = JSON.parse(new TextDecoder().decode(payload));
  const cart = db.checkout(checkoutId);
  if (pm.checkout_id !== cart.checkout_id || pm.amount_tetri !== cart.total_tetri || pm.merchant_id !== "myshop") throw new Error("mismatch");
  return db.createOrderOnce(checkoutId, pm);                // idempotent
}
```

## How the money reaches the shop's own Flitt account

In the demo every payment goes to **Flitt's public test merchant** (`1549901`) and no real money moves.
In production the money must land in the shop's own Flitt merchant account. A Flitt `rectoken` belongs to
the merchant account that created it, so there are two options to confirm with Flitt:

1. **Marketplace / split settlement.** The Gateway (or a bank-side partner) holds one Flitt merchant
   account, charges the user's token, and Flitt settles each order to the shop's sub-merchant. One card link
   for the user; needs a marketplace arrangement with Flitt/TBC.
2. **Per-shop token, shop charges.** The user links the card once per shop through that shop's own Flitt
   checkout (`required_rectoken=Y`). The shop keeps the token and charges it (`/api/recurring`) **only** when
   it receives a valid Payment Mandate for that cart, and the Gateway confirms the result with `/api/status/order_id`.
   No new contracts, but the user links a card per shop and the shop must be trusted to honour the mandate.

Either way the Gateway keeps the control points: policy before payment, a human (passkey) above the
limit, one payment per cart, and a hash-chained audit log.

## Price promises

The Gateway records the price the agent was shown for each product. If the signed cart is more expensive
than that (the "bait and switch" in the demo's Kompi shop), the purchase is denied with `PRICE_MISMATCH`.
Shops should therefore keep listed and checkout prices consistent, and change prices between searches,
not between search and checkout.

## Plugins (idea)

The same four endpoints can ship as a **WooCommerce** plugin (PHP; products from `wc_get_products`, signing
with `openssl_sign` P-256) or a **Shopify** app (Storefront API for the catalog, a small Node service for
signing). The shop installs it, gets a key pair, and is listed for agents. Not built yet.

## What the shop gets

- Orders from AI agents without exposing card data or giving agents a way to pay on their own.
- Every order is tied to a user-signed mandate and, above the user's limit, an explicit human approval.
- Fewer disputes: the audit log shows what was asked, what was shown, what was signed and who approved.
