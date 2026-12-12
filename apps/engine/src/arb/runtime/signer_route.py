"""Builds the signing-machine route from the environment.

A warden or a remote host sends its strategy's orders as signed items for the signing
machine. The strategy's signing key arrives as a seed from the process manager; this module
never logs it.
"""

from __future__ import annotations

import logging
import os
from decimal import Decimal

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from arb.items.broker import SignerBroker
from arb.items.client import ItemClient, PgItemTables

log = logging.getLogger(__name__)


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is required when ITEM_STORE_URL is set")
    return value


def signer_from_env(
    strategy: str, environment: str, main_dsn: str | None, slot: str
) -> SignerBroker | None:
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
        subaccount=_required("ARB_SUBACCOUNT"),
        slot=slot,
    )
    broker = SignerBroker(client)
    recover_opens(broker, item_store, strategy)
    log.info("orders go to the signing machine as signed items")
    return broker


def recover_opens(broker: SignerBroker, item_store: str, strategy: str) -> None:
    """After a restart: remember the latest filled open item behind each instrument."""
    states = broker.refresh()
    with psycopg.connect(item_store) as conn:
        rows = conn.execute(
            "SELECT id, body->'action'->'order'->>'instrument' FROM items "
            "WHERE strategy = %s AND body->'action'->>'kind' = 'open' ORDER BY pos",
            (strategy,),
        ).fetchall()
    for item, instrument in rows:
        state = states.get(item)
        if state is not None and Decimal(state.filled) > 0:
            broker.remember_open(instrument, item)
