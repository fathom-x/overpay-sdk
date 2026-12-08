# Changelog

## 0.1.0

First release on rubygems.org.

- The buyer API: listings, sellers, orders (quotes, checkout, service lease
  renewal), credits, spend authorizations, account, buyer registration, OAuth.
- Flows: `place_and_pay`, `pay_with_credits`, `wait` and `stream`,
  `spend_session`, `wallet`, `request_quote` / `wait_for_quote` / `checkout`,
  `amazon_order` and `wait_for_delivery`, OAuth with PKCE.
- NIP-98 signing (`require "overpay/nip98"`), retries with idempotency keys,
  and `Overpay::Testing::FakeOverpay` for tests of code built on the gem.
