"""The strategy list in the main database, and the human decisions that put one live.

A strategy instance is added, edited, put live and taken off without a deploy. The console
writes its configuration; a passkey-signed registration in the item store puts it live or
takes it off. The supervisor runs a strategy only while its configuration still hashes to
what the human approved, so an edit after approval stops it until approved again. The
signing machine verifies the same registration itself before trusting the item key in it.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg

from arb.items.codec import body_hash
from arb.supervisor import passkey
from arb.supervisor.intake import contract_validator

log = logging.getLogger(__name__)

# The longest a registration may stay usable; matches the signer's rule.
MAX_LIFETIME = timedelta(minutes=15)
STRATEGY_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,63}$")
# Strategy classes the live node can host, each with its config class. A new class is code:
# it arrives in a reviewed release, never through this list.
LIVE_HOSTS = {"arb.runtime.host:OptionSellerHost": "arb.runtime.host:HostConfig"}


@dataclass(frozen=True)
class Strategy:
    id: str
    subaccount: str
    strategy_path: str
    config_path: str
    config: dict[str, Any]
    item_public_key: str | None
    enabled: bool
    approved_hash: str | None

    def entry(self) -> dict[str, Any]:
        """What the live node is started with, and what the human's approval covers."""
        return {
            "strategy_path": self.strategy_path,
            "config_path": self.config_path,
            "config": self.config,
            "subaccount": self.subaccount,
        }

    def config_hash(self) -> str:
        return body_hash(self.entry())

    def runnable(self) -> bool:
        return self.enabled and self.approved_hash == self.config_hash()

    def to_json(self) -> dict[str, Any]:
        return {
            "id": self.id,
            **self.entry(),
            "configHash": self.config_hash(),
            "itemPublicKey": self.item_public_key,
            "enabled": self.enabled,
            "running": self.runnable(),
        }


_COLUMNS = (
    "id, subaccount, strategy_path, config_path, config, item_public_key, enabled, approved_hash"
)


def _rows(dsn: str) -> list[Strategy]:
    with psycopg.connect(dsn) as conn:
        rows = conn.execute(f"SELECT {_COLUMNS} FROM strategies ORDER BY id").fetchall()
    return [Strategy(*r) for r in rows]


class PgControlTables:
    """The main database through the control API's account: it writes configurations only."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def rows(self) -> list[Strategy]:
        return _rows(self._dsn)

    def save(self, strategy: Strategy) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO strategies (id, subaccount, strategy_path, config_path, config) "
                "VALUES (%s,%s,%s,%s,%s) ON CONFLICT (id) DO UPDATE SET "
                "subaccount=EXCLUDED.subaccount, strategy_path=EXCLUDED.strategy_path, "
                "config_path=EXCLUDED.config_path, config=EXCLUDED.config, updated_at=now()",
                (
                    strategy.id,
                    strategy.subaccount,
                    strategy.strategy_path,
                    strategy.config_path,
                    json.dumps(strategy.config),
                ),
            )


class StrategyTables(Protocol):
    def rows(self) -> list[Strategy]: ...
    def set_public_key(self, strategy: str, public_key: str) -> None: ...
    def set_enabled(self, strategy: str, enabled: bool, approved_hash: str | None) -> None: ...


class PgStrategyTables:
    """The main database through the supervisor's account."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def rows(self) -> list[Strategy]:
        return _rows(self._dsn)

    def set_public_key(self, strategy: str, public_key: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET item_public_key=%s, updated_at=now() "
                "WHERE id=%s AND item_public_key IS NULL",
                (public_key, strategy),
            )

    def set_enabled(self, strategy: str, enabled: bool, approved_hash: str | None) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET enabled=%s, approved_hash=%s, updated_at=now() WHERE id=%s",
                (enabled, approved_hash, strategy),
            )


@dataclass(frozen=True)
class RegistrationRow:
    pos: int
    id: str
    body: dict[str, Any]
    assertion: dict[str, str]


class RegistrationTables(Protocol):
    def after(self, pos: int) -> list[RegistrationRow]: ...


