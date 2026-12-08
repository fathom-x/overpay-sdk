import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ApiError, Auth, Client, InsufficientCredits, RetryPolicy, TransportError } from "../src/index.ts";
import { Nip98Signer, type SchnorrBackend } from "../src/nip98.ts";
import { fakeSchnorr, fixture, orderBody, startFake } from "./helper.ts";


const decodeEvent = (header: string) => JSON.parse(Buffer.from(header.replace(/^Nostr /, ""), "base64").toString("utf8"));

test("public endpoints send no auth; bearer elsewhere; envelopes are unwrapped", async () => {
  const h = await startFake();
  try {
    const page = await h.client.listings.list();
    const listing = await h.client.listings.get(page.data[0].id);
    assert.equal(page.data[0].title, "Buy Anything with a Personal Shopper");
    assert.equal(listing.title, "Metered inference");
    assert.equal(h.fake.requests[0].headers.authorization, undefined);
    assert.equal(h.fake.requests[0].headers.accept, "application/json");
    assert.match(h.fake.requests[0].headers["user-agent"], /^overpay-typescript\//);

    const account = await h.client.account.get();
    assert.equal(h.fake.lastRequest?.headers.authorization, "Bearer test-token");
    assert.equal(account.account_number, "9876543210987654");
    const credits = await h.client.credits.list();
    assert.equal(credits.length, 2);
    assert.equal(credits[0].balance_cents, 700);
  } finally {
    await h.fake.stop();
  }
});

test("order create sends the documented body and an idempotency key", async () => {
  const h = await startFake();
  try {
    const created = await h.client.orders.create({ listingId: "L1", buyerNote: { prompt: "hi" }, variant: "cheap", authorizationCents: 49.2, clientSessionId: "conv-1" });
    const request = h.fake.lastRequest!;
    assert.deepEqual(request.json(), {
      listing_id: "L1", buyer_note: '{"prompt":"hi"}', variant: "cheap", pay: "merchant_credits", authorization_cents: 50, client_session_id: "conv-1",
    });
    assert.match(request.headers["idempotency-key"], /^[0-9a-f]{32}$/);
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(created.payment?.status, "fully_paid");
    assert.equal(created.payment?.amount_redeemed_cents, 50);
  } finally {
    await h.fake.stop();
  }
});

test("since_seq rides along and an omitted buffer is not invented", async () => {
  const h = await startFake();
  try {
    h.fake.stub("GET", "/api/v1/orders/o1", { body: orderBody("orders_show_partial", { partial_content: null }) });
    const order = await h.client.orders.get("o1", { sinceSeq: 1 });
    assert.deepEqual(h.fake.lastRequest?.query, { since_seq: "1" });
    assert.equal(order.partial_content, undefined);
    assert.equal(order.partial_seq, 1);
  } finally {
    await h.fake.stop();
  }
});

test("GETs retry on 503 and honor Retry-After up to the cap; a GET that keeps failing throws the last error", async () => {
  const h = await startFake();
  try {
    h.fake.stub("GET", "/api/v1/account", { status: 503, body: { error: "down", code: "upstream_unavailable" }, headers: { "Retry-After": "1" } });
    h.fake.stub("GET", "/api/v1/account", { body: fixture("account_show") });
    assert.equal((await h.client.account.get()).account_number, "9876543210987654");
    assert.equal(h.fake.requests.length, 2);
    assert.deepEqual(h.sleeps, [50]);

    h.fake.clear();
    h.fake.stub("GET", "/api/v1/account", { status: 429, body: { error: "slow down", code: "conflict" } }, { times: 5 });
    await assert.rejects(h.client.account.get(), (e: ApiError) => e.status === 429);
    assert.equal(h.fake.requests.length, 3);
  } finally {
    await h.fake.stop();
  }
});

test("a keyed write is not repeated after a 502 unless opted in", async () => {
  const h = await startFake();
  try {
    h.fake.stub("POST", "/api/v1/orders", { status: 502, body: "<html><title>Bad Gateway</title></html>" }, { times: 3 });
    await assert.rejects(h.client.orders.create({ listingId: "L1" }), (e: ApiError) => /web page instead of a reply \("Bad Gateway"\)/.test(e.message));
    assert.equal(h.fake.requests.length, 1);

    h.fake.clear();
    h.fake.stub("POST", "/api/v1/orders", { status: 502, body: "" });
    h.fake.stub("POST", "/api/v1/orders", { status: 201, body: fixture("orders_create_unpaid") });
    const opted = new Client({ baseUrl: h.fake.url, token: "t", retryAmbiguousWrites: true, retryPolicy: new RetryPolicy({ baseDelayMs: 1, maxDelayMs: 1 }), sleep: async () => {} });
    const created = await opted.orders.create({ listingId: "L1" });
    assert.equal(created.payment, undefined);
    assert.equal(h.fake.requests.length, 2);
    assert.equal(h.fake.requests[0].headers["idempotency-key"], h.fake.requests[1].headers["idempotency-key"]);
  } finally {
    await h.fake.stop();
  }
});

test("a write without automatic keys never retries; one still in progress is asked again; other 409s throw", async () => {
  const h = await startFake();
  try {
    const bare = new Client({ baseUrl: h.fake.url, token: "t", idempotencyKeys: false, sleep: async () => {} });
    h.fake.stub("POST", "/api/v1/orders", { status: 503, body: { error: "x", code: "upstream_unavailable" } }, { times: 3 });
    await assert.rejects(bare.orders.create({ listingId: "L1" }), ApiError);
    assert.equal(h.fake.requests.length, 1);
    assert.equal(h.fake.lastRequest?.headers["idempotency-key"], undefined);

    h.fake.clear();
    h.fake.stub("POST", "/api/v1/orders", { status: 409, body: { error: "running", code: "idempotency_request_in_progress" } });
    h.fake.stub("POST", "/api/v1/orders", { status: 201, body: fixture("orders_create_paid"), headers: { "Idempotent-Replayed": "true" } });
    const created = await h.client.orders.create({ listingId: "L1" });
    assert.equal(created.payment?.status, "fully_paid");
    assert.equal(h.fake.requests.length, 2);

    h.fake.clear();
    h.fake.stub("POST", "/api/v1/orders", { status: 409, body: { error: "dup", code: "duplicate_settlement" } });
    await assert.rejects(h.client.orders.create({ listingId: "L1" }), (e: ApiError) => e.code === "duplicate_settlement");
    assert.equal(h.fake.requests.length, 1);
  } finally {
    await h.fake.stop();
  }
});

test("connection refused is a transport error, not ambiguous, and retried for reads", async () => {
  const sleeps: number[] = [];
  // A port that was just free: nothing listens on it.
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const dead = new Client({ baseUrl: `http://127.0.0.1:${port}`, token: "t", retryPolicy: new RetryPolicy({ maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 }), sleep: async (ms) => void sleeps.push(ms) });
  await assert.rejects(dead.account.get(), (e: TransportError) => e instanceof TransportError && !e.ambiguous);
  assert.equal(sleeps.length, 1);
});

test("API errors carry status, code and details", async () => {
  const h = await startFake();
  try {
    h.fake.stub("POST", "/api/v1/orders", { status: 402, body: fixture("error_insufficient_credits") });
    await assert.rejects(h.client.orders.create({ listingId: "L1", authorizationCents: 50 }), (e: InsufficientCredits) => {
      assert.ok(e instanceof InsufficientCredits);
      assert.equal(e.status, 402);
      assert.equal(e.detail("authorization_cents"), 50);
      assert.ok(e.insufficientCredits && e.knownCode);
      return true;
    });
  } finally {
    await h.fake.stop();
  }
});

test("NIP-98 signs every attempt over the final URL and the exact body", async () => {
  const h = await startFake();
  try {
    const signer = new Nip98Signer("11".repeat(32), fakeSchnorr);
    const client = new Client({ baseUrl: h.fake.url, token: "t", signer, retryPolicy: new RetryPolicy({ maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 }), sleep: async () => {} });
    h.fake.stub("POST", "/api/v1/orders", { status: 503, body: { error: "x", code: "upstream_unavailable" } });
    h.fake.stub("POST", "/api/v1/orders", { status: 201, body: fixture("orders_create_paid") });
    await client.orders.create({ listingId: "L1", buyerNote: "exact bytes" });
    assert.equal(h.fake.requests.length, 2);
    for (const request of h.fake.requests) {
      assert.equal(request.headers.authorization, "Bearer t");
      const event = decodeEvent(request.headers["x-nostr-signature"]);
      const tags = Object.fromEntries(event.tags);
      assert.equal(tags.u, `${h.fake.url}/api/v1/orders`);
      assert.equal(tags.method, "POST");
      assert.equal(tags.payload, createHash("sha256").update(request.body).digest("hex"));
      assert.equal(event.kind, 27235);
      assert.equal(event.pubkey, signer.pubkey);
    }
    await client.listings.list();
    assert.equal(h.fake.lastRequest?.headers["x-nostr-signature"], undefined, "public endpoints are unsigned");
    await client.account.get({ auth: Auth.nip98(signer) });
    const event = decodeEvent(h.fake.lastRequest!.headers.authorization);
    assert.equal(Object.fromEntries(event.tags).payload, undefined, "a GET carries no payload tag");
  } finally {
    await h.fake.stop();
  }
});

test("requests outside the typed resources, URL handling, and the other resources", async () => {
  const h = await startFake();
  try {
    h.fake.stub("GET", "/api/v1/something", { body: { data: { x: 1 } } });
    const response = await h.client.execute({ method: "GET", path: "/api/v1/something", query: { a: 1, b: null, ids: ["p", "q"] } });
    assert.deepEqual(response.data, { x: 1 });
    assert.equal(h.fake.lastRequest?.path, "/api/v1/something");

    const client = new Client({ baseUrl: "http://api.example:80/", publicUrl: "https://overpay.example/" });
    assert.equal(client.baseUrl, "http://api.example");
    assert.equal(client.publicUrl, "https://overpay.example");
    assert.equal(client.toPublicUrl("http://api.example/orders/1"), "https://overpay.example/orders/1");
    assert.equal(client.toPublicUrl("http://elsewhere/x"), "http://elsewhere/x");
    assert.throws(() => new Client({ baseUrl: "not a url" }), TypeError);

    const seller = await h.client.sellers.get("alice-shop");
    assert.equal(seller.slug, "alice-shop");
    await h.client.credits.balance("alice shop");
    assert.equal(h.fake.lastRequest?.path, "/api/v1/merchant_credits/alice%20shop");
    const load = await h.client.credits.load({ amountCents: 1000 });
    assert.deepEqual(h.fake.lastRequest?.json(), { amount_cents: 1000 });
    assert.match(load.bolt11, /^lntb/);
    await h.client.credits.transactions({ since: new Date(Date.UTC(2026, 0, 1)), limit: 10 });
    assert.equal(h.fake.lastRequest?.query.since, "2026-01-01T00:00:00.000Z");
    const purchase = await h.client.credits.purchase("alice-shop", { amountCents: 500 });
    assert.equal(purchase.payment_address, "0x1111111111111111111111111111111111111111");

    const auth = await h.client.spendAuthorizations.create({ listingId: "L1", capCents: 500, expiresInSeconds: 60 });
    assert.deepEqual(h.fake.lastRequest?.json(), { listing_id: "L1", cap_cents: 500, expires_in_seconds: 60 });
    assert.equal(auth.status, "open");
    assert.equal((await h.client.spendAuthorizations.close(auth.id)).status, "closed");

    await h.client.buyer.register({ username: "bob", auth: Auth.nip98(new Nip98Signer("22".repeat(32), fakeSchnorr)) });
    assert.deepEqual(h.fake.lastRequest?.json(), { username: "bob" });
    assert.match(h.fake.lastRequest!.headers.authorization, /^Nostr /);

    const metadata = await h.client.oauth.metadata();
    assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
    await h.client.oauth.exchangeCode({ code: "c", redirectUri: "http://127.0.0.1:1/cb", codeVerifier: "v", clientId: "id" });
    assert.equal(h.fake.lastRequest?.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(h.fake.lastRequest?.body, "grant_type=authorization_code&code=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb&code_verifier=v&client_id=id");
  } finally {
    await h.fake.stop();
  }
});

test("auth coerces every credential shape and refuses a token with a line break", async () => {
  assert.equal(Auth.coerce(null).kind, "none");
  assert.equal(Auth.coerce("tok").kind, "bearer");
  assert.equal(Auth.coerce(new Nip98Signer("33".repeat(32), fakeSchnorr)).kind, "nip98");
  assert.throws(() => Auth.coerce(42 as never), TypeError);
  await assert.rejects(Auth.bearer("a\nb").headers("GET", "http://x", null), /line breaks/);
  const broken = Auth.nip98({ signNip98: () => { throw new Error("boom"); } });
  await assert.rejects(broken.headers("GET", "http://x", null), (e: Error) => e.name === "SignError" && /nip98 sign: boom/.test(e.message));
});
