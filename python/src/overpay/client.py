"""The client: one Overpay marketplace, its resources and its flows."""

from __future__ import annotations

import logging
import secrets
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Iterator
from urllib.parse import urlsplit, urlunsplit

from . import money
from ._version import VERSION
from .auth import Auth, AuthLike, Nip98Signer
from .errors import ApiError, JsonError, NotSettled, QuoteAboveLimit, QuoteDeclined, TransportError
from .flows.delivered import DeliveredContent, fetch_delivered_content, resolve_delivered
from .flows.pagination import each_item
from .flows.device import DEVICE_CODE_GRANT_TYPE, DeviceFlow
from .flows.pkce import PkceFlow
from .flows.spend_session import SpendSession
from .flows.wallet import Wallet
from .flows.waiter import WaitEvent, Waiter
from .generated import ErrorCode, PaymentOutcomeStatus, RedemptionStatus
from .models import (
    Account, BuyerRegistration, CreateOrderResponse, CreditLoad, CreditPurchase, CreditTransaction, Listing,
    MerchantCredit, MerchantCreditBalance, OAuthClient, OAuthDeviceAuthorization, OAuthServerMetadata, OAuthToken,
    Order, Redemption, Seller, ZcashCreditLoad,
    SpendAuthorization, WebSession, is_awaiting_quote, is_paid, is_quote_declined,
)
from .request import IDEMPOTENCY_KEY_HEADER, Page, Request, Response, loads, segment
from .retry import RetryPolicy
from .transport import Transport, UrllibTransport

DEFAULT_USER_AGENT = f"overpay-python/{VERSION}"
#: How often, and for how long, ``wait_for_delivery`` reads an order that
#: ships: a parcel moves over days, not seconds.
DELIVERY_POLL = 600.0
DELIVERY_TIMEOUT = 14 * 86_400.0
PAY_WITH_CREDITS = "merchant_credits"
#: The organization slug of Core credits, which redeem also answers to.
CORE_CREDIT_SLUG = "core"
_log = logging.getLogger("overpay")


@dataclass(frozen=True)
class Settled:
    """A paid order: its id, how paying went, and the order as created."""

    order_id: str
    status: str
    amount_redeemed_cents: Any
    order: Order


def _normalize(url: str) -> str:
    parts = urlsplit(str(url))
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise ValueError(f"base_url must be an http(s) URL: {url!r}")
    netloc = parts.netloc
    if parts.port in ((80,) if parts.scheme == "http" else (443,)):
        netloc = netloc.rsplit(":", 1)[0]
    return urlunsplit((parts.scheme, netloc.lower(), parts.path.rstrip("/"), "", ""))


def _retry_after(headers: dict[str, str]) -> float | None:
    value = headers.get("retry-after", "").strip()
    return float(value) if value.isdigit() else None


