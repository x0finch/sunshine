"""Run the supervisor: `python -m arb.supervisor`, or `python -m arb.supervisor item-keys`.

The supervisor opens no port and reaches only the databases. It starts the console's control
API and one live node per strategy in config/env/live.yaml, each with its own read-only key
and item signing key, and nothing else of its own secrets.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import sys
import threading
from datetime import UTC, datetime

import psycopg
import yaml

from arb.config import CONFIG_DIR
from arb.supervisor import passkey
from arb.supervisor.envelope import intake_key
from arb.supervisor.intake import PgKeyRequestTables, ReadKeyIntake
from arb.supervisor.procs import Supervisor, child_env
from arb.supervisor.secrets import PgSecretTables, SecretStore

log = logging.getLogger("arb.supervisor")
TICK_SECS = 2.0


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is not set")
    return value


class PgHalts:
    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def halted(self, strategy: str) -> bool:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT state FROM trading_state WHERE strategy=%s", (strategy,)
            ).fetchone()
        return r is not None and r[0] == "HALTED"

    def halt(self, strategy: str, reason: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO trading_state (strategy, state, reason) VALUES (%s,'HALTED',%s) "
                "ON CONFLICT (strategy) DO UPDATE SET state='HALTED', reason=EXCLUDED.reason, "
                "updated_at=now()",
                (strategy, f"supervisor: {reason}"),
            )


def live_strategies() -> dict[str, str]:
    """Strategy id to subaccount, from the reviewed environment file."""
    env = yaml.safe_load((CONFIG_DIR / "env" / "live.yaml").read_text())
    return {e["config"]["strategy_id"]: e["subaccount"] for e in env["strategies"]}


def item_keys() -> None:
    tables = PgSecretTables(_required("SUPERVISOR_DATABASE_URL"))
    for strategy, public in tables.public_infos("item_key").items():
        print(f"{strategy}\t{public}")


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    main_dsn = _required("SUPERVISOR_DATABASE_URL")
    tables = PgSecretTables(main_dsn)
    secrets = SecretStore(tables, _required("SUPERVISOR_MASTER_KEY"))
    approval = json.loads(_required("APPROVAL_PASSKEY"))
    strategies = live_strategies()
    intake = ReadKeyIntake(
        PgKeyRequestTables(_required("ITEM_STORE_SUPERVISOR_URL")),
        secrets,
        tables,
        intake_key(_required("SUPERVISOR_INTAKE_KEY")),
        passkey.PasskeyConfig(
            approval["credentialId"],
            approval["publicKeySpki"],
            approval["rpId"],
            approval["origin"],
        ),
        strategies,
        lambda: datetime.now(UTC),
    )
    engine_item_store = _required("ITEM_STORE_ENGINE_URL")
    supervisor = Supervisor(PgHalts(main_dsn), lambda: datetime.now(UTC))
    base = dict(os.environ)
    python = [sys.executable, "-m"]
    # A local rehearsal may start a stand-in for the live node; a live supervisor never does.
    node_module = os.environ.get("SUPERVISOR_CHILD_MODULE", "arb.main")
    if node_module != "arb.main" and os.environ.get("ARB_ENV") == "live":
        raise RuntimeError("SUPERVISOR_CHILD_MODULE is refused when ARB_ENV is live")

    supervisor.add(
        "control-api",
        [*python, "arb.runtime.signer_route"],
        lambda: child_env(
            base,
            {
                "ITEM_STORE_URL": engine_item_store,
                "ENGINE_CONTROL_TOKEN": _required("ENGINE_CONTROL_TOKEN"),
            },
        ),
    )
    metrics_port = int(os.environ.get("METRICS_PORT", "9091"))
    for index, (strategy, subaccount) in enumerate(strategies.items()):
        seed, made = secrets.item_key_seed(strategy)
        if made:
            public = tables.public_infos("item_key")[strategy]
            log.warning(
                f"new item key for {strategy}: register public key {public} with the signer"
            )
        del seed

        def env(
            strategy: str = strategy, subaccount: str = subaccount, index: int = index
        ) -> dict[str, str] | None:
            key = secrets.read_key(strategy)
            if key is None:
                log.warning(f"{strategy} waits for its read-only key")
                return None
            return child_env(
                base,
                {
                    "ARB_STRATEGY_ID": strategy,
                    # One metrics port per process; the first keeps the one Fly scrapes.
                    "METRICS_PORT": str(metrics_port + index),
                    "ARB_SUBACCOUNT": subaccount,
                    "ITEM_STORE_URL": engine_item_store,
                    "ARB_ITEM_KEY_SEED": secrets.item_key_seed(strategy)[0],
                    "OKX_API_KEY": key.api_key,
                    "OKX_API_SECRET": key.secret,
                    "OKX_API_PASSPHRASE": key.passphrase,
                },
            )

        supervisor.add(strategy, [*python, node_module], env)

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    log.info(f"supervising {', '.join(strategies) or 'no strategies'}")
    while not stop.is_set():
        try:
            for strategy in intake.tick():
                supervisor.restart(strategy)
        except Exception:
            # The intake is off the order path: report it and keep the strategies running.
            log.exception("key intake failed")
        supervisor.tick()
        stop.wait(TICK_SECS)
    supervisor.stop_all()


if __name__ == "__main__":
    if sys.argv[1:] == ["item-keys"]:
        item_keys()
    else:
        run()
