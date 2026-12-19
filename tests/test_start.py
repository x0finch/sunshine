from __future__ import annotations

import os
import pwd
import sys
from pathlib import Path

import pytest

from arb.runtime import start


@pytest.fixture
def calls(monkeypatch: pytest.MonkeyPatch) -> list[tuple[object, ...]]:
    recorded: list[tuple[object, ...]] = []
    monkeypatch.setattr(os, "execvp", lambda f, a: recorded.append(("exec", f, tuple(a))))
    monkeypatch.setattr(os, "chown", lambda p, u, g: recorded.append(("chown", Path(p), u, g)))
    for name in ("setgroups", "setgid", "setuid"):
        monkeypatch.setattr(os, name, lambda v, n=name: recorded.append((n, v)))
    user = pwd.struct_passwd(("arb", "x", 10001, 10002, "", "/home/arb", "/bin/sh"))
    monkeypatch.setattr(pwd, "getpwnam", lambda _: user)
    return recorded


def test_root_hands_the_database_directory_over_then_drops(
    calls: list[tuple[object, ...]], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "geteuid", lambda: 0)
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "sunshine.db-wal").touch()
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "data" / "sunshine.db"))

    start.main([])

    assert calls == [
        ("chown", tmp_path / "data", 10001, 10002),
        ("chown", tmp_path / "data" / "sunshine.db-wal", 10001, 10002),
        ("setgroups", []),
        ("setgid", 10002),
        ("setuid", 10001),
        ("exec", sys.executable, (sys.executable, "-m", "arb.main")),
    ]


def test_without_root_it_only_runs_the_module(
    calls: list[tuple[object, ...]], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "geteuid", lambda: 10001)
    monkeypatch.setenv("DATABASE_PATH", "/nonexistent/sunshine.db")

    start.main(["arb.cli", "state"])

    assert calls == [("exec", sys.executable, (sys.executable, "-m", "arb.cli", "state"))]
