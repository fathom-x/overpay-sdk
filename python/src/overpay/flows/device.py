"""Signing in from another device (OAuth 2.0 Device Authorization Grant,
RFC 8628, with PKCE), for a client that can't receive a browser redirect."""

from __future__ import annotations

from typing import TYPE_CHECKING

from ..errors import ApiError, DeviceSignInFailed
from ..models import OAuthDeviceAuthorization, OAuthToken
from .pkce import Pkce

if TYPE_CHECKING:
    from ..client import Client

DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"
#: The ``redirect_uri`` of the code the approval page shows for pasting.
OOB_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob"


class DeviceFlow:
    """One device sign-in (over SSH, in a container, run by an agent).
    :meth:`start` asks for a code; show the person :attr:`verification_uri` and
    :attr:`user_code` (any device will do), then :meth:`wait` polls until they
    approve. After approving, the page also shows a code to paste back:
    :meth:`finish_with_pasted_code` trades it at once. Either way gives one
    token."""

    def __init__(self, client: Client, client_id: str, pkce: Pkce,
                 authorization: OAuthDeviceAuthorization) -> None:
        self._client = client
        self.client_id = client_id
        self.pkce = pkce
        self.authorization = authorization
        self.interval = max(int(authorization["interval"]), 1)

    @classmethod
    def start(cls, client: Client, *, client_name: str, scope: str = "wallet",
              pkce: Pkce | None = None) -> DeviceFlow:
        pkce = pkce or Pkce.generate()
        authorization = client.oauth.start_device_authorization(
            code_challenge=pkce.challenge, client_id=client_name, client_name=client_name, scope=scope)
        return cls(client, client_name, pkce, authorization)

    @property
    def verification_uri(self) -> str:
        return self.authorization["verification_uri"]

    @property
    def verification_uri_complete(self) -> str:
        return self.authorization["verification_uri_complete"]

    @property
    def user_code(self) -> str:
        return self.authorization["user_code"]

    def poll(self) -> OAuthToken | str:
        """Ask once. Returns the token, or ``"pending"`` / ``"slow_down"`` (the
        interval is then 5 seconds longer). Raises :class:`DeviceSignInFailed`
        when the person said no or the code ran out."""
        try:
            return self._client.oauth.exchange_device_code(
                device_code=self.authorization["device_code"], code_verifier=self.pkce.verifier,
                client_id=self.client_id)
        except ApiError as e:
            if e.status != 400:
                raise
            if e.api_message == "authorization_pending":
                return "pending"
            if e.api_message == "slow_down":
                self.interval += 5
                return "slow_down"
            if e.api_message == "access_denied":
                raise DeviceSignInFailed("denied") from e
            if e.api_message == "expired_token":
                raise DeviceSignInFailed("expired") from e
            raise

    def wait(self) -> OAuthToken:
        """Poll every :attr:`interval` seconds until the person decides or the code runs out."""
        waited = 0
        expires_in = int(self.authorization["expires_in"])
        while True:
            if waited >= expires_in:
                raise DeviceSignInFailed("expired")
            self._client.sleep(self.interval)
            waited += self.interval
            result = self.poll()
            if not isinstance(result, str):
                return result

    def finish_with_pasted_code(self, code: str) -> OAuthToken:
        """Trade the code the approval page shows for pasting."""
        return self._client.oauth.exchange_code(code=code.strip(), redirect_uri=OOB_REDIRECT_URI,
                                                code_verifier=self.pkce.verifier, client_id=self.client_id)

    def __repr__(self) -> str:
        return f"<overpay.DeviceFlow user_code={self.user_code} device_code=[redacted]>"
