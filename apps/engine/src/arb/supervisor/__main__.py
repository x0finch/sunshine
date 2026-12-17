"""Run the supervisor: `python -m arb.supervisor`, or `python -m arb.supervisor item-keys`.

The supervisor opens no port and reaches only the databases. It starts one live node per
strategy a human put live from the console, each with its own read-only key and item signing
key, and nothing else of its own secrets.
"""

from __future__ import annotations

import functools
import itertools
import json
import logging
import os
import signal
import sys
import threading
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from arb.config import approval_hold
from arb.obs.outbox import Outbox
from arb.okx_rest import key_config_either_env
from arb.rehearsal import refuse_outside_rehearsal
from arb.supervisor import passkey, sandbox
from arb.supervisor.agents import (
    AgentRun,
    PgManifestStore,
    prepare,
    publish_approval_passkey,
)
from arb.supervisor.cgroups import Cgroups
from arb.supervisor.commands import CommandPresses, PgPresses
from arb.supervisor.envelope import ApiKey, intake_key
from arb.supervisor.held import PgOutcomes, PgSignedRows, PgUndos
from arb.supervisor.hosted import OKX_ENV, HostedLauncher, SourceLauncher, read_key_env
from arb.supervisor.intake import KeyAnswer, KeyRequests, PgKeyRequestTables
from arb.supervisor.library import LibraryIntake, PgLibraryTables
from arb.supervisor.lifecycle import Lifecycle, PgBeats, PgLifecycleTables
from arb.supervisor.procs import Supervisor, child_env
from arb.supervisor.readkeys import ReadKeys
from arb.supervisor.remote import RemoteLauncher
from arb.supervisor.reviews import PgReviewTables, ReviewNotices, console_url
from arb.supervisor.secrets import PgSecretTables, SecretStore
from arb.supervisor.sources import PgSourceTables, SourceEnables
from arb.supervisor.strategies import (
    Decisions,
    PgReceiptTables,
    PgRegistrationTables,
    PgStrategyTables,
    Strategy,
    StrategyBook,
)

log = logging.getLogger("arb.supervisor")


def rehearsal_stand_ins(env: Mapping[str, str]) -> list[str]:
    """The rehearsal-only overrides set here; raises when one is set outside a rehearsal."""
    named = []
    if env.get("HOSTED_STAND_IN_VENUE") is not None:
        named.append("HOSTED_STAND_IN_VENUE")
    if env.get("OKX_REST_BASE_URL"):
        named.append("OKX_REST_BASE_URL")
    for name in named:
        refusal = refuse_outside_rehearsal(env, name)
        if refusal is not None:
            raise RuntimeError(refusal)
    return named


TICK_SECS = 2.0


