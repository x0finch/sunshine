"""Package code runs under a uid of its own, with no network, no other process in sight and no
file but Python, the installed libraries and its own read-only code.

The engine runs as root for this alone. Nothing falls back to a weaker confinement: when the
kernel refuses any part, the child does not start and the package does not run.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import os
import resource
import sys
from pathlib import Path

SANDBOX = Path("/sandbox")
FIRST_UID = 20001
# Places that may hold another process's files. A Fly machine also mounts its root filesystem's
# writable layer at /.fly-upper-layer, where every file written at run time is in reach again.
HIDDEN = ("/tmp", "/var", "/run", "/dev/shm", "/root", "/home", "/srv", "/.fly-upper-layer")
MEMORY_BYTES = int(os.environ.get("PACKAGE_MEMORY_BYTES", str(1 << 30)))

_NEWNS, _NEWUTS, _NEWIPC, _NEWNET = 0x00020000, 0x04000000, 0x08000000, 0x40000000
_RDONLY, _NOSUID, _NODEV, _NOEXEC, _REMOUNT, _BIND, _REC = 1, 2, 4, 8, 32, 4096, 16384
_PRIVATE = 1 << 18
_NO_NEW_PRIVS = 38
_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)


def _check(result: int, what: str) -> None:
    if result != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{what}: {os.strerror(err)}")


def _mount(source: str | None, target: str, kind: str | None, flags: int, data: str = "") -> None:
    args = [None if v is None else v.encode() for v in (source, target, kind)]
    _check(_libc.mount(*args, ctypes.c_ulong(flags), data.encode() or None), f"mount {target}")


def _bind(source: str, target: str) -> None:
    os.makedirs(target, exist_ok=True)
    _mount(source, target, None, _BIND | _REC)
    _mount(None, target, None, _BIND | _REMOUNT | _RDONLY | _NOSUID | _NODEV)


def libraries() -> list[str]:
    """Where Python and the installed libraries are."""
    import nautilus_trader

    site = str(Path(nautilus_trader.__file__).resolve().parents[1])
    return sorted({os.path.realpath(sys.base_prefix), site})


def hidden(own: list[Path]) -> list[str]:
    """`own` is what only this engine has: its code, contracts and data."""
    paths = {os.path.realpath(p) for p in (*HIDDEN, *map(str, own))}
    # Outermost first, so a place inside another is simply gone with it.
    return sorted(p for p in paths if os.path.isdir(p))


def confine(code: Path, uid: int, hide: list[str], keep: list[str]) -> None:
    """Runs in the forked child, as root, before it executes Python. Raises on any refusal."""
    os.unshare(_NEWNS | _NEWNET | _NEWIPC | _NEWUTS)
    _mount(None, "/", None, _REC | _PRIVATE)
    _bind(str(code), str(SANDBOX))
    # Reached by descriptor once an empty directory covers the way to them.
    held = [(p, os.open(p, os.O_PATH | os.O_DIRECTORY)) for p in keep]
    for path in hide:
        if os.path.isdir(path):
            _mount("tmpfs", path, "tmpfs", _NOSUID | _NODEV, "size=16m,mode=755")
    for path, fd in held:
        if any(path == h or path.startswith(h + "/") for h in hide):
            _bind(f"/proc/self/fd/{fd}", path)
        os.close(fd)
    _mount("proc", "/proc", "proc", _NOSUID | _NODEV | _NOEXEC, "hidepid=invisible")
    for which, value in (
        (resource.RLIMIT_DATA, MEMORY_BYTES),
        (resource.RLIMIT_NPROC, 32),
        (resource.RLIMIT_NOFILE, 256),
        (resource.RLIMIT_FSIZE, 16 << 20),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(which, (value, value))
    os.nice(5)
    os.chdir(SANDBOX)
    os.setgroups([])
    os.setresgid(uid, uid, uid)
    os.setresuid(uid, uid, uid)
    _check(_libc.prctl(_NO_NEW_PRIVS, 1, 0, 0, 0), "no_new_privs")
