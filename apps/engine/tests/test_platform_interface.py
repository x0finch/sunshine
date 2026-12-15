"""A platform upgrade never stops an approved strategy starting: what the interface offered to
a bundle a human approved is still importable, even once the platform no longer uses it."""

from __future__ import annotations

import subprocess

from sunshine.commands import Command, Commands


def test_a_bundle_approved_with_status_lines_still_imports_and_declares_its_panel() -> None:
    # The import line of the sma_strike template approved before #92.
    namespace: dict[str, object] = {}
    exec("from sunshine.commands import Button, Command, Reply, Status", namespace)
    status = namespace["Status"]

    class Approved:
        def commands(self) -> list[Command]:
            return []

        def status_lines(self) -> list[object]:
            return [status(label="下一次决策", text="09:00")]  # type: ignore[operator]

    panel = Commands(strategy=Approved()).panel()
    assert "status" not in panel


def test_every_interface_name_a_shipped_template_ever_imported_is_still_there() -> None:
    shown = subprocess.run(
        ["git", "log", "-p", "--format=", "--", "templates", "../../contracts/templates"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    imported: set[tuple[str, str]] = set()
    for line in shown.splitlines():
        code = line[1:].strip().replace("\\n", "\n")
        for part in code.split("\n"):
            part = part.strip().strip('"').strip()
            if part.startswith("from sunshine") and " import " in part:
                module, names = part[len("from ") :].split(" import ", 1)
                for name in names.strip("() ").split(","):
                    name = name.split(" as ")[0].strip()
                    if name.isidentifier():
                        imported.add((module.strip(), name))
    assert imported, "no template import was found in the history"
    missing = []
    for module, name in sorted(imported):
        found = __import__(module, fromlist=[name])
        if not hasattr(found, name):
            missing.append(f"{module}.{name}")
    assert missing == []
