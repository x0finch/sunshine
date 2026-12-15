"""The strategy list in the main database, and the human decisions that put one live.

A strategy is described by its manifest; a passkey-signed registration in the item store
puts the manifest live with its environment and its two keys, or takes it off, and the signing
machine verifies the same registration itself before trusting the item key in it. Rows of kind
`rule` are left from the retired version 1 path: they are listed and never run.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Literal, Protocol

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from arb.items.codec import GENESIS, verify
from arb.items.contracts import manifest_hash
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.agents import (
    Candidate,
    ManifestStore,
    ReadKeyCheck,
    check_registration,
    stored_manifest,
)
from arb.supervisor.library import NO_ANSWER

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Decision:
    """The latest receipt the signer wrote about a registration."""

    status: Literal["held", "applied", "undone", "refused"]
    detail: str | None = None
    hold_ends: str | None = None


# The longest a registration may stay usable; matches the signer's rule.
MAX_LIFETIME = timedelta(minutes=15)


@dataclass(frozen=True)
class Strategy:
    id: str
    item_public_key: str | None
    enabled: bool
    # The manifest hash last approved, kept after a disable so the next version must name it.
    approved_hash: str | None
    kind: str = "rule"
    agent: str | None = None
    # The registration the supervisor applied for `approved_hash`; kept after a disable too.
    approved_registration: str | None = None
    # The OKX environment its applied enable chose; kept after a disable, replaced by the next
    # enable. What it trades in only while it is enabled.
    env: str = "demo"
    # The library key of its read-only key and the venue uid of its subaccount, from its
    # applied enable; kept after a disable, replaced by the next enable.
    read_key: str | None = None
    subaccount_uid: str | None = None

    def live_env(self) -> str | None:
        """The environment it is enabled for, or None while it is taken off."""
        return self.env if self.enabled else None

    def runnable(self) -> bool:
        # A `rule` row belongs to the retired version 1 path: nothing runs it.
        return self.kind == "agent" and self.enabled and self.approved_hash is not None


_COLUMNS = (
    "id, item_public_key, enabled, approved_hash, kind, agent, approved_registration, env, "
    "read_key, subaccount_uid"
)


def strategy_rows(dsn: str) -> list[Strategy]:
    with psycopg.connect(dsn) as conn:
        rows = conn.execute(f"SELECT {_COLUMNS} FROM strategies ORDER BY id").fetchall()
    return [Strategy(*r) for r in rows]


class StrategyTables(Protocol):
    def rows(self) -> list[Strategy]: ...
    def set_public_key(self, strategy: str, public_key: str) -> None: ...
    def enable(self, strategy: str, approved_hash: str, registration: str, body: Any) -> None:
        """Puts the enable's manifest live with its environment and keys; its limits start
        from the caps."""
        ...

    def disable(self, strategy: str) -> None: ...


class PgStrategyTables:
    """The main database through the supervisor's account."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def rows(self) -> list[Strategy]:
        return strategy_rows(self._dsn)

    def set_public_key(self, strategy: str, public_key: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET item_public_key=%s, updated_at=now() "
                "WHERE id=%s AND item_public_key IS NULL",
                (public_key, strategy),
            )

    def enable(self, strategy: str, approved_hash: str, registration: str, body: Any) -> None:
        with psycopg.connect(self._dsn) as conn, conn.transaction():
            conn.execute(
                "UPDATE strategies SET enabled=true, approved_hash=%s, approved_registration=%s, "
                "env=%s, trade_key=%s, read_key=%s, subaccount_uid=%s, updated_at=now() "
                "WHERE id=%s",
                (
                    approved_hash,
                    registration,
                    body["env"],
                    body["keys"]["trade"],
                    body["keys"]["read"],
                    body["subaccount_uid"],
                    strategy,
                ),
            )

    def disable(self, strategy: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET enabled=false, updated_at=now() WHERE id=%s", (strategy,)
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


class ReceiptTables(Protocol):
    def after(self, seq: int) -> list[dict[str, Any]]: ...


class PgReceiptTables:
    """The signer's receipts in the item store, read as `item_supervisor`."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def after(self, seq: int) -> list[dict[str, Any]]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT id, body, signature FROM receipts WHERE seq > %s ORDER BY seq", (seq,)
            ).fetchall()
        return [{"id": r[0], "body": r[1], "signature": r[2]} for r in rows]


class Decisions:
    """What the signer decided about each registration, from its receipts, checked in order.

    A receipt that does not verify, or does not follow the one before it, ends the reading: from
    then on no decision is known, so nothing runs (it only tightens) until a restart reads the
    chain again.
    """

    def __init__(
        self,
        receipts: ReceiptTables,
        key: Ed25519PublicKey,
        alert: Callable[[str], None] = lambda _: None,
    ) -> None:
        self._receipts = receipts
        self._alert = alert
        self._key = key
        self._seq = -1
        self._prev = GENESIS
        self._by_registration: dict[str, Decision] = {}
        self.broken: str | None = None

    def of(self, registration: str) -> Decision | None:
        self._read()
        return None if self.broken else self._by_registration.get(registration)

    def _read(self) -> None:
        if self.broken:
            return
        for receipt in self._receipts.after(self._seq):
            body = receipt["body"]
            if not verify(receipt, self._key) or body.get("prev") != self._prev:
                self.broken = f"receipt {body.get('seq')} does not verify or follow the chain"
                log.error(f"the signer's receipts: {self.broken}; no strategy runs")
                self._alert(zh.receipts_broken(self.broken))
                return
            self._seq, self._prev = body["seq"], receipt["id"]
            if body.get("registration") and body.get("status") in DECISIONS:
                self._by_registration[body["registration"]] = Decision(
                    body["status"], body.get("detail"), body.get("hold_ends")
                )


DECISIONS = ("held", "applied", "undone", "refused")


class Used(Protocol):
    def used(self, request_id: str) -> bool: ...
    def mark_used(self, request_id: str, expires_at: datetime) -> None: ...


class StrategyBook:
    """Keeps the strategy list in step: item keys made, registrations applied."""

    def __init__(
        self,
        strategies: StrategyTables,
        registrations: RegistrationTables,
        used: Used,
        make_item_key: Callable[[str], str],
        passkey_config: passkey.PasskeyConfig | None,
        now: Callable[[], datetime],
        manifests: ManifestStore | None = None,
        decisions: Decisions | None = None,
        read_key_refusal: ReadKeyCheck = lambda *_: "no key library",
    ) -> None:
        self._read_key_refusal = read_key_refusal
        self._strategies = strategies
        self._decisions = decisions
        # Each strategy's latest registration, whether or not this supervisor applied it.
        self._manifests = manifests
        self._registrations = registrations
        self._used = used
        self._make_item_key = make_item_key
        self._passkey = passkey_config
        self._now = now
        self._pos = 0
        # The strategies the last pass let run, as they were then (see `tick`).
        self._ran: dict[str, Strategy] = {}

    def tick(self) -> dict[str, Strategy]:
        """Apply what changed; returns every strategy that runs now: the guard into starting
        (`runs` in contracts/strategy_lifecycle.json)."""
        rows = {s.id: s for s in self._strategies.rows()}
        for s in rows.values():
            if s.item_public_key is None:
                self._strategies.set_public_key(s.id, self._make_item_key(s.id))
        for row in self._registrations.after(self._pos):
            # Read again next round unless decided now: a failure here raises, and the row
            # is not skipped.
            if not self._apply(row):
                break
            self._pos = row.pos
        runs: dict[str, Strategy] = {}
        for s in self._strategies.rows():
            if not s.runnable():
                continue
            status = self._signer_says(s)
            if status in ("held", "applied"):
                runs[s.id] = s
            elif status is None and s.id in self._ran and not self._chain_broken():
                # The human's newer enable was read before the signer decided it: the version
                # the signer let run keeps running until it decides, instead of being taken off
                # and started again a moment later.
                runs[s.id] = self._ran[s.id]
        self._ran = dict(runs)
        return runs

    def _apply(self, row: RegistrationRow) -> bool:
        """Acts on one registration; False when it must be read again later."""
        if self._used.used(row.id):
            return True
        current = {s.id: s for s in self._strategies.rows()}
        strategy = current.get(str(row.body.get("strategy")))
        reason: str | None
        if not isinstance(row.body, dict) or row.body.get("version") != 3:
            reason = "this version is retired: an enable names the strategy's two keys"
        elif self._manifests is None:
            reason = "no manifest store"
        else:
            candidate = None
            if strategy is not None:
                candidate = Candidate(
                    strategy.kind,
                    strategy.item_public_key,
                    strategy.approved_hash if strategy.enabled else None,
                    strategy.live_env(),
                    {
                        s.id: s.subaccount_uid
                        for s in current.values()
                        if s.enabled and s.kind == "agent" and s.subaccount_uid is not None
                    },
                )
            reason = check_registration(
                row.id,
                row.body,
                row.assertion,
                candidate,
                self._manifests,
                self._passkey,
                self._now(),
                MAX_LIFETIME,
                self._read_key_refusal,
            )
        if reason is not None and NO_ANSWER in reason:
            # The venue did not answer: asked again next round, until it answers or the
            # registration expires. Rows after it wait, as they come in the human's order.
            log.warning(f"registration {row.id[:12]}: waits: {reason}")
            return False
        if reason is not None:
            log.warning(f"registration {row.id[:12]}: refused: {reason}")
            return True
        assert strategy is not None
        expires = datetime.fromisoformat(row.body["expires_at"].replace("Z", "+00:00"))
        if row.body["action"] == "enable":
            approved = manifest_hash(row.body["manifest"])
            self._strategies.enable(strategy.id, approved, row.id, row.body)
            log.warning(f"registration {row.id[:12]}: {strategy.id} enabled for {row.body['env']}")
        else:
            # The manifest last approved stays named after a disable, for the console.
            self._strategies.disable(strategy.id)
            log.warning(f"registration {row.id[:12]}: {strategy.id} off")
        # Used up only once applied: a failure in between applies it again next round, as
        # enable and disable set the same row whatever it held.
        self._used.mark_used(row.id, expires)
        return True

    def _chain_broken(self) -> bool:
        return self._decisions is not None and self._decisions.broken is not None

    def _signer_says(self, s: Strategy) -> str | None:
        """What the signer decided of the registration the supervisor applied for the approved
        manifest; None while it has decided nothing. It runs once the signer holds or applied
        it. Rows after it change nothing until the supervisor applies one."""
        rid = s.approved_registration
        approval = None if rid is None or self._decisions is None else self._decisions.of(rid)
        return None if approval is None else approval.status

    def registration_pending(self, strategy: str) -> bool:
        """Whether the item store holds a registration for the strategy that no pass has
        decided yet: one stored after the last `tick` read the registrations."""
        return any(
            isinstance(r.body, dict) and r.body.get("strategy") == strategy
            for r in self._registrations.after(self._pos)
        )

    def env_of(self, strategy: str) -> str | None:
        """The OKX environment an enabled agent strategy trades in; None while it is off."""
        for s in self._strategies.rows():
            if s.id == strategy and s.kind == "agent":
                return s.live_env()
        return None

    def put_live(self, strategy: str) -> bool:
        """Whether this is an agent strategy put live, running or not."""
        return any(
            s.id == strategy and s.kind == "agent" and s.enabled for s in self._strategies.rows()
        )

    def live_manifest(self, strategy: str) -> dict[str, Any] | None:
        """The approved manifest of an enabled agent strategy; None when it is off."""
        if self._manifests is None:
            return None
        for s in self._strategies.rows():
            if s.id == strategy and s.kind == "agent" and s.enabled and s.approved_hash:
                return stored_manifest(self._manifests, s.approved_hash)
        return None

    def approved_manifest(self, strategy: str) -> dict[str, Any] | None:
        """The manifest last approved for an agent strategy, as stored under its hash."""
        if self._manifests is None:
            return None
        for s in self._strategies.rows():
            if s.id == strategy and s.kind == "agent" and s.approved_hash is not None:
                return stored_manifest(self._manifests, s.approved_hash)
        return None
