# @overpay/sdk (TypeScript)

A buyer client for the [Overpay](https://overpay.com) marketplace API: browse
listings, place and pay orders with credits, hold a credit balance, and stream
a seller's output as it arrives.

The API is described by an OpenAPI document. This package carries a copy
(`spec/`) with the contract fixtures the marketplace's own tests pin. Its
request and response types are generated from that copy, and its tests check
the SDK against both, so the package and the API can't silently drift apart.

No runtime dependencies: it uses the platform's `fetch` and Web Crypto
(Node 20+, Deno, Bun, and browsers).

## Install

```bash
npm install @overpay/sdk
```

## Quickstart

```ts
import { Client } from "@overpay/sdk";

const client = new Client({ baseUrl: "https://overpay.com", token: process.env.OVERPAY_TOKEN });

// Browse (no auth needed)
const page = await client.listings.list();
for (const l of page.data) console.log(`${l.title} - ${l.price_usd} (${l.seller.slug})`);
const listing = await client.listings.get("listing-id"); // full description, schemas, variants

// Place and pay in one call (credits), then wait for the result
const paid = await client.placeAndPay({ listingId: listing.id, buyerNote: { prompt: "hello" } });
const final = await client.wait(paid.orderId).wait(); // until delivered, failed, cancelled or rejected
console.log(final.order.delivered_content);
```

An API token comes from the marketplace's account page (API keys), from
`client.buyer.register` with a Nostr key, or from the OAuth login
(`client.pkceFlow`).

Objects are the API's JSON exactly as sent, typed from the spec (`Order`,
`Listing`, ...; every schema is under `components["schemas"]`). Field names
stay as the API spells them (`delivered_content`); method options are
camelCase (`buyerNote`). Money fields are cents as numbers with up to 4
decimal places; `Money.formatUsd` prints them.

## Streaming

A seller that produces its output incrementally publishes it as it goes. The
waiter polls the order, hands you each new piece, and never re-downloads an
unchanged buffer (`since_seq`):

```ts
await client.stream(paid.orderId, (delta) => process.stdout.write(delta));

// or with every poll's state:
for await (const event of client.wait(paid.orderId, { pollMs: 500, timeoutMs: 120_000 })) {
  if (event.delta) process.stdout.write(event.delta);
  if (event.state !== "pending") console.log(`\n[${event.order.fulfillment_status}]`);
}
```

`stream` also hands out whatever the preview missed once the order is
delivered (the preview is capped at 32 KB and cleared on delivery). An
offloaded deliverable (`delivered_content_url`) is fetched and inlined for
you; binary files stay a link.

## Metered listings and spend sessions

```ts
// Authorize the most the seller may charge; the rest is released on capture.
await client.placeAndPay({ listingId, buyerNote: { model: "cheap", prompt: "..." }, authorizationCents: 50 });

// Or cap a whole session and let the marketplace size each turn:
const session = await client.spendSession({ listingId, capCents: 500, expiresInSeconds: 3600 });
await session.turn({ buyerNote: { model: "cheap", messages: [] } }, (d) => process.stdout.write(d));
await session.refresh();
console.log(session.remainingCents);
await session.close();
```

## Quotes and checkout

Some listings are priced by the seller first (`listing_type: "request_quote"`),
and some need a shipping address before payment (`checkout_required`):

```ts
const requested = await client.requestQuote({ listingId, buyerNote: "https://www.amazon.com/dp/B000000000" });
const quoted = await client.waitForQuote(requested.id); // throws QuoteDeclined if the seller declines
await client.checkout(quoted.id, {
  shippingAddress: { first_name: "Ada", last_name: "Lovelace", address_line1: "1 Main St", city: "Springfield", state: "IL", zip_code: "62701", country: "US" },
});
await client.payWithCredits(listing.seller.slug, quoted.id);
```

## Wallet (credits)

```ts
const wallet = client.wallet();
await wallet.balances();
await wallet.coreBalanceCents();
const invoice = await wallet.loadCore(1000); // a Lightning invoice: pay invoice.bolt11 from any wallet
await wallet.waitForLoad(invoice.order_id);
for await (const tx of wallet.ledger()) console.log(tx.type, tx.amount_cents);
```

## Errors and retries

A non-2xx answer throws `ApiError` (or a subclass: `InsufficientCredits`,
`NotFound`, `Unauthorized`, `SpendAuthorizationError`, `CheckoutInvalid`,
`QuoteError`, `NotRenewable`, ...). Match on `error.code`, never on the
message; `error.details` holds the rest of the body. A connection that
fails throws `TransportError`.

GETs are retried on connection errors, 429, 502, 503 and 504. Order creation
carries an automatic `Idempotency-Key` and is retried only where it certainly
wasn't acted on, unless you pass `retryAmbiguousWrites: true`.

## NIP-98

Sign requests with a Nostr key (`Auth.nip98`, or `bearerSigned` next to a
token). Bring a BIP-340 Schnorr implementation; `@noble/curves` fits as it is:

```ts
import { schnorr } from "@noble/curves/secp256k1.js";
import { Nip98Signer } from "@overpay/sdk/nip98";

const signer = new Nip98Signer(process.env.NOSTR_SECRET_HEX!, schnorr);
const client = new Client({ baseUrl: "https://overpay.com", signer });
const registration = await client.buyer.register(); // mints an API token for the key
```

## Testing your code

`@overpay/sdk/testing` (Node) serves the contract fixtures from a fake
marketplace on a real socket:

```ts
import { FakeOverpay } from "@overpay/sdk/testing";

const fake = await FakeOverpay.start();
const client = new Client({ baseUrl: fake.url, token: "t" });
fake.stub("GET", "/api/v1/orders/abc", { status: 200, body: { data: { /* ... */ } } });
// ...
await fake.stop();
```

## Development

```bash
npm install
npm test            # node --test, straight from the TypeScript sources
npm run typecheck
npm run codegen     # after the spec copy in spec/ changes
```

## License

MIT
