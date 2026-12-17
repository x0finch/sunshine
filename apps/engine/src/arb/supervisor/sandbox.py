"""How the supervisor starts children: every one unprivileged, hosted code also confined.

The supervisor runs as root for one purpose only: to start children under another uid and,
for hosted code, in namespaces of their own. Each child drops to an unprivileged uid before
it runs anything: no capabilities, `no_new_privs` set, so nothing it executes can gain any.

A hosted strategy's own process gets, on top of that:
- a uid of its own, so it cannot signal or trace any other process;
- a network namespace of its own: no interface but its own loopback and no route, so its
  only ways out are the two Unix sockets in its directory (orders to its warden, HTTPS
  through its egress proxy);
- a mount namespace in which `/proc` shows only its own processes and the places that can
  hold another process's files (`/tmp`, `/run`, `/dev/shm`, home directories, every other
  hosted strategy's directory) are empty, and its code is mounted read-only;
- none of the service's own code or files but the platform interface (`sunshine`): the
  directory the service's code is installed from is replaced by one that holds that package
  alone, and the release's contracts are empty. So `import arb` fails there, and
  an approved version is all the code that runs: a platform upgrade cannot change a strategy;
- a control group of its own (`cgroups.py`) bounding the memory and processes of the
  strategy as a whole and its CPU rate, and per-process limits on open files and file size.

Nothing here falls back to a weaker confinement: when the kernel refuses any of it, hosted
mode refuses to start and says why, and other strategies are unaffected.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import errno
import fcntl
import json
import os
import re
import resource
import shlex
import shutil
import socket
import struct
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

import nautilus_trader

import arb
import sunshine
from arb.items.contracts import CONTRACTS

if TYPE_CHECKING:
    from arb.supervisor.cgroups import Cgroups, Group

# What the supervisor drops every child to when it runs as root (the image's `arb` user).
CHILD_UID = int(os.environ.get("SUPERVISOR_CHILD_UID", "10001"))
# Hosted strategies take uids from this range, one per running strategy, never shared.
HOSTED_UID_FIRST = 20000
HOSTED_UID_COUNT = 1000
HOSTED_BASE = Path(os.environ.get("HOSTED_BASE", "/var/lib/sunshine/hosted"))
# Where a hosted strategy finds its directory inside its mount namespace.
SANDBOX = Path("/sandbox")
# Places that may hold another process's files; each is an empty tmpfs inside a hosted
# child. HOSTED_HIDE adds more (the local rehearsal mounts its work directory). A Fly machine
# also mounts its root filesystem's writable layer at /.fly-upper-layer, where every file
# written at run time is reachable again, those in the places above included.
HIDDEN = ("/tmp", "/var/tmp", "/run", "/dev/shm", "/root", "/home", "/.fly-upper-layer")
# Where the service's code is installed from (`uv sync` installs it from /app/src in the
# image), and the platform interface beside it: inside a hosted child that directory holds
# the interface alone.
SOURCE = Path(arb.__file__).resolve().parent.parent
INTERFACE = Path(sunshine.__file__).resolve().parent
# The release's files, empty inside a hosted child like the places above.
PROJECT_FILES = (CONTRACTS.resolve(),)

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
_SIOCGIFFLAGS = 0x8913
_SIOCSIFFLAGS = 0x8914
_IFF_UP = 0x1

_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)


def _check(result: int, what: str) -> None:
    if result != 0:
        err = ctypes.get_errno()
        raise OSError(err, f"{what}: {os.strerror(err)}")


def mount(source: str | None, target: str, fstype: str | None, flags: int, data: str) -> None:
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


def loopback_up() -> None:
    """Bring up `lo` in the calling process's network namespace.

    The framework's venue adapter takes its proxy as a TCP address only, so the hosted
    runner relays 127.0.0.1 to its egress socket. The namespace still has no other
    interface and no route: this loopback reaches only the strategy's own processes.
    """
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        request = struct.pack("16sH14x", b"lo", 0)
        flags = struct.unpack("16sH14x", fcntl.ioctl(s, _SIOCGIFFLAGS, request))[1]
        fcntl.ioctl(s, _SIOCSIFFLAGS, struct.pack("16sH14x", b"lo", flags | _IFF_UP))


@dataclass(frozen=True)
class Limits:
    """Per hosted strategy. Defaults suit one Python strategy; the environment may lower them.

    Memory, processes and CPU are the strategy's as a whole (its control group); a strategy
    over its memory is killed by the kernel, one over its CPU share is slowed, not killed.
    """

    memory_bytes: int = int(os.environ.get("HOSTED_MEMORY_BYTES", str(1 << 30)))
    # Addresses one process may reserve, not memory it may use (the group bounds that). A
    # NautilusTrader node reserves about 1.8 GiB while it uses about 0.15 GiB, measured.
    address_space_bytes: int = int(os.environ.get("HOSTED_ADDRESS_SPACE_BYTES", str(4 << 30)))
    cpu_share: float = float(os.environ.get("HOSTED_CPU_SHARE", "0.5"))
    processes: int = int(os.environ.get("HOSTED_PROCESSES", "32"))
    open_files: int = int(os.environ.get("HOSTED_OPEN_FILES", "256"))
    file_bytes: int = int(os.environ.get("HOSTED_FILE_BYTES", str(16 << 20)))
    tmp_bytes: int = int(os.environ.get("HOSTED_TMP_BYTES", str(16 << 20)))


def _hidden() -> list[str]:
    extra = [p for p in os.environ.get("HOSTED_HIDE", "").split(":") if p]
    # Deepest first: a place inside another is covered before the outer one hides it.
    paths = {os.path.normpath(p) for p in (*HIDDEN, *extra, str(HOSTED_BASE))}
    return sorted(paths, key=lambda p: -p.count("/"))


def project_refusal() -> str | None:
    """Why the service's code cannot be hidden from hosted code on its own; None if it can."""
    if INTERFACE.parent != SOURCE:
        return f"the platform interface ({INTERFACE}) is not installed beside the service's code"
    for name, module in (("NautilusTrader", nautilus_trader), ("the standard library", os)):
        where = Path(str(module.__file__)).resolve()
        if any(where.is_relative_to(p) for p in (SOURCE, *PROJECT_FILES)):
            return f"{name} is installed with the service's code ({where}), so hiding it fails"
    return None


