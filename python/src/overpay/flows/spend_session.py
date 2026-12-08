"""A spend authorization in use."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable

from ..auth import AuthLike
from ..errors import NotSettled
from ..generated import PaymentOutcomeStatus
from ..models import CreateOrderResponse, SpendAuthorization
from .waiter import WaitEvent

if TYPE_CHECKING:
    from ..client import Client


class SpendSession:
    """Open a spending cap, place each turn's order under it, close it when done.

    The marketplace sizes each turn's authorization to what is left of the cap
    and the seller captures actual cost, so closing never has money to return::

        with client.spend_session(listing_id=lid, cap_cents=500) as session:
            session.turn(buyer_note={"model": "default", "messages": msgs}, on_delta=print)
    """

    def __init__(self, client: Client, authorization: SpendAuthorization, auth: AuthLike = None) -> None:
        self._client = client
        self.authorization = authorization
        self._auth = auth

    @classmethod
    def open(cls, client: Client, *, listing_id: str, cap_cents: Any, expires_in_seconds: int | None = None,
             auth: AuthLike = None) -> SpendSession:
        authorization = client.spend_authorizations.create(
            listing_id=listing_id, cap_cents=cap_cents, expires_in_seconds=expires_in_seconds, auth=auth)
        return cls(client, authorization, auth)

    @property
    def id(self) -> str:
        return self.authorization["id"]

    @property
    def listing_id(self) -> str:
        return self.authorization["listing_id"]

    @property
    def remaining_cents(self) -> Any:
        return self.authorization.get("remaining_cents")

    def order(self, *, buyer_note: Any = None, variant: str | None = None, client_session_id: str | None = None,
              idempotency_key: str | None = None) -> CreateOrderResponse:
        """Place (and pay for) one order under the cap. An exhausted cap raises
        SpendAuthorizationError (``authorization_exhausted``, with
        ``remaining_cents`` in its details)."""
        return self._client.orders.create(
            listing_id=self.listing_id, buyer_note=buyer_note, variant=variant, client_session_id=client_session_id,
            spend_authorization_id=self.id, idempotency_key=idempotency_key, auth=self._auth)

    def turn(self, *, buyer_note: Any = None, variant: str | None = None, client_session_id: str | None = None,
             on_delta: Callable[[str], Any] | None = None, **wait_options: Any) -> WaitEvent:
        """Place, pay and wait for one turn, streaming its output to ``on_delta`` when given."""
        created = self.order(buyer_note=buyer_note, variant=variant, client_session_id=client_session_id)
        payment = created.get("payment") or {}
        status = payment.get("status")
        if status not in (PaymentOutcomeStatus.FULLY_PAID, PaymentOutcomeStatus.ALREADY_PAID):
            order = created["data"]
            raise NotSettled(order_id=order["id"], payment_status=status or "unpaid",
                             api_message=payment.get("error"), order=order)
        waiter = self._client.wait(created["data"]["id"], auth=self._auth, **wait_options)
        return waiter.stream(on_delta) if on_delta else waiter.wait()

    def refresh(self) -> SpendAuthorization:
        """Re-read what is spent and what is left."""
        self.authorization = self._client.spend_authorizations.get(self.id, auth=self._auth)
        return self.authorization

    def close(self) -> SpendAuthorization:
        self.authorization = self._client.spend_authorizations.close(self.id, auth=self._auth)
        return self.authorization

    def __enter__(self) -> SpendSession:
        return self

    def __exit__(self, *exc: object) -> None:
        if self.authorization.get("status") == "open":
            self.close()
