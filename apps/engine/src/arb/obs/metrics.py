from __future__ import annotations

from prometheus_client import CollectorRegistry, Counter, start_http_server


class Metrics:
    """What a warden counts of its strategy's orders, for the dashboard."""

    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        self.registry = registry or CollectorRegistry()
        self.orders_submitted = Counter(
            "arb_orders_submitted", "Orders handed to the signing machine", registry=self.registry
        )
        self.orders_rejected = Counter(
            "arb_orders_rejected",
            "Orders the warden refused before signing",
            ["rule"],
            registry=self.registry,
        )

    def serve(self, port: int) -> None:
        start_http_server(port, registry=self.registry)
