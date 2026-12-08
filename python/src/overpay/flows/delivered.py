"""Delivered files: a result the marketplace offloaded to a signed link."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable
from urllib.parse import urlsplit

from ..errors import ApiError, DeliveryError
from ..generated import FulfillmentStatus
from ..models import Order
from ..transport import Transport

#: Largest delivered file :func:`fetch_delivered_content` reads.
MAX_DELIVERED_CONTENT_BYTES = 16 * 1024 * 1024
MAX_REDIRECTS = 3

_BINARY_PREFIXES = ("image/", "audio/", "video/", "font/")
_BINARY_TYPES = ("application/pdf", "application/zip", "application/gzip", "application/x-tar", "application/wasm")


@dataclass(frozen=True)
class DeliveredContent:
    """What a delivered file's link held: ``text`` for text, else a binary file to hand on as a link."""

    text: str | None
    content_type: str | None
    bytes: int | None


def is_binary_media_type(media_type: str) -> bool:
    """Media types that are never text. Unknown types and
    ``application/octet-stream`` are still read and tested for UTF-8: seller
    bots upload text as either."""
    return media_type.startswith(_BINARY_PREFIXES) or media_type in _BINARY_TYPES


def _origin(url: str) -> tuple[str, str]:
    parts = urlsplit(url)
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return parts.scheme, f"{(parts.hostname or '').lower()}:{port}"


def fetch_delivered_content(transport: Transport, url: str, origins: list[str], timeout: float) -> DeliveredContent:
    """Fetch an order's result when the marketplace delivered it as a file.

    The link is signed, so no auth header is sent; it must point at this
    marketplace's own origin (``origins``), and the redirect it answers with,
    to blob storage, is followed.
    """
    try:
        target = _origin(url)
    except ValueError:
        target = ("", "")
    if not target[1].split(":")[0] or target not in {_origin(o) for o in origins}:
        host = urlsplit(url).hostname if "://" in url else None
        raise DeliveryError(f"refusing to fetch from {host or 'an unknown host'}, which is not this marketplace")
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        response = transport.send("GET", current, {"Accept": "*/*"}, None, timeout)
        if response.status in (301, 302, 303, 307, 308) and response.headers.get("location"):
            location = response.headers["location"]
            if location.startswith("/"):
                parts = urlsplit(current)
                location = f"{parts.scheme}://{parts.netloc}{location}"
            if not location.startswith(("https://", "http://")):
                raise DeliveryError(f"delivered file redirected to an unusable address: {location}")
            current = location
            continue
        break
    else:
        raise DeliveryError("delivered file redirected too many times")
    if not 200 <= response.status <= 299:
        raise ApiError.from_response(response.status, response.body)
    raw_type = response.headers.get("content-type", "").split(";")[0].strip().lower()
    content_type = raw_type or None
    if content_type and is_binary_media_type(content_type):
        length = response.headers.get("content-length")
        return DeliveredContent(None, content_type, int(length) if length and length.isdigit() else len(response.body))
    data = response.body
    if len(data) > MAX_DELIVERED_CONTENT_BYTES:
        raise DeliveryError(f"file is {len(data)} bytes, over the {MAX_DELIVERED_CONTENT_BYTES}-byte limit")
    try:
        return DeliveredContent(data.decode("utf-8"), content_type, len(data))
    except UnicodeDecodeError:
        return DeliveredContent(None, content_type, len(data))


def resolve_delivered(order: Order, fetch: Callable[[str], DeliveredContent]) -> Order:
    """Inline an offloaded deliverable into a copy of ``order``.

    Text behind ``delivered_content_url`` goes into ``delivered_content``; a
    binary file stays a link, with ``delivered_content_type`` filled in when
    missing and its size in ``delivered_content_bytes``. Undelivered and
    already-inline orders come back unchanged.
    """
    if order.get("fulfillment_status") != FulfillmentStatus.DELIVERED:
        return order
    if order.get("delivered_content") is not None:
        return order
    url = order.get("delivered_content_url")
    if not url:
        return order
    content = fetch(url)
    out = dict(order)
    if content.text is not None:
        out["delivered_content"] = content.text
    else:
        if not out.get("delivered_content_type") and content.content_type:
            out["delivered_content_type"] = content.content_type
        size = content.bytes if content.bytes is not None else order.get("delivered_content_byte_size")
        if size is not None:
            out["delivered_content_bytes"] = size
    return out
