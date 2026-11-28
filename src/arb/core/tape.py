from __future__ import annotations

import threading


class PriceTape:
    """One reference price per second, written by a feed thread and read by a strategy.

    Averages are only reported when enough of their seconds are present: the public
    feed drops samples, and an average over a thin window would look exact while being
    wrong.
    """

    def __init__(self, keep_secs: int = 3600) -> None:
        self._keep = keep_secs
        self._prices: dict[int, float] = {}
        self._latest = 0
        self._lock = threading.Lock()

    def add(self, ts_ms: int, price: float) -> None:
        second = ts_ms // 1000
        with self._lock:
            self._prices[second] = price
            if second > self._latest:
                self._latest = second
                if len(self._prices) > self._keep + 120:
                    floor = second - self._keep
                    self._prices = {t: p for t, p in self._prices.items() if t >= floor}

    def latest(self) -> tuple[int, float] | None:
        with self._lock:
            if not self._latest:
                return None
            return self._latest, self._prices[self._latest]

    def mean(self, last_sec: int, count: int, min_samples: int) -> float | None:
        """Mean of the samples stamped `last_sec - count + 1 .. last_sec`."""
        total, seen = self.known(last_sec - count + 1, last_sec)
        return total / seen if seen >= min_samples else None

    def known(self, first_sec: int, last_sec: int) -> tuple[float, int]:
        with self._lock:
            values = [self._prices[t] for t in range(first_sec, last_sec + 1) if t in self._prices]
        return sum(values), len(values)

    def recent(self, count: int, upto_sec: int) -> list[float]:
        """Up to `count` consecutive-second prices ending at `upto_sec`, oldest first."""
        with self._lock:
            return [
                self._prices[t]
                for t in range(upto_sec - count + 1, upto_sec + 1)
                if t in self._prices
            ]
