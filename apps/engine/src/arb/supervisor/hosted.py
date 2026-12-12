"""Starting an approved hosted strategy: three children, each with only what it needs.

- `<id>/egress`: the proxy that is the code's only way out (the manifest's hosts, port 443);
  unprivileged, no secret at all.
- `<id>/warden`: the strategy's gate, `OrderRouter` and item key; unprivileged, like a
  built-in strategy's process.
- `<id>`: the hosted code, confined (`sandbox.confine`): its own uid, no network but the two
  sockets, its code read-only at the approved hash, its read-only key and nothing else.

None starts until the manifest's every read slot has a key in use (`ReadKeys`: the library key
bound to it, or for a slot never bound the key request version 2 key), and the code does not
start until the warden and the proxy are listening. Only the strategy's own slots' keys reach
its processes.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import sys
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from arb.config import CONFIG_DIR
from arb.hosted.fake_okx import WS_URL
from arb.items.contracts import read_slots
from arb.rehearsal import REHEARSAL, refuse_outside_rehearsal
from arb.supervisor import sandbox
from arb.supervisor.agents import AgentRun, ManifestStore, prepare, stored_manifest
from arb.supervisor.bindings import ReadKeys
from arb.supervisor.cgroups import Cgroups, Group
from arb.supervisor.procs import Supervisor, child_env
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import Strategy

log = logging.getLogger(__name__)

# The OKX environment a strategy's warden or remote host reads the venue in and names in its
# items: the one its enable chose (`arb.hosted.warden`).
OKX_ENV = "OKX_ENV"


class HostedLauncher:
    def __init__(
        self,
        supervisor: Supervisor,
        manifests: ManifestStore,
        secrets: SecretStore,
        base_env: Mapping[str, str],
        item_store_url: str,
        refusal: str | None,
        cgroups: Cgroups,
        base: Path = sandbox.HOSTED_BASE,
        python: str = sys.executable,
        limits: sandbox.Limits | None = None,
        metrics_port: Callable[[str], int] | None = None,
        read_keys: ReadKeys | None = None,
    ) -> None:
        self._supervisor = supervisor
        self._read_keys = read_keys or ReadKeys(secrets, None)
        # The warden's metrics port, one per strategy; None serves no metrics.
        self._metrics_port = metrics_port
        self._manifests = manifests
        self._secrets = secrets
        self._base_env = base_env
        self._item_store = item_store_url
        # Why this machine cannot confine hosted code; None when it can.
        self._refusal = refusal
        self._cgroups = cgroups
        self._groups: dict[str, Group] = {}
        self._base = base
        self._python = python
        self._limits = limits or sandbox.Limits()
        self._uids = sandbox.UidPool()
        self._runs: dict[str, AgentRun] = {}
        self._said: dict[str, str] = {}

    def _say(self, strategy: str, message: str) -> None:
        if self._said.get(strategy) != message:
            self._said[strategy] = message
            log.warning(f"{strategy}: {message}")

    def is_hosted(self, strategy: Strategy) -> bool:
        if strategy.approved_hash is None:
            return False
        manifest = stored_manifest(self._manifests, strategy.approved_hash)
        return manifest is not None and manifest["mode"] == "hosted"

    def start(self, strategy: Strategy) -> bool:
        """Add the strategy's children; False when hosted mode is refused on this machine."""
        if self._refusal is not None:
            self._say(strategy.id, f"hosted mode refused: {self._refusal}")
            return False
        assert strategy.approved_hash is not None
        manifest = stored_manifest(self._manifests, strategy.approved_hash)
        if manifest is None:
            self._say(strategy.id, "approved manifest is not stored")
            return False
        own = self._base / strategy.id
        sock = own / "sock"
        hosts = ",".join(manifest["hosts"])
        py = [self._python, "-I", "-B", "-m"]
        # A local rehearsal's venue stand-in (`arb.hosted.egress.stand_in`); never live.
        stand_in = stand_in_venue(self._base_env)
        ready: Callable[[], AgentRun | None] = lambda: self._ready(strategy)  # noqa: E731

        def egress_env() -> dict[str, str] | None:
            if ready() is None:
                return None
            # The stand-in checks this itself (`arb.hosted.egress.stand_in`).
            return {**_plain_env(), **({"ARB_ENV": REHEARSAL} if stand_in else {})}

        def warden_env() -> dict[str, str] | None:
            run = ready()
            if run is None:
                return None
            return child_env(
                self._base_env,
                {
                    "ARB_STRATEGY_ID": strategy.id,
                    "HOSTED_DIR": str(own),
                    "HOSTED_MANIFEST": _json(run.manifest),
                    "ARB_SUBACCOUNT": strategy.subaccount,
                    "ITEM_STORE_URL": self._item_store,
                    "ARB_ITEM_KEY_SEED": self._secrets.item_key_seed(strategy.id)[0],
                    OKX_ENV: strategy.env,
                    "METRICS_PORT": (
                        "" if self._metrics_port is None else str(self._metrics_port(strategy.id))
                    ),
                    **self._read_key(strategy.id, run),
                },
            )

        def code_env() -> dict[str, str] | None:
            run = ready()
            if run is None:
                return None
            if not ((sock / "orders.sock").exists() and (sock / "egress.sock").exists()):
                self._say(strategy.id, "code waits for its warden and egress proxy")
                return None
            # Named one by one: nothing of the supervisor's environment reaches the code.
            return {
                **_plain_env(),
                "ARB_STRATEGY_ID": strategy.id,
                "HOSTED_ENTRY": run.manifest["code"]["entry"],
                # Which families the node loads, and whether its venue is the demo one.
                "HOSTED_RISK_FILE": run.manifest["risk"]["name"],
                # The code starts in its own directory, not the image's.
                "ARB_CONFIG_DIR": str(CONFIG_DIR.resolve()),
                # The name hosted code has always read its environment under.
                "ARB_ENV": strategy.env,
                **self._read_key(strategy.id, run),
                **(
                    {
                        "SSL_CERT_FILE": str(sandbox.SANDBOX / "sock" / CA),
                        "HOSTED_OKX_WS_URL": WS_URL,
                    }
                    if stand_in
                    else {}
                ),
            }

        self._supervisor.add(
            f"{strategy.id}/egress",
            [
                *py,
                "arb.hosted.egress",
                str(sock / "egress.sock"),
                hosts,
                *(["--stand-in", str(sock / CA)] if stand_in else []),
            ],
            egress_env,
            strategy.id,
        )
        self._supervisor.add(
            f"{strategy.id}/warden", [*py, "arb.hosted.warden"], warden_env, strategy.id
        )
        uid = self._uids.take(strategy.id)
        limits = self._limits
        group = self._cgroups.group(
            strategy.id, limits.memory_bytes, limits.processes, limits.cpu_share
        )
        self._groups[strategy.id] = group
        self._supervisor.add(
            strategy.id,
            [*py, "arb.hosted.runner"],
            code_env,
            strategy.id,
            sandbox.hosted_spawn(own, uid, limits, group),
        )
        return True

    def _ready(self, strategy: Strategy) -> AgentRun | None:
        if strategy.id in self._runs:
            return self._runs[strategy.id]
        assert strategy.approved_hash is not None
        run = prepare(
            strategy.approved_hash,
            strategy.subaccount,
            self._manifests,
            lambda slot: self._read_keys.version_2(strategy.id, slot),
            lambda slot: self._read_keys.binding(strategy.id, slot),
        )
        if isinstance(run, str):
            self._say(strategy.id, run)
            return None
        assert run.bundle is not None and run.settings is not None
        own = self._base / strategy.id
        sandbox.lay_out(
            own, run.bundle, run.settings, sandbox.CHILD_UID, self._uids.take(strategy.id)
        )
        self._runs[strategy.id] = run
        self._say(strategy.id, f"code {run.manifest['code']['hash'][:12]} laid out; starting")
        return run

    def _read_key(self, strategy: str, run: AgentRun) -> dict[str, str]:
        return read_key_env(self._read_keys, strategy, run.manifest)

    def stop(self, strategy: str) -> None:
        # The code first, its warden next, the proxy last: a warden stopped under running
        # code leaves the node's order socket closed mid-call (a traceback on every take-off).
        def rank(name: str) -> int:
            return 0 if name == strategy else 1 if name == f"{strategy}/warden" else 2

        for name in sorted(self._supervisor.of(strategy), key=rank):
            self._supervisor.remove(name)
        group = self._groups.pop(strategy, None)
        if group is not None:
            group.remove()
        uid = self._uids.taken(strategy)
        if uid is not None:
            # Whatever the code forked dies with it.
            sandbox.kill_uid(uid)
        self._uids.give_back(strategy)
        self._runs.pop(strategy, None)
        self._said.pop(strategy, None)
        shutil.rmtree(self._base / strategy, ignore_errors=True)

    def restart(self, strategy: str) -> None:
        """After a key change: the code and the warden start again with the new key."""
        for name in self._supervisor.of(strategy):
            self._supervisor.restart(name)


