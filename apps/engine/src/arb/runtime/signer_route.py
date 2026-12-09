"""Builds the signing-machine route and the console's control API from the environment.

Set ITEM_STORE_URL and orders leave as signed items for the signing machine; leave it unset
and the node trades through its own execution client as before. The strategy's signing key
arrives as a seed from the process manager; this module never logs it.
"""

from __future__ import annotations

import logging
import os
import signal
import threading
from decimal import Decimal
from http.server import ThreadingHTTPServer

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

from arb.control.approvals import ApprovalService, PgApprovalTables, serve
from arb.control.drafts import DraftService, PgDraftTables
from arb.control.orders import OrderRequests, SocketHosts
from arb.items.broker import SignerBroker
from arb.items.client import ItemClient, PgItemTables
from arb.supervisor.strategies import PgControlTables

log = logging.getLogger(__name__)

# Items name the platform environment, not the venue's: preview runs on OKX demo.
ITEM_ENVS = {"demo": "preview", "sandbox": "preview", "rehearsal": "preview", "live": "release"}


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is required when ITEM_STORE_URL is set")
    return value


def signer_from_env(
    strategy: str, environment: str, main_dsn: str | None, slot: str | None = None
) -> SignerBroker | None:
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
        env=ITEM_ENVS[environment],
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


def control_api_main() -> None:
    """The console's control API as its own process; it holds no exchange or item key."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    server = control_api_from_env()
    if server is None:
        raise RuntimeError("ITEM_STORE_URL and ENGINE_CONTROL_TOKEN are required")
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    stop.wait()
    server.shutdown()


def control_api_from_env() -> ThreadingHTTPServer | None:
    item_store = os.environ.get("ITEM_STORE_URL")
    token = os.environ.get("ENGINE_CONTROL_TOKEN")
    if not item_store or not token:
        return None
    port = int(os.environ.get("ENGINE_CONTROL_PORT", "8081"))
    # Reached by the console over the private network only.
    host = os.environ.get("ENGINE_CONTROL_HOST", "::")
    control_db = os.environ.get("CONTROL_DATABASE_URL")
    configs = PgControlTables(control_db) if control_db else None
    drafts = DraftService(PgDraftTables(control_db)) if control_db else None
    # A remote strategy's order requests go straight to its host; nothing is stored here.
    orders = OrderRequests(drafts, SocketHosts()) if drafts else None
    server = serve(
        ApprovalService(PgApprovalTables(item_store), configs, drafts, orders), token, host, port
    )
    log.info(f"control API on port {port}")
    return server


if __name__ == "__main__":
    control_api_main()
