# overpay (Python)

A buyer client for the [Overpay](https://overpay.com) marketplace API: browse
listings, place and pay orders with credits, hold a credit balance, and stream
a seller's output as it arrives.

The API is described by an OpenAPI document. This package carries a copy
(`overpay/spec/`) with the contract fixtures the marketplace's own tests pin,
and its tests check the SDK against both, so the package and the API can't
silently drift apart.

No dependencies outside the standard library (Python 3.10+). NIP-98 signing
uses [coincurve](https://pypi.org/project/coincurve/), installed with the
`nip98` extra.

## Install

```bash
pip install overpay
pip install "overpay[nip98]"   # to sign requests with a Nostr key
```

## Quickstart

```python
import os
import overpay

client = overpay.Client("https://overpay.com", token=os.environ["OVERPAY_TOKEN"])

# Browse (no auth needed)
for listing in client.listings.list():
    print(listing["title"], listing["price_usd"], listing["seller"]["slug"])
listing = client.listings.get("listing-id")  # full description, schemas, variants

# Place and pay in one call (credits), then wait for the result
paid = client.place_and_pay(listing_id=listing["id"], buyer_note={"prompt": "hello"})
final = client.wait(paid.order_id).wait()  # until delivered, failed, cancelled or rejected
print(final.order["delivered_content"])
```

An API token comes from the marketplace's account page (API keys), from
`client.buyer.register` with a Nostr key, or from the OAuth login
(`client.pkce_flow`).

Objects are the API's JSON as plain dicts, exactly as sent: fields this SDK
doesn't know yet are still there, and names stay as the API spells them
(`delivered_content`). Money fields are cents; a number with a fraction
(`9990.8444`) arrives as `decimal.Decimal`, never a float, and
`overpay.money.format_usd` prints any of them. Helpers answer the common
questions: `overpay.is_terminal(order)`, `overpay.is_metered(listing)`,
`overpay.authorization_bounds(listing, "variant")`, and so on.

## Streaming

A seller that produces its output incrementally publishes it as it goes. The
waiter polls the order, hands you each new piece, and never re-downloads an
unchanged buffer (`since_seq`):

```python
client.stream(paid.order_id, lambda delta: print(delta, end="", flush=True))

# or with every poll's state:
for event in client.wait(paid.order_id, poll=0.5, timeout=120):
    if event.delta:
        print(event.delta, end="", flush=True)
    if event.state != "pending":
        print(f"\n[{event.order['fulfillment_status']}]")
```

`stream` also hands out whatever the preview missed once the order is
delivered (the preview is capped at 32 KB and cleared on delivery). An
offloaded deliverable (`delivered_content_url`) is fetched and inlined for
you; binary files stay a link.

## Metered listings and spend sessions

```python
# Authorize the most the seller may charge; the rest is released on capture.
client.place_and_pay(listing_id=lid, buyer_note={"model": "cheap", "prompt": "..."}, authorization_cents=50)

# Or cap a whole session and let the marketplace size each turn:
with client.spend_session(listing_id=lid, cap_cents=500, expires_in_seconds=3600) as session:
    session.turn(buyer_note={"model": "cheap", "messages": []}, on_delta=print)
    session.refresh()
    print(session.remaining_cents)
# leaving the block closes the cap
```

## Quotes and checkout

Some listings are priced by the seller first (`listing_type: "request_quote"`),
and some need a shipping address before payment (`checkout_required`):

```python
requested = client.request_quote(listing_id=lid, buyer_note="https://www.amazon.com/dp/B000000000")
quoted = client.wait_for_quote(requested["id"])  # raises QuoteDeclined if the seller declines
client.checkout(quoted["id"], shipping_address={
    "first_name": "Ada", "last_name": "Lovelace", "address_line1": "1 Main St",
    "city": "Springfield", "state": "IL", "zip_code": "62701", "country": "US",
})
client.pay_with_credits(listing["seller"]["slug"], quoted["id"])
```

## Wallet (credits)

```python
wallet = client.wallet()
wallet.balances()
wallet.core_balance_cents()
invoice = wallet.load_core(1000)  # a Lightning invoice: pay invoice["bolt11"] from any wallet
wallet.wait_for_load(invoice["order_id"])
for tx in wallet.ledger():
    print(tx["type"], tx["amount_cents"])
```

## Errors and retries

A non-2xx answer raises `overpay.ApiError` (or a subclass:
`InsufficientCredits`, `NotFound`, `Unauthorized`, `SpendAuthorizationError`,
`CheckoutInvalid`, `QuoteError`, `NotRenewable`, ...). Match on `error.code`,
never on the message; `error.details` holds the rest of the body. A
connection that fails raises `overpay.TransportError`.

GETs are retried on connection errors, 429, 502, 503 and 504. Order creation
carries an automatic `Idempotency-Key` and is retried only where it certainly
wasn't acted on, unless you pass `retry_ambiguous_writes=True`.

`client.execute(overpay.Request("GET", "/api/v1/..."))` reaches any endpoint
the typed resources don't cover yet.

## NIP-98

Sign requests with a Nostr key (`Auth.nip98`, or `Auth.bearer_signed` next to
a token):

```python
from overpay.nip98 import Signer

client = overpay.Client("https://overpay.com", signer=Signer(os.environ["NOSTR_SECRET_HEX"]))
registration = client.buyer.register()  # mints an API token for the key
```

Any object with `public_key(secret)` and `sign(message, secret)` can be
passed as `Signer(..., backend=...)` instead of coincurve.

## Testing your code

`overpay.testing` serves the contract fixtures from a fake marketplace on a
real socket:

```python
from overpay.testing import FakeOverpay

with FakeOverpay() as fake:
    client = overpay.Client(fake.url, token="t")
    fake.stub("GET", "/api/v1/orders/abc", body={"data": {...}})
    ...
```

## Development

```bash
python -m unittest discover -s tests -t .   # from this directory, with src on PYTHONPATH
python scripts/codegen.py                    # after the spec copy in src/overpay/spec changes
python -m build                              # sdist and wheel
```

## License

MIT
