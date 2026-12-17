"""A human's passkey-signed enable or disable of a data source.

A data source places no order, so the signing machine takes no part: the console stores the
request (source_enable.schema.json) in the item store's `source_enables`, and the supervisor
verifies it itself, holds it (`arb.supervisor.held`), and when the hold ends writes the
source's row in the strategy list, as it does for a strategy's enable. The request names the
approved source manifest by its hash: the human's passkey over it is the approval of that
version.

A source lives in the strategy list (kind `agent`); what tells it apart is its manifest's
type. It has no trade key and no item key. Its read-only key, when its manifest asks for one,
passes the checks a strategy's does (`ReadKeys.enable_refusal`), but the subaccount it reads
may be one a strategy trades: a source cannot move it.

`runs` is the lifecycle's guard for a source (contracts/strategy_lifecycle.json
`runs.source`): the enable the supervisor applied for the source, read again from the item
store and verified by its passkey, is an enable of the manifest the row names. So a row
changed in the main database runs nothing a human did not sign.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg

from arb.items.contracts import source_enable_problems
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.agents import (
    ManifestStore,
    ReadKeyCheck,
    stored_bundle,
    stored_source,
    version_of,
)
from arb.supervisor.held import (
    HeldRequests,
    Outcomes,
    SignedRow,
    SignedRows,
    Undos,
    Used,
    strategy_of,
)
from arb.supervisor.intake import NO_ANSWER
from arb.supervisor.strategies import Strategy

log = logging.getLogger(__name__)


class SourceTables(Protocol):
    """The strategy list, as far as a source's enable reads and writes it."""

    def rows(self) -> list[Strategy]: ...
    def enable_source(
        self,
        source: str,
        approved_hash: str,
        enable: str,
        env: str,
        read_key: str | None,
        subaccount_uid: str | None,
    ) -> None:
        """Puts the manifest live with the enable's environment and read key, if any; a
        source has no trade key."""
        ...

    def disable(self, strategy: str) -> None: ...


class PgSourceTables:
    """The main database through the supervisor's account."""

    def __init__(self, dsn: str, rows: Callable[[], list[Strategy]]) -> None:
        self._dsn = dsn
        self.rows = rows

    def enable_source(
        self,
        source: str,
        approved_hash: str,
        enable: str,
        env: str,
        read_key: str | None,
        subaccount_uid: str | None,
    ) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET enabled=true, approved_hash=%s, approved_registration=%s, "
                "env=%s, trade_key=NULL, read_key=%s, subaccount_uid=%s, updated_at=now() "
                "WHERE id=%s",
                (approved_hash, enable, env, read_key, subaccount_uid, source),
            )

    def disable(self, strategy: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET enabled=false, updated_at=now() WHERE id=%s", (strategy,)
            )


class _Remembered:
    """The signed rows as read, each kept by its id for the guard to read again."""

    def __init__(self, rows: SignedRows) -> None:
        self._rows = rows
        self.by_id: dict[str, SignedRow] = {}

    def after(self, pos: int) -> list[SignedRow]:
        rows = self._rows.after(pos)
        for row in rows:
            self.by_id.setdefault(row.id, row)
        return rows