class PgRegistrationTables:
    """The item store through the supervisor's account, which may only read registrations."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def after(self, pos: int) -> list[RegistrationRow]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, id, body, credential_id, authenticator_data, client_data_json, "
                "signature FROM registrations WHERE pos > %s ORDER BY pos",
                (pos,),
            ).fetchall()
        return [
            RegistrationRow(
                r[0],
                r[1],
                r[2],
                {
                    "credentialId": r[3],
                    "authenticatorData": r[4],
                    "clientDataJson": r[5],
                    "signature": r[6],
                },
            )
            for r in rows
        ]


class Used(Protocol):
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...


def check_registration(
    row: RegistrationRow,
    strategy: Strategy | None,
    passkey_config: passkey.PasskeyConfig,
    now: datetime,
) -> str | None:
    """Why this registration may not be acted on, or None."""
    if not contract_validator("registration").is_valid({"id": row.id, "body": row.body}):
        return "does not match the contract"
    body = row.body
    if body_hash(body) != row.id:
        return "id does not match the body"
    expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
    if expires <= now:
        return "expired"
    if expires - now > MAX_LIFETIME:
        return "expires too late"
    if strategy is None:
        return f"{body['strategy']} is not in the strategy list"
    if body["subaccount"] != strategy.subaccount:
        return "subaccount does not match the strategy"
    if body["item_public_key"] != strategy.item_public_key:
        return "item key does not match the strategy's"
    if body["action"] == "enable" and body["config_hash"] != strategy.config_hash():
        return "configuration changed since it was shown for approval"
    if not passkey.verify(row.id, row.assertion, passkey_config):
        return "passkey did not verify"
    return None


class StrategyBook:
    """Keeps the strategy list in step: item keys made, registrations applied."""

    def __init__(
        self,
        strategies: StrategyTables,
        registrations: RegistrationTables,
        used: Used,
        make_item_key: Callable[[str], str],
        passkey_config: passkey.PasskeyConfig,
        now: Callable[[], datetime],
    ) -> None:
        self._strategies = strategies
        self._registrations = registrations
        self._used = used
        self._make_item_key = make_item_key
        self._passkey = passkey_config
        self._now = now
        self._pos = 0

    def tick(self) -> dict[str, Strategy]:
        """Apply what changed; returns every strategy that should be running now."""
        rows = {s.id: s for s in self._strategies.rows()}
        for s in rows.values():
            if s.item_public_key is None:
                self._strategies.set_public_key(s.id, self._make_item_key(s.id))
        for row in self._registrations.after(self._pos):
            self._pos = row.pos
            if self._used.used(row.id):
                continue
            current = {s.id: s for s in self._strategies.rows()}
            strategy = current.get(str(row.body.get("strategy")))
            reason = check_registration(row, strategy, self._passkey, self._now())
            if reason is not None:
                log.warning(f"registration {row.id[:12]}: refused: {reason}")
                continue
            assert strategy is not None
            expires = datetime.fromisoformat(row.body["expires_at"].replace("Z", "+00:00"))
            self._used.mark_used(row.id, expires)
            enable = row.body["action"] == "enable"
            self._strategies.set_enabled(
                strategy.id, enable, strategy.config_hash() if enable else None
            )
            log.warning(f"registration {row.id[:12]}: {strategy.id} {'live' if enable else 'off'}")
        return {s.id: s for s in self._strategies.rows() if s.runnable()}

    def subaccount_of(self, strategy: str) -> str | None:
        for s in self._strategies.rows():
            if s.id == strategy:
                return s.subaccount
        return None


def plan(
    wanted: Mapping[str, Strategy], running: Mapping[str, str]
) -> tuple[list[str], list[Strategy]]:
    """Which children to stop and which to start; `running` maps each to its approved hash."""
    stops = [
        name
        for name, approved in running.items()
        if name not in wanted or wanted[name].config_hash() != approved
    ]
    starts = [s for name, s in wanted.items() if name not in running or name in stops]
    return stops, starts


def child_entry(strategy: Strategy) -> Mapping[str, str]:
    return {"ARB_STRATEGY_ENTRY": json.dumps(strategy.entry(), sort_keys=True)}
