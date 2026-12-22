"""Submitted packages: which version is current, and whether another could take over."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

import jsonschema

from engine.keys import Keys
from engine.owner import hash_of
from engine.store import Store, Thing

log = logging.getLogger("engine.versions")


# Parsing runs none of the code; in a process of its own it cannot take the engine down either.
PARSE = """
import ast, sys
try:
    ast.parse(sys.stdin.buffer.read())
except (SyntaxError, ValueError) as e:
    print(getattr(e, "lineno", None) or 1)
"""


def syntax_fault(files: Mapping[str, str]) -> str:
    for name, text in files.items():
        if not name.endswith(".py"):
            continue
        try:
            line = subprocess.run(
                [sys.executable, "-I", "-c", PARSE],
                input=text.encode(),
                capture_output=True,
                timeout=10,
                check=True,
            ).stdout.strip()
        except (subprocess.SubprocessError, OSError):
            return f"{name} 读不懂"
        if line:
            return f"{name} 第 {line.decode()} 行有语法错误"
    return ""


def in_range(param: Mapping[str, Any], value: Any) -> bool:
    options = param.get("options")
    if options is not None:
        return any(type(o) is not bool and o == value for o in options)
    if isinstance(param["default"], str):
        return isinstance(value, str) and len(value) <= 80
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    low, high = param.get("min", float("-inf")), param.get("max", float("inf"))
    return bool(low <= value <= high)


def shown_metrics(files: Mapping[str, str]) -> tuple[list[str], dict[str, str] | None]:
    """The metrics a strategy's page draws, and which of them is its funds, in which coin."""
    elements = json.loads(files["ui.json"])["elements"].values()
    props = [(e["type"], e.get("props", {})) for e in elements]
    funds = next((p for kind, p in props if kind == "Funds"), None)
    return (
        [p["metric"] for kind, p in props if kind in ("LineChart", "Funds")],
        None if funds is None else {"metric": funds["metric"], "coin": funds["coin"]},
    )


