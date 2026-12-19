"""Every error this SDK raises."""

from __future__ import annotations

import json
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from . import money
from .generated import ErrorCode

if TYPE_CHECKING:
    from .models import Order


class OverpayError(Exception):
    """The base of every error this SDK raises."""


class TransportError(OverpayError):
    """The request never got an HTTP answer (DNS, TLS, connection, timeout).

    ``ambiguous`` is true when the server may have acted before the answer was
    lost (a read timeout, a reset mid-response); a write is then only repeated
    when the caller opted in (``retry_ambiguous_writes``).
    """

    def __init__(self, message: str, *, ambiguous: bool = False) -> None:
        super().__init__(message)
        self.ambiguous = ambiguous


class JsonError(OverpayError):
    """A success response that isn't the expected JSON."""


class SignError(OverpayError):
    """An auth header couldn't be built: a token with a line break, or a bad NIP-98 key."""


class DeliveryError(OverpayError):
    """A delivered file couldn't be retrieved or wasn't usable."""


#: Longest response body an error message carries verbatim.
BODY_MAX = 2000


class ApiError(OverpayError):
    """An error response from the API: ``{"error": "...", "code": "...", ...}``.

    Match on ``code``, never on the message, and tolerate codes you don't know
    (``known_code``). ``details`` holds every other field of the body.
    """

    def __init__(self, *, status: int, code: str | None = None, api_message: str | None = None,
                 details: dict[str, Any] | None = None, body: str = "") -> None:
        self.status = status
        self.code = code
        self.api_message = api_message
        self.details = details or {}
        self.body = body
        super().__init__(f"HTTP {status}: {describe_body(status, body)}")

    @classmethod
    def from_response(cls, status: int, body: bytes | str) -> ApiError:
        """Parse an error response. Never fails; returns the subclass for the code."""
        text = body.decode("utf-8", errors="replace") if isinstance(body, bytes) else str(body)
        try:
            parsed = json.loads(text)
            details: dict[str, Any] = dict(parsed) if isinstance(parsed, dict) else {}
        except ValueError:
            details = {}
        api_message = details.pop("error") if isinstance(details.get("error"), str) else None
        code = details.pop("code") if isinstance(details.get("code"), str) else None
        klass = _class_for(code, status)
        return klass(status=status, code=code, api_message=api_message, details=details, body=text)

    @property
    def known_code(self) -> bool:
        """Whether ``code`` is one this SDK's spec copy lists."""
        return self.code is not None and ErrorCode.known(self.code)

    @property
    def insufficient_credits(self) -> bool:
        """True when the buyer's credits don't cover the request."""
        if self.code:
            return self.code in (ErrorCode.INSUFFICIENT_CREDITS, ErrorCode.NO_CREDITS)
        return self.status in (402, 422) and "credits" in self.body.lower()

    @property
    def spend_limit_reached(self) -> bool:
        """True when the key's own spend limit refused the order."""
        return self.code == "spend_limit_reached"

    def detail(self, key: str) -> Any:
        """A detail field, e.g. ``remaining_cents``."""
        return self.details.get(key)

    def detail_cents(self, key: str) -> Decimal | None:
        """A money detail field as Decimal cents."""
        return money.parse(self.details.get(key))


class InsufficientCredits(ApiError):
    pass


class SpendLimitReached(ApiError):
    """The key's own spend limit (set on the account's Developer keys page)
    doesn't cover the order. ``detail_cents("remaining_cents")`` is what it
    may still spend, ``detail("resets_at")`` when a daily limit starts again."""


class NotFound(ApiError):
    pass


class Unauthorized(ApiError):
    pass


class Forbidden(ApiError):
    pass


class UnknownVariant(ApiError):
    pass


class AuthorizationOutOfBounds(ApiError):
    pass


class SpendAuthorizationError(ApiError):
    pass


class IdempotencyError(ApiError):
    pass


class CheckoutInvalid(ApiError):
    pass


class CheckoutIncomplete(ApiError):
    pass


class QuoteError(ApiError):
    pass


class NotRenewable(ApiError):
    pass


