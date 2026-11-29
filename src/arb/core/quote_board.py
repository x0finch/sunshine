from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from decimal import Decimal

from arb.core.types import OptionContract, OptionQuote


@dataclass(frozen=True, slots=True)
class Snapshot:
    """One contract's book and mark, read from the venue in a single request."""

    bid: Decimal | None
    ask: Decimal | None
    mark: Decimal | None
    ts: datetime


class QuoteBoard:
    """Latest book, mark and delta per contract, merged into one quote.

    Streams feed it one field at a time. A stream cannot tell a quiet book from a dead
    one, and it keeps showing a side that has emptied, so for the contracts that money
    depends on (held, or being worked) a snapshot read from the venue wins while it is
    fresh.
    """

    def __init__(self, snapshot_max_age: timedelta) -> None:
        self._snapshot_max_age = snapshot_max_age
        self._books: dict[str, tuple[Decimal | None, Decimal | None, datetime]] = {}
        self._marks: dict[str, tuple[Decimal, datetime]] = {}
        self._deltas: dict[str, tuple[Decimal, datetime]] = {}
        self._snapshots: dict[str, Snapshot] = {}

    def on_book(
        self, instrument_id: str, bid: Decimal | None, ask: Decimal | None, ts: datetime
    ) -> None:
        self._books[instrument_id] = (bid or None, ask or None, ts)

    def on_mark(self, instrument_id: str, mark: Decimal, ts: datetime) -> None:
        self._marks[instrument_id] = (mark, ts)

    def on_delta(self, instrument_id: str, delta: Decimal, ts: datetime) -> None:
        self._deltas[instrument_id] = (delta, ts)

    def set_snapshots(self, snapshots: dict[str, Snapshot]) -> None:
        self._snapshots = dict(snapshots)

    def drop(self, instrument_ids: Iterable[str]) -> None:
        for instrument_id in instrument_ids:
            self._books.pop(instrument_id, None)
            self._marks.pop(instrument_id, None)
            self._deltas.pop(instrument_id, None)

    def mark_ts(self, instrument_id: str) -> datetime | None:
        mark = self._marks.get(instrument_id)
        return mark[1] if mark else None

    def newest_mark_ts(self) -> datetime | None:
        return max((ts for _, ts in self._marks.values()), default=None)

    def has_marks(self, instrument_ids: Iterable[str]) -> bool:
        return all(instrument_id in self._marks for instrument_id in instrument_ids)

    def quote(self, contract: OptionContract, now: datetime) -> OptionQuote | None:
        instrument_id = contract.instrument_id
        delta = self._deltas.get(instrument_id)
        snapshot = self._snapshots.get(instrument_id)
        if snapshot is not None and now - snapshot.ts <= self._snapshot_max_age:
            return OptionQuote(
                contract=contract,
                bid=snapshot.bid,
                ask=snapshot.ask,
                delta=delta[0] if delta else None,
                mark=snapshot.mark,
                ts=snapshot.ts,
                greeks_ts=delta[1] if delta else None,
            )
        mark = self._marks.get(instrument_id)
        book = self._books.get(instrument_id)
        if mark is None and book is None:
            return None
        bid, ask, book_ts = book if book is not None else (None, None, None)
        # The book stream speaks only when the top changes, the mark stream every
        # second. A quiet book on a contract whose mark is still arriving is taken as
        # current, so the pair is as old as the newer of the two.
        stamps = [ts for ts in (book_ts, mark[1] if mark else None) if ts is not None]
        return OptionQuote(
            contract=contract,
            bid=bid,
            ask=ask,
            delta=delta[0] if delta else None,
            mark=mark[0] if mark else None,
            ts=max(stamps),
            greeks_ts=delta[1] if delta else None,
        )
