"""NIP-98 HTTP auth (kind 27235) signing, for ``Auth.nip98`` and ``Auth.bearer_signed``.

Install the extra for the default BIP-340 backend (coincurve)::

    pip install "overpay[nip98]"

    from overpay.nip98 import Signer
    client = overpay.Client(base_url, signer=Signer(os.environ["NOSTR_SECRET_HEX"]))

Any object with ``public_key(secret: bytes) -> bytes`` (32-byte x-only) and
``sign(message: bytes, secret: bytes) -> bytes`` (64-byte signature) can be
passed as ``backend`` instead.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import time
from typing import Any, Protocol

from .errors import SignError

KIND = 27235
_HEX64 = re.compile(r"\A[0-9a-fA-F]{64}\Z")


class InvalidKey(SignError):
    """Not a usable secp256k1 secret key."""


class SchnorrBackend(Protocol):
    def public_key(self, secret: bytes) -> bytes: ...

    def sign(self, message: bytes, secret: bytes) -> bytes: ...


class CoincurveBackend:
    """BIP-340 Schnorr through coincurve (``pip install "overpay[nip98]"``)."""

    def __init__(self) -> None:
        try:
            import coincurve
        except ImportError as e:  # pragma: no cover - depends on the environment
            raise SignError('NIP-98 signing needs coincurve: pip install "overpay[nip98]"') from e
        self._coincurve = coincurve

    def public_key(self, secret: bytes) -> bytes:
        return self._coincurve.PublicKeyXOnly.from_secret(secret).format()

    def sign(self, message: bytes, secret: bytes) -> bytes:
        return self._coincurve.PrivateKey(secret).sign_schnorr(message)


def _compact(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


class Signer:
    """Signs NIP-98 events for one secp256k1 secret key (64 hex characters, ``0x`` optional)."""

    def __init__(self, secret_key_hex: str, backend: SchnorrBackend | None = None) -> None:
        text = str(secret_key_hex).strip()
        if text.startswith("0x"):
            text = text[2:]
        if not _HEX64.match(text):
            raise InvalidKey("secret key must be 32 bytes of hex")
        self.__secret = bytes.fromhex(text)
        self.backend = backend if backend is not None else CoincurveBackend()
        self._pubkey: str | None = None

    @property
    def pubkey(self) -> str:
        """The x-only public key, hex."""
        if self._pubkey is None:
            try:
                self._pubkey = self.backend.public_key(self.__secret).hex()
            except Exception as e:  # noqa: BLE001
                raise InvalidKey(f"not a valid secp256k1 secret key: {e}") from e
        return self._pubkey

    def event(self, *, url: str, method: str, body: bytes | str | None = None,
              created_at: int | None = None) -> dict[str, Any]:
        """The signed event. ``body`` is the exact request bytes (its sha256 rides as the ``payload`` tag)."""
        created = int(time.time()) if created_at is None else int(created_at)
        tags = [["u", str(url)], ["method", method.upper()]]
        data = body.encode("utf-8") if isinstance(body, str) else body
        if data:
            tags.append(["payload", hashlib.sha256(data).hexdigest()])
        pubkey = self.pubkey
        event_id = hashlib.sha256(_compact([0, pubkey, created, KIND, tags, ""]).encode("utf-8")).digest()
        sig = self.backend.sign(event_id, self.__secret).hex()
        return {"id": event_id.hex(), "pubkey": pubkey, "created_at": created, "kind": KIND, "tags": tags,
                "content": "", "sig": sig}

    def sign_nip98(self, *, url: str, method: str, body: bytes | None) -> str:
        """An ``Authorization`` header value: ``Nostr <base64 event>``."""
        encoded = base64.b64encode(_compact(self.event(url=url, method=method, body=body)).encode("utf-8"))
        return f"Nostr {encoded.decode('ascii')}"

    def __repr__(self) -> str:
        shown = f"{self._pubkey[:8]}..." if self._pubkey else "?"
        return f"<overpay.nip98.Signer pubkey={shown}>"
