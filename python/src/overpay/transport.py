"""Sending one HTTP request, with the standard library only."""

from __future__ import annotations

import socket
import ssl
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Mapping, Protocol

from .errors import TransportError


@dataclass
class RawResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class Transport(Protocol):
    """Sends a request and returns the answer, whatever its status. Redirects
    are not followed. Raises :class:`TransportError` when there is no answer."""

    def send(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None,
             timeout: float) -> RawResponse: ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # type: ignore[no-untyped-def]
        return None


# Failures where the request certainly never reached the server.
_NOT_AMBIGUOUS = (ConnectionRefusedError, socket.gaierror, ssl.SSLCertVerificationError)


def transport_error(error: BaseException, method: str, url: str) -> TransportError:
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    if isinstance(reason, (TimeoutError, socket.timeout)):
        return TransportError(f"{method} {url}: timed out", ambiguous=True)
    ambiguous = not isinstance(reason, _NOT_AMBIGUOUS)
    return TransportError(f"{method} {url}: {type(reason).__name__}: {reason}", ambiguous=ambiguous)


class UrllibTransport:
    """The default transport: ``urllib.request``, no redirects followed."""

    def __init__(self, ssl_context: ssl.SSLContext | None = None) -> None:
        handlers: list[urllib.request.BaseHandler] = [_NoRedirect()]
        if ssl_context is not None:
            handlers.append(urllib.request.HTTPSHandler(context=ssl_context))
        self._opener = urllib.request.build_opener(*handlers)

    def send(self, method: str, url: str, headers: Mapping[str, str], body: bytes | None,
             timeout: float) -> RawResponse:
        request = urllib.request.Request(url, data=body, headers=dict(headers), method=method)
        try:
            with self._opener.open(request, timeout=timeout) as response:
                return RawResponse(response.status, _headers(response.headers), response.read())
        except urllib.error.HTTPError as e:
            try:
                data = e.read()
            except (OSError, ValueError):
                data = b""
            return RawResponse(e.code, _headers(e.headers), data)
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise transport_error(e, method, url) from e


def _headers(headers: object) -> dict[str, str]:
    items = headers.items() if headers is not None and hasattr(headers, "items") else []
    return {str(k).lower(): str(v) for k, v in items}
