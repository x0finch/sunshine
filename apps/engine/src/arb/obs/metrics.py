from __future__ import annotations

from prometheus_client import CollectorRegistry, Counter, Gauge, start_http_server


class Metrics:
    """What a warden reads of its strategy's account and orders, for the dashboard."""

    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        self.registry = registry or CollectorRegistry()

        def gauge(name: str, doc: str) -> Gauge:
            return Gauge(name, doc, registry=self.registry)

        self.equity = gauge("arb_equity_btc", "Account equity in coin")
        self.position_contracts = gauge(
            "arb_position_contracts", "Open contracts, negative when short"
        )
        self.margin_ratio = gauge("arb_margin_ratio", "Venue margin ratio")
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
