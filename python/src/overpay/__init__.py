"""The Overpay buyer SDK: browse listings, place and pay orders with credits,
and stream a seller's output as it arrives.

    import overpay

    client = overpay.Client("https://overpay.com", token=os.environ["OVERPAY_TOKEN"])
    paid = client.place_and_pay(listing_id=lid, buyer_note={"prompt": "hi"})
    client.stream(paid.order_id, lambda delta: print(delta, end="", flush=True))
"""

from . import money
from ._version import VERSION
from .auth import SIGNATURE_HEADER, Auth, AuthLike, Nip98Signer
from .client import (
    DEFAULT_USER_AGENT, DELIVERY_POLL, DELIVERY_TIMEOUT, AccountResource, BuyerResource, Client, Credits, Listings,
    OAuth, Orders, Sellers, Settled, SpendAuthorizations,
)
from .errors import (
    ApiError, AuthorizationOutOfBounds, CheckoutIncomplete, CheckoutInvalid, DeliveryError, DeviceSignInFailed,
    Forbidden, IdempotencyError, InsufficientCredits, JsonError, NotFound, NotRenewable, NotSettled, OAuthStateMismatch,
    OverpayError, QuoteAboveLimit, QuoteDeclined, QuoteError, SignError, SpendAuthorizationError, SpendLimitReached,
    TransportError, Unauthorized, UnknownVariant,
)
from .flows.delivered import DeliveredContent
from .flows.device import DeviceFlow
from .flows.pkce import Pkce, PkceFlow
from .flows.spend_session import SpendSession
from .flows.wallet import Wallet
from .flows.waiter import PartialBuffer, PartialTracker, WaitEvent, Waiter
from .generated import (
    OPERATIONS, CreditTransactionType, ErrorCode, FulfillmentStatus, ListingType, Operation, PaymentOutcomeStatus,
    PaymentStatus, PricingMode, RedemptionStatus, RefundStatus, RejectionReason, ServiceLeaseStatus,
    SpendAuthorizationStatus,
)
from .models import (
    authorization_bounds, delivered_json, is_awaiting_quote, is_checkout_complete, is_checkout_required,
    is_delivered, is_lease_live, is_metered, is_offloaded, is_paid, is_payable, is_quote_declined, is_request_quote,
    is_terminal, variant_of,
)
from .request import Page, Request, Response
from .retry import RetryPolicy
from .transport import RawResponse, Transport, UrllibTransport

__version__ = VERSION
__all__ = [name for name in dir() if not name.startswith("_")]