class Versions:
    def __init__(self, store: Store, contracts: Path, keys: Keys) -> None:
        self._store = store
        self._keys = keys
        schema = json.loads((contracts / "schemas" / "package_manifest.schema.json").read_text())
        self._schema = jsonschema.Draft202012Validator(schema)
        #: What to do once a strategy's version changed; set by the engine.
        self.switched: Callable[[str], None] = lambda strategy: None
        self.submitted: Callable[[str, str, str, str], None] = lambda id, name, author, note: None
        self.withdrawn: Callable[[str, str], None] = lambda package, type_: None

    # Reading.

    def manifest(self, id: str) -> dict[str, Any]:
        package = self._store.package(id)
        assert package is not None
        m: dict[str, Any] = json.loads(package["files"]["manifest.json"])
        if m["type"] == "strategy":
            for name in ("params", "commands", "carries"):
                m.setdefault(name, {})
        return m

    def files(self, id: str) -> dict[str, str]:
        package = self._store.package(id)
        assert package is not None
        return dict(package["files"])

    def things(self, package: str) -> list[Thing]:
        found = (self._store.get("package_version", v) for v in self._store.versions_of(package))
        return [t for t in found if t is not None]

    def current(self, package: str) -> str | None:
        return next((t.id for t in self.things(package) if t.state == "current"), None)

    # Taking a submission.

    def receive(self, p: Mapping[str, Any]) -> None:
        store = self._store
        if hash_of(p["files"]).hex() != p["hash"]:
            log.error("version %s does not match its hash; not taken", p["id"])
            return
        manifest = json.loads(p["files"]["manifest.json"])
        error = jsonschema.exceptions.best_match(self._schema.iter_errors(manifest))
        with store.tx():
            if not store.add_package(p):
                return
            for t in self.things(p["package"]):
                if t.state == "submitted":
                    store.move(t, "NEWER_SUBMITTED")
                    self.report(t)
            data = {
                "package": p["package"],
                "type": manifest.get("type"),
                "result": None,
                "fault": syntax_fault(p["files"]),
            }
            t = store.create("package_version", p["id"], data)
            if error is not None:
                store.move(t, "REJECTED")
                log.error("version %s: %s", p["id"], error.message)
            else:
                self.submitted(
                    p["id"], f"{manifest['name']} 第 {p['n']} 版", p["author"], p["note"]
                )
            self.report(t)

    # What the owner decides on.

    def continues(self, thing: Thing) -> str | None:
        """The own state the strategy would continue in; None when the version cannot say."""
        run = self._store.get("strategy_run", thing.data["package"])
        manifest = self.manifest(thing.id)
        if run is None:
            return str(manifest["states"]["initial"])
        own = run.data["own"]
        if own in manifest["carries"]:
            return str(manifest["carries"][own])
        # A version written before this state cannot map it, but may have had it already.
        if thing.state == "retired" and own in manifest["states"]["labels"]:
            return str(own)
        return None

    def parameters(self, thing: Thing) -> tuple[dict[str, Any], list[str]]:
        """Present values where still in range, defaults for the rest, and which those are."""
        run = self._store.get("strategy_run", thing.data["package"])
        old = {} if run is None else run.data["params"]
        values: dict[str, Any] = {}
        dropped = []
        for name, param in self.manifest(thing.id)["params"].items():
            if name in old and in_range(param, old[name]):
                values[name] = old[name]
            else:
                values[name] = param["default"]
                if name in old:
                    dropped.append(str(param["label"]))
        return values, dropped

    def report(self, thing: Thing) -> None:
        blocked, dropped = thing.data["fault"], list[str]()
        if (
            not blocked
            and thing.data["type"] == "strategy"
            and thing.state in ("submitted", "retired")
        ):
            if self.continues(thing) is None:
                run = self._store.get("strategy_run", thing.data["package"])
                assert run is not None
                blocked = f"它没有说明怎么接着“{run.data['own_label']}”继续，现在不能切换"
            elif why := self._no_venue(thing):
                blocked = why
            _, dropped = self.parameters(thing)
        self._store.report(
            "version",
            {
                "id": thing.id,
                "state": thing.state,
                "blocked": blocked,
                "dropped": dropped,
                "result": thing.data["result"],
            },
        )

    def _no_venue(self, thing: Thing) -> str:
        venue = self.manifest(thing.id)["venue"]
        return "" if self.current(venue) else f"先批准交易所包 {venue}"

    def _venues_changed(self) -> None:
        """Whether a strategy can be approved hangs on its venue."""
        for t in self._store.all("package_version", "submitted", "retired"):
            if t.data["type"] == "strategy":
                self.report(t)

    def report_all(self, package: str) -> None:
        for t in self.things(package):
            if t.state in ("submitted", "retired", "current"):
                self.report(t)

    def decide(
        self, id: str, event: str, hash: str, chosen: Mapping[str, Any] | None = None
    ) -> str:
        """Approves or rolls back, on these keys or those it has. Returns why not, or nothing."""
        store = self._store
        thing, package = store.get("package_version", id), store.package(id)
        if thing is None or package is None:
            return "引擎没有这个版本"
        if package["hash"] != hash:
            return "你看到的内容和引擎收到的不一样，没有批准"
        if thing.state == "current":
            return ""  # Done before a restart cut the answer off, or asked twice.
        if fault := thing.data["fault"]:
            return f"{fault}，不能切换"
        venue = thing.data["type"] == "venue"
        own = None if venue else self.continues(thing)
        if not venue:
            if why := self._no_venue(thing):
                return why
            run = store.get("strategy_run", thing.data["package"])
            if chosen is None:
                chosen = {"trade": None, "read": None} if run is None else run.data["keys"]
            if why := self._keys.problem(self.manifest(id), chosen):
                return why
        with store.tx():
            values = {} if venue else self.parameters(thing)[0]
            guards = {"state_maps": venue or own is not None}
            before = thing.state
            effects = store.move(thing, event, guards)
            if effects is None:
                state = store.machines.label("package_version", before)
                return f"这个版本现在是“{state}”，不能这样做"
            if "tell_owner_missing_state" in effects:
                self.report(thing)
                return "它没有说明怎么接着现在的状态继续，不能切换"
            if "retire_current" in effects:
                self._retire(thing)
            if "switch_run" in effects and not venue:
                assert own is not None
                self._take_over(thing, own, values, chosen or {})
            self.report_all(thing.data["package"])
            self.report(thing)
            if venue:
                self._venues_changed()
        if "switch_run" in effects and not venue:
            self.switched(thing.data["package"])
        return ""

    def _retire(self, by: Thing) -> None:
        for t in self.things(by.data["package"]):
            if t.id != by.id and t.state == "current":
                self._store.move(t, "OTHER_CURRENT")
                self.report(t)
                self.withdrawn(t.data["package"], t.data["type"])

    def _take_over(
        self, thing: Thing, own: str, values: dict[str, Any], chosen: Mapping[str, Any]
    ) -> None:
        store = self._store
        id = thing.data["package"]
        manifest = self.manifest(thing.id)
        changes = {
            "version": thing.id,
            "manifest": manifest,
            "own": own,
            "own_label": manifest["states"]["labels"][own],
            "params": values,
            "keys": {"trade": chosen.get("trade"), "read": chosen.get("read")},
        }
        changes["metrics"], changes["funds"] = shown_metrics(self.files(thing.id))
        #: What it has now, and what it had when this version took over.
        new = {"has": None, "began": None}
        run = store.get("strategy_run", id)
        if run is None:
            store.create(
                "strategy_run",
                id,
                {**changes, "memory": {}, "report": {}, **new, "failures": 0, "todo": []},
            )
            store.create("opens_switch", id, {})
            store.create("strategy_health", id, {})
            return
        if run.data["own"] != own:
            store.record("strategy_own", id, "CARRIED", run.data["own"], own)
        if health := store.get("strategy_health", id):
            store.move(health, "NEW_VERSION")
        # What it has goes on, unless it is counted in another coin now.
        same = changes["funds"] == run.data["funds"]
        run.data.update(changes, failures=0, **({"began": run.data["has"]} if same else new))
        store.save(run)

    def drop(self, id: str, event: str) -> str:
        """Rejects or bans a version. Returns why not, or an empty text."""
        thing = self._store.get("package_version", id)
        if thing is None:
            return "引擎没有这个版本"
        before = thing.state
        with self._store.tx():
            if self._store.move(thing, event) is None:
                label = self._store.machines.label("package_version", before)
                return f"这个版本现在是“{label}”，不能这样做"
            self.report(thing)
        return ""
