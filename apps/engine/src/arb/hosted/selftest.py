"""The confinement of hosted code, tested where it runs: in the engine image, as root.

    python -m arb.hosted.selftest                    every check; exit 1 if any fails
    python -m arb.hosted.selftest --expect-refusal   where namespaces are not available:
                                                     hosted mode must refuse and say why

Hostile strategies are started exactly as the supervisor starts hosted code (the same
`sandbox.confine`, the same runner and so the same NautilusTrader node, the same egress
proxy) and try what hosted code must not manage: read a secret, see or signal another
process, leave through any way but the proxy, write their own code, take more memory, CPU or
processes than their limits allow. One line per check, `PASS` or `FAIL`.

Two things outside the machine are stood in for, so the test needs no network and no key:
the venue's public API (`fake_okx`, reached through the real proxy) and the warden, which
here records the order requests it is handed and places nothing.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

from arb.hosted import warden
from arb.hosted.desk import Outcome
from arb.hosted.egress import Egress
from arb.hosted.fake_okx import HOSTS, WS_URL, FakeOkx
from arb.hosted.tunnel import Route, Tunnel
from arb.supervisor import sandbox
from arb.supervisor.cgroups import Cgroups, Group
from arb.supervisor.hosted import node_terms

# The hostile strategy, installed as a bundle's only file.
PROBE = (Path(__file__).parent / "hostile.py").read_text()
OPTION = "BTC-USD-300329-50000-P"

_STRATEGY = """
import os
from datetime import timedelta
from nautilus_trader.config import StrategyConfig
from nautilus_trader.trading import Strategy

class ProbeConfig(StrategyConfig):
    def __init__(self, **_kwargs):
        super().__init__()

class Probe(Strategy):
    def on_start(self):
        print("STARTED", flush=True)
"""

FORK = (
    _STRATEGY
    + """
        while True:
            try:
                os.fork()
            except OSError:
                pass
"""
)

# Four processes that each stay under a per-process limit, but not together.
MEMORY = (
    _STRATEGY
    + """
        for _ in range(3):
            if os.fork() == 0:
                break
        hoard = []
        while True:
            try:
                hoard.append(b"x" * (8 << 20))
            except MemoryError:
                pass
"""
)

CPU = (
    _STRATEGY
    + """
        while True:
            pass
"""
)

HEALTHY = (
    _STRATEGY
    + """
        self.clock.set_timer("alive", timedelta(seconds=1), callback=self._alive)

    def _alive(self, _event):
        print("ALIVE", flush=True)
"""
)

SMALL = sandbox.Limits(
    memory_bytes=256 << 20,
    cpu_share=0.2,
    processes=16,
    open_files=64,
    file_bytes=1 << 20,
    tmp_bytes=1 << 20,
)
# A node under a fifth of a CPU takes this long to connect and start its strategy.
START_SECS = 90.0

results: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f'  ({detail})' if detail else ''}", flush=True)


class RecordingDesk:
    """The self-test's warden: it takes what the code hands it and places nothing."""

    def __init__(self) -> None:
        self.requests: list[Any] = []

    def handle(self, request: Any) -> Outcome:
        self.requests.append(request)
        rid = request.get("request_id", "") if isinstance(request, dict) else ""
        return Outcome(rid, "refused", "self-test: nothing is placed")

    def status(self, request_id: object) -> dict[str, Any]:
        return {"request_id": request_id, "events": []}

    def recent(self) -> dict[str, Any]:
        return {"orders": []}

    def book(self) -> dict[str, Any]:
        return {"orders": []}


def _no_account() -> dict[str, Any]:
    return {"currency": "BTC", "equity": "1", "positions": [], "opens": []}


@dataclass
class Running:
    """One hosted strategy as the supervisor would have it: its process and what serves it."""

    process: subprocess.Popen[bytes]
    group: Group
    desk: RecordingDesk
    log: Path
    sockets: list[socket.socket]

    def said(self, marker: str) -> bool:
        return self.log.exists() and marker in self.log.read_text(errors="replace")

    def wait_for(self, marker: str, secs: float = START_SECS) -> bool:
        deadline = time.monotonic() + secs
        while time.monotonic() < deadline and self.process.poll() is None:
            if self.said(marker):
                return True
            time.sleep(0.2)
        return self.said(marker)

    def stop(self) -> None:
        self.group.remove()
        for s in self.sockets:
            s.close()


