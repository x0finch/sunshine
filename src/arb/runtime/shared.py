"""Process-wide services for strategies the framework builds from configuration.

`ImportableStrategyConfig` only carries JSON values, so a strategy created that way
cannot be handed objects. The entry point puts the shared ones here before the node runs.
"""

from __future__ import annotations

from dataclasses import dataclass

from arb.obs.metrics import PaperMetrics
from arb.obs.outbox import Outbox


@dataclass(frozen=True, slots=True)
class Services:
    metrics: PaperMetrics
    outbox: Outbox


_services: Services | None = None


def provide(services: Services) -> None:
    global _services
    _services = services


def services() -> Services:
    if _services is None:
        raise RuntimeError("shared services were not provided before the node started")
    return _services