class Client:
    """A client for one Overpay marketplace::

        client = overpay.Client("https://overpay.com", token=os.environ["OVERPAY_TOKEN"])
        paid = client.place_and_pay(listing_id=lid, buyer_note={"prompt": "hi"})
        final = client.stream(paid.order_id, lambda d: print(d, end="", flush=True))

    Resources: ``listings``, ``sellers``, ``orders``, ``credits``,
    ``spend_authorizations``, ``account``, ``buyer``, ``oauth``. Flows:
    ``place_and_pay``, ``create_unpaid_order``, ``pay_with_credits``,
    ``wait``, ``stream``, ``resolve_delivered``, ``wallet``,
    ``spend_session``, ``request_quote``, ``wait_for_quote``, ``checkout``.

    ``retry_ambiguous_writes`` also repeats a keyed write after a timeout, 502
    or 504: safe only against a marketplace that honors ``Idempotency-Key``
    (Overpay does). Times are seconds.
    """

    def __init__(self, base_url: str, *, token: str | None = None, signer: Nip98Signer | None = None,
                 auth: AuthLike = None, public_url: str | None = None, timeout: float = 30.0,
                 retry_policy: RetryPolicy | None = None, idempotency_keys: bool = True,
                 retry_ambiguous_writes: bool = False, user_agent: str = DEFAULT_USER_AGENT,
                 transport: Transport | None = None, sleep: Callable[[float], None] = time.sleep,
                 now: Callable[[], float] = time.monotonic) -> None:
        self.base_url = _normalize(base_url)
        self.public_url = _normalize(public_url) if public_url else self.base_url
        if auth is not None:
            self.auth = Auth.coerce(auth)
        elif token and signer:
            self.auth = Auth.bearer_signed(token, signer)
        elif token:
            self.auth = Auth.bearer(token)
        elif signer:
            self.auth = Auth.nip98(signer)
        else:
            self.auth = Auth.NONE
        self.timeout = float(timeout)
        self.retry_policy = retry_policy or RetryPolicy.default()
        self.idempotency_keys = idempotency_keys
        self.retry_ambiguous_writes = retry_ambiguous_writes
        self.user_agent = user_agent
        self.transport: Transport = transport or UrllibTransport()
        self.sleep = sleep
        self.now = now

        self.listings = Listings(self)
        self.sellers = Sellers(self)
        self.orders = Orders(self)
        self.credits = Credits(self)
        self.spend_authorizations = SpendAuthorizations(self)
        self.account = AccountResource(self)
        self.buyer = BuyerResource(self)
        self.oauth = OAuth(self)

    def __repr__(self) -> str:
        return f"<overpay.Client {self.base_url} auth={self.auth.kind}>"

    # URLs and keys ---------------------------------------------------------

    def public_join(self, path: str) -> str:
        """``path`` joined onto the public URL."""
        return f"{self.public_url}/{path.lstrip('/')}"

    def to_public_url(self, raw: str) -> str:
        """A URL the API returned on the API host, rewritten to the public host. Other URLs pass through."""
        if self.public_url == self.base_url:
            return raw
        parts = urlsplit(raw)
        if parts.netloc != urlsplit(self.base_url).netloc:
            return raw
        return f"{self.public_url}{parts.path}" + (f"?{parts.query}" if parts.query else "")

    def auto_idempotency_key(self) -> str | None:
        """A fresh idempotency key when automatic keys are on."""
        return self.new_idempotency_key() if self.idempotency_keys else None

    @staticmethod
    def new_idempotency_key() -> str:
        """A random 128-bit key, hex."""
        return secrets.token_hex(16)

    # The one way out -------------------------------------------------------

    def execute(self, request: Request, auth: Any = ...) -> Response:
        """Send ``request``, retrying per the RetryPolicy when it is safe to,
        and return the :class:`Response` of a 2xx answer. A non-2xx answer
        raises :class:`ApiError` (or the subclass for its code); a failed
        connection, :class:`TransportError`. ``auth`` overrides the
        client's credentials for this request (None sends none)."""
        credentials = self.auth if auth is ... else Auth.coerce(auth)
        url = self._url_for(request)
        method = request.method.upper()
        policy = self.retry_policy if request.is_retryable else RetryPolicy.none()
        ambiguous_ok = request.is_read or self.retry_ambiguous_writes
        encoded = request.encoded_body()
        body = encoded[0] if encoded else None
        attempt = 0
        while True:
            attempt += 1
            more = attempt < policy.max_attempts
            headers = credentials.headers(method, url, body)
            headers["Accept"] = "application/json"
            if encoded:
                headers["Content-Type"] = encoded[1]
            if request.idempotency_key:
                headers[IDEMPOTENCY_KEY_HEADER] = request.idempotency_key
            if self.user_agent:
                headers["User-Agent"] = self.user_agent
            try:
                raw = self.transport.send(method, url, headers, body, self.timeout)
            except TransportError as failure:
                if not more or (failure.ambiguous and not ambiguous_ok):
                    raise
                _log.info("%s %s attempt %d failed: %s; retrying", method, url, attempt, failure)
                self.sleep(policy.delay(attempt))
                continue
            status = raw.status
            if more and (status in (429, 503) or (status in (502, 504) and ambiguous_ok)):
                self.sleep(policy.delay(attempt, _retry_after(raw.headers)))
                continue
            if more and status == 409 and request.idempotency_key:
                error = ApiError.from_response(status, raw.body)
                if error.code != ErrorCode.IDEMPOTENCY_REQUEST_IN_PROGRESS:
                    raise error
                self.sleep(policy.delay(attempt, _retry_after(raw.headers)))
                continue
            if not 200 <= status <= 299:
                raise ApiError.from_response(status, raw.body)
            parsed: Any = None
            if raw.body.strip():
                try:
                    parsed = loads(raw.body)
                except ValueError as e:
                    raise JsonError(f"response is not valid JSON: {e}") from e
            return Response(status, raw.headers, parsed)

    def _url_for(self, request: Request) -> str:
        path = request.path
        url = path if path.startswith(("http://", "https://")) else f"{self.base_url}/{path.lstrip('/')}"
        query = request.query_string()
        if query:
            url += ("&" if "?" in url else "?") + query
        return url

    # Flows: paying ---------------------------------------------------------

    def place_and_pay(self, *, listing_id: str, buyer_note: Any = None, variant: str | None = None,
                      quantity: int | None = None, authorization_cents: Any = None,
                      spend_authorization_id: str | None = None, client_session_id: str | None = None,
                      idempotency_key: str | None = None, auth: AuthLike = None) -> Settled:
        """Create and pay an order in one call with credits.

        With ``authorization_cents`` (metered listings) it is all or nothing:
        if credits don't cover it the API cancels the order and this raises
        InsufficientCredits. Without one, an order whose payment fails is left
        pending and this raises NotSettled.
        """
        created = self.orders.create(
            listing_id=listing_id, buyer_note=buyer_note, variant=variant, quantity=quantity, pay=True,
            authorization_cents=authorization_cents, spend_authorization_id=spend_authorization_id,
            client_session_id=client_session_id, idempotency_key=idempotency_key, auth=auth)
        order = created["data"]
        payment = created.get("payment")
        if not payment:
            if not is_paid(order):
                raise NotSettled(order_id=order["id"], payment_status="unpaid", order=order)
            return Settled(order["id"], PaymentOutcomeStatus.ALREADY_PAID, None, order)
        if payment.get("status") not in (PaymentOutcomeStatus.FULLY_PAID, PaymentOutcomeStatus.ALREADY_PAID):
            raise NotSettled(order_id=order["id"], payment_status=payment.get("status") or "unknown",
                             api_message=payment.get("error"), order=order)
        return Settled(order["id"], payment["status"], payment.get("amount_redeemed_cents"), order)

    def create_unpaid_order(self, *, listing_id: str, buyer_note: Any = None, variant: str | None = None,
                            quantity: int | None = None, client_session_id: str | None = None,
                            idempotency_key: str | None = None, auth: AuthLike = None) -> CreateOrderResponse:
        """Create an unpaid order, to look at its price before :meth:`pay_with_credits`."""
        return self.orders.create(listing_id=listing_id, buyer_note=buyer_note, variant=variant, quantity=quantity,
                                  client_session_id=client_session_id, idempotency_key=idempotency_key, auth=auth)

    def pay_with_credits(self, seller_slug: str, order_id: str, *, auth: AuthLike = None) -> Redemption:
        """Pay a pending order with credits held at ``seller_slug`` (or its
        organization). Raises NotSettled unless it ends up paid."""
        redemption = self.credits.redeem(seller_slug, order_id=order_id, auth=auth)
        if redemption.get("status") not in (RedemptionStatus.FULLY_PAID, RedemptionStatus.ALREADY_PAID):
            raise NotSettled(order_id=order_id, payment_status=redemption.get("status") or "unknown",
                             api_message=redemption.get("message"))
        return redemption

    # Flows: waiting --------------------------------------------------------

    def wait(self, order_id: str, *, poll: float = 1.0, timeout: float = 120.0, until: str = "terminal",
             resolve_delivered: bool = True, stop_before_overrun: bool = False, auth: AuthLike = None) -> Waiter:
        """A :class:`Waiter` for an order: iterate it, ``.wait()`` to the end, or ``.stream(on_delta)``."""
        return Waiter(
            get_order=lambda oid, seq: self.orders.get(oid, since_seq=seq, auth=auth),
            resolve_delivered=self.resolve_delivered, sleep=self.sleep, now=self.now, order_id=order_id,
            poll=poll, timeout=timeout, until=until, resolve=resolve_delivered,
            stop_before_overrun=stop_before_overrun)

    def stream(self, order_id: str, on_delta: Callable[[str], Any], **options: Any) -> WaitEvent:
        """Stream an order's output to ``on_delta`` as it arrives; returns the final WaitEvent."""
        return self.wait(order_id, **options).stream(on_delta)

    def resolve_delivered(self, order: Order) -> Order:
        """Inline an offloaded text deliverable (``delivered_content_url``) into the order."""
        return resolve_delivered(order, self.fetch_delivered_content)

    def fetch_delivered_content(self, url: str) -> DeliveredContent:
        """Fetch a delivered file from this marketplace's own origin."""
        return fetch_delivered_content(self.transport, url, [self.base_url, self.public_url], self.timeout)

    # Flows: quotes and checkout ----------------------------------------------

    def request_quote(self, *, listing_id: str, buyer_note: Any = None, quantity: int | None = None,
                      client_session_id: str | None = None, auth: AuthLike = None) -> Order:
        """Ask a request_quote listing's seller for a price: an ``awaiting_quote`` order."""
        return self.orders.create(listing_id=listing_id, buyer_note=buyer_note, quantity=quantity,
                                  client_session_id=client_session_id, auth=auth)["data"]

    def wait_for_quote(self, order_id: str, *, poll: float = 5.0, timeout: float = 600.0,
                       auth: AuthLike = None) -> Order:
        """Poll a quote request until the seller answers. Returns the quoted
        order; raises QuoteDeclined when the seller declined; returns the
        still-waiting order on timeout."""
        start = self.now()
        while True:
            order = self.orders.get(order_id, auth=auth)
            if is_quote_declined(order):
                raise QuoteDeclined(order)
            if not is_awaiting_quote(order):
                return order
            elapsed = self.now() - start
            if elapsed >= timeout:
                return order
            self.sleep(min(poll, timeout - elapsed))

    def checkout(self, order_id: str, *, shipping_address: dict[str, Any] | None = None,
                 checkout_data: dict[str, Any] | None = None, auth: AuthLike = None) -> Order:
        """Supply checkout data before paying. ``shipping_address`` is the
        common case (per the listing's ``checkout_schema``); other fields go
        in ``checkout_data``. Accepts an active quote on the way."""
        data = dict(checkout_data or {})
        if shipping_address is not None:
            data["shipping_address"] = shipping_address
        return self.orders.update_checkout(order_id, checkout_data=data, auth=auth)

    # Flows: Amazon and shipped orders ---------------------------------------

    def amazon_order(self, *, product_url: str, shipping_address: dict[str, Any], quantity: int = 1,
                     max_total_cents: Any = None, client_session_id: str | None = None, poll: float = 5.0,
                     quote_timeout: float = 600.0, auth: AuthLike = None) -> Order:
        """Buy an item Amazon sells and ship it to a US address, paid from
        Core credits: ask for a price (on ``listings.amazon()``), wait for the
        quote, give the address (which accepts it), pay. Returns the paid
        order; follow it with :meth:`wait_for_delivery`.

        ``product_url`` is an amazon.com product page (``/dp/...``) or an ASIN.
        ``max_total_cents`` is the most the delivered price may be: above it
        the quote is declined and QuoteAboveLimit raised, with nothing paid.
        A declined quote raises QuoteDeclined; one still unpriced after
        ``quote_timeout`` seconds raises NotSettled (``awaiting_quote``), and
        the request stays open to pay later.
        """
        listing = self.listings.amazon()
        requested = self.request_quote(listing_id=listing["id"], buyer_note=str(product_url), quantity=quantity,
                                       client_session_id=client_session_id, auth=auth)
        quoted = self.wait_for_quote(requested["id"], poll=poll, timeout=quote_timeout, auth=auth)
        if is_awaiting_quote(quoted):
            raise NotSettled(order_id=quoted["id"], payment_status=quoted["payment_status"], order=quoted,
                             api_message=f"no price yet after {int(quote_timeout)}s; the request is still open")
        total = money.parse(quoted.get("total_usd_cents"))
        limit = money.parse(max_total_cents)
        if limit is not None and total is not None and total > limit:
            self.orders.decline_quote(quoted["id"], auth=auth)
            raise QuoteAboveLimit(quoted, max_total_cents)
        self.checkout(quoted["id"], shipping_address=shipping_address, auth=auth)
        # The seller's slug finds the credits it takes (Core credits for ours).
        self.pay_with_credits((listing.get("seller") or {}).get("slug") or CORE_CREDIT_SLUG, quoted["id"], auth=auth)
        return self.orders.get(quoted["id"], auth=auth)

    def wait_for_delivery(self, order_id: str, *, poll: float = DELIVERY_POLL, timeout: float = DELIVERY_TIMEOUT,
                          on_event: Callable[[WaitEvent], Any] | None = None, auth: AuthLike = None) -> WaitEvent:
        """Follow an order that ships until it is delivered (or failed or
        cancelled), reading it every 10 minutes for up to 14 days. Returns the
        final WaitEvent; ``on_event`` sees every poll."""
        return self.wait(order_id, poll=poll, timeout=timeout, resolve_delivered=False, auth=auth).wait(on_event)

    # Flows: credits ----------------------------------------------------------

    def wallet(self, *, auth: AuthLike = None) -> Wallet:
        """The buyer's credit balances and top-ups."""
        return Wallet(self, auth)

    def spend_session(self, *, listing_id: str, cap_cents: Any, expires_in_seconds: int | None = None,
                      auth: AuthLike = None) -> SpendSession:
        """Open a spending cap on a metered listing and place turns under it."""
        return SpendSession.open(self, listing_id=listing_id, cap_cents=cap_cents,
                                 expires_in_seconds=expires_in_seconds, auth=auth)

    def pkce_flow(self, *, client_name: str, redirect_uri: str, scope: str = "wallet") -> PkceFlow:
        """Start an OAuth authorization-code + PKCE login."""
        return PkceFlow.start(self.oauth, client_name=client_name, redirect_uri=redirect_uri, scope=scope)

    def device_flow(self, *, client_name: str, scope: str = "wallet") -> DeviceFlow:
        """Start a sign-in the person approves from another device."""
        return DeviceFlow.start(self, client_name=client_name, scope=scope)


