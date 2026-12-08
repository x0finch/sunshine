from __future__ import annotations

from prometheus_client import CollectorRegistry, Counter, Gauge, start_http_server

from arb.core.ports import TradingState

STATE_VALUES = {TradingState.ACTIVE: 0, TradingState.REDUCING: 1, TradingState.HALTED: 2}


class Metrics:
    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        self.registry = registry or CollectorRegistry()

        def gauge(name: str, doc: str) -> Gauge:
            return Gauge(name, doc, registry=self.registry)

        self.equity = gauge("arb_equity_btc", "Account equity in coin")
        self.position_contracts = gauge(
            "arb_position_contracts", "Open contracts, negative when short"
        )
        self.position_delta = gauge("arb_position_delta", "Delta of the open position")
        self.margin_ratio = gauge("arb_margin_ratio", "Venue margin ratio")
        self.index_price = gauge("arb_index_price", "Index price")
        self.ma30 = gauge("arb_ma30", "30-day moving average of the index")
        self.signal_side = gauge("arb_signal_side", "1 sells puts, -1 sells calls")
        self.last_check = gauge(
            "arb_last_check_timestamp_seconds", "When the last daily decision completed"
        )
        self.staleness = gauge("arb_data_staleness_seconds", "Age of the oldest live feed")
        self.trading_state = gauge("arb_trading_state", "0 ACTIVE, 1 REDUCING, 2 HALTED")
        self.orders_submitted = Counter(
            "arb_orders_submitted", "Orders sent to the venue", registry=self.registry
        )
        self.orders_rejected = Counter(
            "arb_orders_rejected",
            "Orders refused by the risk gate",
            ["rule"],
            registry=self.registry,
        )

    def set_state(self, state: TradingState) -> None:
        self.trading_state.set(STATE_VALUES[state])

    def serve(self, port: int) -> None:
        start_http_server(port, registry=self.registry)


class PaperMetrics:
    """Results of a paper strategy, labelled by strategy so several can share a node."""

    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        self.registry = registry or CollectorRegistry()
        labels = ["strategy"]
        self.balance = Gauge(
            "arb_paper_balance", "Simulated account balance", registry=self.registry
        )
        self.pnl = Gauge(
            "arb_paper_pnl", "Realised profit since start", labels, registry=self.registry
        )
        self.staked = Counter(
            "arb_paper_staked", "Money put into filled trades", labels, registry=self.registry
        )
        self.trades = Counter(
            "arb_paper_trades", "Settled trades", [*labels, "result"], registry=self.registry
        )
        self.orders = Counter(
            "arb_paper_orders",
            "Orders by what became of them",
            [*labels, "outcome"],
            registry=self.registry,
        )
        self.reference_age = Gauge(
            "arb_paper_reference_age_seconds",
            "Age of the newest reference price",
            labels,
            registry=self.registry,
        )

    def serve(self, port: int) -> None:
        start_http_server(port, registry=self.registry)
