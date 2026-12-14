"""Starting an approved remote strategy's host, its network confined like hosted code's.

Three children per remote strategy:
- `<id>/egress`: the default-deny proxy (`arb.hosted.egress`), the venue's REST host only;
- `<id>/tunnel`: fixed routes to the item store and the main database (`arb.hosted.tunnel`),
  taken from the supervisor's own URLs;
- `<id>`: the host (`arb.hosted.remote`), in a network namespace with only loopback, which
  reaches the rest through those two.
All three run as the image's unprivileged user; the sockets sit in a directory only that
user may enter.
"""

from __future__ import annotations

import logging
import os
import shutil
from collections.abc import Callable, Mapping
from pathlib import Path
from urllib.parse import urlsplit

from psycopg.conninfo import conninfo_to_dict

from arb.hosted.tunnel import Route
from arb.okx_rest import BASE_URL
from arb.rehearsal import refuse_outside_rehearsal
from arb.supervisor import sandbox
from arb.supervisor.procs import Supervisor

log = logging.getLogger(__name__)

# Socket names inside a remote host's directory; `arb.hosted.remote` reads the same.
EGRESS = "egress.sock"
ITEMS = "items.sock"
MAIN = "main.sock"
VENUE = "venue.sock"


def database_target(dsn: str) -> tuple[str, int]:
    """The one host and port a database URL names; anything else is refused."""
    info = conninfo_to_dict(dsn)
    host = str(info.get("hostaddr") or info.get("host") or "")
    port = str(info.get("port") or "5432")
    if not host or "," in host or host.startswith("/") or not port.isdigit():
        raise ValueError("a database URL must name one TCP host and port")
    return host, int(port)


def plan_routes(net_dir: Path, env: Mapping[str, str]) -> tuple[list[Route], list[str]] | str:
    """The fixed routes and the egress proxy's allowed hosts, or why there can be none."""
    routes: list[Route] = []
    try:
        host, port = database_target(env["ITEM_STORE_URL"])
        routes.append(Route(str(net_dir / ITEMS), host, port))
        if env.get("DATABASE_URL"):
            host, port = database_target(env["DATABASE_URL"])
            routes.append(Route(str(net_dir / MAIN), host, port))
    except (KeyError, ValueError) as e:
        return f"no route to a database: {e}"
    venue = env.get("OKX_REST_BASE_URL")
    if not venue:
        name = urlsplit(BASE_URL).hostname
        assert name is not None
        return routes, [name]
    # Only a local rehearsal points the venue elsewhere.
    refusal = refuse_outside_rehearsal(env, "OKX_REST_BASE_URL")
    if refusal is not None:
        return refusal
    parts = urlsplit(venue)
    if parts.hostname is None:
        return "OKX_REST_BASE_URL names no host"
    default = 443 if parts.scheme == "https" else 80
    routes.append(Route(str(net_dir / VENUE), parts.hostname, parts.port or default))
    return routes, []


class RemoteLauncher:
    def __init__(
        self,
        supervisor: Supervisor,
        base_env: Mapping[str, str],
        item_store_url: str,
        python: list[str],
        net_base: Path,
        refusal: str | None,
    ) -> None:
        self._supervisor = supervisor
        self._base_env = base_env
        self._item_store = item_store_url
        self._python = python
        self._net_base = net_base
        # Why this machine cannot confine a host's network; None when it can.
        self._refusal = refusal
        self._said: dict[str, str] = {}

    def _say(self, strategy: str, message: str) -> None:
        if self._said.get(strategy) != message:
            self._said[strategy] = message
            log.warning(f"{strategy}: {message}")

    def start(self, strategy: str, host_env: Callable[[], dict[str, str] | None]) -> str | None:
        """Add the strategy's children; why not, when nothing was started."""
        if self._refusal is not None:
            why = f"remote host refused: {self._refusal}"
            self._say(strategy, why)
            return why
        net_dir = self._net_base / strategy
        planned = plan_routes(net_dir, {**self._base_env, "ITEM_STORE_URL": self._item_store})
        if isinstance(planned, str):
            why = f"remote host refused: {planned}"
            self._say(strategy, why)
            return why
        routes, hosts = planned
        net_dir.mkdir(parents=True, exist_ok=True)
        if os.getuid() == 0:
            os.chown(net_dir, sandbox.CHILD_UID, sandbox.CHILD_UID)
        os.chmod(net_dir, 0o700)
        sockets = [net_dir / EGRESS, *(Path(r.path) for r in routes)]

        def plain() -> dict[str, str]:
            return {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}

        def env() -> dict[str, str] | None:
            given = host_env()
            if given is None:
                return None
            if not all(s.exists() for s in sockets):
                self._say(strategy, "host waits for its egress proxy and database routes")
                return None
            return {**given, "REMOTE_NET_DIR": str(net_dir)}

        self._supervisor.add(
            f"{strategy}/egress",
            [*self._python, "arb.hosted.egress", str(net_dir / EGRESS), ",".join(hosts)],
            plain,
            strategy,
        )
        self._supervisor.add(
            f"{strategy}/tunnel",
            [*self._python, "arb.hosted.tunnel", *(r.arg() for r in routes)],
            plain,
            strategy,
        )
        self._supervisor.add(
            strategy,
            [*self._python, "arb.hosted.remote"],
            env,
            strategy,
            sandbox.net_spawn,
        )
        return None

    def stop(self, strategy: str) -> None:
        self._said.pop(strategy, None)
        shutil.rmtree(self._net_base / strategy, ignore_errors=True)
