"""OAuth authorization code + PKCE (RFC 7636), minus the browser."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from typing import TYPE_CHECKING

from ..errors import OAuthStateMismatch
from ..models import OAuthToken

if TYPE_CHECKING:
    from ..client import OAuth


def base64_url(data: bytes) -> str:
    """base64url without padding (RFC 4648 section 5), as PKCE wants it."""
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


class Pkce:
    """One PKCE session (``S256`` only): the verifier (kept secret), the
    challenge (sent to the authorization server) and an opaque state."""

    method = "S256"

    def __init__(self, verifier: str, state: str) -> None:
        self.verifier = verifier
        self.state = state
        self.challenge = base64_url(hashlib.sha256(verifier.encode("ascii")).digest())

    @classmethod
    def generate(cls) -> Pkce:
        return cls(base64_url(secrets.token_bytes(32)), base64_url(secrets.token_bytes(16)))

    def __repr__(self) -> str:
        return f"<overpay.Pkce challenge={self.challenge} state={self.state} verifier=[redacted]>"


class PkceFlow:
    """Register a client, send the user to :attr:`authorize_url`, and once the
    browser comes back to ``redirect_uri`` with ``code`` and ``state``,
    :meth:`finish` trades them for an API token. Listening on the redirect URI
    is the caller's job."""

    def __init__(self, oauth: OAuth, client_id: str, redirect_uri: str, scope: str = "wallet",
                 pkce: Pkce | None = None) -> None:
        self._oauth = oauth
        self.client_id = client_id
        self.redirect_uri = redirect_uri
        self.scope = scope
        self.pkce = pkce or Pkce.generate()
        self.authorize_url = oauth.authorize_url(client_id=client_id, redirect_uri=redirect_uri,
                                                 code_challenge=self.pkce.challenge, state=self.pkce.state,
                                                 scope=scope)

    @classmethod
    def start(cls, oauth: OAuth, *, client_name: str, redirect_uri: str, scope: str = "wallet") -> PkceFlow:
        registration = oauth.register_client(client_name=client_name, redirect_uris=[redirect_uri], scope=scope)
        return cls(oauth, registration["client_id"], redirect_uri, scope)

    def finish(self, *, code: str, state: str) -> OAuthToken:
        """Trade the callback's ``code`` for an API token; ``state`` must be this flow's."""
        if not hmac.compare_digest(state.encode(), self.pkce.state.encode()):
            raise OAuthStateMismatch("OAuth state mismatch")
        return self._oauth.exchange_code(code=code, redirect_uri=self.redirect_uri,
                                         code_verifier=self.pkce.verifier, client_id=self.client_id)
