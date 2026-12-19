# Changelog

## 0.0.2

- `credits.load_zcash(amount_cents:)`: load Core credits with Zcash over the
  API (an address, the amount in ZEC and a `zcash:` URI to pay).
- `Flows::DeviceFlow`: sign in with a code (OAuth device authorization), for
  tools that can't take a localhost redirect.
- A streamed JSON deliverable no longer prints a stray tail.
- The bundled spec now holds only the buyer API.

## 0.0.1

First release on rubygems.org.

- The buyer API: listings, sellers, orders (quotes, checkout, service lease
  renewal), credits, spend authorizations, account, buyer registration, OAuth.
- Flows: `place_and_pay`, `pay_with_credits`, `wait` and `stream`,
  `spend_session`, `wallet`, `request_quote` / `wait_for_quote` / `checkout`,
  `amazon_order` and `wait_for_delivery`, OAuth with PKCE.
- NIP-98 signing (`require "overpay/nip98"`), retries with idempotency keys,
  and `Overpay::Testing::FakeOverpay` for tests of code built on the gem.