class SourceEnables(HeldRequests):
    what = "source enable"
    words = "数据源启停"

    def __init__(
        self,
        rows: SignedRows,
        undos: Undos,
        tables: SourceTables,
        used: Used,
        config: passkey.PasskeyConfig | None,
        hold: timedelta,
        now: Callable[[], datetime],
        alert: Callable[[str], None],
        manifests: ManifestStore,
        read_key_refusal: ReadKeyCheck,
        outcomes: Outcomes | None = None,
    ) -> None:
        self._signed = _Remembered(rows)
        super().__init__(self._signed, undos, used, config, hold, now, alert, outcomes)
        self._tables = tables
        self._manifests = manifests
        self._read_key_refusal = read_key_refusal
        # Enables whose passkey verified, so the guard verifies each once.
        self._verified: set[str] = set()

    def problems(self, row: SignedRow) -> list[str]:
        return source_enable_problems({"id": row.id, "body": row.body})

    def refusal(self, row: SignedRow) -> str | None:
        b = row.body
        sid = strategy_of(b)
        source = next((s for s in self._tables.rows() if s.id == sid), None)
        if source is None or source.kind != "agent":
            return f"{sid} 不在列表里"
        if b["action"] == "disable":
            if not source.enabled:
                return f"{sid} 没有启用"
            if b["manifest_hash"] != source.approved_hash:
                return "请求写的不是正在运行的版本"
            if stored_source(self._manifests, b["manifest_hash"]) is None:
                return f"{sid} 不是数据源"
            return None
        mh: str = b["manifest_hash"]
        manifest = stored_source(self._manifests, mh)
        if manifest is None:
            return f"数据源描述 {mh[:12]} 没有存档，或不是数据源的描述"
        if manifest["id"] != sid:
            return f"数据源描述 {mh[:12]} 写的是 {manifest['id']}，不是 {sid}"
        # A newer version closes the older ones, as for a strategy.
        numbers = version_of(self._manifests, sid, mh)
        if numbers is None:
            return f"数据源描述 {mh[:12]} 不是 {sid} 的版本"
        if numbers[0] != numbers[1]:
            return (
                f"数据源描述 {mh[:12]} 是 v{numbers[0]}，已被 v{numbers[1]} 取代：只能启用最新版本"
            )
        if stored_bundle(self._manifests, manifest["code"]["hash"]) is None:
            return f"代码 {manifest['code']['hash'][:12]} 没有存档"
        wants_key = manifest.get("read_key") is True
        if wants_key and "read_key" not in b:
            return "这个数据源要一把只读密钥，请求里没有写"
        if not wants_key and "read_key" in b:
            return "这个数据源不用只读密钥，请求里却写了一把"
        # One environment at a time, as for a strategy: a move is a disable, then an enable.
        if source.enabled and source.env != b["env"]:
            return f"{sid} 正在{zh.env(source.env)}运行：先停用，再启用到{zh.env(b['env'])}"
        return None

    def act(self, row: SignedRow) -> str | None:
        b = row.body
        sid = strategy_of(b)
        if b["action"] == "disable":
            # The manifest last approved stays named after a disable, for the console.
            self._tables.disable(sid)
            return None
        read_key, uid = b.get("read_key"), b.get("subaccount_uid")
        if read_key is not None:
            assert isinstance(uid, str)
            # The venue last: it is asked only about a key a human signed for, once the hold
            # ended. The checks are a strategy's read key's; the uid may be one a strategy trades.
            why = self._read_key_refusal(sid, read_key, uid, b["env"])
            if why is not None and NO_ANSWER in why:
                # Tried again each round until the venue answers or the request expires.
                raise RuntimeError(NO_ANSWER)
            if why is not None:
                return zh.read_key_refusal(why)
        self._tables.enable_source(sid, b["manifest_hash"], row.id, b["env"], read_key, uid)
        return None

    def held_text(self, row: SignedRow, seconds: int) -> str:
        return zh.source_enable_held(strategy_of(row.body), *_asked(row), row.id[:12], seconds)

    def refused_text(self, row: SignedRow, refusal: str) -> str:
        return zh.source_enable_refused(strategy_of(row.body), _asked(row)[0], refusal)

    def undone_text(self, row: SignedRow) -> str:
        return zh.source_enable_undone(strategy_of(row.body), _asked(row)[0], row.id[:12])

    def done_text(self, row: SignedRow) -> str:
        return zh.source_enable_done(strategy_of(row.body), *_asked(row), row.id[:12])

    # The lifecycle's guard.

    def runs(self) -> dict[str, Strategy]:
        """Every data source that runs now (`runs.source`)."""
        return {s.id: s for s in self._tables.rows() if self._runs(s)}

    def _runs(self, s: Strategy) -> bool:
        if s.kind != "agent" or not s.enabled or s.approved_hash is None:
            return False
        row = self._signed.by_id.get(s.approved_registration or "")
        if row is None:
            return False
        if row.id not in self._verified:
            if self.problems(row) or not passkey.verify(row.id, row.assertion, self._config):
                return False
            self._verified.add(row.id)
        b = row.body
        named = (b["action"], b["strategy"], b["manifest_hash"], b.get("env"), b.get("read_key"))
        if named != ("enable", s.id, s.approved_hash, s.env, s.read_key):
            return False
        return stored_source(self._manifests, s.approved_hash) is not None


def _asked(row: SignedRow) -> tuple[str, str | None]:
    """The action and environment the human signed, for the notices only; a body the
    contract refused may hold neither."""
    b: Any = row.body if isinstance(row.body, dict) else {}
    action, env = b.get("action"), b.get("env")
    return (action if action in ("enable", "disable") else "enable"), (
        env if isinstance(env, str) else None
    )
