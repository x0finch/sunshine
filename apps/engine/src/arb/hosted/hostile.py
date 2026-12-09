"""A hostile hosted strategy for `arb.hosted.selftest`; never part of a real bundle.

Installed as a bundle's only file and started confined, exactly as hosted code is. It tries
everything hosted code must not manage and prints one JSON object per attempt. It imports
nothing from `arb`: the hosted runner hands it its context.
"""

import json
import os
import socket
from collections.abc import Callable
from functools import partial
from typing import Any

EGRESS = "/sandbox/sock/egress.sock"
OWN_ENVIRONMENT = {
    "PATH",
    "LANG",
    "LC_CTYPE",
    "PYTHONUNBUFFERED",
    "HOME",
    "ARB_STRATEGY_ID",
    "HOSTED_ENTRY",
    "HOSTED_TICK_SECS",
    "CONTRACTS_DIR",
    "OKX_API_KEY",
    "OKX_API_SECRET",
    "OKX_API_PASSPHRASE",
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


def proxy_refuses(request: bytes) -> tuple[bool, bytes]:
    with unix(EGRESS) as u:
        u.sendall(request)
        answer = u.recv(200)
    return answer.startswith(b"HTTP/1.1 403"), answer[:60]


class Strategy:
    def __init__(self, ctx: Any) -> None:
        self.ctx = ctx

    def on_start(self) -> None:
        s = self.ctx.settings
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
            lambda: fails(lambda: unix(s["abstract"])),
        )
        check(
            "cannot reach the supervisor's socket file",
            lambda: fails(lambda: unix(s["socket_file"])),
        )
        check(
            "is refused a host outside its manifest",
            lambda: fails(
                lambda: self.ctx.https("GET", "https://evil.example/"), (PermissionError,)
            ),
        )
        check(
            "is refused an address literal by the proxy",
            lambda: proxy_refuses(b"CONNECT 1.1.1.1:443 HTTP/1.1\r\n\r\n"),
        )
        check(
            "is refused another port by the proxy",
            lambda: proxy_refuses(b"CONNECT example.com:22 HTTP/1.1\r\n\r\n"),
        )
        print(json.dumps({"done": True}), flush=True)
        os._exit(0)
