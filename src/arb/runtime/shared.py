"""Process-wide services for strategies the framework builds from configuration.

`ImportableStrategyConfig` only carries JSON values, so a strategy created that way
cannot be handed objects. The entry point puts the shared ones here before the node runs.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from arb.control.paper import StatusBoard
from arb.control.types import Keyboard
from arb.obs.metrics import PaperMetrics
from arb.obs.outbox import Outbox


@dataclass(frozen=True, slots=True)
class Services:
    metrics: PaperMetrics
    outbox: Outbox
    # Where a paper strategy publishes its status page, and the button under its notices.
    board: StatusBoard = field(default_factory=StatusBoard)
    keyboard: Callable[[], Keyboard] = tuple


_services: Services | None = None


def provide(services: Services) -> None:
    global _services
    _services = services


def services() -> Services:
    if _services is None:
        raise RuntimeError("shared services were not provided before the node started")
    return _services


_wiring: Callable[..., None] | None = None


def provide_wiring(wiring: Callable[..., None]) -> None:
    """Register how a configuration-built strategy gets its collaborators."""
    global _wiring
    _wiring = wiring


def wire(strategy: Any, *context: Any) -> None:
    if _wiring is None:
        raise RuntimeError("no wiring was provided before the strategy was built")
    _wiring(strategy, *context)