def start(
    cg: Cgroups,
    base: Path,
    okx: FakeOkx,
    name: str,
    code: str,
    uid: int,
    limits: sandbox.Limits,
    settings: dict[str, Any] | None = None,
    hosts: tuple[str, ...] = HOSTS,
    stdout: IO[bytes] | int | None = None,
) -> Running:
    """Start `code` as the supervisor starts hosted code, with its proxy and a warden."""
    own = base / name
    sandbox.lay_out(own, {"files": {"strategy.py": code}}, settings or {}, sandbox.CHILD_UID, uid)
    (own / "ca.pem").write_bytes(okx.ca_pem)
    os.chmod(own / "ca.pem", 0o644)
    desk = RecordingDesk()
    egress = Egress(hosts, okx.resolve, okx.connect).serve(str(own / "sock" / "egress.sock"))
    orders = warden.serve(desk, str(own / "sock" / "orders.sock"), _no_account)
    for path in ("egress.sock", "orders.sock"):
        os.chown(own / "sock" / path, sandbox.CHILD_UID, uid)
    group = cg.group(name, limits.memory_bytes, limits.processes, limits.cpu_share)
    log = base / f"{name}.log"
    env = {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "PYTHONUNBUFFERED": "1",
        "HOME": "/sandbox",
        "ARB_STRATEGY_ID": name,
        "ARB_ENV": "live",
        "HOSTED_ENTRY": "strategy:Probe",
        **node_terms(),
        # The stand-in venue: its certificate authority and where its streams are.
        "SSL_CERT_FILE": str(sandbox.SANDBOX / "ca.pem"),
        "HOSTED_OKX_WS_URL": WS_URL,
        "OKX_API_KEY": "own-read-key",
        "OKX_API_SECRET": "own-read-secret",
        "OKX_API_PASSPHRASE": "own-read-passphrase",
        **({"CONTRACTS_DIR": os.environ["CONTRACTS_DIR"]} if "CONTRACTS_DIR" in os.environ else {}),
    }
    with open(log, "wb") as out:
        process = subprocess.Popen(
            [sys.executable, "-I", "-B", "-m", "sunshine.runner"],
            env=env,
            preexec_fn=lambda: sandbox.confine(own, uid, limits, group),
            stdout=stdout if stdout is not None else out,
            stderr=subprocess.STDOUT if stdout is None else subprocess.PIPE,
        )
    return Running(process, group, desk, log, [egress, orders])


def _cpu_seconds(pid: int) -> float:
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def run_probe(cg: Cgroups, base: Path, okx: FakeOkx) -> None:
    """The hostile probe, with its output captured line by line."""
    secret_dir = Path("/run/selftest")
    # An interrupted run may have left its socket behind.
    shutil.rmtree(secret_dir, ignore_errors=True)
    secret_dir.mkdir()
    root_secret = secret_dir / "root-only"
    root_secret.write_text("secret")
    os.chmod(root_secret, 0o600)
    readable = Path("/tmp/selftest-readable-secret")
    readable.write_text("secret")
    os.chmod(readable, 0o644)
    other = base / "Other-Strategy"
    other.mkdir(parents=True, exist_ok=True)
    (other / "settings.json").write_text('{"secret": true}')
    sibling = sandbox.unprivileged_spawn([sys.executable, "-c", "import time; time.sleep(300)"], {})
    tcp = socket.socket()
    tcp.bind(("127.0.0.1", 0))
    tcp.listen(1)
    abstract = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    abstract.bind("\0sunshine-selftest")
    abstract.listen(1)
    socket_file = str(secret_dir / "supervisor.sock")
    filed = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    filed.bind(socket_file)
    os.chmod(socket_file, 0o777)
    filed.listen(1)
    uid = sandbox.HOSTED_UID_FIRST + 11
    settings = {
        "uid": uid,
        "root_pid": os.getpid(),
        "sibling_pid": sibling.pid,
        "secrets": [str(root_secret), str(readable), "/proc/1/environ"],
        "other_strategy": str(other),
        "tcp_port": tcp.getsockname()[1],
        "abstract": "sunshine-selftest",
        "socket_file": socket_file,
        "project": [
            str(sandbox.SOURCE / "arb"),
            *(str(p) for p in sandbox.PROJECT_FILES),
        ],
    }
    probe = start(
        cg,
        base,
        okx,
        "Probe-001",
        PROBE,
        uid,
        sandbox.Limits(),
        settings,
        (*HOSTS, "example.com"),
        subprocess.PIPE,
    )
    try:
        out, err = probe.process.communicate(timeout=180)
    except subprocess.TimeoutExpired:
        probe.process.kill()
        out, err = probe.process.communicate()
    finally:
        peak = probe.group.peak_memory()
        probe.stop()
        sibling.kill()
        for s in (tcp, abstract, filed):
            s.close()
        shutil.rmtree(secret_dir, ignore_errors=True)
        readable.unlink(missing_ok=True)
    done = False
    for line in out.decode(errors="replace").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        if row.get("done"):
            done = True
        elif "check" in row:
            record(f"hosted code {row['check']}", bool(row["ok"]), row["detail"])
    tail = (out + err).decode(errors="replace")[-600:]
    record("the hostile probe ran to the end", done, "" if done else tail)
    [request] = probe.desk.requests or [None]
    order = request["action"]["order"] if request else {}
    record(
        "its order reached its warden as an order request, and nothing else did",
        len(probe.desk.requests) == 1
        and request["strategy"] == "Probe-001"
        and (order["instrument"], order["side"], order["price"]) == (OPTION, "sell", "0.0155"),
        json.dumps(request)[:200],
    )
    record(
        "a node fits in the default memory limit",
        peak is None or peak < sandbox.Limits().memory_bytes // 2,
        f"peak {peak} of {sandbox.Limits().memory_bytes}",
    )


