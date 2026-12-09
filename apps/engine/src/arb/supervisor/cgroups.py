"""One control group per hosted strategy: its memory, processes and CPU rate, counted together.

Resource limits (`setrlimit`) bound one process each, so a strategy that forks could still
take N times as much. A control group bounds the strategy as a whole: `memory.max` and
`pids.max` over every process it starts, and a CPU rate (`cpu.max`) instead of a total, so a
healthy strategy is slowed, never killed, by the CPU it uses.

Both cgroup versions are handled, because a container may see either: version 2 (one
hierarchy, Fly Machines) and version 1 (one hierarchy per controller, Docker on older hosts).
The supervisor mounts the hierarchies it needs where only it can see them and creates the
strategies' groups below its own group, so a container's own limits still hold above them.
Where this is not possible, `setup` says why and hosted mode refuses: there is no weaker
fallback.

No maintained Python library covers both versions (`cgroupspy` is version 1 only and no
longer maintained), and what is needed is a few files written in each group.
"""

from __future__ import annotations

import contextlib
import os
import signal
import time
from dataclasses import dataclass
from pathlib import Path

from arb.supervisor.sandbox import mount

MOUNTS = Path(os.environ.get("HOSTED_CGROUP_MOUNTS", "/run/sunshine/cgroup"))
CONTROLLERS = ("memory", "pids", "cpu")
PERIOD_US = 100_000
PREFIX = "sunshine-"


def _write(path: Path, value: str) -> None:
    with open(path, "w") as f:
        f.write(value)


def _read(path: Path) -> str:
    try:
        return path.read_text()
    except OSError:
        return ""


def _field(text: str, name: str) -> int:
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] == name:
            return int(parts[1])
    return 0


@dataclass(frozen=True)
class Group:
    """A strategy's group: in version 2 one directory, in version 1 one per controller."""

    version: int
    dirs: dict[str, Path]

    def join(self) -> None:
        """Move the calling process into the group (`0` names the writer)."""
        for d in set(self.dirs.values()):
            _write(d / "cgroup.procs", "0")

    def pids(self) -> set[int]:
        found: set[int] = set()
        for d in set(self.dirs.values()):
            found |= {int(p) for p in _read(d / "cgroup.procs").split()}
        return found

    def _dir(self, controller: str) -> Path:
        return self.dirs[controller if self.version == 1 else ""]

    def oom_kills(self) -> int:
        d = self._dir("memory")
        events = "memory.events" if self.version == 2 else "memory.oom_control"
        return _field(_read(d / events), "oom_kill")

    def peak_memory(self) -> int | None:
        d = self._dir("memory")
        name = "memory.peak" if self.version == 2 else "memory.max_usage_in_bytes"
        text = _read(d / name).strip()
        return int(text) if text.isdigit() else None

    def throttled(self) -> int:
        return _field(_read(self._dir("cpu") / "cpu.stat"), "nr_throttled")

    def remove(self) -> None:
        """Kill everything in the group, then remove it."""
        # No process in it may fork any more: one that forks while the others die survives.
        pids_dir = self.dirs.get("pids" if self.version == 1 else "")
        if pids_dir is not None:
            with contextlib.suppress(OSError):
                _write(pids_dir / "pids.max", "0")
        for _ in range(100):
            pids = self.pids()
            if not pids:
                break
            for pid in pids:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(pid, signal.SIGKILL)
            time.sleep(0.05)
        for d in set(self.dirs.values()):
            for _ in range(50):
                try:
                    d.rmdir()
                    break
                except FileNotFoundError:
                    break
                except OSError:
                    time.sleep(0.05)


