"""The supervisor's share of key intake: library keys, and what the venue says of a key."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Protocol

import psycopg

from arb.obs import zh
from arb.okx_rest import DeadKey, answered_env
from arb.supervisor.envelope import ApiKey

if TYPE_CHECKING:
    from arb.supervisor.library import LibraryIntake

log = logging.getLogger(__name__)

NO_ANSWER = "OKX 没有应答密钥检查"


@dataclass(frozen=True)
class KeyRequestRow:
    pos: int
    id: str
    role: str
    body: dict[str, Any]
    # None for a library key remove, which carries no envelope.
    envelope: dict[str, Any] | None
    assertion: dict[str, str]


class KeyRequestTables(Protocol):
    def rows(self) -> list[KeyRequestRow]: ...
    def delete(self, pos: int) -> None: ...


class PgKeyRequestTables:
    """The item store as `item_supervisor`: row-level security shows only its own rows."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def rows(self) -> list[KeyRequestRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, id, role, body, envelope, credential_id, authenticator_data, "
                "client_data_json, signature FROM key_requests ORDER BY pos"
            ).fetchall()
        return [
            KeyRequestRow(
                r[0],
                r[1],
                r[2],
                r[3],
                r[4],
                {
                    "credentialId": r[5],
                    "authenticatorData": r[6],
                    "clientDataJson": r[7],
                    "signature": r[8],
                },
            )
            for r in rows
        ]

    def delete(self, pos: int) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute("DELETE FROM key_requests WHERE pos=%s", (pos,))


# The venue's answer about a key: its account, a definite "cannot be used", or None.
KeyAnswer = Mapping[str, Any] | DeadKey | None
KeyCheck = Callable[[ApiKey], KeyAnswer]


def env_refusal(config: KeyAnswer, strategy_env: str | None) -> str | None:
    """Why a key the venue answered about may not fill a slot of a strategy enabled for
    `strategy_env`, or None. OKX keeps demo and live keys apart, so a demo key would read
    another account's positions than the one a live strategy trades, and the other way round.
    """
    if strategy_env is None or not isinstance(config, Mapping):
        return None
    key_env = answered_env(config)
    if key_env is None:
        return "OKX 的应答没说明密钥属于实盘还是模拟盘"
    if key_env != strategy_env:
        return f"密钥是{zh.env(key_env)}的，策略启用的是{zh.env(strategy_env)}"
    return None


def library_read_key_refusal(config: KeyAnswer) -> str | None:
    """Why the venue's answer rules a key out of the supervisor's library, before any binding.

    A key sealed to the supervisor is read-only and a subaccount's; which subaccount is
    checked when a slot is bound to it.
    """
    if config is None:
        return NO_ANSWER
    if isinstance(config, DeadKey):
        return config.reason
    perms = {p.strip() for p in str(config.get("perm", "")).split(",")}
    if "withdraw" in perms:
        return "密钥可以提币"
    if "trade" in perms:
        return "密钥可以交易"
    if "read_only" not in perms:
        return "密钥不是只读的"
    uid = str(config.get("uid", ""))
    if uid == "" or uid == str(config.get("mainUid", "")):
        return "密钥是主账户的"
    return None


class KeyRequests:
    """Routes the rows of `key_requests` addressed to the supervisor. Only library adds and
    removes remain; a row of a retired kind (a key for a manifest's slot, a key binding) is
    refused and deleted."""

    def __init__(self, requests: KeyRequestTables, library: LibraryIntake) -> None:
        self._requests = requests
        self._library = library

    def tick(self) -> None:
        for row in self._requests.rows():
            if self._library.is_library(row):
                # Handled either way: a refused request is not retried.
                outcome = self._library.handle(row)
            else:
                outcome = "refused: retired: a strategy's keys are named by its enable"
            self._requests.delete(row.pos)
            log.warning(f"key request {row.id[:12]}: {outcome}")