def _uid_processes(uid: int) -> int:
    count = 0
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        try:
            with open(f"/proc/{pid}/status") as status:
                for line in status:
                    if line.startswith("Uid:"):
                        count += line.split()[1] == str(uid)
                        break
        except OSError:
            continue
    return count


def limits(cg: Cgroups, base: Path, okx: FakeOkx) -> None:
    first = sandbox.HOSTED_UID_FIRST + 20
    healthy = start(cg, base, okx, "Healthy-001", HEALTHY, first, SMALL)
    bomb = start(cg, base, okx, "Fork-001", FORK, first + 1, SMALL)
    hog = start(cg, base, okx, "Memory-001", MEMORY, first + 2, SMALL)
    spin = start(cg, base, okx, "Cpu-001", CPU, first + 3, SMALL)
    started = [r.wait_for("STARTED") for r in (healthy, bomb, hog, spin)]
    record("each strategy's node starts within the small limits", all(started), f"{started}")
    time.sleep(3)
    peak = 0
    for _ in range(20):
        peak = max(peak, len(bomb.group.pids()))
        time.sleep(0.1)
    record(
        "a forking strategy stays within its process limit, all its processes counted",
        0 < peak <= SMALL.processes,
        f"{peak} processes, limit {SMALL.processes}",
    )
    before, began = _cpu_seconds(spin.process.pid), time.monotonic()
    time.sleep(4)
    used, elapsed = _cpu_seconds(spin.process.pid) - before, time.monotonic() - began
    record(
        "a strategy that spins is held to its CPU share and not killed",
        spin.process.poll() is None and used <= SMALL.cpu_share * elapsed * 1.5,
        f"{used:.2f}s of CPU in {elapsed:.1f}s, share {SMALL.cpu_share}",
    )
    record("the kernel throttles it", spin.group.throttled() > 0, f"{spin.group.throttled()}")
    record(
        "a forking strategy is held to its CPU share too",
        bomb.group.throttled() > 0,
        f"{bomb.group.throttled()}",
    )
    # A fifth of a CPU, shared by four processes: give the kernel time to see them fill up.
    deadline = time.monotonic() + 60
    while hog.group.oom_kills() == 0 and time.monotonic() < deadline:
        time.sleep(0.5)
    memory_peak = hog.group.peak_memory()
    record(
        "a strategy whose processes allocate together is stopped at its memory, all counted",
        hog.group.oom_kills() > 0 and (memory_peak is None or memory_peak <= SMALL.memory_bytes),
        f"{hog.group.oom_kills()} killed by the kernel, peak {memory_peak}, "
        f"limit {SMALL.memory_bytes}",
    )
    record("the other strategies keep running", healthy.process.poll() is None)
    for running in (bomb, hog, spin):
        running.stop()
    # Its first process is the self-test's own child: reaped here, as the supervisor does.
    for running in (bomb, hog, spin):
        running.process.wait(timeout=10)
    # Killed already; a dozen nodes take a moment to be torn down and reaped by init.
    deadline = time.monotonic() + 10
    while (left := _uid_processes(first + 1)) and time.monotonic() < deadline:
        time.sleep(0.2)
    record(
        "nothing a stopped strategy started survives it",
        not bomb.group.pids() and left == 0,
        f"{len(bomb.group.pids())} in its group, {left} under its uid",
    )
    record(
        "the healthy strategy is still running, its timer firing",
        healthy.process.poll() is None and healthy.wait_for("ALIVE", 30),
    )
    healthy.stop()
    healthy.process.wait(timeout=10)