# Resources -------------------------------------------------------------------


def _auth(auth: AuthLike) -> Any:
    """None means the client's own credentials."""
    return ... if auth is None else auth


def _page(response: Response) -> Page:
    body = response.body if isinstance(response.body, dict) else {}
    return Page(body.get("data") or [], body.get("next_cursor"), response)


def _iso(value: datetime | str | None) -> str | None:
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    return value


class _Resource:
    def __init__(self, client: Client) -> None:
        self._client = client

    def _get(self, path: str, query: dict[str, Any] | None = None, auth: Any = ...) -> Response:
        return self._client.execute(Request("GET", path, query or {}), auth)


class Listings(_Resource):
    """Browse the marketplace (no auth needed)."""

    def list(self, *, category: str | None = None, seller: str | None = None, cursor: str | None = None,
             limit: int | None = None, auth: AuthLike = Auth.NONE) -> Page:
        """One page of listings (summaries: no schemas, truncated description)."""
        query = {"category": category, "seller": seller, "cursor": cursor, "limit": limit}
        return _page(self._get("/api/v1/listings", query, auth))

    def list_all(self, *, category: str | None = None, seller: str | None = None, limit: int | None = None,
                 auth: AuthLike = Auth.NONE) -> Iterator[Listing]:
        """Every listing, page by page."""
        return each_item(lambda c: self.list(category=category, seller=seller, cursor=c, limit=limit, auth=auth))

    def get(self, listing_id: str, *, auth: AuthLike = Auth.NONE) -> Listing:
        """One listing in detail: full description, schemas, pricing, variants."""
        return self._get(f"/api/v1/listings/{segment(listing_id)}", auth=auth).data

    def amazon(self, *, auth: AuthLike = Auth.NONE) -> Listing:
        """The listing an Amazon order is placed on (``GET /api/v1/listings/amazon``):
        a request_quote listing whose buyer note is the product link. Its id
        differs per marketplace, so ask for it rather than keeping it."""
        return self.get("amazon", auth=auth)


