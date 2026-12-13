"""Builds the signing-machine route from the environment.

A warden or a remote host sends its strategy's orders as signed items for the signing
machine. The strategy's signing key arrives as a seed from the process manager; this module
never logs it.
"""

from __future__ import annotations

import logging
import os

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from arb.items.broker import SignerBroker
from arb.items.client import ItemClient, PgItemTables

log = logging.getLogger(__name__)


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is required when ITEM_STORE_URL is set")
    return value


def signer_from_env(strategy: str, environment: str, main_dsn: str | None) -> SignerBroker | None:
    """`environment` is the strategy's own, demo or live: the signer refuses an item naming
    another than the one its registration chose."""
    if environment not in ("demo", "live"):
        raise ValueError(f"an item names demo or live, not {environment!r}")
    item_store = os.environ.get("ITEM_STORE_URL")
    if not item_store:
        return None
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(_required("ARB_ITEM_KEY_SEED")))
    receipt_key = Ed25519PublicKey.from_public_bytes(
        bytes.fromhex(_required("SIGNER_RECEIPT_PUBLIC_KEY"))
    )
    client = ItemClient(
        PgItemTables(item_store, main_dsn),
        strategy=strategy,
        key=key,
        receipt_key=receipt_key,
        env=environment,
    )
    broker = SignerBroker(client)
    log.info("orders go to the signing machine as signed items")
    return broker
