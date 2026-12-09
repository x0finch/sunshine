"""How the supervisor starts children: every one unprivileged, hosted code also confined.

The supervisor runs as root for one purpose only: to start children under another uid and,
for hosted code, in namespaces of their own. Each child drops to an unprivileged uid before
it runs anything: no capabilities, `no_new_privs` set, so nothing it executes can gain any.

A hosted strategy's own process gets, on top of that:
- a uid of its own, so it cannot signal or trace any other process;
- an empty network namespace: no interface but a loopback that is down, so its only ways
  out are the two Unix sockets in its directory (orders to its warden, HTTPS through its
  egress proxy);
- a mount namespace in which `/proc` shows only its own processes and the places that can
  hold another process's files (`/tmp`, `/run`, `/dev/shm`, home directories, every other
  hosted strategy's directory) are empty, and its code is mounted read-only;
- resource limits on memory, CPU time, processes, open files and file size.

Nothing here falls back to a weaker confinement: when the kernel refuses any of it, hosted
mode refuses to start and says why, and other strategies are unaffected.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import errno
import json
import os
import resource
import shutil
import subprocess
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# What the supervisor drops every child to when it runs as root (the image's `arb` user).
CHILD_UID = int(os.environ.get("SUPERVISOR_CHILD_UID", "10001"))
# Hosted strategies take uids from this range, one per running strategy, never shared.
HOSTED_UID_FIRST = 20000
HOSTED_UID_COUNT = 1000
HOSTED_BASE = Path(os.environ.get("HOSTED_BASE", "/var/lib/sunshine/hosted"))
# Where a hosted strategy finds its directory inside its mount namespace.
SANDBOX = Path("/sandbox")
# Places that may hold another process's files; each is an empty tmpfs inside a hosted
# child. HOSTED_HIDE adds more (the local rehearsal mounts its work directory).
HIDDEN = ("/tmp", "/var/tmp", "/run", "/dev/shm", "/root", "/home")

_CLONE_NEWNS = 0x00020000
_CLONE_NEWUTS = 0x04000000
_CLONE_NEWIPC = 0x08000000
_CLONE_NEWNET = 0x40000000
_MS_RDONLY = 1
_MS_NOSUID = 2
_MS_NODEV = 4
_MS_NOEXEC = 8
_MS_REMOUNT = 32
_MS_BIND = 4096
_MS_REC = 16384
_MS_PRIVATE = 1 << 18
_PR_SET_NO_NEW_PRIVS = 38

_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)


def _check(result: int, what: str) -> None:
    if result != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{what}: {os.strerror(err)}")


def _mount(source: str | None, target: str, fstype: str | None, flags: int, data: str) -> None:
    _check(
        _libc.mount(
            None if source is None else source.encode(),
            target.encode(),
            None if fstype is None else fstype.encode(),
            ctypes.c_ulong(flags),
            data.encode() if data else None,
        ),
        f"mount {target}",
    )


def no_new_privs() -> None:
    _check(_libc.prctl(_PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")


def drop_to(uid: int, gid: int) -> None:
    """For good: real, effective and saved ids, no supplementary groups, no capabilities."""
    if os.getuid() == 0:
        os.setgroups([])
        os.setresgid(gid, gid, gid)
        os.setresuid(uid, uid, uid)
    no_new_privs()


@dataclass(frozen=True)
class Limits:
    """Per hosted child. Defaults suit one Python strategy; the environment may lower them."""

    memory_bytes: int = int(os.environ.get("HOSTED_MEMORY_BYTES", str(1 << 30)))
    cpu_seconds: int = int(os.environ.get("HOSTED_CPU_SECONDS", "21600"))
    processes: int = int(os.environ.get("HOSTED_PROCESSES", "32"))
    open_files: int = int(os.environ.get("HOSTED_OPEN_FILES", "256"))
    file_bytes: int = int(os.environ.get("HOSTED_FILE_BYTES", str(16 << 20)))
    tmp_bytes: int = int(os.environ.get("HOSTED_TMP_BYTES", str(16 << 20)))


def _hidden() -> list[str]:
    extra = [p for p in os.environ.get("HOSTED_HIDE", "").split(":") if p]
    # Deepest first: a place inside another is covered before the outer one hides it.
    paths = {os.path.normpath(p) for p in (*HIDDEN, *extra, str(HOSTED_BASE))}
    return sorted(paths, key=lambda p: -p.count("/"))


def confine(own: Path, uid: int, limits: Limits) -> None:
    """Runs in the forked child, as root, before it executes the hosted runner."""
    os.unshare(_CLONE_NEWNET | _CLONE_NEWNS | _CLONE_NEWIPC | _CLONE_NEWUTS)
    # Nothing mounted here propagates back to the supervisor's view.
    _mount(None, "/", None, _MS_REC | _MS_PRIVATE, "")
    _mount(str(own), str(SANDBOX), None, _MS_BIND | _MS_REC, "")
    # The code directory becomes a mount point of its own so it can be made read-only.
    _mount(str(SANDBOX / "code"), str(SANDBOX / "code"), None, _MS_BIND, "")
    _mount(
        None,
        str(SANDBOX / "code"),
        None,
        _MS_BIND | _MS_REMOUNT | _MS_RDONLY | _MS_NOSUID | _MS_NODEV,
        "",
    )
    for path in _hidden():
        if not os.path.isdir(path):
            continue
        _mount(
            "tmpfs",
            path,
            "tmpfs",
            _MS_NOSUID | _MS_NODEV | _MS_NOEXEC,
            f"size={limits.tmp_bytes},mode=1777",
        )
    _mount("proc", "/proc", "proc", _MS_NOSUID | _MS_NODEV | _MS_NOEXEC, "hidepid=invisible")
    for which, value in (
        (resource.RLIMIT_AS, limits.memory_bytes),
        (resource.RLIMIT_CPU, limits.cpu_seconds),
        # Counted per uid: the hosted uid is this strategy's alone.
        (resource.RLIMIT_NPROC, limits.processes),
        (resource.RLIMIT_NOFILE, limits.open_files),
        (resource.RLIMIT_FSIZE, limits.file_bytes),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(which, (value, value))
    os.chdir(str(SANDBOX))
    drop_to(uid, uid)


def probe() -> str | None:
    """Why hosted code cannot be confined on this machine, or None when it can.

    Tries the whole confinement in a throwaway child, so a kernel or container that refuses
    any part of it is found before a strategy is started, not after.
    """
    if os.getuid() != 0:
        return "the supervisor is not root, so it cannot start a child under another uid"
    if not hasattr(os, "unshare"):
        return "this Python has no os.unshare"
    test = HOSTED_BASE / ".probe"
    # The child reports what refused it through this pipe: subprocess keeps only the type.
    why_r, why_w = os.pipe()

    def confine_or_say(own: Path, uid: int, limits: Limits) -> None:
        try:
            confine(own, uid, limits)
        except OSError as e:
            os.write(why_w, str(e).encode()[:300])
            raise

    try:
        lay_out(test, {"files": {"probe.py": ""}}, {}, CHILD_UID, HOSTED_UID_FIRST)
        result = subprocess.run(
            ["/bin/sh", "-c", "cat /proc/self/status; echo ==; ls /proc"],
            preexec_fn=lambda: confine_or_say(test, HOSTED_UID_FIRST, Limits()),
            capture_output=True,
            text=True,
            timeout=20,
            env={"PATH": "/usr/bin:/bin"},
        )
    except subprocess.SubprocessError as e:
        os.close(why_w)
        why_w = -1
        why = os.read(why_r, 300).decode(errors="replace")
        return f"a confined test child failed to start: {why or e}"
    except OSError as e:
        return f"cannot prepare the hosted directory: {e}"
    finally:
        for fd in (why_r, why_w):
            if fd >= 0:
                os.close(fd)
        shutil.rmtree(test, ignore_errors=True)
    if result.returncode != 0:
        return f"a confined test child failed: {result.stderr.strip()[-300:]}"
    head, _, listing = result.stdout.partition("\n==\n")
    status = dict(line.split(":", 1) for line in head.splitlines() if ":" in line)
    if status.get("Uid", "").split()[:1] != [str(HOSTED_UID_FIRST)]:
        return "the confined test child kept another uid"
    if status.get("NoNewPrivs", "").strip() != "1":
        return "the confined test child could gain privileges"
    if status.get("CapEff", "").strip().strip("0"):
        return "the confined test child kept capabilities"
    if str(os.getpid()) in listing.split():
        return "the confined test child could see other processes"
    return None


def lay_out(
    own: Path, bundle: Mapping[str, Any], settings: Mapping[str, Any], owner: int, group: int
) -> None:
    """A hosted strategy's directory: its code and settings read-only, its sockets beside.

    The code is owned by root and only readable by others. The socket directory belongs to
    the warden's uid with the hosted uid as group, so the hosted code may connect to the
    sockets the warden and the egress proxy create there and do nothing else in it.
    """
    if own.exists():
        shutil.rmtree(own)
    code = own / "code"
    sock = own / "sock"
    code.mkdir(parents=True, mode=0o755)
    os.chmod(own, 0o755)
    for path, text in bundle["files"].items():
        target = (code / path).resolve()
        if not target.is_relative_to(code.resolve()):
            raise ValueError(f"bundle path {path} leaves the code directory")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
        target.write_text(text)
        os.chmod(target, 0o644)
    (own / "settings.json").write_text(json.dumps(dict(settings)))
    os.chmod(own / "settings.json", 0o644)
    sock.mkdir(mode=0o750)
    if os.getuid() == 0:
        os.chown(sock, owner, group)
    os.chmod(sock, 0o2750)


class UidPool:
    """Hosted uids in use; one is never given to two running strategies."""

    def __init__(self) -> None:
        self._taken: dict[str, int] = {}

    def take(self, strategy: str) -> int:
        if strategy in self._taken:
            return self._taken[strategy]
        used = set(self._taken.values())
        for uid in range(HOSTED_UID_FIRST + 1, HOSTED_UID_FIRST + HOSTED_UID_COUNT):
            if uid not in used:
                self._taken[strategy] = uid
                return uid
        raise RuntimeError("no hosted uid left")

    def taken(self, strategy: str) -> int | None:
        return self._taken.get(strategy)

    def give_back(self, strategy: str) -> None:
        self._taken.pop(strategy, None)


Spawner = Callable[[Sequence[str], Mapping[str, str]], subprocess.Popen[bytes]]


def unprivileged_spawn(cmd: Sequence[str], env: Mapping[str, str]) -> subprocess.Popen[bytes]:
    """Every child that is not hosted code: the image's user, no way to gain privileges."""
    gid = CHILD_UID
    return subprocess.Popen(list(cmd), env=dict(env), preexec_fn=lambda: drop_to(CHILD_UID, gid))


def hosted_spawn(own: Path, uid: int, limits: Limits) -> Spawner:
    def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            list(cmd), env=dict(env), preexec_fn=lambda: confine(own, uid, limits)
        )

    return spawn


def kill_uid(uid: int) -> None:
    """Whatever the hosted code left behind when its process ended (it may have forked)."""
    if os.getuid() != 0:
        return
    pid = os.fork()
    if pid == 0:
        try:
            os.setresuid(uid, uid, uid)
            # A process may fork while the others are killed, so repeat until none is left.
            for _ in range(1000):
                os.kill(-1, 9)
        except OSError as e:
            os._exit(0 if e.errno == errno.ESRCH else 1)
        os._exit(1)
    os.waitpid(pid, 0)
