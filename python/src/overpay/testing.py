"""Test support for code built on this SDK: a fake marketplace that answers
every buyer operation from the contract fixtures the real marketplace's tests
pin, over a real socket::

    from overpay.testing import FakeOverpay

    with FakeOverpay() as fake:
        client = overpay.Client(fake.url, token="t")
        fake.stub("GET", "/api/v1/orders/abc", body={"data": {...}})
        ...
"""

from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qsl, urlsplit

from .generated import OPERATIONS

FIXTURE_DIR = Path(__file__).parent / "spec" / "fixtures"


def fixture(stem: str) -> Any:
    """A contract fixture by stem (``orders_show_partial``), parsed."""
    return json.loads((FIXTURE_DIR / f"{stem}.json").read_text("utf-8"))


def fixture_index() -> dict[str, dict[str, Any]]:
    """``{"orders_show_partial.json": {"operation": "getOrder", "status": 200}, ...}``"""
    return fixture("index")


#: The fixture each buyer operation answers with when nothing is stubbed.
DEFAULT_FIXTURES: dict[str, str] = {
    "listListings": "listings_index", "getListing": "listings_show_variants", "getSeller": "sellers_show",
    "listOrders": "orders_index", "createOrder": "orders_create_paid", "getOrder": "orders_show_delivered",
    "createSpendAuthorization": "spend_authorization_create", "getSpendAuthorization": "spend_authorization_show",
    "closeSpendAuthorization": "spend_authorization_close", "listMerchantCredits": "merchant_credits_index",
    "listMerchantCreditTransactions": "merchant_credit_transactions", "loadCoreCredits": "merchant_credits_load",
    "loadCoreCreditsZcash": "merchant_credits_load_zcash",
    "getMerchantCreditBalance": "merchant_credits_show", "purchaseMerchantCredits": "merchant_credit_purchase",
    "redeemMerchantCredits": "merchant_credits_redeem", "getAccount": "account_show",
    "registerBuyer": "buyer_register", "createWebSession": "web_session", "getOAuthMetadata": "oauth_metadata",
    "registerOAuthClient": "oauth_client", "exchangeOAuthToken": "oauth_token",
    "startDeviceAuthorization": "oauth_device_authorization",
    "acceptQuote": "orders_accept_quote", "declineQuote": "orders_show_quote_declined",
    "updateCheckout": "orders_checkout", "renewServiceLease": "orders_renew_extended",
}


@dataclass
class Received:
    """One request the fake received (headers lowercased)."""

    method: str
    path: str
    query: dict[str, str]
    headers: dict[str, str]
    body: bytes

    def json(self) -> Any:
        return json.loads(self.body) if self.body else None


@dataclass
class Answer:
    status: int = 200
    #: An object (sent as JSON), a string or bytes (sent as is), or None (empty).
    body: Any = None
    headers: dict[str, str] = field(default_factory=dict)


Responder = Callable[[Received], Answer]


def _pattern(template: str) -> re.Pattern[str]:
    return re.compile("^" + re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(template)) + "$")


class FakeOverpay:
    """A fake marketplace. Unstubbed buyer operations answer with the canonical
    fixture for their success status; :meth:`stub` overrides a method and
    path. Several stubs for one route answer in order, each once, the newest
    staying for every request after it."""

    def __init__(self, host: str = "127.0.0.1") -> None:
        self.requests: list[Received] = []
        self._stubs: dict[str, list[list[Any]]] = {}
        self._lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:
                pass

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                parts = urlsplit(self.path)
                received = Received(self.command, parts.path, dict(parse_qsl(parts.query, keep_blank_values=True)),
                                    {k.lower(): v for k, v in self.headers.items()}, body)
                answer = fake._answer(received)
                if isinstance(answer.body, bytes):
                    payload = answer.body
                elif isinstance(answer.body, str):
                    payload = answer.body.encode("utf-8")
                elif answer.body is None:
                    payload = b""
                else:
                    payload = json.dumps(answer.body).encode("utf-8")
                self.send_response(answer.status)
                headers = {"content-type": "application/json", **{k.lower(): v for k, v in answer.headers.items()}}
                for key, value in headers.items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PATCH = do_PUT = do_DELETE = _handle

        self._server = ThreadingHTTPServer((host, 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://{host}:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def __enter__(self) -> FakeOverpay:
        return self

    def __exit__(self, *exc: object) -> None:
        self.stop()

    def stub(self, method: str, path: str, answer: Answer | Responder | None = None, *, status: int = 200,
             body: Any = None, headers: dict[str, str] | None = None, times: int = 1) -> FakeOverpay:
        """Answer ``method path`` with ``answer`` (or ``status``/``body``/``headers``), ``times`` times."""
        if answer is None:
            answer = Answer(status, body, dict(headers or {}))
        responder: Responder = answer if callable(answer) else (lambda _r, a=answer: a)  # type: ignore[misc]
        with self._lock:
            entries = self._stubs.setdefault(f"{method.upper()} {path}", [])
            entries.extend([responder, False] for _ in range(times))
        return self

    def clear(self) -> None:
        with self._lock:
            self.requests.clear()
            self._stubs.clear()

    @property
    def last_request(self) -> Received | None:
        return self.requests[-1] if self.requests else None

    def _answer(self, received: Received) -> Answer:
        with self._lock:
            self.requests.append(received)
            entries = self._stubs.get(f"{received.method} {received.path}")
            if entries:
                while len(entries) > 1 and entries[0][1]:
                    entries.pop(0)
                entries[0][1] = True
                responder = entries[0][0]
            else:
                responder = None
        if responder is not None:
            return responder(received)
        op = next((o for o in OPERATIONS.values()
                   if o.method == received.method and _pattern(o.path).match(received.path)), None)
        if op is None:
            return Answer(404, {"error": f"no route for {received.method} {received.path}", "code": "not_found"})
        stem = DEFAULT_FIXTURES.get(op.id)
        if not stem or not (FIXTURE_DIR / f"{stem}.json").exists():
            return Answer(500, {"error": f"no default fixture for {op.id}", "code": "upstream_error"})
        return Answer(fixture_index().get(f"{stem}.json", {}).get("status", 200), fixture(stem))