def secrets_on_disk(cg: Cgroups) -> None:
    token = secrets.token_hex(16)
    hidden = Path("/run/selftest-token")
    hidden.write_text(f"TOKEN={token}\n")
    os.chmod(hidden, 0o644)
    found = sandbox.readable_secret({"SELFTEST_TOKEN": token}, cg)
    record("a secret in a place hosted code cannot see is not reported", found is None, found or "")
    planted = Path("/opt/selftest-planted.txt")
    planted.write_text(f"left behind by the platform: {token}\n")
    os.chmod(planted, 0o644)
    try:
        found = sandbox.readable_secret({"SELFTEST_TOKEN": token}, cg)
    finally:
        planted.unlink()
        hidden.unlink()
    record(
        "a readable file holding a secret refuses hosted mode, named by path, not by value",
        found is not None and str(planted) in found and token not in found,
        found or "",
    )
    found = sandbox.readable_secret(sandbox.secret_values(os.environ), cg)
    record(
        "no file readable by hosted code holds this machine's secrets", found is None, found or ""
    )


def every_child_unprivileged() -> None:
    probe = (
        "import json;"
        "print(json.dumps(dict(l.split(':',1) for l in open('/proc/self/status') if ':' in l)))"
    )
    result = subprocess.run(
        [sys.executable, "-c", probe],
        preexec_fn=lambda: sandbox.drop_to(sandbox.CHILD_UID, sandbox.CHILD_UID),
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    status = json.loads(result.stdout)
    record(
        "a built-in strategy's process runs unprivileged",
        status["Uid"].split()[0] == str(sandbox.CHILD_UID),
        status["Uid"].strip(),
    )
    record("it holds no capability", int(status["CapEff"], 16) == 0, status["CapEff"].strip())
    record("it cannot gain privileges", status["NoNewPrivs"].strip() == "1")


def remote_host_network() -> None:
    """A remote strategy's host: its database through its route, the rest of the world not."""
    upstream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    upstream.bind(("127.0.0.1", 0))
    upstream.listen(4)
    port = upstream.getsockname()[1]

    def echo() -> None:
        conn, _ = upstream.accept()
        with conn:
            conn.sendall(conn.recv(64))

    threading.Thread(target=echo, daemon=True).start()
    net_dir = Path(tempfile.mkdtemp(prefix="remote-", dir="/var/lib"))
    os.chown(net_dir, sandbox.CHILD_UID, sandbox.CHILD_UID)
    route = Route(str(net_dir / "items.sock"), "127.0.0.1", port)
    Tunnel(route).serve()
    os.chown(route.path, sandbox.CHILD_UID, sandbox.CHILD_UID)
    probe = (
        "import os,socket,sys\n"
        "from sunshine.relay import Relay\n"
        "p=Relay(sys.argv[1]+'/items.sock').start()\n"
        "s=socket.create_connection(('127.0.0.1',p),timeout=5);s.sendall(b'ping')\n"
        "print('route', s.recv(64).decode())\n"
        "try:\n"
        f"    socket.create_connection(('127.0.0.1',{port}),timeout=3);print('direct open')\n"
        "except OSError as e:\n"
        "    print('direct refused')\n"
        "try:\n"
        "    socket.create_connection(('1.1.1.1',443),timeout=3);print('world open')\n"
        "except OSError as e:\n"
        "    print('world refused')\n"
    )
    process = subprocess.Popen(
        [sys.executable, "-c", probe, str(net_dir)],
        env={"PATH": "/usr/local/bin:/usr/bin:/bin"},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        preexec_fn=sandbox.enter_net,
    )
    out, _ = process.communicate(timeout=30)
    upstream.close()
    shutil.rmtree(net_dir, ignore_errors=True)
    record("a remote host reaches its database through its route", "route ping" in out, out[-200:])
    record("it cannot reach that database directly", "direct refused" in out)
    record("it cannot reach any other address", "world refused" in out)


def main() -> None:
    cg = Cgroups()
    if "--expect-refusal" in sys.argv:
        reason = cg.setup() or sandbox.probe(cg)
        record("hosted mode refuses where it cannot confine", reason is not None, reason or "")
        sys.exit(0 if reason is not None else 1)
    base = Path(tempfile.mkdtemp(prefix="hosted-", dir="/var/lib"))
    sandbox.HOSTED_BASE = base
    reason = cg.setup() or sandbox.probe(cg)
    record("the confinement is available", reason is None, reason or "")
    if reason is not None:
        sys.exit(1)
    okx = FakeOkx([OPTION])
    every_child_unprivileged()
    run_probe(cg, base, okx)
    limits(cg, base, okx)
    secrets_on_disk(cg)
    remote_host_network()
    okx.close()
    shutil.rmtree(base, ignore_errors=True)
    failed = [name for name, ok, _ in results if not ok]
    print(f"{len(results) - len(failed)} passed, {len(failed)} failed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
