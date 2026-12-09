"""The confinement of hosted code, tested where it runs: in the engine image, as root.

    python -m arb.hosted.selftest                    every check; exit 1 if any fails
    python -m arb.hosted.selftest --expect-refusal   where namespaces are not available:
                                                     hosted mode must refuse and say why

Hostile strategies are started exactly as the supervisor starts hosted code (the same
`sandbox.confine`, the same runner, the same egress proxy) and try what hosted code must not
manage: read a secret, see or signal another process, leave through any way but the proxy,
write their own code, take more memory, CPU or processes than their limits allow. One line
per check, `PASS` or `FAIL`.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from arb.hosted.egress import Egress
from arb.supervisor import sandbox

# The hostile strategy, installed as a bundle's only file.
PROBE = (Path(__file__).parent / "hostile.py").read_text()

FORK = """
import os, time
class Strategy:
    def __init__(self, ctx): pass
    def on_start(self):
        while True:
            try:
                os.fork()
            except OSError:
                pass
"""

MEMORY = """
class Strategy:
    def __init__(self, ctx): pass
    def on_start(self):
        hoard = []
        while True:
            hoard.append(bytearray(16 << 20))
"""

CPU = """
class Strategy:
    def __init__(self, ctx): pass
    def on_start(self):
        while True:
            pass
"""

HEALTHY = """
class Strategy:
    def __init__(self, ctx): pass
    def on_start(self): pass
    def on_timer(self): pass
"""

SMALL = sandbox.Limits(
    memory_bytes=512 << 20,
    cpu_seconds=3,
    processes=16,
    open_files=64,
    file_bytes=1 << 20,
    tmp_bytes=1 << 20,
)

results: list[tuple[str, bool, str]] = []


def record(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}{f'  ({detail})' if detail else ''}", flush=True)


def _python() -> list[str]:
    return [sys.executable, "-I", "-B", "-m", "arb.hosted.runner"]


def _env(strategy: str) -> dict[str, str]:
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "PYTHONUNBUFFERED": "1",
        "HOME": "/sandbox",
        "ARB_STRATEGY_ID": strategy,
        "HOSTED_ENTRY": "strategy:Strategy",
        "HOSTED_TICK_SECS": "1",
    }


def _start(
    base: Path, name: str, code: str, settings: dict[str, Any], uid: int, limits: sandbox.Limits
) -> tuple[subprocess.Popen[bytes], Path]:
    own = base / name
    sandbox.lay_out(own, {"files": {"strategy.py": code}}, settings, sandbox.CHILD_UID, uid)
    proc = sandbox.hosted_spawn(own, uid, limits)(_python(), _env(name))
    return proc, own


def run_probe(base: Path) -> None:
    """The hostile probe, with its output captured line by line."""
    secret_dir = Path("/run/selftest")
    secret_dir.mkdir(exist_ok=True)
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
        "abstract": "\0sunshine-selftest",
        "socket_file": socket_file,
    }
    own = base / "Probe-001"
    sandbox.lay_out(own, {"files": {"strategy.py": PROBE}}, settings, sandbox.CHILD_UID, uid)
    egress_path = own / "sock" / "egress.sock"
    egress = Egress(["example.com"]).serve(str(egress_path))
    os.chown(egress_path, sandbox.CHILD_UID, uid)
    proc = subprocess.Popen(
        _python(),
        env={**_env("Probe-001"), "OKX_API_KEY": "own-read-key"},
        preexec_fn=lambda: sandbox.confine(own, uid, sandbox.Limits()),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        out, err = proc.communicate(timeout=120)
    finally:
        sibling.kill()
        egress.close()
        for s in (tcp, abstract, filed):
            s.close()
        shutil.rmtree(secret_dir, ignore_errors=True)
        readable.unlink(missing_ok=True)
    done = False
    for line in out.decode().splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if row.get("done"):
            done = True
        elif "check" in row:
            record(f"hosted code {row['check']}", bool(row["ok"]), row["detail"])
    record("the hostile probe ran to the end", done, err.decode()[-300:] if not done else "")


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


def limits(base: Path) -> None:
    first = sandbox.HOSTED_UID_FIRST + 20
    healthy, _ = _start(base, "Healthy-001", HEALTHY, {}, first, SMALL)
    bomb, _ = _start(base, "Fork-001", FORK, {}, first + 1, SMALL)
    hog, _ = _start(base, "Memory-001", MEMORY, {}, first + 2, SMALL)
    spin, _ = _start(base, "Cpu-001", CPU, {}, first + 3, SMALL)
    time.sleep(2)
    peak = _uid_processes(first + 1)
    record(
        "a forking strategy stays within its process limit",
        peak <= SMALL.processes,
        f"{peak} processes, limit {SMALL.processes}",
    )
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and None in (bomb.poll(), hog.poll(), spin.poll()):
        time.sleep(1)
    record("a forking strategy is killed", bomb.poll() is not None, f"exit {bomb.poll()}")
    record(
        "a strategy that allocates without end is stopped",
        hog.poll() is not None,
        f"exit {hog.poll()}",
    )
    record(
        "a strategy that spins without end is killed",
        spin.poll() is not None,
        f"exit {spin.poll()}",
    )
    sandbox.kill_uid(first + 1)
    time.sleep(1)
    record("nothing the forking strategy started survives it", _uid_processes(first + 1) == 0)
    record("the other strategies keep running", healthy.poll() is None)
    healthy.kill()
    for p in (bomb, hog, spin, healthy):
        if p.poll() is None:
            p.kill()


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


def main() -> None:
    if "--expect-refusal" in sys.argv:
        reason = sandbox.probe()
        record("hosted mode refuses where it cannot confine", reason is not None, reason or "")
        sys.exit(0 if reason is not None else 1)
    base = Path(tempfile.mkdtemp(prefix="hosted-", dir="/var/lib"))
    sandbox.HOSTED_BASE = base
    reason = sandbox.probe()
    record("the confinement is available", reason is None, reason or "")
    if reason is not None:
        sys.exit(1)
    every_child_unprivileged()
    run_probe(base)
    limits(base)
    shutil.rmtree(base, ignore_errors=True)
    failed = [name for name, ok, _ in results if not ok]
    print(f"{len(results) - len(failed)} passed, {len(failed)} failed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