def hide_project(limits: Limits) -> None:
    """In the forked child: the service's code directory replaced by the interface alone.

    NautilusTrader imports a strategy by path in the node's own interpreter and restricts
    nothing of what that module imports, so the mount namespace does.
    """
    # A descriptor of the interface reaches it once the tmpfs below covers its path.
    interface = os.open(INTERFACE, os.O_PATH | os.O_DIRECTORY)
    try:
        flags = _MS_NOSUID | _MS_NODEV | _MS_NOEXEC
        mount("tmpfs", str(SOURCE), "tmpfs", flags, f"size={limits.tmp_bytes},mode=755")
        target = SOURCE / INTERFACE.name
        os.mkdir(target, 0o755)
        mount(f"/proc/self/fd/{interface}", str(target), None, _MS_BIND, "")
        read_only = _MS_BIND | _MS_REMOUNT | _MS_RDONLY | _MS_NOSUID | _MS_NODEV
        mount(None, str(target), None, read_only, "")
    finally:
        os.close(interface)
    for path in PROJECT_FILES:
        if path.is_dir():
            mount("tmpfs", str(path), "tmpfs", flags, f"size={limits.tmp_bytes},mode=755")


def confine(own: Path, uid: int, limits: Limits, group: Group) -> None:
    """Runs in the forked child, as root, before it executes the hosted runner."""
    # First, so everything the child does later, forks included, counts in its group.
    group.join()
    os.unshare(_CLONE_NEWNET | _CLONE_NEWNS | _CLONE_NEWIPC | _CLONE_NEWUTS)
    loopback_up()
    # Nothing mounted here propagates back to the supervisor's view.
    mount(None, "/", None, _MS_REC | _MS_PRIVATE, "")
    mount(str(own), str(SANDBOX), None, _MS_BIND | _MS_REC, "")
    # The code directory becomes a mount point of its own so it can be made read-only.
    mount(str(SANDBOX / "code"), str(SANDBOX / "code"), None, _MS_BIND, "")
    mount(
        None,
        str(SANDBOX / "code"),
        None,
        _MS_BIND | _MS_REMOUNT | _MS_RDONLY | _MS_NOSUID | _MS_NODEV,
        "",
    )
    hide_project(limits)
    for path in _hidden():
        if not os.path.isdir(path):
            continue
        mount(
            "tmpfs",
            path,
            "tmpfs",
            _MS_NOSUID | _MS_NODEV | _MS_NOEXEC,
            f"size={limits.tmp_bytes},mode=1777",
        )
    mount("proc", "/proc", "proc", _MS_NOSUID | _MS_NODEV | _MS_NOEXEC, "hidepid=invisible")
    for which, value in (
        # The group bounds the strategy; these only stop one process from taking all of it.
        (resource.RLIMIT_AS, limits.address_space_bytes),
        (resource.RLIMIT_NPROC, limits.processes),
        (resource.RLIMIT_NOFILE, limits.open_files),
        (resource.RLIMIT_FSIZE, limits.file_bytes),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(which, (value, value))
    os.chdir(str(SANDBOX))
    drop_to(uid, uid)


def probe(cgroups: Cgroups) -> str | None:
    """Why hosted code cannot be confined on this machine, or None when it can.

    Tries the whole confinement in a throwaway child, so a kernel or container that refuses
    any part of it is found before a strategy is started, not after.
    """
    if os.getuid() != 0:
        return "the supervisor is not root, so it cannot start a child under another uid"
    if not hasattr(os, "unshare"):
        return "this Python has no os.unshare"
    refusal = project_refusal()
    if refusal is not None:
        return refusal
    test = HOSTED_BASE / ".probe"
    try:
        group = cgroups.group("probe", Limits().memory_bytes, Limits().processes, 0.1)
    except OSError as e:
        return f"cannot create a control group: {e}"
    # The child reports what refused it through this pipe: subprocess keeps only the type.
    why_r, why_w = os.pipe()

    def confine_or_say(own: Path, uid: int, limits: Limits) -> None:
        try:
            confine(own, uid, limits, group)
        except OSError as e:
            os.write(why_w, str(e).encode()[:300])
            raise

    try:
        lay_out(test, {"files": {"probe.py": ""}}, {}, CHILD_UID, HOSTED_UID_FIRST)
        result = subprocess.run(
            [
                "/bin/sh",
                "-c",
                "cat /proc/self/status; echo ==; ls /proc; echo ==; cat /proc/self/cgroup; "
                f"echo ==; {shlex.quote(sys.executable)} -I -B -c {shlex.quote(IMPORTS)}",
            ],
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
        group.remove()
    if result.returncode != 0:
        return f"a confined test child failed: {result.stderr.strip()[-300:]}"
    head, _, rest = result.stdout.partition("\n==\n")
    listing, _, rest = rest.partition("\n==\n")
    own_groups, _, imports = rest.partition("\n==\n")
    status = dict(line.split(":", 1) for line in head.splitlines() if ":" in line)
    if status.get("Uid", "").split()[:1] != [str(HOSTED_UID_FIRST)]:
        return "the confined test child kept another uid"
    if status.get("NoNewPrivs", "").strip() != "1":
        return "the confined test child could gain privileges"
    if status.get("CapEff", "").strip().strip("0"):
        return "the confined test child kept capabilities"
    if str(os.getpid()) in listing.split():
        return "the confined test child could see other processes"
    if "sunshine-probe" not in own_groups:
        return "the confined test child is not in its control group"
    if imports.strip() != "interface only":
        return f"the confined test child could not import the interface alone: {imports.strip()}"
    return None


# What a confined child can import of the service: the interface, and nothing else.
IMPORTS = (
    "import importlib.util as u\n"
    "found = [m for m in ('sunshine', 'arb') if u.find_spec(m)]\n"
    "print('interface only' if found == ['sunshine'] else f'found {found}')"
)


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


def child_only_dir(path: Path) -> None:
    """A directory only the unprivileged children's uid may enter.

    Remote strategies' hosts keep their sockets there (remote.py); hosted code runs
    under a uid of its own and cannot enter.
    """
    path.mkdir(parents=True, exist_ok=True)
    if os.getuid() == 0:
        os.chown(path, CHILD_UID, CHILD_UID)
    os.chmod(path, 0o700)


def unprivileged_spawn(cmd: Sequence[str], env: Mapping[str, str]) -> subprocess.Popen[bytes]:
    """Every child that is not hosted code: the image's user, no way to gain privileges."""
    gid = CHILD_UID
    return subprocess.Popen(list(cmd), env=dict(env), preexec_fn=lambda: drop_to(CHILD_UID, gid))


def net_spawn(cmd: Sequence[str], env: Mapping[str, str]) -> subprocess.Popen[bytes]:
    """A remote strategy's host: the image's user, in a network namespace of its own.

    Only its network is confined: what it may reach leaves through Unix sockets the
    supervisor set up (`arb.hosted.egress`, `arb.hosted.tunnel`).
    """

    return subprocess.Popen(list(cmd), env=dict(env), preexec_fn=enter_net)


def enter_net() -> None:
    """In the forked child, as root: a network namespace with only loopback, then drop."""
    os.unshare(_CLONE_NEWNET)
    loopback_up()
    drop_to(CHILD_UID, CHILD_UID)


def net_probe() -> str | None:
    """Why this machine cannot give a process a network namespace of its own; None if it can."""
    pid = os.fork()
    if pid == 0:
        try:
            os.unshare(_CLONE_NEWNET)
            loopback_up()
        except BaseException:
            os._exit(1)
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    if os.waitstatus_to_exitcode(status) == 0:
        return None
    return "a network namespace could not be made (needs CAP_SYS_ADMIN and CAP_NET_ADMIN)"


def hosted_spawn(own: Path, uid: int, limits: Limits, group: Group) -> Spawner:
    def spawn(cmd: Sequence[str], env: Mapping[str, str]) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            list(cmd), env=dict(env), preexec_fn=lambda: confine(own, uid, limits, group)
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


# Names of the supervisor's variables that hold a secret; a value shorter than `MIN_SECRET` is
# too common to mean anything when found.
SECRET_NAME = re.compile(r"(KEY|SECRET|TOKEN|PASSWORD|PASSPHRASE|SEED|_URL)$")
PUBLIC_NAME = re.compile(r"PUBLIC_KEY$")
MIN_SECRET = 12
SCAN_MAX_FILES = 200_000
SCAN_MAX_BYTES = 1 << 20
SCAN_SECS = 120


def secret_values(env: Mapping[str, str]) -> dict[str, str]:
    """The secrets the supervisor was started with, by name; a URL's password on its own too."""
    found: dict[str, str] = {}
    for name, value in env.items():
        if not SECRET_NAME.search(name) or PUBLIC_NAME.search(name):
            continue
        if len(value) >= MIN_SECRET:
            found[name] = value
        if name.endswith("_URL"):
            try:
                password = urlsplit(value).password
            except ValueError:
                password = None
            if password and len(password) >= MIN_SECRET:
                found[f"{name} (password)"] = password
    return found


def readable_secret(secrets: Mapping[str, str], cgroups: Cgroups) -> str | None:
    """A file hosted code could read that holds one of `secrets`: where, and whose. Or None.

    The platform a machine runs on may add files of its own. A confined child, under the
    probe's hosted uid (never given to a strategy) and in the mount namespace hosted code
    gets, lists every file it can read; a helper forked from the supervisor under that same
    uid reads each through the child's root (`/proc/<pid>/root`) and looks for the values.
    Names the variable and the path, never the value.
    """
    if not secrets:
        return None
    uid = HOSTED_UID_FIRST
    test = HOSTED_BASE / ".scan"
    lay_out(test, {"files": {"scan.py": ""}}, {}, CHILD_UID, uid)
    group = cgroups.group("scan", Limits().memory_bytes, Limits().processes, 1.0)
    walk = (
        "find / \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o "
        f"-type f -size -{SCAN_MAX_BYTES // 1024 + 1}k -readable -print; echo; read x"
    )
    proc = subprocess.Popen(
        ["/bin/sh", "-c", walk],
        preexec_fn=lambda: confine(test, uid, Limits(), group),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin"},
    )
    values = {name: value.encode() for name, value in secrets.items()}
    answer_r, answer_w = os.pipe()
    try:
        helper = os.fork()
        if helper == 0:
            # Reading another uid's /proc/<pid>/root needs CAP_SYS_PTRACE, which a container
            # may not grant; under the child's own uid it needs nothing.
            message = "the scan failed"
            try:
                os.close(answer_r)
                os.setgroups([])
                os.setresgid(uid, uid, uid)
                os.setresuid(uid, uid, uid)
                assert proc.stdout is not None
                message = _scan(proc.stdout, proc.pid, values) or ""
            except BaseException as e:
                message = f"the scan failed: {type(e).__name__}: {e}"
            finally:
                os.write(answer_w, message.encode()[:1000])
                os._exit(0)
        os.close(answer_w)
        answer = b""
        while chunk := os.read(answer_r, 1000):
            answer += chunk
        os.waitpid(helper, 0)
        return answer.decode(errors="replace") or None
    finally:
        os.close(answer_r)
        proc.kill()
        proc.wait()
        group.remove()
        shutil.rmtree(test, ignore_errors=True)


def _scan(listing: Any, pid: int, values: Mapping[str, bytes]) -> str | None:
    deadline = time.monotonic() + SCAN_SECS
    for count, raw in enumerate(listing, 1):
        path = raw.decode(errors="replace").rstrip("\n")
        if not path:
            return None
        if count > SCAN_MAX_FILES or time.monotonic() > deadline:
            return f"more than {SCAN_MAX_FILES} readable files or {SCAN_SECS}s: not scanned"
        try:
            fd = os.open(f"/proc/{pid}/root{path}", os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            continue
        with os.fdopen(fd, "rb") as f:
            content = f.read(SCAN_MAX_BYTES)
        for name, value in values.items():
            if value in content:
                return f"{path}, readable by hosted code, holds the value of {name}"
    return "the scan ended early"