_BY_CODE: dict[str, type[ApiError]] = {
    "insufficient_credits": InsufficientCredits,
    "no_credits": InsufficientCredits,
    "spend_limit_reached": SpendLimitReached,
    "not_found": NotFound,
    "unauthorized": Unauthorized,
    "token_required": Unauthorized,
    "nip98_invalid": Unauthorized,
    "nip98_address_mismatch": Unauthorized,
    "forbidden": Forbidden,
    "unknown_variant": UnknownVariant,
    "authorization_out_of_bounds": AuthorizationOutOfBounds,
    "authorization_exhausted": SpendAuthorizationError,
    "authorization_closed": SpendAuthorizationError,
    "authorization_listing_mismatch": SpendAuthorizationError,
    "checkout_invalid": CheckoutInvalid,
    "checkout_incomplete": CheckoutIncomplete,
    "quote_required": QuoteError,
    "quote_not_active": QuoteError,
    "not_renewable": NotRenewable,
}


def _class_for(code: str | None, status: int) -> type[ApiError]:
    if code is None:
        return {401: Unauthorized, 403: Forbidden, 404: NotFound}.get(status, ApiError)
    if code in _BY_CODE:
        return _BY_CODE[code]
    return IdempotencyError if code.startswith("idempotency_") else ApiError


def describe_body(status: int, body: str) -> str:
    """A response body as an error message should show it.

    A firewall or proxy in front of the marketplace may answer with a whole web
    page; that becomes one sentence naming its heading. Anything else is cut
    at BODY_MAX bytes, on a character boundary.
    """
    lower = body.lower()
    if "<!doctype html" in lower or "<html" in lower:
        heading = _tag_text(body, lower, "h1") or _tag_text(body, lower, "title")
        message = "the server answered with a web page instead of a reply"
        if heading:
            message += f' ("{heading}")'
        message += "."
        if status == 403:
            message += (" The request was blocked before it reached Overpay. Sending the same "
                        "request again is likely to be blocked again.")
        return message
    raw = body.encode("utf-8")
    if len(raw) <= BODY_MAX:
        return body
    cut = raw[:BODY_MAX].decode("utf-8", errors="ignore")
    return f"{cut}... ({len(raw) - len(cut.encode('utf-8'))} more bytes)"


def _tag_text(body: str, lower: str, tag: str) -> str | None:
    start = lower.find(f"<{tag}")
    if start < 0:
        return None
    close = lower.find(">", start)
    if close < 0:
        return None
    stop = lower.find(f"</{tag}", close + 1)
    if stop < 0:
        return None
    text = " ".join(body[close + 1:stop].split())
    return text if text and len(text) <= 120 and "<" not in text else None


class NotSettled(OverpayError):
    """An order exists but isn't paid (credits ran short, say). It lapses on its own."""

    def __init__(self, *, order_id: str, payment_status: str, api_message: str | None = None,
                 order: Order | None = None) -> None:
        self.order_id = order_id
        self.payment_status = payment_status
        self.api_message = api_message
        self.order = order
        super().__init__(f"order {order_id} was not paid ({payment_status}): {api_message or 'no reason given'}")


class QuoteDeclined(OverpayError):
    """A quote request the seller declined (or the buyer withdrew)."""

    def __init__(self, order: Order) -> None:
        self.order = order
        reason = (order.get("quote") or {}).get("decline_reason")
        super().__init__(f"quote for order {order.get('id')} was declined" + (f": {reason}" if reason else ""))


class QuoteAboveLimit(OverpayError):
    """A quote above the most the caller would pay (``amazon_order``'s
    ``max_total_cents``). The quote was declined and nothing was paid."""

    def __init__(self, order: Order, max_total_cents: Any) -> None:
        self.order = order
        self.max_total_cents = max_total_cents
        super().__init__(f"quote for order {order.get('id')} is {money.format_usd(order.get('total_usd_cents'))}, "
                         f"above the {money.format_usd(max_total_cents)} limit; it was declined")


class OAuthStateMismatch(OverpayError):
    """The browser came back from an OAuth login with another flow's ``state``."""


class DeviceSignInFailed(OverpayError):
    """A device sign-in ended without a token: the person chose Don't allow
    (``reason`` ``"denied"``) or the code ran out (``"expired"``)."""

    def __init__(self, reason: str) -> None:
        self.reason = reason
        super().__init__("the sign-in was not allowed" if reason == "denied"
                         else "the sign-in code expired before it was approved")