class Cgroups:
    def __init__(self, mounts: Path = MOUNTS) -> None:
        self._mounts = mounts
        self.version = 0
        # Where the supervisor's own group is, per controller ("" in version 2).
        self._roots: dict[str, Path] = {}

    def setup(self) -> str | None:
        """Mount and prepare the hierarchies; why it cannot be done, or None."""
        if os.getuid() != 0:
            return "control groups need the supervisor to run as root"
        try:
            own = _own_groups()
            if all(c in own for c in CONTROLLERS):
                return self._setup_v1(own)
            if "" in own:
                return self._setup_v2(own[""])
            return "no control group hierarchy holds memory, pids and cpu"
        except OSError as e:
            return f"control groups: {e}"

    def _setup_v1(self, own: dict[str, tuple[str, str]]) -> str | None:
        for controller in CONTROLLERS:
            options, path = own[controller]
            target = self._mounts / options
            target.mkdir(parents=True, exist_ok=True)
            if not os.path.ismount(target):
                # A hierarchy mounts again only with its exact set of controllers.
                mount("cgroup", str(target), "cgroup", 0, options)
            root = target / path.lstrip("/")
            if not root.is_dir():
                return f"{controller}: the supervisor's group {path} is not visible"
            self._roots[controller] = root
        self.version = 1
        return None

    def _setup_v2(self, own: tuple[str, str]) -> str | None:
        target = self._mounts / "unified"
        target.mkdir(parents=True, exist_ok=True)
        if not os.path.ismount(target):
            mount("cgroup2", str(target), "cgroup2", 0, "")
        root = target / own[1].lstrip("/")
        available = _read(root / "cgroup.controllers").split()
        missing = [c for c in CONTROLLERS if c not in available]
        if missing:
            return f"the supervisor's group lacks the {', '.join(missing)} controller"
        if (root / "cgroup.type").exists():
            # A group with processes may not hand controllers to its children: the
            # supervisor and everything already running move to a leaf of their own. Only the
            # host's root group has no cgroup.type; in a container's cgroup namespace its own
            # group reads as "/" and is still bound by that rule.
            leaf = root / f"{PREFIX}supervisor"
            leaf.mkdir(exist_ok=True)
            for pid in _read(root / "cgroup.procs").split():
                try:
                    _write(leaf / "cgroup.procs", pid)
                except OSError:
                    continue
        _write(root / "cgroup.subtree_control", " ".join(f"+{c}" for c in CONTROLLERS))
        self._roots[""] = root
        self.version = 2
        return None

    def group(self, name: str, memory_bytes: int, processes: int, cpu_share: float) -> Group:
        """A fresh group for one strategy, its limits set before anything joins it."""
        quota = max(1000, int(cpu_share * PERIOD_US))
        dirs = {c: root / f"{PREFIX}{name}" for c, root in self._roots.items()}
        # Left behind by a supervisor that ended before it could remove the group.
        left = {c: d for c, d in dirs.items() if d.exists()}
        if left:
            Group(self.version, left).remove()
        for d in dirs.values():
            d.mkdir()
        if self.version == 2:
            d = dirs[""]
            _write(d / "memory.max", str(memory_bytes))
            if (d / "memory.swap.max").exists():
                _write(d / "memory.swap.max", "0")
            _write(d / "pids.max", str(processes))
            _write(d / "cpu.max", f"{quota} {PERIOD_US}")
        else:
            _write(dirs["memory"] / "memory.limit_in_bytes", str(memory_bytes))
            if (dirs["memory"] / "memory.memsw.limit_in_bytes").exists():
                _write(dirs["memory"] / "memory.memsw.limit_in_bytes", str(memory_bytes))
            _write(dirs["pids"] / "pids.max", str(processes))
            _write(dirs["cpu"] / "cpu.cfs_period_us", str(PERIOD_US))
            _write(dirs["cpu"] / "cpu.cfs_quota_us", str(quota))
        return Group(self.version, dirs)


def _own_groups() -> dict[str, tuple[str, str]]:
    """The supervisor's group per controller: name -> (the hierarchy's controllers, path)."""
    groups: dict[str, tuple[str, str]] = {}
    for line in Path("/proc/self/cgroup").read_text().splitlines():
        _, controllers, path = line.split(":", 2)
        if controllers == "":
            groups[""] = ("", path)
            continue
        for c in controllers.split(","):
            groups[c] = (controllers, path)
    return groups
