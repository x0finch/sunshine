"""A human's limit changes from the strategy's parameter page (limit_change.schema.json).

The console appends each change to the item store's `limit_changes`; the supervisor checks it
and writes the value in force to the main database's `strategy_limits`, which the strategy's
warden reads into its risk gate. A change that lowers the limit in force applies at once, signed
or not: tightening only reduces risk. A raise needs the human's passkey and is held, with undo,
like every other passkey-approved act. Every change must arrive before it expires, so one read
again after a restart never undoes a later one. No value ever passes the risk file's cap
(config/risk.yaml); the gate applies the lower of the two again itself.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Protocol

import psycopg

from arb.items.contracts import limit_change_problems
from arb.obs import zh
from arb.risk.limits import TUNABLE, RiskLimits
from arb.supervisor import passkey
from arb.supervisor.held import (
    HeldRequests,
    Outcomes,
    SignedRow,
    SignedRows,
    Undos,
    Used,
    expires_at,
    strategy_of,
)

log = logging.getLogger(__name__)


class LimitTables(Protocol):
    def in_force(self, strategy: str) -> dict[str, Decimal]:
        """The values set for the strategy; a limit not set is at its cap."""
        ...

    def set(self, strategy: str, limit: str, value: Decimal, request: str) -> None: ...


class PgLimitTables:
    """`strategy_limits` in the main database, as `arb_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def in_force(self, strategy: str) -> dict[str, Decimal]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                'SELECT "limit", value FROM strategy_limits WHERE strategy=%s', (strategy,)
            ).fetchall()
        return {r[0]: Decimal(r[1]) for r in rows}

    def set(self, strategy: str, limit: str, value: Decimal, request: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                'INSERT INTO strategy_limits (strategy, "limit", value, request) '
                'VALUES (%s, %s, %s, %s) ON CONFLICT (strategy, "limit") DO UPDATE SET '
                "value=EXCLUDED.value, request=EXCLUDED.request, set_at=now()",
                (strategy, limit, str(value), request),
            )


def _signed(row: SignedRow) -> bool:
    return all(row.assertion.get(k) for k in ("credentialId", "signature"))


class EngineLimits(HeldRequests):
    """Applies each lowering at once and holds each signed raise before it applies."""

    what = "limit change"
    words = "风控限额修改"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        tables: LimitTables,
        caps: RiskLimits,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        put_live: Callable[[str], bool],
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        outcomes: Outcomes | None = None,
    ) -> None:
        super().__init__(rows, undos, used, config, hold, now, alert, outcomes)
        self._tables = tables
        self._caps = caps
        self._put_live = put_live

    def _value(self, row: SignedRow) -> Decimal:
        return Decimal(row.body["value"])

    def _in_force(self, strategy: str, limit: str) -> Decimal:
        return self._tables.in_force(strategy).get(limit, Decimal(getattr(self._caps, limit)))

    def lowers(self, row: SignedRow) -> bool:
        body = row.body
        return self._value(row) <= self._in_force(body["strategy"], body["limit"])

    def _take(self, row: SignedRow) -> None:
        if row.id in self._held or self._used.used(row.id):
            return
        problems = self.problems(row)
        late = expires_at(row.body) <= self._now()
        if not problems and not late and self.refusal(row) is None and self.lowers(row):
            # Tightening never waits: not for a signature, a hold or the expiry.
            self._done(row)
            self._apply(row)
            log.warning(f"{self.what} {row.id[:12]}: lowered at once")
            self._alert(self.done_text(row))
            self._record(row, "applied")
            return
        if not problems and not late and not _signed(row):
            self._refuse(row, "a raise needs the passkey")
            return
        super()._take(row)

    def problems(self, row: SignedRow) -> list[str]:
        return limit_change_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        body = row.body
        strategy = strategy_of(body)
        if not self._put_live(strategy):
            return f"{strategy} is not a strategy put live"
        limit = body["limit"]
        if limit not in TUNABLE:
            return f"{limit} is not set on the parameter page"
        cap = Decimal(getattr(self._caps, limit))
        if self._value(row) > cap:
            return f"{limit} {body['value']} is above its cap {cap}"
        return None

    def act(self, row: SignedRow) -> str | None:
        self._apply(row)
        return None

    def _apply(self, row: SignedRow) -> None:
        body = row.body
        self._tables.set(body["strategy"], body["limit"], self._value(row), row.id)

    def held_text(self, row: SignedRow, seconds: int) -> str:
        b = row.body
        return zh.limit_held(b["strategy"], b["limit"], b["value"], row.id[:12], seconds)

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.limit_refused(strategy_of(row.body), refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.limit_undone(strategy_of(row.body), row.id[:12])

    def done_text(self, row: SignedRow) -> str:
        b = row.body
        return zh.limit_set(b["strategy"], b["limit"], b["value"])
