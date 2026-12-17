"""A data source: hosted code that only reads and reports, and never places an order."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

import sunshine
from sunshine import source as runner


def test_the_runner_and_what_a_source_imports_load_without_the_framework(tmp_path: Path) -> None:
    (tmp_path / "rates.py").write_text(
        "import sunshine\n"
        "from sunshine.commands import Button, Command, Reply, utc\n\n\n"
        "class Rates:\n"
        "    INTERFACE_VERSION = 3\n\n"
        "    def __init__(self, settings):\n"
        "        self.settings = settings\n\n"
        "    def read(self):\n"
        "        return {'version': 1, 'summary': self.settings['asset']}\n"
    )
    program = (
        "import sys\n"
        # An import of the framework, by anything the runner loads, fails from here on.
        "sys.modules['nautilus_trader'] = None\n"
        f"sys.path.append({str(tmp_path)!r})\n"
        "from sunshine import source\n"
        "built = source.load_source('rates:Rates', {'asset': 'BTC'})\n"
        "print(built.read()['summary'], source.loop(built, 60).panel())\n"
        "loaded = sorted(m for m in sys.modules if m.split('.')[0] in ('nautilus_trader', 'arb'))\n"
        "print(loaded)\n"
    )
    done = subprocess.run([sys.executable, "-c", program], capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    assert done.stdout.splitlines() == [
        "BTC {'defaults': [], 'commands': []}",
        # Only the entry this test planted; `sunshine` never imports the service either.
        "['nautilus_trader']",
    ]


def test_a_source_written_for_a_newer_interface_or_without_read_does_not_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "newer_source.py").write_text(
        "class Newer:\n"
        "    INTERFACE_VERSION = 4\n\n"
        "    def __init__(self, settings):\n        pass\n\n"
        "    def read(self):\n        return {}\n\n\n"
        "class Mute:\n"
        "    def __init__(self, settings):\n        pass\n"
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    assert sunshine.INTERFACE_VERSION == 3
    with pytest.raises(SystemExit, match="written for platform interface 4; this one is 3"):
        runner.load_source("newer_source:Newer", {})
    with pytest.raises(SystemExit, match="is not a data source: it has no read"):
        runner.load_source("newer_source:Mute", {})
