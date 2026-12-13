"""Run the supervisor: `python -m arb.supervisor`, or `python -m arb.supervisor item-keys`.

The supervisor opens no port and reaches only the databases. It starts one live node per
strategy a human put live from the console, each with its own read-only key and item signing
key, and nothing else of its own secrets. At start it writes the release's risk files to the
main database for the console.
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

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from arb.config import CONFIG_DIR, Runtime, approval_hold, load_risk
from arb.control.operator_bot import OperatorBot, PgOperatorTables
from arb.control.telegram import TelegramControl
from arb.obs.outbox import Outbox
from arb.rehearsal import refuse_outside_rehearsal
from arb.runtime.okx_rest import key_config_either_env
from arb.supervisor import passkey, sandbox
from arb.supervisor.agents import (
    AgentRun,
    PgManifestStore,
    prepare,
    publish_approval_passkey,
    publish_builtin_files,
    publish_risk_files,
)
from arb.supervisor.cgroups import Cgroups
from arb.supervisor.envelope import ApiKey, intake_key
from arb.supervisor.held import PgOutcomes, PgSignedRows, PgUndos, strategy_of
from arb.supervisor.hosted import OKX_ENV, RISK_FILE, HostedLauncher, read_key_env
from arb.supervisor.intake import KeyAnswer, KeyRequests, PgKeyRequestTables
from arb.supervisor.library import LibraryIntake, PgLibraryTables
from arb.supervisor.limits import EngineLimits, PgLimitTables
from arb.supervisor.pauses import EnginePauses, PgPausing
from arb.supervisor.procs import Supervisor, child_env
from arb.supervisor.readkeys import ReadKeys
from arb.supervisor.remote import RemoteLauncher
from arb.supervisor.resume import EngineResumes, PgTradingStates, to_restart
from arb.supervisor.reviews import PgReviewTables, ReviewNotices, console_url
from arb.supervisor.secrets import PgSecretTables, SecretStore
from arb.supervisor.strategies import (
    Decisions,
    PgReceiptTables,
    PgRegistrationTables,
    PgStrategyTables,
    Strategy,
    StrategyBook,
    plan,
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


def operator_bot(
    main_dsn: str, now: Callable[[], datetime], notify: Callable[[str], None]
) -> OperatorBot | None:
    """The operator's bot, when the supervisor is the one process that polls the bot token.

    `TELEGRAM_CONTROL=supervisor` moves it here from the built-in strategy's node, which then
    stops polling (`arb.runtime.app`): Telegram serves one poller per token.
    """
    if os.environ.get("TELEGRAM_CONTROL") != "supervisor":
        return None
    runtime = Runtime.from_env()
    if not runtime.telegram_token or not (
        runtime.telegram_admin_ids or runtime.telegram_viewer_chats
    ):
        log.warning("telegram control is off: it needs a bot token and a chat or operator id")
        return None
    bot = OperatorBot(
        PgOperatorTables(main_dsn),
        runtime.telegram_admin_ids,
        runtime.telegram_viewer_chats,
        runtime.dry_run,
        now,
        hold=approval_hold(),
        notify=notify,
    )
    TelegramControl(runtime.telegram_token, bot).start()
    return bot


def item_keys() -> None:
    tables = PgSecretTables(_required("SUPERVISOR_DATABASE_URL"))
    for strategy, public in tables.public_infos("item_key").items():
        print(f"{strategy}\t{public}")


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
        log.info(f"risk files for the console: {', '.join(publish_risk_files(main_dsn))}")
    except Exception:
        # Off the order path: until they are there, the console approves no manifest.
        log.exception("the risk files could not be written to the main database")
    try:
        log.info(f"built-in files for the console: {publish_builtin_files(main_dsn)}")
    except Exception:
        # Off the order path: until they are there, a review shows none of them.
        log.exception("the built-in files could not be written to the main database")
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
    # Each strategy reads with the library key its enable names.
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
    # Root only to start children: every child drops to an unprivileged uid first.
    outbox = Outbox(os.environ.get("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID"))
    outbox.start()
    try:
        held = [s for s in library.start() if s.state == "stored"]
        log.info(f"key library: {len(held)} read-only keys held")
    except Exception:
        # Reported only: a key that does not open fills no slot (`ReadKeys`).
        log.exception("the key library could not be read")
    supervisor = Supervisor(PgHalts(main_dsn), now, sandbox.unprivileged_spawn, outbox.message)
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
        """A remote strategy's host: its gate, router, item key and read-only key."""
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

    # Every passkey-signed operator action is held, and can be undone, before it acts (#72).
    hold = approval_hold()
    undos = PgUndos(item_store)
    # What became of each request, for the console's run page; display only.
    outcomes = PgOutcomes(item_store)
    resumes = EngineResumes(
        PgSignedRows(item_store, "resumes"),
        undos,
        PgTradingStates(main_dsn),
        tables,
        approval_passkey,
        hold,
        now,
        outbox.message,
        outcomes,
    )
    # A human's change of a limit on the strategy's parameter page.
    limits = EngineLimits(
        PgSignedRows(item_store, "limit_changes"),
        undos,
        PgLimitTables(main_dsn),
        load_risk(CONFIG_DIR / RISK_FILE).limits,
        tables,
        approval_passkey,
        hold,
        book.put_live,
        now,
        outbox.message,
        outcomes,
    )
    # A human's signed pause, resume or close: held, then strategy_pause (and a close request).
    pauses = EnginePauses(
        PgSignedRows(item_store, "pause_requests"),
        undos,
        PgPausing(main_dsn),
        tables,
        approval_passkey,
        hold,
        lambda strategy: strategy in running,
        now,
        outbox.message,
        outcomes,
        book.put_live,
    )
    bot = operator_bot(main_dsn, now, outbox.message)
    # An agent's request for review, told once on Telegram with a link to the console's page.
    console = console_url(os.environ.get("CONSOLE_URL"))
    if console is None:
        log.warning("CONSOLE_URL is not set or not an http(s) URL: review messages carry no link")
    reviews = ReviewNotices(PgReviewTables(main_dsn), manifests, console, outbox.message)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    # What each running child was started with: a new approval restarts it with the new one.
    running: dict[str, str] = {}
    while not stop.is_set():
        try:
            stops, starts = plan(book.tick(), running)
            for name in stops:
                # Every child of the strategy; for hosted code, also whatever it forked.
                launcher.stop(name)
                remotes.stop(name)
                ports.pop(name, None)
                waiting.pop(name, None)
                del running[name]
            for strategy in starts:
                running[strategy.id] = strategy.run_hash()
                if launcher.is_hosted(strategy):
                    launcher.start(strategy)
                else:
                    remotes.start(strategy.id, functools.partial(remote_env, strategy))
            intake.tick()
            # A resumed state is read when a warden starts: a hosted strategy's warden starts
            # again and its code, stopped while HALTED, resumes (`arb.hosted.lifecycle`); a
            # remote strategy's host starts again.
            for name in to_restart([strategy_of(r.body) for r in resumes.tick()], running):
                if not launcher.restart_warden(name):
                    remotes.stop(name)
                    waiting.pop(name, None)
                    del running[name]
            # A read key the venue refused stops every process of its strategy; the next pass
            # starts them, and they wait until it has a read key in use again.
            for name in to_restart(read_keys.tick(), running):
                launcher.stop(name)
                remotes.stop(name)
                ports.pop(name, None)
                waiting.pop(name, None)
                del running[name]
            if bot is not None:
                bot.live(sorted(running))
        except Exception:
            # The strategy list and key intake are off the order path: report it and keep
            # what runs running.
            log.exception("strategy list or key intake failed")
        # A human's limit change and pause each in their own try, so a failure elsewhere in this
        # round never keeps them waiting.
        try:
            limits.tick()
        except Exception:
            log.exception("limit changes failed")
        try:
            pauses.tick()
        except Exception:
            log.exception("pause requests failed")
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
