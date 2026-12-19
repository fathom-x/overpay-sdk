"""The API's objects, and the small questions a buyer asks of them.

Objects are plain dicts, the JSON exactly as the API sent it (numbers with a
fraction as :class:`decimal.Decimal`), so fields this SDK doesn't know yet are
still there. The names below say which schema of the spec a dict follows.
"""

from __future__ import annotations

import json
from typing import Any, Dict, Optional, Tuple

from .generated import FulfillmentStatus, PaymentStatus, PricingMode, ServiceLeaseStatus

Listing = Dict[str, Any]
ListingVariant = Dict[str, Any]
Seller = Dict[str, Any]
Order = Dict[str, Any]
Quote = Dict[str, Any]
Checkout = Dict[str, Any]
ServiceLease = Dict[str, Any]
Rejection = Dict[str, Any]
PaymentOutcome = Dict[str, Any]
CreateOrderResponse = Dict[str, Any]
SpendAuthorization = Dict[str, Any]
MerchantCredit = Dict[str, Any]
MerchantCreditBalance = Dict[str, Any]
CreditTransaction = Dict[str, Any]
CreditLoad = Dict[str, Any]
ZcashCreditLoad = Dict[str, Any]
CreditPurchase = Dict[str, Any]
Redemption = Dict[str, Any]
Account = Dict[str, Any]
BuyerRegistration = Dict[str, Any]
WebSession = Dict[str, Any]
OAuthServerMetadata = Dict[str, Any]
OAuthClient = Dict[str, Any]
OAuthToken = Dict[str, Any]
OAuthDeviceAuthorization = Dict[str, Any]

#: The spec schema each name above follows (checked by the tests).
SCHEMAS = {
    "Listing": "Listing", "ListingVariant": "ListingVariant", "Seller": "Seller", "Order": "Order",
    "Quote": "Quote", "Checkout": "Checkout", "ServiceLease": "ServiceLease", "Rejection": "Rejection",
    "PaymentOutcome": "PaymentOutcome", "CreateOrderResponse": "CreateOrderResponse",
    "SpendAuthorization": "SpendAuthorization", "MerchantCredit": "MerchantCredit",
    "MerchantCreditBalance": "MerchantCreditBalance", "CreditTransaction": "MerchantCreditTransaction",
    "CreditLoad": "CreditLoad", "ZcashCreditLoad": "ZcashCreditLoad", "CreditPurchase": "CreditPurchase",
    "Redemption": "Redemption",
    "Account": "Account", "BuyerRegistration": "BuyerRegistration", "WebSession": "WebSession",
    "OAuthServerMetadata": "OAuthServerMetadata", "OAuthClient": "OAuthClient", "OAuthToken": "OAuthToken",
    "OAuthDeviceAuthorization": "OAuthDeviceAuthorization",
}

# Orders -----------------------------------------------------------------


def is_terminal(order: Order) -> bool:
    """Delivered, failed, cancelled or rejected: nothing more will happen."""
    return order.get("fulfillment_status") in FulfillmentStatus.TERMINAL


def is_delivered(order: Order) -> bool:
    return order.get("fulfillment_status") == FulfillmentStatus.DELIVERED


def is_paid(order: Order) -> bool:
    return order.get("payment_status") == PaymentStatus.PAID


def is_payable(order: Order) -> bool:
    """Pending: credits can still be applied."""
    return order.get("payment_status") == PaymentStatus.PENDING


def is_awaiting_quote(order: Order) -> bool:
    return order.get("payment_status") == PaymentStatus.AWAITING_QUOTE


def is_quote_declined(order: Order) -> bool:
    return (order.get("quote") or {}).get("declined") is True


def is_checkout_complete(order: Order) -> bool:
    checkout = order.get("checkout")
    return bool(checkout.get("complete")) if checkout else True


def is_offloaded(order: Order) -> bool:
    """The deliverable is a file (``delivered_content_url``) rather than inline."""
    return order.get("delivered_content") is None and bool(order.get("delivered_content_url"))


def delivered_json(order: Order) -> Any:
    """``delivered_content`` parsed as JSON when it is an object or array, else None."""
    text = order.get("delivered_content")
    if not isinstance(text, str):
        return None
    try:
        parsed = json.loads(text)
    except ValueError:
        return None
    return parsed if isinstance(parsed, (dict, list)) else None


# Listings ---------------------------------------------------------------


def is_metered(listing: Listing) -> bool:
    return listing.get("pricing_mode") == PricingMode.METERED


def is_request_quote(listing: Listing) -> bool:
    """The seller prices the order first: order, wait for the quote, accept it, pay."""
    return listing.get("listing_type") == "request_quote"


def is_checkout_required(listing: Listing) -> bool:
    """Whether the listing wants buyer input (a shipping address, say) before payment."""
    if "checkout_required" in listing:
        return bool(listing["checkout_required"])
    schema = listing.get("checkout_schema")
    return isinstance(schema, dict) and len(schema) > 0


def variant_of(listing: Listing, key: str) -> Optional[ListingVariant]:
    """An active variant by key."""
    return next((v for v in listing.get("variants") or [] if v.get("key") == key), None)


def authorization_bounds(listing: Listing, variant_key: str | None = None) -> Tuple[Any, Any]:
    """(min, max) authorization in cents for a metered listing, a variant's own
    bounds overriding the listing's per side."""
    variant = variant_of(listing, variant_key) if variant_key else None

    def side(name: str) -> Any:
        if variant is not None and variant.get(name) is not None:
            return variant[name]
        return listing.get(name)

    return side("min_authorization_cents"), side("max_authorization_cents")


# Service leases -----------------------------------------------------------


def is_lease_live(lease: ServiceLease | None) -> bool:
    """Running, and so extended in place by a renewal."""
    if not lease:
        return False
    return lease.get("status") in (ServiceLeaseStatus.ACTIVE, ServiceLeaseStatus.EXPIRING)
