"""Verifies the human's passkey over a request id, as the signing machine does."""

from __future__ import annotations

import base64
from collections.abc import Mapping
from dataclasses import dataclass

import cbor2
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from webauthn import verify_authentication_response


def _b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


@dataclass(frozen=True)
class PasskeyConfig:
    credential_id: str
    public_key_spki: str
    rp_id: str
    origin: str

    def cose(self) -> bytes:
        # The console shows base64url; base64 is accepted too, both decode the same way here.
        der = _b64url(self.public_key_spki.replace("+", "-").replace("/", "_").rstrip("="))
        key = serialization.load_der_public_key(der)
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(
            key.curve, ec.SECP256R1
        ):
            raise ValueError("the approval passkey must be P-256")
        n = key.public_numbers()
        return cbor2.dumps(
            {1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")}
        )


def verify(request_id: str, assertion: Mapping[str, str], config: PasskeyConfig | None) -> bool:
    """True only for the configured passkey, user-verified, over exactly this id.

    With no passkey configured (the first deploy, before one exists) nothing verifies.
    """
    if config is None:
        return False
    if assertion.get("credentialId") != config.credential_id:
        return False
    try:
        verify_authentication_response(
            credential={
                "id": config.credential_id,
                "rawId": config.credential_id,
                "type": "public-key",
                "response": {
                    "authenticatorData": assertion["authenticatorData"],
                    "clientDataJSON": assertion["clientDataJson"],
                    "signature": assertion["signature"],
                },
            },
            expected_challenge=bytes.fromhex(request_id),
            expected_rp_id=config.rp_id,
            expected_origin=config.origin,
            credential_public_key=config.cose(),
            credential_current_sign_count=0,
            require_user_verification=True,
        )
    except Exception:
        return False
    return True
