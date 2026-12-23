"""Opens what the phone sealed for this engine alone, so the frontend that carries a signed
exchange request cannot read it."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from engine.owner import b64url


class Seal:
    def __init__(self, path: Path) -> None:
        if not path.exists():
            made = ec.generate_private_key(ec.SECP256R1())
            pem = made.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(pem)
        key = serialization.load_pem_private_key(path.read_bytes(), None)
        assert isinstance(key, ec.EllipticCurvePrivateKey)
        self._key = key

    def public(self) -> bytes:
        return self._key.public_key().public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
        )

    def open(self, sealed: Mapping[str, str], bound_to: bytes) -> Any:
        """Raises when it was sealed to another key or for another order."""
        other = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64url(sealed["key"]))
        shared = self._key.exchange(ec.ECDH(), other)
        key = HKDF(hashes.SHA256(), 32, b"", b"sunshine signed request").derive(shared)
        plain = AESGCM(key).decrypt(b64url(sealed["iv"]), b64url(sealed["data"]), bound_to)
        return json.loads(plain)
