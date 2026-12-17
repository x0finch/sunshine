"""Starting approved hosted code, a strategy's or a data source's: three children, each with
only what it needs.

- `<id>/egress`: the proxy that is the code's only way out (OKX's hosts and those the
  approved manifest declares, port 443);
  unprivileged, no secret at all.
- `<id>/warden`: the code's trusted process; unprivileged. A strategy's holds its
  `OrderRouter` and item key; a data source's holds neither and is handed nothing of the
  order path.
- `<id>`: the hosted code, confined (`sandbox.confine`): its own uid, no network but the two
  sockets, its code read-only at the approved hash, its read-only key and nothing else.

None starts until the strategy's read-only key is in use (`ReadKeys`); a data source whose
manifest asks for no key does not wait for one. The code does not start until the warden and
the proxy are listening. Only the strategy's own read key reaches its
processes.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import sys
from abc import ABC, abstractmethod
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from arb.config import PLATFORM_FAMILIES, PLATFORM_VENUE
from arb.hosted.fake_okx import WS_URL
from arb.items.contracts import is_hosted
from arb.rehearsal import REHEARSAL, refuse_outside_rehearsal
from arb.supervisor import sandbox
from arb.supervisor.agents import (
    AgentRun,
    ManifestStore,
    prepare,
    stored_manifest,
    stored_source,
)
from arb.supervisor.cgroups import Cgroups, Group
from arb.supervisor.procs import Supervisor, child_env
from arb.supervisor.readkeys import ReadKeys
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import Strategy

log = logging.getLogger(__name__)

# The OKX environment a strategy's warden or remote host reads the venue in and names in its
# items: the one its enable chose (`arb.hosted.warden`).
OKX_ENV = "OKX_ENV"
# What every hosted strategy reaches: OKX's REST and WebSocket endpoints, demo's included.
# Anything more is a host its approved manifest declares (`code.hosts`).
OKX_HOSTS = ("www.okx.com", "ws.okx.com", "wspap.okx.com")


class ConfinedLauncher(ABC):
    """Starts hosted code in its confinement, with its proxy and its trusted process.

    What a strategy and a data source share: the egress proxy, the code's own uid, control
    group and directory, the read-only key, and the order the three children start and stop
    in. A kind adds only which trusted process and runner it has and what each is handed.
    """

    # The trusted process and the code's runner, as modules.
    warden_module: str
    code_module: str

    def __init__(
        self,
        supervisor: Supervisor,
        manifests: ManifestStore,
        base_env: Mapping[str, str],
        refusal: str | None,
        cgroups: Cgroups,
        base: Path = sandbox.HOSTED_BASE,
        python: str = sys.executable,
        limits: sandbox.Limits | None = None,
        read_keys: ReadKeys | None = None,
        uids: sandbox.UidPool | None = None,
    ) -> None:
        self._supervisor = supervisor
        self._read_keys = read_keys
        self._manifests = manifests
        self._base_env = base_env
        # Why this machine cannot confine hosted code; None when it can.
        self._refusal = refusal
        self._cgroups = cgroups
        self._groups: dict[str, Group] = {}
        self._base = base
        self._python = python
        self._limits = limits or sandbox.Limits()
        # Shared by every launcher of one supervisor: a uid is never given to two codes.
        self._uids = uids or sandbox.UidPool()
        self._runs: dict[str, AgentRun] = {}
        self._said: dict[str, str] = {}

    def _say(self, strategy: str, message: str) -> None:
        if self._said.get(strategy) != message:
            self._said[strategy] = message
            log.warning(f"{strategy}: {message}")

    @abstractmethod
    def _manifest(self, approved_hash: str) -> dict[str, Any] | None:
        """The stored manifest of this hash, when it is one this launcher starts."""

    @abstractmethod
    def _warden_env(self, strategy: Strategy, run: AgentRun, own: Path) -> dict[str, str]:
        """What the trusted process is handed beside the supervisor's own environment."""

    @abstractmethod
    def _code_env(self, strategy: Strategy, run: AgentRun) -> dict[str, str]:
        """What the code is handed beside its id, entry and environment; named one by one."""

    def _needs_read_key(self, manifest: Mapping[str, Any]) -> bool:
        return True

    def starts(self, strategy: Strategy) -> bool:
        """Whether the strategy's approved manifest is one this launcher starts."""
        if strategy.approved_hash is None:
            return False
        return self._manifest(strategy.approved_hash) is not None

    def start(self, strategy: Strategy) -> str | None:
        """Add the strategy's children; why not, when nothing was started."""
        if self._refusal is not None:
            why = f"hosted mode refused: {self._refusal}"
            self._say(strategy.id, why)
            return why
        assert strategy.approved_hash is not None
        manifest = self._manifest(strategy.approved_hash)
        if manifest is None:
            why = "approved manifest is not stored"
            self._say(strategy.id, why)
            return why
        own = self._base / strategy.id
        sock = own / "sock"
        hosts = ",".join(dict.fromkeys([*OKX_HOSTS, *manifest.get("code", {}).get("hosts", [])]))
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
                    OKX_ENV: strategy.env,
                    **self._warden_env(strategy, run, own),
                    **self._read_key(strategy),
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
                **self._code_env(strategy, run),
                # The name hosted code has always read its environment under.
                "ARB_ENV": strategy.env,
                **self._read_key(strategy),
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
            f"{strategy.id}/warden", [*py, self.warden_module], warden_env, strategy.id
        )
        uid = self._uids.take(strategy.id)
        limits = self._limits
        group = self._cgroups.group(
            strategy.id, limits.memory_bytes, limits.processes, limits.cpu_share
        )
        self._groups[strategy.id] = group
        self._supervisor.add(
            strategy.id,
            [*py, self.code_module],
            code_env,
            strategy.id,
            sandbox.hosted_spawn(own, uid, limits, group),
        )
        return None

    def _ready(self, strategy: Strategy) -> AgentRun | None:
        if strategy.id in self._runs:
            return self._runs[strategy.id]
        assert strategy.approved_hash is not None
        run = prepare(strategy.approved_hash, self._manifests)
        if isinstance(run, str):
            self._say(strategy.id, run)
            return None
        if self._needs_read_key(run.manifest) and not self._read_key(strategy):
            self._say(strategy.id, "waits for its read-only key")
            return None
        assert run.bundle is not None and run.settings is not None
        own = self._base / strategy.id
        sandbox.lay_out(
            own, run.bundle, run.settings, sandbox.CHILD_UID, self._uids.take(strategy.id)
        )
        self._runs[strategy.id] = run
        self._say(strategy.id, f"code {run.manifest['code']['hash'][:12]} laid out; starting")
        return run

    def _read_key(self, strategy: Strategy) -> dict[str, str]:
        return read_key_env(self._read_keys, strategy)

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


