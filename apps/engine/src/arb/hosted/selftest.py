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
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from arb.hosted.egress import Egress
from arb.supervisor import sandbox
from arb.supervisor.cgroups import Cgroups, Group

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

# Four processes that each stay under a per-process limit, but not together.
MEMORY = """
import os
class Strategy:
    def __init__(self, ctx): pass
    def on_start(self):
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
    memory_bytes=256 << 20,
    cpu_share=0.2,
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
    cg: Cgroups, base: Path, name: str, code: str, uid: int, limits: sandbox.Limits
) -> tuple[subprocess.Popen[bytes], Group]:
    own = base / name
    sandbox.lay_out(own, {"files": {"strategy.py": code}}, {}, sandbox.CHILD_UID, uid)
    group = cg.group(name, limits.memory_bytes, limits.processes, limits.cpu_share)
    proc = sandbox.hosted_spawn(own, uid, limits, group)(_python(), _env(name))
    return proc, group


def _cpu_seconds(pid: int) -> float:
    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")


def run_probe(cg: Cgroups, base: Path) -> None:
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
    limits = sandbox.Limits()
    group = cg.group("Probe-001", limits.memory_bytes, limits.processes, limits.cpu_share)
    proc = subprocess.Popen(
        _python(),
        env={**_env("Probe-001"), "OKX_API_KEY": "own-read-key"},
        preexec_fn=lambda: sandbox.confine(own, uid, sandbox.Limits(), group),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        out, err = proc.communicate(timeout=120)
    finally:
        group.remove()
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


def limits(cg: Cgroups, base: Path) -> None:
    first = sandbox.HOSTED_UID_FIRST + 20
    healthy, healthy_group = _start(cg, base, "Healthy-001", HEALTHY, first, SMALL)
    bomb, bomb_group = _start(cg, base, "Fork-001", FORK, first + 1, SMALL)
    hog, hog_group = _start(cg, base, "Memory-001", MEMORY, first + 2, SMALL)
    spin, spin_group = _start(cg, base, "Cpu-001", CPU, first + 3, SMALL)
    time.sleep(3)
    peak = 0
    for _ in range(20):
        peak = max(peak, len(bomb_group.pids()))
        time.sleep(0.1)
    record(
        "a forking strategy stays within its process limit, all its processes counted",
        0 < peak <= SMALL.processes,
        f"{peak} processes, limit {SMALL.processes}",
    )
    before, started = _cpu_seconds(spin.pid), time.monotonic()
    time.sleep(4)
    used, elapsed = _cpu_seconds(spin.pid) - before, time.monotonic() - started
    record(
        "a strategy that spins is held to its CPU share and not killed",
        spin.poll() is None and used <= SMALL.cpu_share * elapsed * 1.5,
        f"{used:.2f}s of CPU in {elapsed:.1f}s, share {SMALL.cpu_share}",
    )
    record("the kernel throttles it", spin_group.throttled() > 0, f"{spin_group.throttled()}")
    record(
        "a forking strategy is held to its CPU share too",
        bomb_group.throttled() > 0,
        f"{bomb_group.throttled()}",
    )
    memory_peak = hog_group.peak_memory()
    record(
        "a strategy whose processes allocate together is stopped at its memory, all counted",
        hog_group.oom_kills() > 0 and (memory_peak is None or memory_peak <= SMALL.memory_bytes),
        f"{hog_group.oom_kills()} killed by the kernel, peak {memory_peak}, "
        f"limit {SMALL.memory_bytes}",
    )
    record("the other strategies keep running", healthy.poll() is None)
    for group in (bomb_group, hog_group, spin_group):
        group.remove()
    # Its first process is the self-test's own child: reaped here, as the supervisor does.
    for p in (bomb, hog, spin):
        p.wait(timeout=10)
    time.sleep(0.5)
    record(
        "nothing a stopped strategy started survives it",
        not bomb_group.pids() and _uid_processes(first + 1) == 0,
    )
    record("the healthy strategy is still running", healthy.poll() is None)
    healthy_group.remove()
    healthy.wait(timeout=10)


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
    every_child_unprivileged()
    run_probe(cg, base)
    limits(cg, base)
    secrets_on_disk(cg)
    shutil.rmtree(base, ignore_errors=True)
    failed = [name for name, ok, _ in results if not ok]
    print(f"{len(results) - len(failed)} passed, {len(failed)} failed", flush=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
