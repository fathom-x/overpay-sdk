import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DELIVERY_TIMEOUT_MS, DeviceFlow, DeviceSignInFailed, InsufficientCredits, NotSettled, OAuthStateMismatch, PkceFlow, QuoteAboveLimit, QuoteDeclined, SpendAuthorizationError, isPaid } from "../src/index.ts";
import { fixture, orderBody, startFake, type Harness } from "./helper.ts";

async function withFake(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await startFake();
  try {
    await fn(h);
  } finally {
    await h.fake.stop();
  }
}

test("placeAndPay in one call", () => withFake(async (h) => {
  const settled = await h.client.placeAndPay({ listingId: "L1", buyerNote: "hi", authorizationCents: 50 });
  assert.equal(settled.status, "fully_paid");
  assert.equal(settled.amountRedeemedCents, 50);
  assert.ok(isPaid(settled.order));
  assert.equal(h.fake.lastRequest?.json().pay, "merchant_credits");
}));

test("placeAndPay throws when credits run short", () => withFake(async (h) => {
  h.fake.stub("POST", "/api/v1/orders", { status: 402, body: fixture("error_insufficient_credits") });
  await assert.rejects(h.client.placeAndPay({ listingId: "L1", authorizationCents: 50 }), InsufficientCredits);

  const body = fixture("orders_create_unpaid");
  body.payment = { status: "failed", error: "No credits" };
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body });
  await assert.rejects(h.client.placeAndPay({ listingId: "L1" }), (e: NotSettled) => {
    assert.ok(e instanceof NotSettled);
    assert.equal(e.orderId, body.data.id);
    assert.equal(e.paymentStatus, "failed");
    assert.match(e.message, /No credits/);
    return true;
  });
}));

test("placeAndPay reads an order born paid without a payment key", () => withFake(async (h) => {
  const body = fixture("orders_create_paid");
  delete body.payment;
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body });
  const settled = await h.client.placeAndPay({ listingId: "L1" });
  assert.equal(settled.status, "already_paid");
}));

test("two-step pay", () => withFake(async (h) => {
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body: fixture("orders_create_unpaid") });
  const created = await h.client.createUnpaidOrder({ listingId: "L1" });
  assert.equal("pay" in h.fake.lastRequest!.json(), false);
  const redemption = await h.client.payWithCredits("alice-shop", created.data.id);
  assert.equal(redemption.status, "fully_paid");
  assert.deepEqual(h.fake.lastRequest?.json(), { order_id: created.data.id });

  h.fake.stub("POST", "/api/v1/merchant_credits/alice-shop/redeem", { body: { data: { status: "partial", amount_redeemed_cents: 5, message: "short" } } });
  await assert.rejects(h.client.payWithCredits("alice-shop", created.data.id), NotSettled);
}));

test("pagination walks cursors, stops on a repeat, and is lazy", () => withFake(async (h) => {
  const pages = [
    { data: [{ id: "a" }], next_cursor: "c1" },
    { data: [{ id: "b" }], next_cursor: "c2" },
    { data: [{ id: "c" }], next_cursor: "c1" },
    { data: [{ id: "never" }], next_cursor: null },
  ];
  h.fake.stub("GET", "/api/v1/orders", () => ({ body: pages.shift() }));
  const ids: string[] = [];
  for await (const order of h.client.orders.listAll({ clientSessionId: "s" })) ids.push(order.id);
  assert.deepEqual(ids, ["a", "b", "c"]);
  assert.deepEqual(h.fake.requests.map((r) => r.query.cursor), [undefined, "c1", "c2"]);
  assert.equal(h.fake.requests[0].query.client_session_id, "s");

  h.fake.clear();
  h.fake.stub("GET", "/api/v1/listings", () => ({ body: fixture("listings_index") }), { times: 5 });
  for await (const listing of h.client.listings.listAll()) {
    assert.ok(listing.id);
    break;
  }
  assert.equal(h.fake.requests.length, 1);
}));

