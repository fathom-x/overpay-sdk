from __future__ import annotations

import base64
import hashlib
import unittest
from urllib.parse import parse_qs, urlsplit

from overpay import (
    DELIVERY_TIMEOUT, DeviceFlow, DeviceSignInFailed, QuoteAboveLimit,
    InsufficientCredits, NotSettled, OAuthStateMismatch, PkceFlow, QuoteDeclined, SpendAuthorizationError, is_paid,
)
from overpay.testing import Answer

from .helper import FakeTestCase, fixture, order_body


class FlowsTest(FakeTestCase):
    def test_place_and_pay_in_one_call(self) -> None:
        settled = self.client.place_and_pay(listing_id="L1", buyer_note="hi", authorization_cents=50)
        self.assertEqual(settled.status, "fully_paid")
        self.assertEqual(settled.amount_redeemed_cents, 50)
        self.assertTrue(is_paid(settled.order))
        self.assertEqual(self.fake.last_request.json()["pay"], "merchant_credits")

    def test_place_and_pay_raises_when_credits_run_short(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=402, body=fixture("error_insufficient_credits"))
        with self.assertRaises(InsufficientCredits):
            self.client.place_and_pay(listing_id="L1", authorization_cents=50)

        body = fixture("orders_create_unpaid")
        body["payment"] = {"status": "failed", "error": "No credits"}
        self.fake.stub("POST", "/api/v1/orders", status=201, body=body)
        with self.assertRaises(NotSettled) as ctx:
            self.client.place_and_pay(listing_id="L1")
        self.assertEqual(ctx.exception.order_id, body["data"]["id"])
        self.assertEqual(ctx.exception.payment_status, "failed")
        self.assertIn("No credits", str(ctx.exception))

    def test_place_and_pay_reads_an_order_born_paid_without_a_payment_key(self) -> None:
        body = fixture("orders_create_paid")
        del body["payment"]
        self.fake.stub("POST", "/api/v1/orders", status=201, body=body)
        self.assertEqual(self.client.place_and_pay(listing_id="L1").status, "already_paid")

    def test_two_step_pay(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_unpaid"))
        created = self.client.create_unpaid_order(listing_id="L1")
        self.assertNotIn("pay", self.fake.last_request.json())
        redemption = self.client.pay_with_credits("alice-shop", created["data"]["id"])
        self.assertEqual(redemption["status"], "fully_paid")
        self.assertEqual(self.fake.last_request.json(), {"order_id": created["data"]["id"]})

        self.fake.stub("POST", "/api/v1/merchant_credits/alice-shop/redeem",
                       body={"data": {"status": "partial", "amount_redeemed_cents": 5, "message": "short"}})
        with self.assertRaises(NotSettled):
            self.client.pay_with_credits("alice-shop", created["data"]["id"])

    def test_pagination_walks_cursors_stops_on_a_repeat_and_is_lazy(self) -> None:
        self.responses("GET", "/api/v1/orders", [
            {"data": [{"id": "a"}], "next_cursor": "c1"},
            {"data": [{"id": "b"}], "next_cursor": "c2"},
            {"data": [{"id": "c"}], "next_cursor": "c1"},
            {"data": [{"id": "never"}], "next_cursor": None},
        ])
        ids = [o["id"] for o in self.client.orders.list_all(client_session_id="s")]
        self.assertEqual(ids, ["a", "b", "c"])
        self.assertEqual([r.query.get("cursor") for r in self.fake.requests], [None, "c1", "c2"])
        self.assertEqual(self.fake.requests[0].query["client_session_id"], "s")

        self.fake.clear()
        self.fake.stub("GET", "/api/v1/listings", body=fixture("listings_index"), times=5)
        for listing in self.client.listings.list_all():
            self.assertTrue(listing["id"])
            break
        self.assertEqual(len(self.fake.requests), 1)

    def test_spend_session(self) -> None:
        session = self.client.spend_session(listing_id="L1", cap_cents=500, expires_in_seconds=60)
        authorization = fixture("spend_authorization_create")["data"]
        self.assertEqual(session.id, authorization["id"])
        created = session.order(buyer_note={"model": "cheap"})
        self.assertEqual(self.fake.last_request.json(), {
            "listing_id": authorization["listing_id"], "buyer_note": '{"model":"cheap"}', "pay": "merchant_credits",
            "spend_authorization_id": session.id,
        })
        self.assertEqual(created["payment"]["status"], "fully_paid")
        self.assertEqual(session.refresh()["remaining_cents"], 500)
        self.assertEqual(session.close()["status"], "closed")

        self.fake.stub("POST", "/api/v1/orders", status=422,
                       body={"error": "cap spent", "code": "authorization_exhausted", "remaining_cents": 3})
        with self.assertRaises(SpendAuthorizationError) as ctx:
            session.order()
        self.assertEqual(ctx.exception.detail("remaining_cents"), 3)

    def test_a_spend_session_turn_streams_and_refuses_an_unpaid_turn(self) -> None:
        order_id = fixture("orders_create_paid")["data"]["id"]
        self.responses("GET", f"/api/v1/orders/{order_id}", [
            order_body(partial_seq=1, partial_content="Hi"),
            order_body(fulfillment_status="delivered", partial_seq=None, partial_content=None,
                       delivered_content="Hi there"),
        ])
        chunks: list[str] = []
        with self.client.spend_session(listing_id="L1", cap_cents=500) as session:
            final = session.turn(buyer_note="x", poll=0.01, on_delta=chunks.append)
            self.assertEqual(chunks, ["Hi", " there"])
            self.assertEqual(final.state, "done")

            unpaid = fixture("orders_create_unpaid")
            unpaid["payment"] = {"status": "failed", "error": "no"}
            self.fake.stub("POST", "/api/v1/orders", status=201, body=unpaid)
            with self.assertRaises(NotSettled):
                session.turn(buyer_note="x")
        self.assertTrue(self.fake.last_request.path.endswith("/close"), "leaving the block closes the cap")

    def test_wallet(self) -> None:
        wallet = self.client.wallet()
        self.assertEqual(len(wallet.balances()), 2)
        self.assertIsNone(wallet.core(), "the fixture holds no core credit")
        self.assertEqual(wallet.core_balance_cents(), 0)
        self.assertEqual(wallet.balance_at("alice-shop")["balance_cents"], 700)
        self.assertEqual(next(iter(wallet.ledger()))["type"], "spend")
        load = wallet.load_core(1000)
        self.assertEqual(load["sats"], 20_000)
        self.assertEqual(wallet.buy_seller_credits("alice-shop", 500)["order_type"], "credit_purchase")

        self.responses("GET", f"/api/v1/orders/{load['order_id']}",
                       [order_body(payment_status=s) for s in ("pending", "pending", "paid")])
        self.assertTrue(is_paid(wallet.wait_for_load(load["order_id"], poll=1, timeout=60)))
        self.assertEqual(self.sleeps, [1, 1])

        self.fake.stub("GET", "/api/v1/orders/x", body=order_body(payment_status="pending"), times=10)
        self.assertEqual(wallet.wait_for_load("x", poll=5, timeout=12)["payment_status"], "pending")
        self.fake.stub("GET", "/api/v1/orders/y", body=order_body(payment_status="expired"))
        self.assertEqual(wallet.wait_for_load("y")["payment_status"], "expired")

    def test_pkce_flow(self) -> None:
        flow = PkceFlow.start(self.client.oauth, client_name="app", redirect_uri="http://127.0.0.1:9/cb")
        url = urlsplit(flow.authorize_url)
        query = {k: v[0] for k, v in parse_qs(url.query).items()}
        self.assertEqual(url.path, "/oauth/authorize")
        self.assertEqual(query["client_id"], fixture("oauth_client")["client_id"])
        self.assertEqual(query["code_challenge_method"], "S256")
        self.assertEqual(query["code_challenge"], flow.pkce.challenge)
        digest = base64.urlsafe_b64encode(hashlib.sha256(flow.pkce.verifier.encode()).digest()).rstrip(b"=")
        self.assertEqual(digest.decode(), flow.pkce.challenge)
        with self.assertRaises(OAuthStateMismatch):
            flow.finish(code="c", state="other")
        token = flow.finish(code="c", state=flow.pkce.state)
        self.assertEqual(token["access_token"], "test-token-placeholder")
        self.assertEqual(parse_qs(self.fake.last_request.body.decode())["code_verifier"], [flow.pkce.verifier])
        self.assertNotIn(flow.pkce.verifier, repr(flow.pkce))

    def test_device_flow(self) -> None:
        flow = DeviceFlow.start(self.client, client_name="owallet")
        started = {k: v[0] for k, v in parse_qs(self.fake.last_request.body.decode()).items()}
        self.assertEqual(started["code_challenge"], flow.pkce.challenge)
        self.assertEqual(started["code_challenge_method"], "S256")
        self.assertEqual(flow.user_code, "BCDF-GHJK")
        self.assertTrue(flow.verification_uri_complete.endswith("?code=BCDF-GHJK"))

        self.fake.stub("POST", "/oauth/token", status=400, body={"error": "authorization_pending"})
        self.fake.stub("POST", "/oauth/token", status=400, body={"error": "slow_down"})
        self.fake.stub("POST", "/oauth/token", body=fixture("oauth_token"))
        token = flow.wait()
        self.assertEqual(token["access_token"], "test-token-placeholder")
        self.assertEqual(self.clock.sleeps, [5, 5, 10])
        poll = parse_qs(self.fake.last_request.body.decode())
        self.assertEqual(poll["grant_type"], ["urn:ietf:params:oauth:grant-type:device_code"])
        self.assertEqual(poll["code_verifier"], [flow.pkce.verifier])

        flow.finish_with_pasted_code(" pasted\n")
        paste = parse_qs(self.fake.last_request.body.decode())
        self.assertEqual(paste["code"], ["pasted"])
        self.assertEqual(paste["redirect_uri"], ["urn:ietf:wg:oauth:2.0:oob"])

        self.fake.stub("POST", "/oauth/token", status=400, body={"error": "access_denied"})
        with self.assertRaises(DeviceSignInFailed) as raised:
            flow.poll()
        self.assertEqual(raised.exception.reason, "denied")
        self.assertNotIn(flow.authorization["device_code"], repr(flow))

    def test_quote_flow_request_wait_check_out(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_awaiting_quote"))
        requested = self.client.request_quote(listing_id="L1", buyer_note="https://example.com/item", quantity=2)
        self.assertEqual(requested["payment_status"], "awaiting_quote")
        self.assertNotIn("pay", self.fake.last_request.json())
        self.assertEqual(self.fake.last_request.json()["quantity"], 2)

        self.responses("GET", f"/api/v1/orders/{requested['id']}",
                       [fixture("orders_create_awaiting_quote"), fixture("orders_show_quoted")])
        quoted = self.client.wait_for_quote(requested["id"], poll=1)
        self.assertEqual(quoted["payment_status"], "quoted")
        self.assertEqual(self.sleeps, [1])

        order = self.client.checkout(requested["id"], shipping_address={"first_name": "A"},
                                     checkout_data={"gift": True})
        self.assertEqual(self.fake.last_request.json(),
                         {"checkout_data": {"gift": True, "shipping_address": {"first_name": "A"}}})
        self.assertEqual(self.fake.last_request.method, "PATCH")
        self.assertTrue(order["checkout"]["complete"])

        self.fake.stub("GET", "/api/v1/orders/d1", body=fixture("orders_show_quote_declined"))
        with self.assertRaises(QuoteDeclined):
            self.client.wait_for_quote("d1")

    def test_renew_a_service_lease(self) -> None:
        created = self.client.orders.renew("o1", pay=True)
        self.assertEqual(self.fake.last_request.json(), {"pay": "merchant_credits"})
        self.assertRegex(self.fake.last_request.headers["idempotency-key"], r"^[0-9a-f]{32}$")
        self.assertEqual(created["data"]["renews_service_lease_id"], created["data"]["service_lease"]["id"])

    def test_a_responder_sees_the_request(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", lambda r: Answer(201, {**fixture("orders_create_paid"),
                                                                        "echo": r.json()["listing_id"]}))
        self.assertEqual(self.client.orders.create(listing_id="echoed")["echo"], "echoed")



