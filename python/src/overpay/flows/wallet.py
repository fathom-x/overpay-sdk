"""The buyer's credits as a wallet."""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any, Iterator

from ..auth import AuthLike
from ..models import CreditLoad, CreditPurchase, CreditTransaction, MerchantCredit, MerchantCreditBalance, Order

if TYPE_CHECKING:
    from ..client import Client

#: The marketplace checks pending payments about once a minute.
LOAD_POLL = 5.0
LOAD_TIMEOUT = 15 * 60.0


class Wallet:
    """What is held, what moved, and how to top up.

    Crypto never passes through this SDK: a load returns an invoice or an
    address for the app to pay from its own wallet, and :meth:`wait_for_load`
    watches the marketplace notice it.
    """

    def __init__(self, client: Client, auth: AuthLike = None) -> None:
        self._client = client
        self._auth = auth

    def balances(self) -> list[MerchantCredit]:
        """Every credit held, by holder."""
        return self._client.credits.list(auth=self._auth)

    def core(self) -> MerchantCredit | None:
        """The core marketplace credit (organization-held, ``core: true``), or None."""
        return next((c for c in self.balances() if c.get("core") is True), None)

    def core_balance_cents(self) -> Any:
        """Core credits in cents (0 when none are held)."""
        core = self.core()
        return core.get("balance_cents", 0) if core else 0

    def balance_at(self, seller_slug: str) -> MerchantCreditBalance:
        """What can be spent at one seller (its organization's balance when it is in one)."""
        return self._client.credits.balance(seller_slug, auth=self._auth)

    def ledger(self, *, since: datetime | str | None = None,
               credit_id: str | None = None) -> Iterator[CreditTransaction]:
        """The ledger, newest first."""
        return self._client.credits.transactions_all(since=since, credit_id=credit_id, auth=self._auth)

    def load_core(self, amount_cents: int) -> CreditLoad:
        """A Lightning invoice (``bolt11``) for ``amount_cents`` of core credits;
        then ``wait_for_load(load["order_id"])``."""
        return self._client.credits.load(amount_cents=amount_cents, auth=self._auth)

    def buy_seller_credits(self, seller_slug: str, amount_cents: int) -> CreditPurchase:
        """A credit-purchase order at a seller; pay it, then
        ``wait_for_load(purchase["order_id"])``."""
        return self._client.credits.purchase(seller_slug, amount_cents=amount_cents, auth=self._auth)

    def wait_for_load(self, order_id: str, *, poll: float = LOAD_POLL, timeout: float = LOAD_TIMEOUT) -> Order:
        """Poll a load or purchase order until it is paid, expired or cancelled; the last snapshot on timeout."""
        start = self._client.now()
        while True:
            order = self._client.orders.get(order_id, auth=self._auth)
            if order.get("payment_status") in ("paid", "expired", "cancelled"):
                return order
            elapsed = self._client.now() - start
            if elapsed >= timeout:
                return order
            self._client.sleep(min(poll, timeout - elapsed))