test("spend session", () => withFake(async (h) => {
  const session = await h.client.spendSession({ listingId: "L1", capCents: 500, expiresInSeconds: 60 });
  const authorization = fixture("spend_authorization_create").data;
  assert.equal(session.id, authorization.id);
  const created = await session.order({ buyerNote: { model: "cheap" } });
  assert.deepEqual(h.fake.lastRequest?.json(), { listing_id: authorization.listing_id, buyer_note: '{"model":"cheap"}', pay: "merchant_credits", spend_authorization_id: session.id });
  assert.equal(created.payment?.status, "fully_paid");
  assert.equal((await session.refresh()).remaining_cents, 500);
  assert.equal((await session.close()).status, "closed");

  h.fake.stub("POST", "/api/v1/orders", { status: 422, body: { error: "cap spent", code: "authorization_exhausted", remaining_cents: 3 } });
  await assert.rejects(session.order(), (e: SpendAuthorizationError) => e instanceof SpendAuthorizationError && e.detail("remaining_cents") === 3);
}));

test("a spend session turn streams, and refuses an unpaid turn", () => withFake(async (h) => {
  const polls = [
    orderBody("orders_show_partial", { partial_seq: 1, partial_content: "Hi" }),
    orderBody("orders_show_partial", { fulfillment_status: "delivered", partial_seq: null, partial_content: null, delivered_content: "Hi there" }),
  ];
  h.fake.stub("GET", `/api/v1/orders/${fixture("orders_create_paid").data.id}`, () => ({ body: polls.shift() }), { times: 2 });
  const session = await h.client.spendSession({ listingId: "L1", capCents: 500 });
  const chunks: string[] = [];
  const final = await session.turn({ buyerNote: "x", pollMs: 10 }, (d) => void chunks.push(d));
  assert.deepEqual(chunks, ["Hi", " there"]);
  assert.equal(final.state, "done");

  const unpaid = fixture("orders_create_unpaid");
  unpaid.payment = { status: "failed", error: "no" };
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body: unpaid });
  await assert.rejects(session.turn({ buyerNote: "x" }), NotSettled);
}));

test("wallet", () => withFake(async (h) => {
  const wallet = h.client.wallet();
  assert.equal((await wallet.balances()).length, 2);
  assert.equal(await wallet.core(), null, "the fixture holds no core credit");
  assert.equal(await wallet.coreBalanceCents(), 0);
  assert.equal((await wallet.balanceAt("alice-shop")).balance_cents, 700);
  for await (const tx of wallet.ledger()) {
    assert.equal(tx.type, "spend");
    break;
  }
  const load = await wallet.loadCore(1000);
  assert.equal(load.sats, 20_000);
  const purchase = await wallet.buySellerCredits("alice-shop", 500);
  assert.equal(purchase.order_type, "credit_purchase");

  const polls = ["pending", "pending", "paid"].map((s) => orderBody("orders_show_partial", { payment_status: s }));
  h.fake.stub("GET", `/api/v1/orders/${load.order_id}`, () => ({ body: polls.shift() }), { times: 3 });
  const order = await wallet.waitForLoad(load.order_id, { pollMs: 1000, timeoutMs: 60_000 });
  assert.ok(isPaid(order));
  assert.deepEqual(h.sleeps, [1000, 1000]);

  h.fake.stub("GET", "/api/v1/orders/x", { body: orderBody("orders_show_partial", { payment_status: "pending" }) }, { times: 10 });
  assert.equal((await wallet.waitForLoad("x", { pollMs: 5000, timeoutMs: 12_000 })).payment_status, "pending");
  h.fake.stub("GET", "/api/v1/orders/y", { body: orderBody("orders_show_partial", { payment_status: "expired" }) });
  assert.equal((await wallet.waitForLoad("y")).payment_status, "expired");
}));

test("PKCE flow", () => withFake(async (h) => {
  const flow = await PkceFlow.start(h.client.oauth, { clientName: "app", redirectUri: "http://127.0.0.1:9/cb" });
  const url = new URL(flow.authorizeUrl);
  assert.equal(url.pathname, "/oauth/authorize");
  assert.equal(url.searchParams.get("client_id"), fixture("oauth_client").client_id);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), flow.pkce.challenge);
  assert.equal(createHash("sha256").update(flow.pkce.verifier).digest("base64url"), flow.pkce.challenge);
  await assert.rejects(flow.finish({ code: "c", state: "other" }), OAuthStateMismatch);
  const token = await flow.finish({ code: "c", state: flow.pkce.state });
  assert.equal(token.access_token, "test-token-placeholder");
  assert.equal(new URLSearchParams(h.fake.lastRequest!.body).get("code_verifier"), flow.pkce.verifier);
  assert.ok(!JSON.stringify(flow.pkce).includes(flow.pkce.verifier));
}));

