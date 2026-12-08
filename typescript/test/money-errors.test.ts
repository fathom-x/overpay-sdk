import { test } from "node:test";
import assert from "node:assert/strict";
import { ApiError, CheckoutInvalid, IdempotencyError, InsufficientCredits, Money, NotFound, SpendAuthorizationError, SpendLimitReached, Unauthorized } from "../src/index.ts";

test("parseCents reads every JSON number shape and rejects anything else", () => {
  assert.equal(Money.parseCents(500), 500);
  assert.equal(Money.parseCents(9990.8444), 9990.8444);
  assert.equal(Money.parseCents("12.34565"), 12.3457);
  assert.equal(Money.parseCents("0.00005"), 0.0001);
  assert.equal(Money.parseCents(null), null);
  assert.throws(() => Money.parseCents("12 dollars"), TypeError);
  assert.throws(() => Money.parseCents({} as never), TypeError);
});

test("rounding helpers", () => {
  assert.equal(Money.wholeCents(49.2), 50);
  assert.equal(Money.wholeCents(50), 50);
  assert.equal(Money.ceilCents(0.00001), 0.0001);
  assert.equal(Money.ceilCents(1.5), 1.5);
});

test("formatUsd", () => {
  assert.equal(Money.formatUsd(1234), "$12.34");
  assert.equal(Money.formatUsd(123456), "$1,234.56");
  assert.equal(Money.formatUsd(0.0756), "$0.000756");
  assert.equal(Money.formatUsd(50), "$0.50");
  assert.equal(Money.formatUsd(100), "$1.00");
  assert.equal(Money.formatUsd(null), "$0.00");
});

test("codes pick the subclass and keep the details; unknown codes are tolerated", () => {
  const e = ApiError.fromResponse(422, JSON.stringify({ error: "cap", code: "authorization_exhausted", remaining_cents: 3 }));
  assert.ok(e instanceof SpendAuthorizationError);
  assert.equal(e.apiMessage, "cap");
  assert.deepEqual(e.details, { remaining_cents: 3 });
  assert.ok(ApiError.fromResponse(402, '{"code":"no_credits"}') instanceof InsufficientCredits);
  assert.ok(ApiError.fromResponse(422, '{"code":"checkout_invalid"}') instanceof CheckoutInvalid);
  assert.ok(ApiError.fromResponse(409, '{"code":"idempotency_key_reused"}') instanceof IdempotencyError);
  assert.ok(ApiError.fromResponse(404, "gone") instanceof NotFound);
  assert.ok(ApiError.fromResponse(401, "") instanceof Unauthorized);
  const limited = ApiError.fromResponse(402, JSON.stringify({ error: "limit", code: "spend_limit_reached", remaining_cents: 120, resets_at: null }));
  assert.ok(limited instanceof SpendLimitReached);
  assert.ok(limited.spendLimitReached && !limited.insufficientCredits);
  assert.equal(limited.detail("remaining_cents"), 120);
  const unknown = ApiError.fromResponse(422, '{"code":"brand_new_code"}');
  assert.equal(unknown.constructor, ApiError);
  assert.equal(unknown.knownCode, false);
  assert.equal(ApiError.fromResponse(422, '{"error":"x","code":"conflict"}').message, 'HTTP 422: {"error":"x","code":"conflict"}');
});

test("a firewall block page becomes one sentence; long bodies are cut on a character boundary", () => {
  const blocked = ApiError.fromResponse(403, "<!DOCTYPE html><html><head><title>Attention Required!</title></head><body><h1>Sorry, you have been blocked</h1></body></html>");
  assert.match(blocked.message, /web page instead of a reply \("Sorry, you have been blocked"\)\. The request was blocked before it reached Overpay/);
  const long = ApiError.fromResponse(500, "é".repeat(1500));
  assert.match(long.message, /\.\.\. \(1000 more bytes\)$/);
  assert.ok(!long.message.includes("�"));
});
