"""The SDK against the API contract: the spec copy and the fixtures the
marketplace's own tests pin."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import unittest
from decimal import Decimal
from pathlib import Path
from typing import Any, Callable

import overpay
from overpay import models
from overpay.errors import ApiError
from overpay.generated import OPERATIONS
from overpay.testing import DEFAULT_FIXTURES, FIXTURE_DIR, fixture_index

from .helper import FakeTestCase, fixture, order_body

ROOT = Path(__file__).resolve().parent.parent
SPEC = json.loads((ROOT / "src/overpay/spec/overpay-v1.json").read_text("utf-8"))
INDEX = fixture_index()

# Buyer operations this SDK implements, how to call each against the fake, and
# what the call returns: the envelope's data, the whole body, or a page.
IMPLEMENTED: dict[str, tuple[str, Callable[[overpay.Client], Any], str]] = {
    "listListings": ("listings.list", lambda c: c.listings.list(), "page"),
    "getListing": ("listings.get", lambda c: c.listings.get("L1"), "data"),
    "getSeller": ("sellers.get", lambda c: c.sellers.get("alice"), "data"),
    "listOrders": ("orders.list", lambda c: c.orders.list(), "page"),
    "createOrder": ("orders.create", lambda c: c.orders.create(listing_id="L1"), "whole"),
    "getOrder": ("orders.get", lambda c: c.orders.get("o1"), "data"),
    "acceptQuote": ("orders.accept_quote", lambda c: c.orders.accept_quote("o1"), "data"),
    "declineQuote": ("orders.decline_quote", lambda c: c.orders.decline_quote("o1"), "data"),
    "updateCheckout": ("orders.update_checkout", lambda c: c.orders.update_checkout("o1", checkout_data={}), "data"),
    "renewServiceLease": ("orders.renew", lambda c: c.orders.renew("o1"), "whole"),
    "createSpendAuthorization": ("spend_authorizations.create",
                                 lambda c: c.spend_authorizations.create(listing_id="L1", cap_cents=500), "data"),
    "getSpendAuthorization": ("spend_authorizations.get", lambda c: c.spend_authorizations.get("s1"), "data"),
    "closeSpendAuthorization": ("spend_authorizations.close", lambda c: c.spend_authorizations.close("s1"), "data"),
    "listMerchantCredits": ("credits.list", lambda c: c.credits.list(), "data"),
    "listMerchantCreditTransactions": ("credits.transactions", lambda c: c.credits.transactions(), "page"),
    "loadCoreCredits": ("credits.load", lambda c: c.credits.load(amount_cents=500), "data"),
    "loadCoreCreditsZcash": ("credits.load_zcash", lambda c: c.credits.load_zcash(amount_cents=500), "data"),
    "getMerchantCreditBalance": ("credits.balance", lambda c: c.credits.balance("alice"), "data"),
    "purchaseMerchantCredits": ("credits.purchase", lambda c: c.credits.purchase("alice", amount_cents=500), "data"),
    "redeemMerchantCredits": ("credits.redeem", lambda c: c.credits.redeem("alice", order_id="o1"), "data"),
    "getAccount": ("account.get", lambda c: c.account.get(), "data"),
    "registerBuyer": ("buyer.register", lambda c: c.buyer.register(), "data"),
    "createWebSession": ("buyer.web_session", lambda c: c.buyer.web_session(), "data"),
    "getOAuthMetadata": ("oauth.metadata", lambda c: c.oauth.metadata(), "whole"),
    "registerOAuthClient": ("oauth.register_client",
                            lambda c: c.oauth.register_client(client_name="x", redirect_uris=["http://127.0.0.1/cb"]),
                            "whole"),
    "exchangeOAuthToken": ("oauth.exchange_code",
                           lambda c: c.oauth.exchange_code(code="c", redirect_uri="r", code_verifier="v",
                                                           client_id="i"), "whole"),
    "startDeviceAuthorization": ("oauth.start_device_authorization",
                                 lambda c: c.oauth.start_device_authorization(code_challenge="c"), "whole"),
    "authorizeOAuth": ("oauth.authorize_url (browser)", lambda c: None, "browser"),
    "approveOAuth": ("the user's browser", lambda c: None, "browser"),
}


def concrete_path(template: str, method: str) -> str:
    """The path the call above requests, for a stub on it."""
    ident = "s1" if method.startswith("spend") else "L1" if method.startswith("listings") else "o1"
    return template.replace("{id}", ident).replace("{slug}", "alice").replace("{seller_slug}", "alice")


def cents_properties() -> set[str]:
    out: set[str] = set()

    def is_cents(schema: Any) -> bool:
        def ref(v: Any) -> bool:
            return isinstance(v, dict) and str(v.get("$ref", "")).endswith(("/Cents", "/NullableCents"))
        return ref(schema) or (isinstance(schema, dict) and any(ref(s) for s in schema.get("allOf", [])))

    def visit(value: Any) -> None:
        if isinstance(value, list):
            for v in value:
                visit(v)
        elif isinstance(value, dict):
            for name, schema in (value.get("properties") or {}).items():
                if is_cents(schema):
                    out.add(name)
            for v in value.values():
                visit(v)

    visit(SPEC["components"]["schemas"])
    return out


def fractionalize(value: Any, cents: set[str]) -> Any:
    if isinstance(value, list):
        return [fractionalize(v, cents) for v in value]
    if isinstance(value, dict):
        return {k: (v + Decimal("0.5") if k in cents and isinstance(v, int) and not isinstance(v, bool)
                    else fractionalize(v, cents)) for k, v in value.items()}
    return value


def walk(value: Any, visit: Callable[[str, Any], None]) -> None:
    if isinstance(value, list):
        for v in value:
            walk(v, visit)
    elif isinstance(value, dict):
        for k, v in value.items():
            visit(k, v)
            walk(v, visit)


def _jsonable(value: Any) -> Any:
    return json.loads(overpay.request.dumps(value), parse_float=Decimal)


class ContractTest(FakeTestCase):
    def test_version_is_the_package_version(self) -> None:
        match = re.search(r'^version = "([^"]+)"', (ROOT / "pyproject.toml").read_text("utf-8"), re.M)
        assert match is not None
        self.assertEqual(overpay.__version__, match.group(1))

    def test_generated_code_is_current(self) -> None:
        subprocess.run([sys.executable, "scripts/codegen.py", "--check"], cwd=ROOT, check=True, capture_output=True)

    def test_every_buyer_operation_is_implemented(self) -> None:
        buyer = sorted(op.id for op in OPERATIONS.values() if op.audience == "buyer")
        self.assertEqual(sorted(k for k in IMPLEMENTED if k in OPERATIONS), buyer)

    def test_operation_table_matches_the_spec(self) -> None:
        for op in OPERATIONS.values():
            found = SPEC["paths"].get(op.path, {}).get(op.method.lower(), {}).get("operationId")
            self.assertEqual(found, op.id, f"{op.method} {op.path}")

    def test_model_names_are_spec_schemas(self) -> None:
        for alias, schema in models.SCHEMAS.items():
            self.assertIn(schema, SPEC["components"]["schemas"], alias)
            self.assertTrue(hasattr(models, alias), alias)

    def test_every_success_fixture_round_trips_through_its_method(self) -> None:
        for file, entry in INDEX.items():
            if entry["status"] >= 400:
                continue
            impl = IMPLEMENTED.get(entry["operation"])
            self.assertIsNotNone(impl, f"{file}: no SDK method for {entry['operation']}")
            name, call, returns = impl  # type: ignore[misc]
            if returns == "browser":
                continue
            body = fixture(file.removesuffix(".json"))
            op = OPERATIONS[entry["operation"]]
            self.fake.clear()
            self.fake.stub(op.method, concrete_path(op.path, name), status=entry["status"], body=_jsonable(body))
            result = call(self.client)
            if returns == "page":
                self.assertEqual(list(result), body["data"], file)
                self.assertEqual(result.next_cursor, body.get("next_cursor"), file)
            elif returns == "data":
                self.assertEqual(result, body["data"], file)
            else:
                self.assertEqual(result, body, file)

    def test_every_error_fixture_carries_a_known_code(self) -> None:
        for file, entry in INDEX.items():
            if entry["status"] < 400:
                continue
            text = (FIXTURE_DIR / file).read_text("utf-8")
            error = ApiError.from_response(entry["status"], text)
            self.assertTrue(error.known_code, f"{file}: error without a known code ({error.code})")

    def test_every_cents_field_keeps_its_fraction_exactly(self) -> None:
        cents = cents_properties()
        self.assertTrue({"credit_balance_cents", "balance_cents"} <= cents)
        checked = 0
        for file, entry in INDEX.items():
            impl = IMPLEMENTED.get(entry["operation"])
            if entry["status"] >= 400 or impl is None or impl[2] == "browser":
                continue
            body = fractionalize(fixture(file.removesuffix(".json")), cents)
            op = OPERATIONS[entry["operation"]]
            self.fake.clear()
            self.fake.stub(op.method, concrete_path(op.path, impl[0]), status=entry["status"],
                           body=overpay.request.dumps(body))
            result = impl[1](self.client)

            def visit(key: str, value: Any, file: str = file) -> None:
                nonlocal checked
                if key in cents and isinstance(value, (int, Decimal)) and not isinstance(value, bool):
                    checked += 1
                    self.assertIsInstance(value, Decimal, f"{file}: {key}")
                    self.assertEqual(value % 1, Decimal("0.5"), f"{file}: {key} lost its fraction")
                    self.assertEqual(overpay.money.parse(value), value)

            walk(list(result) if impl[2] == "page" else result, visit)
        self.assertGreater(checked, 20)

    def test_every_success_fixture_has_a_fake_default_route(self) -> None:
        for entry in INDEX.values():
            if entry["status"] >= 400 or entry["operation"] in ("authorizeOAuth", "approveOAuth"):
                continue
            self.assertIn(entry["operation"], DEFAULT_FIXTURES)
        for stem in DEFAULT_FIXTURES.values():
            self.assertIn(f"{stem}.json", INDEX)
        # Every default answers through the fake as it stands.
        for op_id, (_name, call, returns) in IMPLEMENTED.items():
            if returns != "browser":
                self.assertIsNotNone(call(self.client), op_id)

    def test_helpers_read_the_interesting_parts(self) -> None:
        listing = fixture("listings_show_variants")["data"]
        self.assertTrue(overpay.is_metered(listing))
        self.assertEqual(overpay.authorization_bounds(listing, "premium"), (100, 2000))
        self.assertEqual(overpay.authorization_bounds(listing, "cheap"), (5, 500))
        self.assertEqual(overpay.variant_of(listing, "cheap")["rate_card"], {"input_per_mtok_cents": 10})

        rejected = fixture("orders_show_rejected")["data"]
        self.assertTrue(overpay.is_terminal(rejected))
        self.assertEqual(rejected["rejection"]["reason_code"], "authorization_too_low")

        offloaded = fixture("orders_show_offloaded")["data"]
        self.assertTrue(overpay.is_offloaded(offloaded) and overpay.is_delivered(offloaded))

        leased = fixture("orders_show_service_lease")["data"]
        self.assertTrue(overpay.is_lease_live(leased["service_lease"]))
        self.assertFalse(overpay.is_terminal(order_body("orders_show_partial")["data"]))


if __name__ == "__main__":
    unittest.main()
