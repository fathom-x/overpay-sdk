from __future__ import annotations

import json
import unittest
from decimal import Decimal

from overpay import (
    ApiError, CheckoutInvalid, IdempotencyError, InsufficientCredits, NotFound, SpendAuthorizationError,
    SpendLimitReached,
    Unauthorized, money,
)


class MoneyTest(unittest.TestCase):
    def test_parse_reads_every_json_number_shape_and_rejects_anything_else(self) -> None:
        self.assertEqual(money.parse(500), Decimal("500"))
        self.assertEqual(money.parse(9990.8444), Decimal("9990.8444"))
        self.assertEqual(money.parse("12.34565"), Decimal("12.3457"))
        self.assertEqual(money.parse("0.00005"), Decimal("0.0001"))
        self.assertIsNone(money.parse(None))
        with self.assertRaises(ValueError):
            money.parse("12 dollars")
        with self.assertRaises(TypeError):
            money.parse({})
        with self.assertRaises(TypeError):
            money.parse(True)

    def test_rounding_helpers(self) -> None:
        self.assertEqual(money.whole_cents(49.2), 50)
        self.assertEqual(money.whole_cents(50), 50)
        self.assertEqual(money.ceil_cents("0.00001"), Decimal("0.0001"))
        self.assertEqual(money.ceil_cents(1.5), Decimal("1.5"))
        self.assertEqual(money.json_cents(Decimal("50.0")), 50)
        self.assertEqual(money.json_cents(Decimal("0.5")), 0.5)

    def test_format_usd(self) -> None:
        self.assertEqual(money.format_usd(1234), "$12.34")
        self.assertEqual(money.format_usd(123456), "$1,234.56")
        self.assertEqual(money.format_usd(Decimal("0.0756")), "$0.000756")
        self.assertEqual(money.format_usd(50), "$0.50")
        self.assertEqual(money.format_usd(100), "$1.00")
        self.assertEqual(money.format_usd(None), "$0.00")


class ErrorsTest(unittest.TestCase):
    def test_codes_pick_the_subclass_and_keep_details_unknown_codes_tolerated(self) -> None:
        e = ApiError.from_response(422, json.dumps({"error": "cap", "code": "authorization_exhausted",
                                                     "remaining_cents": 3}))
        self.assertIsInstance(e, SpendAuthorizationError)
        self.assertEqual(e.api_message, "cap")
        self.assertEqual(e.details, {"remaining_cents": 3})
        self.assertIsInstance(ApiError.from_response(402, '{"code":"no_credits"}'), InsufficientCredits)
        self.assertIsInstance(ApiError.from_response(422, '{"code":"checkout_invalid"}'), CheckoutInvalid)
        self.assertIsInstance(ApiError.from_response(409, '{"code":"idempotency_key_reused"}'), IdempotencyError)
        self.assertIsInstance(ApiError.from_response(404, "gone"), NotFound)
        self.assertIsInstance(ApiError.from_response(401, ""), Unauthorized)
        limited = ApiError.from_response(402, json.dumps({"error": "limit", "code": "spend_limit_reached",
                                                          "remaining_cents": 120, "resets_at": None}))
        self.assertIsInstance(limited, SpendLimitReached)
        self.assertTrue(limited.spend_limit_reached)
        self.assertFalse(limited.insufficient_credits)
        self.assertEqual(limited.detail_cents("remaining_cents"), Decimal("120"))
        unknown = ApiError.from_response(422, '{"code":"brand_new_code"}')
        self.assertIs(type(unknown), ApiError)
        self.assertFalse(unknown.known_code)
        self.assertEqual(str(ApiError.from_response(422, '{"error":"x","code":"conflict"}')),
                         'HTTP 422: {"error":"x","code":"conflict"}')

    def test_a_block_page_becomes_one_sentence_long_bodies_cut_on_a_character(self) -> None:
        blocked = ApiError.from_response(403, "<!DOCTYPE html><html><head><title>Attention Required!</title></head>"
                                              "<body><h1>Sorry, you have been blocked</h1></body></html>")
        self.assertRegex(str(blocked), r'web page instead of a reply \("Sorry, you have been blocked"\)\. '
                                       r"The request was blocked before it reached Overpay")
        long = ApiError.from_response(500, "é" * 1500)
        self.assertRegex(str(long), r"\.\.\. \(1000 more bytes\)$")
        self.assertNotIn("�", str(long))


if __name__ == "__main__":
    unittest.main()