ADDRESS = {"first_name": "Ada", "last_name": "Lovelace", "address_line1": "1 Main St", "city": "Austin",
           "state": "TX", "zip_code": "78701", "country": "US"}


class AmazonTest(FakeTestCase):
    def stub_amazon_quote(self, total_cents: int = 1234) -> tuple[str, str]:
        listing = fixture("listings_show_variants")
        self.fake.stub("GET", "/api/v1/listings/amazon", body=listing)
        awaiting = fixture("orders_create_awaiting_quote")
        order_id = awaiting["data"]["id"]
        self.fake.stub("POST", "/api/v1/orders", status=201, body=awaiting)
        self.responses("GET", f"/api/v1/orders/{order_id}", [
            awaiting, order_body("orders_show_quoted", id=order_id, total_usd_cents=total_cents),
            order_body("orders_show_quoted", id=order_id, payment_status="paid"),
        ])
        return order_id, listing["data"]["seller"]["slug"]

    def test_quotes_checks_out_and_pays_at_the_listing_seller(self) -> None:
        order_id, seller = self.stub_amazon_quote()
        order = self.client.amazon_order(product_url="https://www.amazon.com/dp/B0EXAMPLE", quantity=2,
                                         shipping_address=ADDRESS, max_total_cents=2000)
        self.assertEqual(order["id"], order_id)
        self.assertEqual(order["payment_status"], "paid")
        create = next(r for r in self.fake.requests if r.method == "POST" and r.path == "/api/v1/orders")
        self.assertEqual(create.json(), {"listing_id": fixture("listings_show_variants")["data"]["id"],
                                         "buyer_note": "https://www.amazon.com/dp/B0EXAMPLE", "quantity": 2})
        patch = next(r for r in self.fake.requests if r.method == "PATCH")
        self.assertEqual(patch.json()["checkout_data"]["shipping_address"]["city"], "Austin")
        self.assertTrue(any(r.path == f"/api/v1/merchant_credits/{seller}/redeem" for r in self.fake.requests))

    def test_declines_a_quote_above_the_limit(self) -> None:
        order_id, _ = self.stub_amazon_quote(total_cents=5000)
        self.fake.stub("POST", f"/api/v1/orders/{order_id}/decline_quote",
                       body=order_body("orders_show_quote_declined", id=order_id))
        with self.assertRaisesRegex(QuoteAboveLimit, r"\$50\.00, above the \$20\.00 limit"):
            self.client.amazon_order(product_url="B0EXAMPLE", shipping_address=ADDRESS, max_total_cents=2000)
        self.assertTrue(any(r.path.endswith("/decline_quote") for r in self.fake.requests))
        self.assertFalse(any(r.method == "PATCH" or r.path.endswith("/redeem") for r in self.fake.requests))

    def test_without_a_price_in_time_the_request_stays_open(self) -> None:
        awaiting = fixture("orders_create_awaiting_quote")
        self.fake.stub("GET", "/api/v1/listings/amazon", body=fixture("listings_show_variants"))
        self.fake.stub("POST", "/api/v1/orders", status=201, body=awaiting)
        self.fake.stub("GET", f"/api/v1/orders/{awaiting['data']['id']}", body=awaiting)
        with self.assertRaisesRegex(NotSettled, "still open") as ctx:
            self.client.amazon_order(product_url="B0EXAMPLE", shipping_address=ADDRESS, quote_timeout=0)
        self.assertEqual(ctx.exception.payment_status, "awaiting_quote")

    def test_wait_for_delivery_polls_slowly_and_long(self) -> None:
        self.responses("GET", "/api/v1/orders/o1", [order_body(fulfillment_status="shipping"),
                                                    order_body(fulfillment_status="delivered")])
        seen: list[str] = []
        final = self.client.wait_for_delivery("o1", on_event=lambda e: seen.append(e.order["fulfillment_status"]))
        self.assertEqual(seen, ["shipping", "delivered"])
        self.assertTrue(final.done)
        self.assertEqual(self.sleeps, [600.0])
        self.assertEqual(DELIVERY_TIMEOUT, 14 * 86_400)


if __name__ == "__main__":
    unittest.main()