class Sellers(_Resource):
    def get(self, slug: str, *, auth: AuthLike = Auth.NONE) -> Seller:
        """A seller's public profile and payout wallets."""
        return self._get(f"/api/v1/sellers/{segment(slug)}", auth=auth).data


class Orders(_Resource):
    """Orders: list, read, place, the quote and checkout steps, and renewing a service lease."""

    def list(self, *, payment_status: str | None = None, fulfillment_status: str | None = None,
             client_session_id: str | None = None, ids: list[str] | None = None, cursor: str | None = None,
             limit: int | None = None, payer_address: str | None = None, auth: AuthLike = None) -> Page:
        """One page of the buyer's orders, newest first. ``ids`` returns exactly those orders in detail."""
        query = {"payment_status": payment_status, "fulfillment_status": fulfillment_status,
                 "client_session_id": client_session_id, "ids": ids, "cursor": cursor, "limit": limit,
                 "payer_address": payer_address}
        return _page(self._get("/api/v1/orders", query, _auth(auth)))

    def list_all(self, **filters: Any) -> Iterator[Order]:
        """Every order matching ``filters`` (as for :meth:`list`), page by page."""
        filters.pop("cursor", None)
        return each_item(lambda c: self.list(cursor=c, **filters))

    def get(self, order_id: str, *, since_seq: int | None = None, payer_address: str | None = None,
            auth: AuthLike = None) -> Order:
        """One order in detail. ``since_seq`` is the ``partial_seq`` you
        already hold: an unchanged streaming buffer is then left out."""
        query = {"since_seq": since_seq, "payer_address": payer_address}
        return self._get(f"/api/v1/orders/{segment(order_id)}", query, _auth(auth)).data

    def create(self, *, listing_id: str, buyer_note: Any = None, variant: str | None = None,
               quantity: int | None = None, pay: bool = False, authorization_cents: Any = None,
               spend_authorization_id: str | None = None, client_session_id: str | None = None,
               idempotency_key: str | None = None, auth: AuthLike = None) -> CreateOrderResponse:
        """Place an order.

        ``pay=True`` settles it with credits in the same request
        (``authorization_cents`` and ``spend_authorization_id`` imply it); the
        response's ``payment`` says how paying went. A request_quote listing
        returns an ``awaiting_quote`` order. A ``buyer_note`` that isn't a
        string is sent as its JSON text.
        """
        body: dict[str, Any] = {"listing_id": listing_id}
        if buyer_note is not None:
            body["buyer_note"] = buyer_note if isinstance(buyer_note, str) else _json_text(buyer_note)
        if variant is not None:
            body["variant"] = variant
        if quantity is not None:
            body["quantity"] = int(quantity)
        if pay or authorization_cents is not None or spend_authorization_id is not None:
            body["pay"] = PAY_WITH_CREDITS
        if authorization_cents is not None:
            body["authorization_cents"] = money.whole_cents(authorization_cents)
        if spend_authorization_id is not None:
            body["spend_authorization_id"] = spend_authorization_id
        if client_session_id is not None:
            body["client_session_id"] = client_session_id
        key = idempotency_key or self._client.auto_idempotency_key()
        return self._client.execute(Request("POST", "/api/v1/orders", json=body, idempotency_key=key), _auth(auth)).body

    def accept_quote(self, order_id: str, *, auth: AuthLike = None) -> Order:
        """Accept the seller's quote: the order becomes pending, payable with credits."""
        request = Request("POST", f"/api/v1/orders/{segment(order_id)}/accept_quote", json={},
                          idempotency_key=self._client.auto_idempotency_key())
        return self._client.execute(request, _auth(auth)).data

    def decline_quote(self, order_id: str, *, auth: AuthLike = None) -> Order:
        """Decline a quote (or withdraw a quote request): the order is cancelled."""
        return self._client.execute(Request("POST", f"/api/v1/orders/{segment(order_id)}/decline_quote", json={}),
                                    _auth(auth)).data

    def update_checkout(self, order_id: str, *, checkout_data: dict[str, Any], auth: AuthLike = None) -> Order:
        """Supply the input a listing's ``checkout_schema`` asks for. 422 ``checkout_invalid`` lists the errors."""
        request = Request("PATCH", f"/api/v1/orders/{segment(order_id)}/checkout",
                          json={"checkout_data": checkout_data}, idempotency_key=self._client.auto_idempotency_key())
        return self._client.execute(request, _auth(auth)).data

    def renew(self, order_id: str, *, pay: bool = False, idempotency_key: str | None = None,
              auth: AuthLike = None) -> CreateOrderResponse:
        """Buy another term of the service lease ``order_id`` holds: a new
        prepaid ``service_renewal`` order. ``pay=True`` settles it with credits
        in the same request. 422 ``not_renewable`` (NotRenewable) when it can't be renewed."""
        body = {"pay": PAY_WITH_CREDITS} if pay else {}
        request = Request("POST", f"/api/v1/orders/{segment(order_id)}/renew", json=body,
                          idempotency_key=idempotency_key or self._client.auto_idempotency_key())
        return self._client.execute(request, _auth(auth)).body


