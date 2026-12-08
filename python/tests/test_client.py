from __future__ import annotations

import base64
import hashlib
import json
import socket
import unittest
from datetime import datetime, timezone
from decimal import Decimal

import overpay
from overpay import ApiError, Auth, Client, InsufficientCredits, RetryPolicy, SignError, TransportError
from overpay.nip98 import Signer

from .helper import FakeSchnorr, FakeTestCase, fixture, order_body


def decode_event(header: str) -> dict:
    return json.loads(base64.b64decode(header.removeprefix("Nostr ")))


class ClientTest(FakeTestCase):
    def test_public_endpoints_send_no_auth_bearer_elsewhere_envelopes_unwrapped(self) -> None:
        page = self.client.listings.list()
        listing = self.client.listings.get(page[0]["id"])
        self.assertEqual(page[0]["title"], "Buy Anything with a Personal Shopper")
        self.assertEqual(listing["title"], "Metered inference")
        first = self.fake.requests[0]
        self.assertNotIn("authorization", first.headers)
        self.assertEqual(first.headers["accept"], "application/json")
        self.assertTrue(first.headers["user-agent"].startswith("overpay-python/"))

        account = self.client.account.get()
        self.assertEqual(self.fake.last_request.headers["authorization"], "Bearer test-token")
        self.assertEqual(account["account_number"], "9876543210987654")
        credits = self.client.credits.list()
        self.assertEqual(len(credits), 2)
        self.assertEqual(credits[0]["balance_cents"], 700)

    def test_order_create_sends_the_documented_body_and_an_idempotency_key(self) -> None:
        created = self.client.orders.create(listing_id="L1", buyer_note={"prompt": "hi"}, variant="cheap",
                                            authorization_cents=Decimal("49.2"), client_session_id="conv-1")
        request = self.fake.last_request
        self.assertEqual(request.json(), {
            "listing_id": "L1", "buyer_note": '{"prompt":"hi"}', "variant": "cheap", "pay": "merchant_credits",
            "authorization_cents": 50, "client_session_id": "conv-1",
        })
        self.assertRegex(request.headers["idempotency-key"], r"^[0-9a-f]{32}$")
        self.assertEqual(request.headers["content-type"], "application/json")
        self.assertEqual(created["payment"]["status"], "fully_paid")
        self.assertEqual(created["payment"]["amount_redeemed_cents"], 50)

    def test_since_seq_rides_along_and_an_omitted_buffer_is_not_invented(self) -> None:
        self.fake.stub("GET", "/api/v1/orders/o1", body=order_body(partial_content=None))
        order = self.client.orders.get("o1", since_seq=1)
        self.assertEqual(self.fake.last_request.query, {"since_seq": "1"})
        self.assertNotIn("partial_content", order)
        self.assertEqual(order["partial_seq"], 1)

    def test_gets_retry_on_503_honoring_retry_after_up_to_the_cap(self) -> None:
        self.fake.stub("GET", "/api/v1/account", status=503, body={"error": "down", "code": "upstream_unavailable"},
                       headers={"Retry-After": "1"})
        self.fake.stub("GET", "/api/v1/account", body=fixture("account_show"))
        self.assertEqual(self.client.account.get()["account_number"], "9876543210987654")
        self.assertEqual(len(self.fake.requests), 2)
        self.assertEqual(self.sleeps, [0.05])

        self.fake.clear()
        self.fake.stub("GET", "/api/v1/account", status=429, body={"error": "slow down", "code": "conflict"}, times=5)
        with self.assertRaises(ApiError) as ctx:
            self.client.account.get()
        self.assertEqual(ctx.exception.status, 429)
        self.assertEqual(len(self.fake.requests), 3)

    def test_a_keyed_write_is_not_repeated_after_a_502_unless_opted_in(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=502, body="<html><title>Bad Gateway</title></html>", times=3)
        with self.assertRaisesRegex(ApiError, r'web page instead of a reply \("Bad Gateway"\)'):
            self.client.orders.create(listing_id="L1")
        self.assertEqual(len(self.fake.requests), 1)

        self.fake.clear()
        self.fake.stub("POST", "/api/v1/orders", status=502, body="")
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_unpaid"))
        opted = self.make_client(token="t", retry_ambiguous_writes=True)
        created = opted.orders.create(listing_id="L1")
        self.assertNotIn("payment", created)
        self.assertEqual(len(self.fake.requests), 2)
        keys = {r.headers["idempotency-key"] for r in self.fake.requests}
        self.assertEqual(len(keys), 1)

    def test_writes_without_keys_never_retry_in_progress_is_asked_again_other_409s_raise(self) -> None:
        bare = self.make_client(token="t", idempotency_keys=False)
        self.fake.stub("POST", "/api/v1/orders", status=503, body={"error": "x", "code": "upstream_unavailable"},
                       times=3)
        with self.assertRaises(ApiError):
            bare.orders.create(listing_id="L1")
        self.assertEqual(len(self.fake.requests), 1)
        self.assertNotIn("idempotency-key", self.fake.last_request.headers)

        self.fake.clear()
        self.fake.stub("POST", "/api/v1/orders", status=409,
                       body={"error": "running", "code": "idempotency_request_in_progress"})
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_paid"),
                       headers={"Idempotent-Replayed": "true"})
        self.assertEqual(self.client.orders.create(listing_id="L1")["payment"]["status"], "fully_paid")
        self.assertEqual(len(self.fake.requests), 2)

        self.fake.clear()
        self.fake.stub("POST", "/api/v1/orders", status=409, body={"error": "dup", "code": "duplicate_settlement"})
        with self.assertRaises(ApiError) as ctx:
            self.client.orders.create(listing_id="L1")
        self.assertEqual(ctx.exception.code, "duplicate_settlement")
        self.assertEqual(len(self.fake.requests), 1)

    def test_replayed_responses_are_marked(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_paid"),
                       headers={"Idempotent-Replayed": "true"})
        response = self.client.execute(overpay.Request("POST", "/api/v1/orders", json={"listing_id": "L1"},
                                                       idempotency_key="k"))
        self.assertTrue(response.replayed)

    def test_connection_refused_is_a_transport_error_not_ambiguous_and_retried_for_reads(self) -> None:
        probe = socket.socket()
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()
        sleeps: list[float] = []
        dead = Client(f"http://127.0.0.1:{port}", token="t",
                      retry_policy=RetryPolicy(max_attempts=2, base_delay=0.001, max_delay=0.001),
                      sleep=sleeps.append)
        with self.assertRaises(TransportError) as ctx:
            dead.account.get()
        self.assertFalse(ctx.exception.ambiguous)
        self.assertEqual(len(sleeps), 1)

    def test_api_errors_carry_status_code_and_details(self) -> None:
        self.fake.stub("POST", "/api/v1/orders", status=402, body=fixture("error_insufficient_credits"))
        with self.assertRaises(InsufficientCredits) as ctx:
            self.client.orders.create(listing_id="L1", authorization_cents=50)
        error = ctx.exception
        self.assertEqual(error.status, 402)
        self.assertEqual(error.detail("authorization_cents"), 50)
        self.assertEqual(error.detail_cents("authorization_cents"), Decimal("50"))
        self.assertTrue(error.insufficient_credits and error.known_code)

    def test_nip98_signs_every_attempt_over_the_final_url_and_exact_body(self) -> None:
        signer = Signer("11" * 32, FakeSchnorr())
        client = self.make_client(token="t", signer=signer)
        self.fake.stub("POST", "/api/v1/orders", status=503, body={"error": "x", "code": "upstream_unavailable"})
        self.fake.stub("POST", "/api/v1/orders", status=201, body=fixture("orders_create_paid"))
        client.orders.create(listing_id="L1", buyer_note="exact bytes")
        self.assertEqual(len(self.fake.requests), 2)
        for request in self.fake.requests:
            self.assertEqual(request.headers["authorization"], "Bearer t")
            event = decode_event(request.headers["x-nostr-signature"])
            tags = dict(event["tags"])
            self.assertEqual(tags["u"], f"{self.fake.url}/api/v1/orders")
            self.assertEqual(tags["method"], "POST")
            self.assertEqual(tags["payload"], hashlib.sha256(request.body).hexdigest())
            self.assertEqual(event["kind"], 27235)
            self.assertEqual(event["pubkey"], signer.pubkey)
        client.listings.list()
        self.assertNotIn("x-nostr-signature", self.fake.last_request.headers, "public endpoints are unsigned")
        client.account.get(auth=Auth.nip98(signer))
        event = decode_event(self.fake.last_request.headers["authorization"])
        self.assertNotIn("payload", dict(event["tags"]), "a GET carries no payload tag")

    def test_requests_outside_the_resources_urls_and_the_other_resources(self) -> None:
        self.fake.stub("GET", "/api/v1/something", body={"data": {"x": 1}})
        response = self.client.execute(overpay.Request("GET", "/api/v1/something",
                                                       {"a": 1, "b": None, "ids": ["p", "q"]}))
        self.assertEqual(response.data, {"x": 1})
        self.assertEqual(self.fake.last_request.path, "/api/v1/something")

        client = Client("http://API.example:80/", public_url="https://overpay.example/")
        self.assertEqual(client.base_url, "http://api.example")
        self.assertEqual(client.public_url, "https://overpay.example")
        self.assertEqual(client.to_public_url("http://api.example/orders/1"), "https://overpay.example/orders/1")
        self.assertEqual(client.to_public_url("http://elsewhere/x"), "http://elsewhere/x")
        with self.assertRaises(ValueError):
            Client("not a url")

        self.assertEqual(self.client.sellers.get("alice-shop")["slug"], "alice-shop")
        self.client.credits.balance("alice shop")
        self.assertEqual(self.fake.last_request.path, "/api/v1/merchant_credits/alice%20shop")
        load = self.client.credits.load(amount_cents=1000)
        self.assertEqual(self.fake.last_request.json(), {"amount_cents": 1000})
        self.assertTrue(load["bolt11"].startswith("lntb"))
        self.client.credits.transactions(since=datetime(2026, 1, 1, tzinfo=timezone.utc), limit=10)
        self.assertEqual(self.fake.last_request.query["since"], "2026-01-01T00:00:00Z")
        purchase = self.client.credits.purchase("alice-shop", amount_cents=500)
        self.assertEqual(purchase["payment_address"], "0x1111111111111111111111111111111111111111")

        auth = self.client.spend_authorizations.create(listing_id="L1", cap_cents=500, expires_in_seconds=60)
        self.assertEqual(self.fake.last_request.json(),
                         {"listing_id": "L1", "cap_cents": 500, "expires_in_seconds": 60})
        self.assertEqual(auth["status"], "open")
        self.assertEqual(self.client.spend_authorizations.close(auth["id"])["status"], "closed")

        self.client.buyer.register(username="bob", auth=Auth.nip98(Signer("22" * 32, FakeSchnorr())))
        self.assertEqual(self.fake.last_request.json(), {"username": "bob"})
        self.assertTrue(self.fake.last_request.headers["authorization"].startswith("Nostr "))

        self.assertEqual(self.client.oauth.metadata()["code_challenge_methods_supported"], ["S256"])
        self.client.oauth.exchange_code(code="c", redirect_uri="http://127.0.0.1:1/cb", code_verifier="v",
                                        client_id="id")
        self.assertEqual(self.fake.last_request.headers["content-type"], "application/x-www-form-urlencoded")
        self.assertEqual(self.fake.last_request.body, b"grant_type=authorization_code&code=c&redirect_uri="
                         b"http%3A%2F%2F127.0.0.1%3A1%2Fcb&code_verifier=v&client_id=id")

    def test_auth_coerces_every_shape_and_refuses_a_token_with_a_line_break(self) -> None:
        self.assertEqual(Auth.coerce(None).kind, "none")
        self.assertEqual(Auth.coerce("tok").kind, "bearer")
        self.assertEqual(Auth.coerce(Signer("33" * 32, FakeSchnorr())).kind, "nip98")
        with self.assertRaises(TypeError):
            Auth.coerce(42)
        with self.assertRaisesRegex(SignError, "line breaks"):
            Auth.bearer("a\nb").headers("GET", "http://x", None)

        class Broken:
            def sign_nip98(self, **_kw: object) -> str:
                raise RuntimeError("boom")

        with self.assertRaisesRegex(SignError, "nip98 sign: boom"):
            Auth.nip98(Broken()).headers("GET", "http://x", None)


if __name__ == "__main__":
    unittest.main()
