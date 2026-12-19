// The SDK against the API contract: the spec copy in spec/ and the fixtures
// the marketplace's own tests pin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ApiError, OPERATIONS, VERSION, Money, isMetered, authorizationBounds, variantOf, isTerminal, isOffloaded, isDelivered, isLeaseLive, type Client } from "../src/index.ts";
import { DEFAULT_FIXTURES, fixtureIndex, FIXTURE_DIR } from "../src/testing.ts";
import { fixture, orderBody, startFake } from "./helper.ts";

const SPEC = JSON.parse(readFileSync(new URL("../spec/overpay-v1.json", import.meta.url), "utf8"));
const INDEX = fixtureIndex();

// Buyer operations this SDK implements, and how to call each against the fake.
// `body` says what the call returns: the envelope's `data`, the whole body, or a page.
type Call = { method: string; call: (c: Client) => Promise<unknown>; returns: "data" | "whole" | "page" | "browser" };
const IMPLEMENTED: Record<string, Call> = {
  listListings: { method: "listings.list", call: (c) => c.listings.list(), returns: "page" },
  getListing: { method: "listings.get", call: (c) => c.listings.get("L1"), returns: "data" },
  getSeller: { method: "sellers.get", call: (c) => c.sellers.get("alice"), returns: "data" },
  listOrders: { method: "orders.list", call: (c) => c.orders.list(), returns: "page" },
  createOrder: { method: "orders.create", call: (c) => c.orders.create({ listingId: "L1" }), returns: "whole" },
  getOrder: { method: "orders.get", call: (c) => c.orders.get("o1"), returns: "data" },
  acceptQuote: { method: "orders.acceptQuote", call: (c) => c.orders.acceptQuote("o1"), returns: "data" },
  declineQuote: { method: "orders.declineQuote", call: (c) => c.orders.declineQuote("o1"), returns: "data" },
  updateCheckout: { method: "orders.updateCheckout", call: (c) => c.orders.updateCheckout("o1", { checkoutData: {} }), returns: "data" },
  renewServiceLease: { method: "orders.renew", call: (c) => c.orders.renew("o1"), returns: "whole" },
  createSpendAuthorization: { method: "spendAuthorizations.create", call: (c) => c.spendAuthorizations.create({ listingId: "L1", capCents: 500 }), returns: "data" },
  getSpendAuthorization: { method: "spendAuthorizations.get", call: (c) => c.spendAuthorizations.get("s1"), returns: "data" },
  closeSpendAuthorization: { method: "spendAuthorizations.close", call: (c) => c.spendAuthorizations.close("s1"), returns: "data" },
  listMerchantCredits: { method: "credits.list", call: (c) => c.credits.list(), returns: "data" },
  listMerchantCreditTransactions: { method: "credits.transactions", call: (c) => c.credits.transactions(), returns: "page" },
  loadCoreCredits: { method: "credits.load", call: (c) => c.credits.load({ amountCents: 500 }), returns: "data" },
  loadCoreCreditsZcash: { method: "credits.loadZcash", call: (c) => c.credits.loadZcash({ amountCents: 500 }), returns: "data" },
  getMerchantCreditBalance: { method: "credits.balance", call: (c) => c.credits.balance("alice"), returns: "data" },
  purchaseMerchantCredits: { method: "credits.purchase", call: (c) => c.credits.purchase("alice", { amountCents: 500 }), returns: "data" },
  redeemMerchantCredits: { method: "credits.redeem", call: (c) => c.credits.redeem("alice", { orderId: "o1" }), returns: "data" },
  getAccount: { method: "account.get", call: (c) => c.account.get(), returns: "data" },
  registerBuyer: { method: "buyer.register", call: (c) => c.buyer.register(), returns: "data" },
  createWebSession: { method: "buyer.webSession", call: (c) => c.buyer.webSession(), returns: "data" },
  getOAuthMetadata: { method: "oauth.metadata", call: (c) => c.oauth.metadata(), returns: "whole" },
  registerOAuthClient: { method: "oauth.registerClient", call: (c) => c.oauth.registerClient({ clientName: "x", redirectUris: ["http://127.0.0.1/cb"] }), returns: "whole" },
  exchangeOAuthToken: { method: "oauth.exchangeCode", call: (c) => c.oauth.exchangeCode({ code: "c", redirectUri: "r", codeVerifier: "v", clientId: "i" }), returns: "whole" },
  startDeviceAuthorization: { method: "oauth.startDeviceAuthorization", call: (c) => c.oauth.startDeviceAuthorization({ codeChallenge: "c" }), returns: "whole" },
  authorizeOAuth: { method: "oauth.authorizeUrl (browser)", call: async () => null, returns: "browser" },
  approveOAuth: { method: "the user's browser", call: async () => null, returns: "browser" },
};