def _json_text(value: Any) -> str:
    from .request import dumps

    return dumps(value)


class Credits(_Resource):
    """Credits: the API's way to pay for an order."""

    def list(self, *, auth: AuthLike = None) -> list[MerchantCredit]:
        """Every credit the buyer holds, by holder."""
        return self._get("/api/v1/merchant_credits", auth=_auth(auth)).data or []

    def balance(self, seller_slug: str, *, auth: AuthLike = None) -> MerchantCreditBalance:
        """The balance spendable at one seller."""
        return self._get(f"/api/v1/merchant_credits/{segment(seller_slug)}", auth=_auth(auth)).data

    def transactions(self, *, since: datetime | str | None = None, credit_id: str | None = None,
                     limit: int | None = None, cursor: str | None = None, auth: AuthLike = None) -> Page:
        """One page of the credit ledger, newest first."""
        query = {"since": _iso(since), "credit_id": credit_id, "limit": limit, "cursor": cursor}
        return _page(self._get("/api/v1/merchant_credits/transactions", query, _auth(auth)))

    def transactions_all(self, *, since: datetime | str | None = None, credit_id: str | None = None,
                         limit: int | None = None, auth: AuthLike = None) -> Iterator[CreditTransaction]:
        return each_item(lambda c: self.transactions(since=since, credit_id=credit_id, limit=limit, cursor=c,
                                                     auth=auth))

    def load(self, *, amount_cents: int, auth: AuthLike = None) -> CreditLoad:
        """Load core credits over Lightning: a BOLT11 invoice for ``amount_cents``."""
        request = Request("POST", "/api/v1/merchant_credits/load", json={"amount_cents": amount_cents},
                          idempotency_key=self._client.auto_idempotency_key())
        return self._client.execute(request, _auth(auth)).data

    def load_zcash(self, *, amount_cents: int, auth: AuthLike = None) -> ZcashCreditLoad:
        """Load core credits with Zcash: a fresh shielded ``address`` and the ``amount_zec`` for
        ``amount_cents``. Send from any wallet; whatever arrives is credited until ``watched_until``."""
        request = Request("POST", "/api/v1/merchant_credits/load/zcash", json={"amount_cents": amount_cents})
        return self._client.execute(request, _auth(auth)).data

    def purchase(self, seller_slug: str, *, amount_cents: int, auth: AuthLike = None) -> CreditPurchase:
        """Open a credit-purchase order at a seller (paid in USDC to the returned address, or in the browser)."""
        request = Request("POST", f"/api/v1/merchant_credits/{segment(seller_slug)}/purchase",
                          json={"amount_cents": amount_cents}, idempotency_key=self._client.auto_idempotency_key())
        return self._client.execute(request, _auth(auth)).data

    def redeem(self, seller_slug: str, *, order_id: str, auth: AuthLike = None) -> Redemption:
        """Apply credits held at ``seller_slug`` (or its organization) to an order."""
        request = Request("POST", f"/api/v1/merchant_credits/{segment(seller_slug)}/redeem",
                          json={"order_id": order_id})
        return self._client.execute(request, _auth(auth)).data