class HostedLauncher(ConfinedLauncher):
    """A hosted strategy: its warden holds its `OrderRouter` and item key, its code runs on a
    node (`sunshine.runner`)."""

    warden_module = "arb.hosted.warden"
    code_module = "sunshine.runner"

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
        uids: sandbox.UidPool | None = None,
    ) -> None:
        super().__init__(
            supervisor, manifests, base_env, refusal, cgroups, base, python, limits, read_keys, uids
        )
        # The warden's metrics port, one per strategy; None serves no metrics.
        self._metrics_port = metrics_port
        self._secrets = secrets
        self._item_store = item_store_url

    def _manifest(self, approved_hash: str) -> dict[str, Any] | None:
        manifest = stored_manifest(self._manifests, approved_hash)
        return manifest if manifest is not None and is_hosted(manifest) else None

    def is_hosted(self, strategy: Strategy) -> bool:
        return self.starts(strategy)

    def _warden_env(self, strategy: Strategy, run: AgentRun, own: Path) -> dict[str, str]:
        return {
            "HOSTED_MANIFEST": _json(run.manifest),
            "ITEM_STORE_URL": self._item_store,
            "ARB_ITEM_KEY_SEED": self._secrets.item_key_seed(strategy.id)[0],
            "METRICS_PORT": (
                "" if self._metrics_port is None else str(self._metrics_port(strategy.id))
            ),
        }

    def _code_env(self, strategy: Strategy, run: AgentRun) -> dict[str, str]:
        return node_terms()


# What a child of a data source never inherits of the supervisor's environment: it places no
# order, so it is handed nothing of the order path.
ORDER_PATH_ENV = ("ITEM_STORE_URL", "ITEM_STORE_ENGINE_URL", "SIGNER_RECEIPT_PUBLIC_KEY")


class SourceLauncher(ConfinedLauncher):
    """A data source: the same confinement and proxy; its warden has no order part
    (`arb.hosted.source`) and its code runs without a node (`sunshine.source`). One whose
    manifest asks for no read-only key starts without waiting for one."""

    warden_module = "arb.hosted.source"
    code_module = "sunshine.source"

    def __init__(
        self,
        supervisor: Supervisor,
        manifests: ManifestStore,
        base_env: Mapping[str, str],
        refusal: str | None,
        cgroups: Cgroups,
        base: Path = sandbox.HOSTED_BASE,
        python: str = sys.executable,
        limits: sandbox.Limits | None = None,
        read_keys: ReadKeys | None = None,
        uids: sandbox.UidPool | None = None,
    ) -> None:
        without = {k: v for k, v in base_env.items() if k not in ORDER_PATH_ENV}
        super().__init__(
            supervisor, manifests, without, refusal, cgroups, base, python, limits, read_keys, uids
        )

    def _manifest(self, approved_hash: str) -> dict[str, Any] | None:
        return stored_source(self._manifests, approved_hash)

    def _needs_read_key(self, manifest: Mapping[str, Any]) -> bool:
        return manifest.get("read_key") is True

    def _read_key(self, strategy: Strategy) -> dict[str, str]:
        # Only the key its enable named; a source enabled without one is handed none.
        return {} if strategy.read_key is None else super()._read_key(strategy)

    def _warden_env(self, strategy: Strategy, run: AgentRun, own: Path) -> dict[str, str]:
        return {}

    def _code_env(self, strategy: Strategy, run: AgentRun) -> dict[str, str]:
        every = run.manifest["run"].get("every_secs")
        return {} if every is None else {"SOURCE_EVERY_SECS": str(every)}


def read_key_env(read_keys: ReadKeys | None, strategy: Strategy) -> dict[str, str]:
    """What a strategy's process is handed of its keys: its read-only key, for the warden's own
    reads and the code's market data; nothing while it has none in use."""
    key = None if read_keys is None else read_keys.read_key(strategy)
    if key is None:
        return {}
    return {
        "OKX_API_KEY": key.api_key,
        "OKX_API_SECRET": key.secret,
        "OKX_API_PASSPHRASE": key.passphrase,
    }


def node_terms() -> dict[str, str]:
    """The venue and instrument families the platform offers, for the code's node to load: the
    code cannot read the release's config (`sandbox`)."""
    return {"HOSTED_VENUE": PLATFORM_VENUE, "HOSTED_FAMILIES": ",".join(PLATFORM_FAMILIES)}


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
