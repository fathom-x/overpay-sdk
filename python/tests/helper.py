"""A client against a FakeOverpay over a real socket, on a fake clock: sleeps
are recorded and advance it."""

from __future__ import annotations

import hashlib
import unittest
from typing import Any

import overpay
import overpay.testing
from overpay.request import loads
from overpay.testing import FIXTURE_DIR, FakeOverpay


def fixture(stem: str) -> Any:
    """A fixture as the client reads it (fractions as Decimal)."""
    return loads((FIXTURE_DIR / f"{stem}.json").read_bytes())


def order_body(stem: str = "orders_show_partial", **overrides: Any) -> Any:
    """An order snapshot body with ``data`` overrides (None deletes)."""
    body = fixture(stem)
    for key, value in overrides.items():
        if value is None:
            body["data"].pop(key, None)
        else:
            body["data"][key] = value
    return body


class FakeSchnorr:
    """Signs nothing real: deterministic, no secp256k1."""

    def public_key(self, secret: bytes) -> bytes:
        return hashlib.sha256(secret).digest()

    def sign(self, message: bytes, secret: bytes) -> bytes:
        digest = hashlib.sha256(message + secret).digest()
        return digest + digest


class Clock:
    def __init__(self) -> None:
        self.t = 0.0
        self.sleeps: list[float] = []

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.t += seconds

    def now(self) -> float:
        return self.t


class FakeTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.fake = FakeOverpay()
        self.addCleanup(self.fake.stop)
        self.clock = Clock()
        self.client = self.make_client()

    def make_client(self, **options: Any) -> overpay.Client:
        settings: dict[str, Any] = {
            "token": "test-token",
            "retry_policy": overpay.RetryPolicy(max_attempts=3, base_delay=0.01, max_delay=0.05),
            "sleep": self.clock.sleep,
            "now": self.clock.now,
        }
        settings.update(options)
        return overpay.Client(self.fake.url, **settings)

    @property
    def sleeps(self) -> list[float]:
        return self.clock.sleeps

    def responses(self, method: str, path: str, bodies: list[Any]) -> None:
        """Answer ``method path`` with each body in turn."""
        queue = list(bodies)
        self.fake.stub(method, path, lambda _r: overpay.testing.Answer(200, queue.pop(0)), times=len(bodies))