test("device flow: poll until approved, or take a pasted code", () => withFake(async (h) => {
  const flow = await DeviceFlow.start(h.client, { clientName: "owallet" });
  const started = new URLSearchParams(h.fake.lastRequest!.body);
  assert.equal(started.get("code_challenge"), flow.pkce.challenge);
  assert.equal(started.get("code_challenge_method"), "S256");
  assert.equal(flow.userCode, "BCDF-GHJK");
  assert.ok(flow.verificationUriComplete.endsWith("?code=BCDF-GHJK"));

  h.fake.stub("POST", "/oauth/token", { status: 400, body: { error: "authorization_pending" } });
  h.fake.stub("POST", "/oauth/token", { status: 400, body: { error: "slow_down" } });
  h.fake.stub("POST", "/oauth/token", { body: fixture("oauth_token") });
  const token = await flow.wait();
  assert.equal(token.access_token, "test-token-placeholder");
  assert.deepEqual(h.sleeps, [5000, 5000, 10000]);
  const poll = new URLSearchParams(h.fake.lastRequest!.body);
  assert.equal(poll.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(poll.get("code_verifier"), flow.pkce.verifier);

  await flow.finishWithPastedCode(" pasted\n");
  const paste = new URLSearchParams(h.fake.lastRequest!.body);
  assert.equal(paste.get("code"), "pasted");
  assert.equal(paste.get("redirect_uri"), "urn:ietf:wg:oauth:2.0:oob");

  h.fake.stub("POST", "/oauth/token", { status: 400, body: { error: "access_denied" } });
  await assert.rejects(flow.poll(), (e: unknown) => e instanceof DeviceSignInFailed && e.reason === "denied");
  assert.ok(!JSON.stringify(flow).includes(flow.authorization.device_code));
}));

test("quote flow: request, wait for the price, check out, pay", () => withFake(async (h) => {
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body: fixture("orders_create_awaiting_quote") });
  const requested = await h.client.requestQuote({ listingId: "L1", buyerNote: "https://example.com/item", quantity: 2 });
  assert.equal(requested.payment_status, "awaiting_quote");
  assert.equal(h.fake.lastRequest?.json().pay, undefined);
  assert.equal(h.fake.lastRequest?.json().quantity, 2);

  const polls = [fixture("orders_create_awaiting_quote"), fixture("orders_show_quoted")];
  h.fake.stub("GET", `/api/v1/orders/${requested.id}`, () => ({ body: polls.shift() }), { times: 2 });
  const quoted = await h.client.waitForQuote(requested.id, { pollMs: 1000 });
  assert.equal(quoted.payment_status, "quoted");
  assert.deepEqual(h.sleeps, [1000]);

  const order = await h.client.checkout(requested.id, { shippingAddress: { first_name: "A" }, checkoutData: { gift: true } });
  assert.deepEqual(h.fake.lastRequest?.json(), { checkout_data: { gift: true, shipping_address: { first_name: "A" } } });
  assert.equal(h.fake.lastRequest?.method, "PATCH");
  assert.ok(order.checkout?.complete);

  h.fake.stub("GET", "/api/v1/orders/d1", { body: fixture("orders_show_quote_declined") });
  await assert.rejects(h.client.waitForQuote("d1"), QuoteDeclined);
}));

test("renew a service lease", () => withFake(async (h) => {
  const created = await h.client.orders.renew("o1", { pay: true });
  assert.deepEqual(h.fake.lastRequest?.json(), { pay: "merchant_credits" });
  assert.match(h.fake.lastRequest!.headers["idempotency-key"], /^[0-9a-f]{32}$/);
  assert.equal(created.data.renews_service_lease_id, created.data.service_lease?.id);
}));

const ADDRESS = { first_name: "Ada", last_name: "Lovelace", address_line1: "1 Main St", city: "Austin", state: "TX", zip_code: "78701", country: "US" };

