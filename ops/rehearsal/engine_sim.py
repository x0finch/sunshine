"""Engine side of the local rehearsal: real signer route, control API and receipt pump.

Stands in for the OrderRouter by sending one OrderIntent through the same SignerBroker the
host uses, then pumps receipts the way the host's receipt timer does.
"""

import logging
import sys
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal

from arb.core.types import Intent, OptionContract, OptionKind, OrderIntent
from arb.items.pump import Fill, ReceiptPump
from arb.runtime.signer_route import signer_from_env

logging.basicConfig(level=logging.INFO, format="%(asctime)s engine %(message)s")
log = logging.getLogger("engine")


class Printer:
    def __init__(self) -> None:
        self.done = False

    def filled(self, fill: Fill) -> None:
        log.info(f"cycle <- FILL {fill.order_id[:12]} {fill.contracts} @ {fill.price}")

    def canceled(self, order_id: str) -> None:
        log.info(f"cycle <- CANCELED {order_id[:12]}")
        self.done = True

    def rejected(self, order_id: str, reason: str) -> None:
        log.info(f"cycle <- REJECTED {order_id[:12]}: {reason}")
        self.done = True


import hashlib
import os

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

# Started by the supervisor: everything it handed over comes through the environment.
strategy = os.environ["ARB_STRATEGY_ID"]
item_pub = (
    Ed25519PrivateKey.from_private_bytes(bytes.fromhex(os.environ["ARB_ITEM_KEY_SEED"]))
    .public_key()
    .public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    .hex()
)
read_fp = hashlib.sha256(os.environ["OKX_API_KEY"].encode()).hexdigest()[:12]
leaked = [k for k in ("SUPERVISOR_MASTER_KEY", "SUPERVISOR_INTAKE_KEY", "ENGINE_CONTROL_TOKEN",
                      "SUPERVISOR_DATABASE_URL", "ITEM_STORE_SUPERVISOR_URL") if k in os.environ]
log.info(f"child for {strategy}: read key {read_fp}, item key {item_pub[:16]}..., "
         f"subaccount {os.environ['ARB_SUBACCOUNT']}, supervisor secrets visible: {leaked or 'none'}")
broker = signer_from_env(strategy, "demo", os.environ["SIM_MAIN_DSN"])
assert broker is not None
expiry = datetime.now(UTC) + timedelta(days=10)
contract = OptionContract(
    instrument_id="BTC-USD-261218-92000-P",
    family="BTC-USD",
    kind=OptionKind.PUT,
    strike=Decimal(92000),
    expiry=expiry,
    multiplier=Decimal("0.01"),
    lot_size=Decimal(1),
    min_quantity=Decimal(1),
    price_tick=Decimal("0.0005"),
)
item = broker.submit_limit(
    OrderIntent("sim", Intent.SELL_OPEN, contract, Decimal(1), Decimal("0.0155"))
)
log.info(f"submitted open item {item}")
pump, printer = ReceiptPump(), Printer()
pump.watch(item)
deadline = time.monotonic() + 600
while time.monotonic() < deadline:
    states = broker.refresh()
    pump.poll(states, printer)
    state = states.get(item)
    if state is not None and state.status == "filled":
        log.info(f"item filled; statuses {state.statuses}; working sells now "
                 f"{broker.working_sell_contracts()}")
        break
    if printer.done:
        break
    time.sleep(2)
else:
    log.info("timed out")
# Stay up like a live node would, until the supervisor stops it.
while True:
    time.sleep(60)
