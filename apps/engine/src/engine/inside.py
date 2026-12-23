"""Runs inside a package's process, with the package and nothing else of the platform.

Lines of JSON on the first standard streams; what the package prints goes to its log. What a
strategy does during one call is handed over with the call's answer, so the engine stores all
of it or none.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import traceback
from datetime import datetime
from typing import Any

_in = os.fdopen(os.dup(0), "r", encoding="utf-8")
_out = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.dup2(2, 1)


def _say(message: dict[str, Any]) -> None:
    _out.write(json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n")
    _out.flush()


class Refused(Exception):
    """The platform did not do what was asked; the text says why."""


class Context:
    def __init__(self, given: dict[str, Any]) -> None:
        self.params = given["params"]
        self.memory = given["memory"]
        self.state = given["state"]
        self.now = datetime.fromisoformat(given["now"])
        self.opens = given["opens"]
        #: This strategy's orders that have not ended, by id.
        self.orders = given["orders"]
        self._transitions = given["transitions"]
        self._did: list[list[Any]] = []

    def _ask(self, what: str, *args: Any) -> Any:
        _say({"ask": what, "args": args})
        answer = json.loads(_in.readline())
        if "refused" in answer:
            raise Refused(answer["refused"])
        return answer["value"]

    def _do(self, what: str, *args: Any) -> None:
        json.dumps(args, allow_nan=False)
        self._did.append([what, *args])

    def read(self, path: str, **query: Any) -> Any:
        return self._ask("read", path, {k: str(v) for k, v in query.items()})

    def move(self, event: str) -> bool:
        for t in self._transitions:
            if t["on"] == event and self.state in t["from"]:
                self.state = t["to"]
                self._do("move", event)
                return True
        return False

    def report(self, **values: Any) -> None:
        self._do("report", values)

    def metric(self, name: str, value: float) -> None:
        self._do("metric", name, float(value))

    def notify(self, text: str) -> None:
        self._do("notify", str(text))

    def log(self, text: str) -> None:
        self._do("log", str(text))

    def propose(self, kind: str, order: dict[str, Any], why: str, minutes: float = 30) -> str:
        id = str(self._ask("propose", kind, order, str(why), float(minutes)))
        self._did.append(["propose", id])
        self.orders[id] = {"state": "waiting", "kind": kind, "order": order}
        return id

    def withdraw(self, id: str) -> None:
        self._do("withdraw", str(id))


def _load(name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, os.path.join(os.getcwd(), f"{name}.py"))
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def main() -> None:
    kind = sys.argv[1]
    try:
        target = _load(kind)
        if kind == "strategy":
            target = target.Strategy()
        _say({"ready": True})
    except BaseException:
        _say({"error": traceback.format_exc(limit=8)})
        return
    for line in _in:
        call = json.loads(line)
        ctx = None
        try:
            method: Any = getattr(target, call["call"], None)
            if kind == "strategy":
                ctx = Context(call["context"])
                if method is not None:
                    method(ctx, *call["args"])
                value = None
            else:
                value = method(*call["args"])
            answer: dict[str, Any] = {"value": value}
            if ctx is not None:
                answer |= {"did": ctx._did, "memory": ctx.memory, "state": ctx.state}
            _say(answer)
        except Exception as e:
            # A venue refuses an order by raising ValueError with the reason.
            refused = str(e) if kind == "venue" and isinstance(e, ValueError) else None
            _say({"error": traceback.format_exc(limit=8), "refused": refused})


main()
