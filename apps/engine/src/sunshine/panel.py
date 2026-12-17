"""The timer that drives a strategy's commands-and-report loop on its node.

The loop itself (`sunshine.commands.Commands`) imports no framework; only this actor does.
"""

from __future__ import annotations

from typing import Any

from nautilus_trader.common import DataActor, DataActorConfig

from sunshine.commands import EVERY, Commands


class Panel(DataActor):
    """Runs `Commands.tick` every few seconds on the strategy's node."""

    # The native base takes at most its config when it is created; the rest is set in __init__.
    def __new__(cls, *_args: Any) -> Panel:
        return super().__new__(cls)

    def __init__(self, commands: Commands) -> None:
        super().__init__(DataActorConfig())
        self._commands = commands

    def on_start(self) -> None:
        self.clock.set_timer("platform-commands", EVERY, callback=self.tick)

    def tick(self, _event: object = None) -> None:
        self._commands.tick()