def _required(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise RuntimeError(f"{name} is not set")
    return value


def item_keys() -> None:
    tables = PgSecretTables(_required("SUPERVISOR_DATABASE_URL"))
    for strategy, public in tables.public_infos("item_key").items():
        print(f"{strategy}\t{public}")


class StrategyProcesses:
    """A strategy's processes as its lifecycle starts and stops them; nothing else does."""

    def __init__(
        self,
        supervisor: Supervisor,
        hosted: HostedLauncher,
        remotes: RemoteLauncher,
        remote_env: Callable[[Strategy], dict[str, str] | None],
        ports: dict[str, int],
        waiting: dict[str, str],
        sources: SourceLauncher | None = None,
    ) -> None:
        self._supervisor = supervisor
        self._hosted = hosted
        self._sources = sources
        self._remotes = remotes
        self._remote_env = remote_env
        self._ports = ports
        self._waiting = waiting
        # Strategies whose start started nothing, and why: told as an exit, so the lifecycle
        # backs off and tries again instead of waiting in starting for a heartbeat.
        self._refused: dict[str, str] = {}

    def start(self, strategy: Strategy) -> None:
        # What it is, is its approved manifest's type; nothing else here knows the kind.
        if self._sources is not None and self._sources.starts(strategy):
            refused = self._sources.start(strategy)
        elif self._hosted.is_hosted(strategy):
            refused = self._hosted.start(strategy)
        else:
            refused = self._remotes.start(
                strategy.id, functools.partial(self._remote_env, strategy)
            )
        if refused is not None:
            self._refused[strategy.id] = refused

    def stop(self, strategy: str) -> None:
        self._refused.pop(strategy, None)
        # Every child of the strategy; for hosted code, also whatever it forked.
        self._hosted.stop(strategy)
        if self._sources is not None:
            self._sources.stop(strategy)
        self._remotes.stop(strategy)
        self._ports.pop(strategy, None)
        self._waiting.pop(strategy, None)

    def exited(self, strategy: str) -> str | None:
        refused = self._refused.get(strategy)
        return (
            f"not started: {refused}" if refused is not None else self._supervisor.exited(strategy)
        )


def run() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    main_dsn = _required("SUPERVISOR_DATABASE_URL")
    tables = PgSecretTables(main_dsn)
    secrets = SecretStore(tables, _required("SUPERVISOR_MASTER_KEY"))
    # Unset on the first deploy, before the passkey is registered on the console: the
    # supervisor then runs and refuses every approval until it is set.
    approval_passkey: passkey.PasskeyConfig | None = None
    if raw := os.environ.get("APPROVAL_PASSKEY"):
        approval = json.loads(raw)
        approval_passkey = passkey.PasskeyConfig(
            approval["credentialId"],
            approval["publicKeySpki"],
            approval["rpId"],
            approval["origin"],
        )
    else:
        log.warning("APPROVAL_PASSKEY is not set: every approval is refused")
    now = lambda: datetime.now(UTC)  # noqa: E731
    item_store = _required("ITEM_STORE_SUPERVISOR_URL")
    try:
        publish_approval_passkey(
            main_dsn, approval_passkey.credential_id if approval_passkey else None
        )
    except Exception:
        # Display only: the console's passkey page then says it does not know.
        log.exception("the approval passkey could not be written to the main database")

    def make_item_key(strategy: str) -> str:
        secrets.item_key_seed(strategy)
        return tables.public_infos("item_key")[strategy]

    def check_key(key: ApiKey) -> KeyAnswer:
        """Live first, then demo: the environment that answers is the key's."""
        return key_config_either_env(key.api_key, key.secret, key.passphrase)

    strategy_tables = PgStrategyTables(main_dsn)
    library_tables = PgLibraryTables(main_dsn)
    read_keys = ReadKeys(
        library_tables,
        secrets,
        strategy_tables.rows,
        now,
        check_key,
        lambda text: outbox.message(text),
    )
    manifests = PgManifestStore(main_dsn)
    book = StrategyBook(
        strategy_tables,
        PgRegistrationTables(item_store),
        tables,
        make_item_key,
        approval_passkey,
        now,
        manifests,
        Decisions(
            PgReceiptTables(item_store),
            Ed25519PublicKey.from_public_bytes(
                bytes.fromhex(_required("SIGNER_RECEIPT_PUBLIC_KEY"))
            ),
            lambda text: outbox.message(text),
        ),
        read_keys.enable_refusal,
    )
    library = LibraryIntake(
        library_tables,
        secrets,
        intake_key(_required("SUPERVISOR_INTAKE_KEY")),
        approval_passkey,
        now,
        check_key,
        lambda text: outbox.message(text),
        read_keys,
    )
    intake = KeyRequests(PgKeyRequestTables(item_store), library)
    engine_item_store = _required("ITEM_STORE_ENGINE_URL")
    outbox = Outbox(os.environ.get("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID"))
    outbox.start()
    try:
        held = [s for s in library.start() if s.state == "stored"]
        log.info(f"key library: {len(held)} read-only keys held")
    except Exception:
        # Reported only: a key that does not open fills no slot (`ReadKeys`).
        log.exception("the key library could not be read")
    # Root only to start children: every child drops to an unprivileged uid first.
    supervisor = Supervisor(sandbox.unprivileged_spawn)
    metrics_port = int(os.environ.get("METRICS_PORT", "9091"))
    ports: dict[str, int] = {}

    def port_of(strategy_id: str) -> int:
        """One metrics port per strategy, kept while it runs; the first is the one Fly scrapes."""
        if strategy_id not in ports:
            taken = set(ports.values())
            ports[strategy_id] = next(p for p in itertools.count(metrics_port) if p not in taken)
        return ports[strategy_id]

    base = dict(os.environ)
    cgroups = Cgroups()
    refusal = (
        cgroups.setup()
        or sandbox.probe(cgroups)
        or sandbox.readable_secret(sandbox.secret_values(os.environ), cgroups)
    )
    log.warning("hosted mode: available" if refusal is None else f"hosted mode refused: {refusal}")
    uids = sandbox.UidPool()
    launcher = HostedLauncher(
        supervisor,
        manifests,
        secrets,
        base,
        engine_item_store,
        refusal,
        cgroups,
        metrics_port=port_of,
        read_keys=read_keys,
        uids=uids,
    )
    sources = SourceLauncher(
        supervisor, manifests, base, refusal, cgroups, read_keys=read_keys, uids=uids
    )
    python = [sys.executable, "-m"]
    stand_ins = rehearsal_stand_ins(os.environ)
    log.warning(
        f"rehearsal stand-ins: {', '.join(stand_ins)}" if stand_ins else "rehearsal stand-ins: none"
    )

    # Each remote strategy's host reaches its databases and the venue through sockets here.
    net_base = Path(os.environ.get("REMOTE_NET_BASE", "/run/sunshine/remote-net"))
    sandbox.child_only_dir(net_base)
    net_refusal = sandbox.net_probe()
    log.warning(
        "remote hosts: network confined"
        if net_refusal is None
        else f"remote hosts refused: {net_refusal}"
    )
    remotes = RemoteLauncher(supervisor, base, engine_item_store, python, net_base, net_refusal)
    waiting: dict[str, str] = {}

    def remote_env(strategy: Strategy) -> dict[str, str] | None:
        """The environment of a remote strategy's host; None while it cannot start."""
        assert strategy.approved_hash is not None
        run = prepare(strategy.approved_hash, manifests)
        key = read_key_env(read_keys, strategy)
        why = run if isinstance(run, str) else None if key else "waits for its read-only key"
        if why is not None:
            if waiting.get(strategy.id) != why:
                waiting[strategy.id] = why
                log.warning(f"{strategy.id} manifest {strategy.approved_hash[:12]}: {why}")
            return None
        assert isinstance(run, AgentRun)
        return child_env(
            base,
            {
                "ARB_STRATEGY_ID": strategy.id,
                "REMOTE_MANIFEST": json.dumps(run.manifest, sort_keys=True),
                "ITEM_STORE_URL": engine_item_store,
                "ARB_ITEM_KEY_SEED": secrets.item_key_seed(strategy.id)[0],
                # The environment the human enabled it for: its venue reads and its items.
                OKX_ENV: strategy.env,
                **key,
                # Its network reaches only its databases and the venue: nothing to scrape.
                "METRICS_PORT": "",
            },
        )

    # Every passkey-signed operator action is held, and can be undone, before it acts.
    hold = approval_hold()
    undos = PgUndos(item_store)
    # What became of each request, for the console's run page; display only.
    outcomes = PgOutcomes(item_store)
    presses = CommandPresses(
        PgSignedRows(item_store, "command_requests"),
        undos,
        PgPresses(main_dsn),
        tables,
        approval_passkey,
        hold,
        book.put_live,
        now,
        outbox.message,
        outcomes,
        book.is_source,
    )
    # A data source is enabled here, not at the signing machine: it places no order.
    source_enables = SourceEnables(
        PgSignedRows(item_store, "source_enables"),
        undos,
        PgSourceTables(main_dsn, strategy_tables.rows),
        tables,
        approval_passkey,
        hold,
        now,
        outbox.message,
        manifests,
        read_keys.enable_refusal,
        outcomes,
    )
    console = console_url(os.environ.get("CONSOLE_URL"))
    if console is None:
        log.warning("CONSOLE_URL is not set or not an http(s) URL: review messages carry no link")
    reviews = ReviewNotices(PgReviewTables(main_dsn), manifests, console, outbox.message)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    processes = StrategyProcesses(
        supervisor, launcher, remotes, remote_env, ports, waiting, sources
    )
    lifecycle = Lifecycle(
        PgLifecycleTables(main_dsn), processes, PgBeats(main_dsn), now, outbox.message
    )
    while not stop.is_set():
        # A human's enable or disable of a data source in its own try, as a press below.
        try:
            source_enables.tick()
        except Exception:
            log.exception("source enables failed")
        try:
            # The guard into starting, one per kind (contracts/strategy_lifecycle.json `runs`).
            runs = {**book.tick(), **source_enables.runs()}
            # A read key the venue refused restarts its strategy, which then waits until it has
            # a read key in use again.
            lifecycle.tick(strategy_tables.rows(), runs, read_keys.tick())
            intake.tick()
        except Exception:
            # The strategy list and key intake are off the order path: report it and keep
            # what runs running.
            log.exception("strategy list or key intake failed")
        # A human's press in its own try, so a failure elsewhere in this round never keeps it
        # waiting.
        try:
            presses.tick()
        except Exception:
            log.exception("command presses failed")
        try:
            reviews.tick()
        except Exception:
            # Off the order path: the same requests are read again next round.
            log.exception("review requests could not be told")
        supervisor.tick()
        stop.wait(TICK_SECS)
    supervisor.stop_all()


if __name__ == "__main__":
    if sys.argv[1:] == ["item-keys"]:
        item_keys()
    else:
        run()
