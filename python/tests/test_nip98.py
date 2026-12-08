from __future__ import annotations

import hashlib
import json
import unittest

from overpay.nip98 import KIND, InvalidKey, Signer

from .helper import FakeSchnorr

# x-coordinate of the secp256k1 generator G: the public key of secret key 1.
GENERATOR_X = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"

try:
    import coincurve
except ImportError:  # pragma: no cover
    coincurve = None


class Nip98Test(unittest.TestCase):
    def test_event_shape_with_a_fake_backend(self) -> None:
        signer = Signer("0x" + "ab" * 32, FakeSchnorr())
        event = signer.event(url="https://overpay.example/api/v1/buyer/register", method="post", body='{"a":1}',
                             created_at=1_700_000_000)
        self.assertEqual(event["kind"], KIND)
        self.assertEqual(event["tags"], [["u", "https://overpay.example/api/v1/buyer/register"], ["method", "POST"],
                                         ["payload", hashlib.sha256(b'{"a":1}').hexdigest()]])
        serialized = json.dumps([0, signer.pubkey, 1_700_000_000, KIND, event["tags"], ""], separators=(",", ":"))
        self.assertEqual(event["id"], hashlib.sha256(serialized.encode()).hexdigest())
        self.assertEqual(len(event["sig"]), 128)
        self.assertRegex(signer.sign_nip98(url="https://x/y", method="GET", body=None), r"^Nostr [A-Za-z0-9+/=]+$")
        self.assertNotIn("ab" * 32, repr(signer))
        with self.assertRaises(InvalidKey):
            Signer("abc", FakeSchnorr())

    @unittest.skipIf(coincurve is None, "coincurve not installed (pip install overpay[nip98])")
    def test_coincurve_signs_events_that_verify(self) -> None:
        signer = Signer("00" * 31 + "01")
        self.assertEqual(signer.pubkey, GENERATOR_X)
        body = '{"listing_id":"L1"}'
        event = signer.event(url="https://overpay.example/api/v1/orders", method="post", body=body)
        self.assertEqual(dict(event["tags"])["payload"], hashlib.sha256(body.encode()).hexdigest())
        key = coincurve.PublicKeyXOnly(bytes.fromhex(event["pubkey"]))
        self.assertTrue(key.verify(bytes.fromhex(event["sig"]), bytes.fromhex(event["id"])))
        tampered = ("1" if event["id"][0] == "0" else "0") + event["id"][1:]
        self.assertFalse(key.verify(bytes.fromhex(event["sig"]), bytes.fromhex(tampered)))
        with self.assertRaises(InvalidKey):
            _ = Signer("ff" * 32).pubkey


if __name__ == "__main__":
    unittest.main()