def read_key_env(read_keys: ReadKeys, strategy: str, manifest: Mapping[str, Any]) -> dict[str, str]:
    """What a strategy's process is handed of its keys: its first read slot's key, for the
    gate's own reads and the code's market data; nothing while that slot has none."""
    slot = read_slots(manifest)[0]
    key = read_keys.read_key(strategy, slot)
    if key is None:
        return {}
    return {
        "OKX_API_KEY": key.api_key,
        "OKX_API_SECRET": key.secret,
        "OKX_API_PASSPHRASE": key.passphrase,
    }


CA = "venue-ca.pem"


def stand_in_venue(env: Mapping[str, str]) -> bool:
    """Whether hosted code meets a stand-in venue (local rehearsal only)."""
    if env.get("HOSTED_STAND_IN_VENUE") != "1":
        return False
    refusal = refuse_outside_rehearsal(env, "HOSTED_STAND_IN_VENUE")
    if refusal is not None:
        raise RuntimeError(refusal)
    return True


def _plain_env() -> dict[str, str]:
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "PYTHONUNBUFFERED": "1",
        "HOME": "/sandbox",
        **({"CONTRACTS_DIR": os.environ["CONTRACTS_DIR"]} if "CONTRACTS_DIR" in os.environ else {}),
    }


def _json(value: object) -> str:
    return json.dumps(value, sort_keys=True)
