"""The credentials for one request."""

from __future__ import annotations

from typing import Protocol, runtime_checkable

from .errors import SignError

#: The header carrying a NIP-98 signature next to a bearer token.
SIGNATURE_HEADER = "X-Nostr-Signature"


@runtime_checkable
class Nip98Signer(Protocol):
    """Anything that signs a NIP-98 event over the final URL, the method and the
    exact body bytes, returning an ``Authorization`` value (``Nostr <base64>``).
    See :class:`overpay.nip98.Signer`."""

    def sign_nip98(self, *, url: str, method: str, body: bytes | None) -> str: ...


class Auth:
    """None, a bearer token, a NIP-98 signature, or a token with a signature.

    Signatures are made per request and per retry over the final URL and
    method; a request with a body carries NIP-98's ``payload`` tag, the sha256
    of the exact bytes sent.
    """

    __slots__ = ("kind", "token", "signer")

    def __init__(self, kind: str, token: str | None = None, signer: Nip98Signer | None = None) -> None:
        self.kind = kind
        self.token = token
        self.signer = signer

    NONE: Auth

    @classmethod
    def bearer(cls, token: str) -> Auth:
        """An API token: ``Authorization: Bearer <token>``."""
        return cls("bearer", token=str(token))

    @classmethod
    def nip98(cls, signer: Nip98Signer) -> Auth:
        """A NIP-98 signature by a Nostr key in ``Authorization: Nostr <event>``."""
        return cls("nip98", signer=signer)

    @classmethod
    def bearer_signed(cls, token: str, signer: Nip98Signer) -> Auth:
        """An API token, plus the keyholder's NIP-98 signature in ``X-Nostr-Signature``."""
        return cls("bearer_signed", token=str(token), signer=signer)

    @classmethod
    def coerce(cls, value: object) -> Auth:
        """Whatever ``value`` is: an Auth, a token string, a signer, or None."""
        if isinstance(value, Auth):
            return value
        if value is None:
            return cls.NONE
        if isinstance(value, str):
            return cls.bearer(value)
        if callable(getattr(value, "sign_nip98", None)):
            return cls.nip98(value)  # type: ignore[arg-type]
        raise TypeError(f"not an auth: {value!r}")

    def headers(self, method: str, url: str, body: bytes | None) -> dict[str, str]:
        """The headers for ``method url`` with ``body`` (the exact bytes sent)."""
        if self.kind == "none":
            return {}
        if self.kind == "bearer":
            return {"Authorization": self._bearer()}
        if self.kind == "nip98":
            return {"Authorization": self._sign(method, url, body)}
        return {"Authorization": self._bearer(), SIGNATURE_HEADER: self._sign(method, url, body)}

    def _bearer(self) -> str:
        if "\r" in (self.token or "") or "\n" in (self.token or ""):
            raise SignError("API token must not contain line breaks")
        return f"Bearer {self.token}"

    def _sign(self, method: str, url: str, body: bytes | None) -> str:
        assert self.signer is not None
        try:
            return self.signer.sign_nip98(url=url, method=method, body=body)
        except SignError:
            raise
        except Exception as e:  # noqa: BLE001 - any signer failure is a SignError
            raise SignError(f"nip98 sign: {e}") from e

    def __repr__(self) -> str:
        return f"<overpay.Auth {self.kind}>"


Auth.NONE = Auth("none")

AuthLike = Auth | str | Nip98Signer | None
