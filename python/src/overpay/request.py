"""One API request, and a 2xx response."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from decimal import Decimal
from typing import Any, Mapping
from urllib.parse import quote, urlencode

#: Header carrying a request's idempotency key.
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
#: Header the API sets on a replayed idempotent response.
IDEMPOTENT_REPLAYED_HEADER = "idempotent-replayed"


@dataclass(frozen=True)
class Request:
    """One API request, for ``Client.execute``: the escape hatch for calls the
    typed resources don't cover.

    ``path`` is joined onto the base URL (``/api/v1/...``), or an absolute URL.
    ``query`` values that are None are skipped; lists repeat the key with
    ``[]``. ``json`` is a JSON body; ``form`` form fields.
    """

    method: str
    path: str
    query: Mapping[str, Any] = field(default_factory=dict)
    json: Any = None
    form: Mapping[str, str] | None = None
    idempotency_key: str | None = None

    @property
    def is_read(self) -> bool:
        return self.method.upper() in ("GET", "HEAD")

    @property
    def is_retryable(self) -> bool:
        return self.is_read or self.idempotency_key is not None

    def query_string(self) -> str | None:
        pairs: list[tuple[str, str]] = []
        for key, value in self.query.items():
            if value is None:
                continue
            if isinstance(value, (list, tuple)):
                pairs.extend((f"{key}[]", _scalar(v)) for v in value)
            else:
                pairs.append((key, _scalar(value)))
        return urlencode(pairs) if pairs else None

    def encoded_body(self) -> tuple[bytes, str] | None:
        """The body as the bytes to send and their content type. Serialized once:
        a signature's ``payload`` tag is the hash of these exact bytes."""
        if self.json is not None:
            return dumps(self.json).encode("utf-8"), "application/json"
        if self.form is not None:
            return urlencode(list(self.form.items())).encode("utf-8"), "application/x-www-form-urlencoded"
        return None


def _default(value: Any) -> Any:
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(f"not JSON serializable: {value!r}")


def dumps(value: Any) -> str:
    """Compact JSON, with Decimal amounts as numbers."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, default=_default)


def loads(text: str | bytes) -> Any:
    """JSON with every number that has a fraction read as Decimal (exact cents)."""
    return json.loads(text, parse_float=Decimal)


def _scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def segment(value: object) -> str:
    """A path segment, percent-encoded."""
    return quote(str(value), safe="")


class Response:
    """A 2xx response: status, headers (lowercased) and the JSON body as sent
    (numbers with a fraction as Decimal)."""

    def __init__(self, status: int, headers: Mapping[str, str], body: Any) -> None:
        self.status = status
        self.headers = {k.lower(): v for k, v in headers.items()}
        self.body = body

    @property
    def data(self) -> Any:
        """The body's ``data``, or the whole body when it has none."""
        if isinstance(self.body, dict) and "data" in self.body:
            return self.body["data"]
        return self.body

    @property
    def next_cursor(self) -> str | None:
        return self.body.get("next_cursor") if isinstance(self.body, dict) else None

    @property
    def replayed(self) -> bool:
        """True when the API replayed an earlier response to the same idempotency key."""
        return self.headers.get(IDEMPOTENT_REPLAYED_HEADER) == "true"


class Page(list):
    """One page of a list: the items, plus ``next_cursor`` (None on the last page)
    and the ``response``."""

    def __init__(self, items: list[Any], next_cursor: str | None, response: Response | None = None) -> None:
        super().__init__(items)
        self.next_cursor = next_cursor
        self.response = response

    @property
    def data(self) -> list[Any]:
        return list(self)