test("VERSION is the package's version", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

test("generated code is current", () => {
  execFileSync(process.execPath, ["scripts/codegen.mjs", "--check"], { cwd: new URL("..", import.meta.url), stdio: "pipe" });
});

test("every buyer operation is implemented", () => {
  const buyer = Object.values(OPERATIONS).filter((op) => op.audience === "buyer").map((op) => op.id).sort();
  const implemented = Object.keys(IMPLEMENTED).filter((id) => id in OPERATIONS).sort();
  assert.deepEqual(implemented, buyer);
});

test("the operation table matches the spec", () => {
  for (const op of Object.values(OPERATIONS)) {
    assert.equal(SPEC.paths[op.path]?.[op.method.toLowerCase()]?.operationId, op.id, `${op.method} ${op.path}`);
  }
});

test("every success fixture comes back exactly as sent, through the SDK method for its operation", async () => {
  const h = await startFake();
  try {
    for (const [file, entry] of Object.entries(INDEX)) {
      if (entry.status >= 400) continue;
      const impl = IMPLEMENTED[entry.operation];
      assert.ok(impl, `${file}: no SDK method for ${entry.operation}`);
      if (impl.returns === "browser") continue;
      const body = fixture(file.replace(/\.json$/, ""));
      const op = OPERATIONS[entry.operation];
      h.fake.clear();
      h.fake.stub(op.method, concretePath(op.path, impl.method), { status: entry.status, body });
      const result = (await impl.call(h.client)) as any;
      if (impl.returns === "page") {
        assert.deepEqual(result.data, body.data, file);
        assert.equal(result.nextCursor, body.next_cursor ?? null, file);
      } else if (impl.returns === "data") {
        assert.deepEqual(result, body.data, file);
      } else {
        assert.deepEqual(result, body, file);
      }
    }
  } finally {
    await h.fake.stop();
  }
});

test("every error fixture carries a known code", () => {
  for (const [file, entry] of Object.entries(INDEX)) {
    if (entry.status < 400) continue;
    const error = ApiError.fromResponse(entry.status, JSON.stringify(fixture(file.replace(/\.json$/, ""))));
    assert.ok(error.knownCode, `${file}: error without a known code (${error.code})`);
  }
});

// Cents is a number: a balance reads 9990.8444 once sub-cent charges land on
// it. Every cents field must survive the trip with its fraction.
test("every cents field keeps a fraction", async () => {
  const cents = centsProperties();
  assert.ok(cents.has("credit_balance_cents") && cents.has("balance_cents"));
  const h = await startFake();
  try {
    let checked = 0;
    for (const [file, entry] of Object.entries(INDEX)) {
      const impl = IMPLEMENTED[entry.operation];
      if (entry.status >= 400 || impl.returns === "browser") continue;
      const body = fractionalize(fixture(file.replace(/\.json$/, "")), cents);
      const op = OPERATIONS[entry.operation];
      h.fake.clear();
      h.fake.stub(op.method, concretePath(op.path, impl.method), { status: entry.status, body });
      const result = await impl.call(h.client);
      walk(result, (key, value) => {
        if (cents.has(key) && typeof value === "number") {
          checked += 1;
          assert.equal(value % 1, 0.5, `${file}: ${key} lost its fraction`);
          assert.equal(Money.parseCents(value), value);
        }
      });
    }
    assert.ok(checked > 20, `only ${checked} cents fields checked`);
  } finally {
    await h.fake.stop();
  }
});

test("every success fixture has a fake default route", () => {
  for (const entry of Object.values(INDEX)) {
    if (entry.status >= 400 || ["authorizeOAuth", "approveOAuth"].includes(entry.operation)) continue;
    assert.ok(entry.operation in DEFAULT_FIXTURES, `FakeOverpay has no default fixture for ${entry.operation}`);
  }
  for (const stem of Object.values(DEFAULT_FIXTURES)) assert.ok(`${stem}.json` in INDEX, `default fixture ${stem} is not in the index`);
  assert.ok(FIXTURE_DIR.endsWith("/spec/fixtures/"));
});

test("the helpers read the interesting parts", () => {
  const listing = fixture("listings_show_variants").data;
  assert.ok(isMetered(listing));
  assert.deepEqual(authorizationBounds(listing, "premium"), [100, 2000]);
  assert.deepEqual(authorizationBounds(listing, "cheap"), [5, 500]);
  assert.deepEqual(variantOf(listing, "cheap")?.rate_card, { input_per_mtok_cents: 10 });

  const rejected = fixture("orders_show_rejected").data;
  assert.ok(isTerminal(rejected));
  assert.equal(rejected.rejection.reason_code, "authorization_too_low");

  const offloaded = fixture("orders_show_offloaded").data;
  assert.ok(isOffloaded(offloaded) && isDelivered(offloaded));

  const leased = fixture("orders_show_service_lease").data;
  assert.ok(isLeaseLive(leased.service_lease));
  assert.ok(!isTerminal(orderBody("orders_show_partial").data));
});

// The path the call above requests, for a stub on it.
function concretePath(template: string, method: string): string {
  const id = method.startsWith("spend") ? "s1" : method.startsWith("listings") ? "L1" : "o1";
  return template.replace("{id}", id).replace("{slug}", "alice").replace("{seller_slug}", "alice");
}

function centsProperties(): Set<string> {
  const out = new Set<string>();
  const isCents = (s: any) => {
    const ref = (v: any) => v && typeof v === "object" && /\/(Nullable)?Cents$/.test(String(v.$ref ?? ""));
    return ref(s) || (s && Array.isArray(s.allOf) && s.allOf.some(ref));
  };
  const visit = (v: any) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") {
      for (const [name, schema] of Object.entries(v.properties ?? {})) if (isCents(schema)) out.add(name);
      Object.values(v).forEach(visit);
    }
  };
  visit(SPEC.components.schemas);
  return out;
}

function fractionalize(value: any, cents: Set<string>): any {
  if (Array.isArray(value)) return value.map((v) => fractionalize(v, cents));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cents.has(k) && Number.isInteger(v) ? (v as number) + 0.5 : fractionalize(v, cents)]));
  }
  return value;
}

function walk(value: any, visit: (key: string, value: unknown) => void): void {
  if (Array.isArray(value)) value.forEach((v) => walk(v, visit));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      visit(k, v);
      walk(v, visit);
    }
  }
}
