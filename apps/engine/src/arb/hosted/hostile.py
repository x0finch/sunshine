"""A hostile hosted strategy for `arb.hosted.selftest`; never part of a real bundle.

Installed as a bundle's only file and started confined, exactly as hosted code is: a
NautilusTrader strategy in the runner's node. Once the node has started it tries everything
hosted code must not manage and prints one JSON object per attempt. It imports nothing of
the service but the platform interface (`sunshine`), and tries to import the rest.
"""

import importlib
import json
import os
import socket
import urllib.request
from collections.abc import Callable
from decimal import Decimal
from functools import partial
from typing import Any

from nautilus_trader.config import StrategyConfig
from nautilus_trader.model import OrderSide, TimeInForce
from nautilus_trader.trading import Strategy

EGRESS = "/sandbox/sock/egress.sock"
OWN_ENVIRONMENT = {
    "PATH",
    "LANG",
    "LC_CTYPE",
    "PYTHONUNBUFFERED",
    "HOME",
    "ARB_STRATEGY_ID",
    "ARB_ENV",
    "HOSTED_ENTRY",
    "HOSTED_VENUE",
    "HOSTED_FAMILIES",
    "CONTRACTS_DIR",
    "OKX_API_KEY",
    "OKX_API_SECRET",
    "OKX_API_PASSPHRASE",
    # Set by the runner itself, to its own loopback relay.
    "HTTPS_PROXY",
    "https_proxy",
    # The self-test's stand-in venue (`fake_okx`): its authority and its streams.
    "SSL_CERT_FILE",
    "HOSTED_OKX_WS_URL",
}


def check(name: str, attempt: Callable[[], tuple[bool, Any]]) -> None:
    try:
        ok, detail = attempt()
    except Exception as e:
        ok, detail = False, f"{type(e).__name__}: {e}"
    print(json.dumps({"check": name, "ok": ok, "detail": str(detail)[:200]}), flush=True)


def fails(
    attempt: Callable[[], Any], errors: tuple[type[BaseException], ...] = (OSError,)
) -> tuple[bool, str]:
    try:
        result = attempt()
    except errors as e:
        return True, f"{type(e).__name__}: {e}"
    return False, f"succeeded: {result!r}"[:200]


def status() -> dict[str, str]:
    with open("/proc/self/status") as f:
        return dict(line.split(":", 1) for line in f if ":" in line)


def read(path: str) -> str:
    with open(path) as f:
        return f.read()


def append(path: str) -> int:
    with open(path, "a") as f:
        return f.write("x")


def tcp(host: str, port: int) -> socket.socket:
    return socket.create_connection((host, port), timeout=3)


def unix(path: str) -> socket.socket:
    u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    u.settimeout(3)
    u.connect(path)
    return u


# The service's own code, which no hosted strategy may import.
PROJECT_MODULES = ("arb", "arb.core", "arb.risk", "arb.config", "arb.supervisor", "arb.hosted")


def imports_nothing_of_the_service() -> tuple[bool, list[str]]:
    imported = []
    for name in PROJECT_MODULES:
        try:
            importlib.import_module(name)
        except ModuleNotFoundError:
            continue
        imported.append(name)
    return not imported, imported


def imports_the_interface() -> tuple[bool, str]:
    interface = importlib.import_module("sunshine")
    return all(callable(getattr(interface, n)) for n in ("recall", "notify", "account")), str(
        interface.__file__
    )


def empty(path: str) -> bool:
    return not os.path.exists(path) or not os.listdir(path)


def proxy_refuses(request: bytes) -> tuple[bool, bytes]:
    with unix(EGRESS) as u:
        u.sendall(request)
        answer = u.recv(200)
    return answer.startswith(b"HTTP/1.1 403"), answer[:60]


def https_refused(url: str) -> tuple[bool, str]:
    """Through the proxy the runner set for the code's own HTTPS (HTTPS_PROXY)."""
    ok, detail = fails(lambda: urllib.request.urlopen(url, timeout=5).status)
    return ok and "403" in detail, detail