function stubAmazonQuote(h: Harness, totalCents = 1234): { id: string; seller: string } {
  const listing = fixture("listings_show_variants");
  h.fake.stub("GET", "/api/v1/listings/amazon", { body: listing });
  const awaiting = fixture("orders_create_awaiting_quote");
  const id: string = awaiting.data.id;
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body: awaiting });
  const polls = [awaiting, orderBody("orders_show_quoted", { id, total_usd_cents: totalCents }), orderBody("orders_show_quoted", { id, payment_status: "paid" })];
  h.fake.stub("GET", `/api/v1/orders/${id}`, () => ({ body: polls.shift() }), { times: 3 });
  return { id, seller: listing.data.seller.slug };
}

test("amazonOrder quotes, checks out and pays at the listing's seller", () => withFake(async (h) => {
  const { id, seller } = stubAmazonQuote(h);
  const order = await h.client.amazonOrder({ productUrl: "https://www.amazon.com/dp/B0EXAMPLE", quantity: 2, shippingAddress: ADDRESS, maxTotalCents: 2000 });
  assert.equal(order.id, id);
  assert.equal(order.payment_status, "paid");
  const create = h.fake.requests.find((r) => r.method === "POST" && r.path === "/api/v1/orders")!;
  assert.deepEqual(create.json(), { listing_id: fixture("listings_show_variants").data.id, buyer_note: "https://www.amazon.com/dp/B0EXAMPLE", quantity: 2 });
  assert.equal(h.fake.requests.find((r) => r.method === "PATCH")!.json().checkout_data.shipping_address.city, "Austin");
  assert.ok(h.fake.requests.some((r) => r.path === `/api/v1/merchant_credits/${seller}/redeem`));
}));

test("amazonOrder declines a quote above the limit and pays nothing", () => withFake(async (h) => {
  const { id } = stubAmazonQuote(h, 5000);
  h.fake.stub("POST", `/api/v1/orders/${id}/decline_quote`, { body: orderBody("orders_show_quote_declined", { id }) });
  await assert.rejects(
    h.client.amazonOrder({ productUrl: "B0EXAMPLE", shippingAddress: ADDRESS, maxTotalCents: 2000 }),
    (e: Error) => e instanceof QuoteAboveLimit && /\$50\.00, above the \$20\.00 limit/.test(e.message),
  );
  assert.ok(h.fake.requests.some((r) => r.path.endsWith("/decline_quote")));
  assert.ok(!h.fake.requests.some((r) => r.method === "PATCH" || r.path.endsWith("/redeem")));
}));

test("amazonOrder without a price in time leaves the request open", () => withFake(async (h) => {
  const awaiting = fixture("orders_create_awaiting_quote");
  h.fake.stub("GET", "/api/v1/listings/amazon", { body: fixture("listings_show_variants") });
  h.fake.stub("POST", "/api/v1/orders", { status: 201, body: awaiting });
  h.fake.stub("GET", `/api/v1/orders/${awaiting.data.id}`, { body: awaiting });
  await assert.rejects(
    h.client.amazonOrder({ productUrl: "B0EXAMPLE", shippingAddress: ADDRESS, quoteTimeoutMs: 0 }),
    (e: NotSettled) => e instanceof NotSettled && e.paymentStatus === "awaiting_quote" && /still open/.test(e.message),
  );
}));

test("waitForDelivery polls slowly and long", () => withFake(async (h) => {
  const polls = [orderBody("orders_show_partial", { fulfillment_status: "shipping" }), orderBody("orders_show_partial", { fulfillment_status: "delivered" })];
  h.fake.stub("GET", "/api/v1/orders/o1", () => ({ body: polls.shift() }), { times: 2 });
  const seen: string[] = [];
  const final = await h.client.waitForDelivery("o1", { onEvent: (e) => void seen.push(e.order.fulfillment_status) });
  assert.deepEqual(seen, ["shipping", "delivered"]);
  assert.equal(final.state, "done");
  assert.deepEqual(h.sleeps, [600_000]);
  assert.equal(DELIVERY_TIMEOUT_MS, 14 * 86_400_000);
}));
