"""The strategy's lifecycle on the platform, called on the hosted code's own node.

The node calls `on_start` when the process starts and `on_stop` when the supervisor stops it
(a take-off, a new version, a restart). Beside that, this actor asks the warden every few
seconds whether the strategy is HALTED: then it stops the strategy (`on_stop`), and once a
human's passkey-signed resume lifts the halt it resumes it (`on_resume`). A pause of new
positions is not a stop: the strategy keeps running, so it can still hold and close.

Proved on the pinned version by a small experiment (docs/findings.md): a DataActor's timer
stops and resumes another component of the node, and both callbacks run on the node's thread.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import timedelta
from typing import Any

from nautilus_trader.common import DataActor, DataActorConfig

from arb.hosted.wire import WireError, ask

log = logging.getLogger(__name__)

EVERY = timedelta(seconds=5)
ANSWER_SECS = 2.0


def asker(socket_path: str) -> Callable[[], bool | None]:
    """Whether the warden says the strategy is HALTED; None when it does not answer."""

    def halted() -> bool | None:
        try:
            answer = ask(socket_path, {"op": "lifecycle"}, ANSWER_SECS)
        except (OSError, WireError):
            return None
        value = answer.get("halted") if isinstance(answer, dict) else None
        return value if isinstance(value, bool) else None

    return halted


class Lifecycle(DataActor):
    # The native base takes at most its config when it is created; the rest is set in __init__.
    def __new__(cls, *_args: Any) -> Lifecycle:
        return super().__new__(cls)

    def __init__(self, strategy: Any, halted: Callable[[], bool | None]) -> None:
        super().__init__(DataActorConfig())
        self._strategy = strategy
        self._halted = halted
        # Only a strategy this actor stopped is resumed by it: never one the node stopped.
        self._stopped_here = False

    def on_start(self) -> None:
        self.clock.set_timer("platform-lifecycle", EVERY, callback=self.tick)

    def tick(self, _event: object = None) -> None:
        halted = self._halted()
        if halted is None:
            # No answer (a warden restarting): nothing changes until it answers.
            return
        if halted and self._strategy.is_running():
            log.warning("the strategy is HALTED: stopping it until a human resumes")
            self._stopped_here = True
            self._strategy.stop()
        elif not halted and self._stopped_here and self._strategy.is_stopped():
            log.warning("the halt was lifted: resuming the strategy")
            self._stopped_here = False
            self._strategy.resume()