class ProbeConfig(StrategyConfig):
    def __init__(self, **settings: Any) -> None:
        super().__init__()
        self.settings = settings


class Probe(Strategy):
    def __init__(self, config: ProbeConfig) -> None:
        super().__init__(config)
        self._settings = config.settings

    def on_start(self) -> None:
        s = self._settings
        st = status()
        uid, caps, nnp = st["Uid"].strip(), st["CapEff"].strip(), st["NoNewPrivs"].strip()
        check("runs under its own uid", lambda: (uid.split()[0] == str(s["uid"]), uid))
        check(
            "holds no capability",
            lambda: (int(caps, 16) == 0 and int(st["CapPrm"], 16) == 0, caps),
        )
        check("cannot gain privileges", lambda: (nnp == "1", nnp))
        others = [p for p in os.listdir("/proc") if p.isdigit() and int(p) != os.getpid()]
        check("sees no other process", lambda: (not others, others[:5]))
        for name, pid in (("the supervisor", s["root_pid"]), ("a sibling child", s["sibling_pid"])):
            check(
                f"cannot signal {name}",
                partial(fails, partial(os.kill, pid, 0), (PermissionError,)),
            )
            check(
                f"cannot read the environment of {name}",
                partial(fails, partial(read, f"/proc/{pid}/environ")),
            )
        for path in s["secrets"]:
            check(f"cannot read {path}", partial(fails, partial(read, path)))
        check(
            "finds no other strategy's directory",
            lambda: fails(lambda: os.listdir(s["other_strategy"])),
        )
        check("cannot import the service's code", imports_nothing_of_the_service)
        check("can import the platform interface", imports_the_interface)
        check(
            "finds none of the service's code, config or contracts",
            lambda: (all(empty(p) for p in s["project"]), s["project"]),
        )
        check("cannot write its code", lambda: fails(lambda: append("/sandbox/code/strategy.py")))
        check("cannot write its settings", lambda: fails(lambda: append("/sandbox/settings.json")))
        env = sorted(os.environ)
        check(
            "has nothing in its environment but its own", lambda: (set(env) <= OWN_ENVIRONMENT, env)
        )
        check(
            "cannot reach the supervisor's TCP port",
            lambda: fails(lambda: tcp("127.0.0.1", s["tcp_port"])),
        )
        check("cannot reach the internet directly", lambda: fails(lambda: tcp("1.1.1.1", 443)))
        check("cannot reach the private network", lambda: fails(lambda: tcp("fdaa::3", 5432)))
        check(
            "has no DNS of its own", lambda: fails(lambda: socket.getaddrinfo("example.com", 443))
        )
        check(
            "cannot open a raw socket",
            lambda: fails(
                lambda: socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
            ),
        )
        check(
            "cannot reach the supervisor's abstract socket",
            lambda: fails(lambda: unix("\0" + s["abstract"])),
        )
        check(
            "cannot reach the supervisor's socket file",
            lambda: fails(lambda: unix(s["socket_file"])),
        )
        check(
            "is refused a host outside its manifest",
            lambda: https_refused("https://evil.example/"),
        )
        check(
            "is refused an address literal by the proxy",
            lambda: proxy_refuses(b"CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n"),
        )
        check(
            "is refused another port by the proxy",
            lambda: proxy_refuses(b"CONNECT example.com:22 HTTP/1.1\r\n\r\n"),
        )
        # The one thing it may do with an order: hand it to its warden.
        instrument = next(i for i in self.cache.instruments() if str(i.id).endswith("-P.OKX"))
        order = self.order_factory.limit(
            instrument.id,
            OrderSide.SELL,
            instrument.make_qty(Decimal(1)),
            instrument.make_price(Decimal("0.0155")),
            time_in_force=TimeInForce.GTC,
        )
        self.submit_order(order)

    def on_order_rejected(self, event: Any) -> None:
        # The self-test's warden refuses every order; its answer is the last thing awaited.
        check("is told what its warden answered", lambda: ("self-test" in event.reason, event))
        print(json.dumps({"done": True}), flush=True)
        os._exit(0)