class SpendAuthorizations(_Resource):
    def create(self, *, listing_id: str, cap_cents: Any, expires_in_seconds: int | None = None,
               auth: AuthLike = None) -> SpendAuthorization:
        body: dict[str, Any] = {"listing_id": listing_id, "cap_cents": money.whole_cents(cap_cents)}
        if expires_in_seconds is not None:
            body["expires_in_seconds"] = int(expires_in_seconds)
        return self._client.execute(Request("POST", "/api/v1/spend_authorizations", json=body), _auth(auth)).data

    def get(self, authorization_id: str, *, auth: AuthLike = None) -> SpendAuthorization:
        return self._get(f"/api/v1/spend_authorizations/{segment(authorization_id)}", auth=_auth(auth)).data

    def close(self, authorization_id: str, *, auth: AuthLike = None) -> SpendAuthorization:
        request = Request("POST", f"/api/v1/spend_authorizations/{segment(authorization_id)}/close", json={})
        return self._client.execute(request, _auth(auth)).data


class AccountResource(_Resource):
    def get(self, *, auth: AuthLike = None) -> Account:
        """The authenticated buyer."""
        return self._get("/api/v1/account", auth=_auth(auth)).data


class BuyerResource(_Resource):
    def register(self, *, username: str | None = None, token_name: str | None = None,
                 auth: AuthLike = None) -> BuyerRegistration:
        """Register (or sign in) with a Nostr key and mint an API token. Needs
        NIP-98 auth: pass ``auth=Auth.nip98(signer)``, or build the client with a ``signer``."""
        body = {k: v for k, v in {"username": username, "token_name": token_name}.items() if v is not None}
        return self._client.execute(Request("POST", "/api/v1/buyer/register", json=body), _auth(auth)).data

    def web_session(self, *, auth: AuthLike = None) -> WebSession:
        """A one-time browser login link for the token's account."""
        return self._client.execute(Request("POST", "/api/v1/buyer/web_session", json={}), _auth(auth)).data


class OAuth(_Resource):
    """OAuth 2.0 authorization code + PKCE, for apps that log a user in through the browser."""

    def metadata(self) -> OAuthServerMetadata:
        return self._get("/.well-known/oauth-authorization-server", auth=Auth.NONE).body

    def register_client(self, *, client_name: str, redirect_uris: list[str], scope: str | None = None) -> OAuthClient:
        """Dynamic client registration (public client, no secret)."""
        body: dict[str, Any] = {
            "client_name": client_name, "redirect_uris": list(redirect_uris), "grant_types": ["authorization_code"],
            "response_types": ["code"], "token_endpoint_auth_method": "none",
        }
        if scope is not None:
            body["scope"] = scope
        return self._client.execute(Request("POST", "/oauth/clients", json=body), Auth.NONE).body

    def authorize_url(self, *, client_id: str, redirect_uri: str, code_challenge: str, state: str,
                      scope: str | None = None, client_name: str | None = None) -> str:
        """The browser URL that starts a login (on the public host)."""
        query = Request("GET", "", {
            "response_type": "code", "client_id": client_id, "redirect_uri": redirect_uri,
            "code_challenge": code_challenge, "code_challenge_method": "S256", "state": state, "scope": scope,
            "client_name": client_name,
        }).query_string()
        return self._client.public_join(f"/oauth/authorize?{query}")

    def exchange_code(self, *, code: str, redirect_uri: str, code_verifier: str, client_id: str) -> OAuthToken:
        """Trade the callback's ``code`` for an API token."""
        form = {"grant_type": "authorization_code", "code": code, "redirect_uri": redirect_uri,
                "code_verifier": code_verifier, "client_id": client_id}
        return self._client.execute(Request("POST", "/oauth/token", form=form), Auth.NONE).body

    def start_device_authorization(self, *, code_challenge: str, client_id: str | None = None,
                                   client_name: str | None = None,
                                   scope: str | None = None) -> OAuthDeviceAuthorization:
        """Start a sign-in the person approves from another device (RFC 8628; see
        :class:`overpay.DeviceFlow`). PKCE is required here too."""
        optional = {"client_id": client_id, "client_name": client_name, "scope": scope}
        form = {"code_challenge": code_challenge, "code_challenge_method": "S256",
                **{k: v for k, v in optional.items() if v is not None}}
        return self._client.execute(Request("POST", "/oauth/device_authorization", form=form), Auth.NONE).body

    def exchange_device_code(self, *, device_code: str, code_verifier: str,
                             client_id: str | None = None) -> OAuthToken:
        """One poll for a device sign-in's token. Until the person decides it raises
        an :class:`ApiError` (400) whose ``api_message`` is ``authorization_pending``
        or ``slow_down``."""
        form = {"grant_type": DEVICE_CODE_GRANT_TYPE, "device_code": device_code, "code_verifier": code_verifier}
        if client_id is not None:
            form["client_id"] = client_id
        return self._client.execute(Request("POST", "/oauth/token", form=form), Auth.NONE).body
