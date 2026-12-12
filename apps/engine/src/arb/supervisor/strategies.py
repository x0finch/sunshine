"""The strategy list in the main database, and the human decisions that put one live.

A strategy is described by its manifest; a passkey-signed registration in the item store
puts the manifest live or takes it off, and the signing machine verifies the same
registration itself before trusting the item key in it. Rows of kind `rule` are left from
the retired version 1 path: they are listed, never run, and hold no subaccount.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Protocol

import psycopg
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from arb.items.codec import GENESIS, verify
from arb.items.contracts import manifest_hash
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.agents import Candidate, ManifestStore, check_registration_v2, stored_manifest
from arb.supervisor.state import Decision, Facts, runs

log = logging.getLogger(__name__)

# The longest a registration may stay usable; matches the signer's rule.
MAX_LIFETIME = timedelta(minutes=15)


@dataclass(frozen=True)
class Strategy:
    id: str
    subaccount: str
    strategy_path: str
    config_path: str
    config: dict[str, Any]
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

    def live_env(self) -> str | None:
        """The environment it is enabled for, or None while it is taken off."""
        return self.env if self.enabled else None

    def run_hash(self) -> str:
        """What a running child was started with: a change restarts it. The environment too:
        a take-off and an enable for the other environment, applied in one pass, keep the hash."""
        return f"{self.approved_hash or ''}@{self.env}"

    def runnable(self) -> bool:
        # A `rule` row belongs to the retired version 1 path: nothing runs it. Otherwise it
        # runs exactly when it is enabled with an approved manifest (contracts/strategy_states).
        return self.kind == "agent" and self.enabled and self.approved_hash is not None


_COLUMNS = (
    "id, subaccount, strategy_path, config_path, config, item_public_key, enabled, approved_hash, "
    "kind, agent, approved_registration, env"
)


def strategy_rows(dsn: str) -> list[Strategy]:
    with psycopg.connect(dsn) as conn:
        rows = conn.execute(f"SELECT {_COLUMNS} FROM strategies ORDER BY id").fetchall()
    return [Strategy(*r) for r in rows]


class StrategyTables(Protocol):
    def rows(self) -> list[Strategy]: ...
    def set_public_key(self, strategy: str, public_key: str) -> None: ...
    def set_enabled(
        self,
        strategy: str,
        enabled: bool,
        approved_hash: str | None,
        registration: str | None,
        env: str | None = None,
    ) -> None: ...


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

    def set_enabled(
        self,
        strategy: str,
        enabled: bool,
        approved_hash: str | None,
        registration: str | None,
        env: str | None = None,
    ) -> None:
        """`registration` and `env` come with an applied enable; None (a disable) keeps those
        recorded."""
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "UPDATE strategies SET enabled=%s, approved_hash=%s, "
                "approved_registration=COALESCE(%s, approved_registration), "
                "env=COALESCE(%s, env), updated_at=now() WHERE id=%s",
                (enabled, approved_hash, registration, env, strategy),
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


def subaccount_owner(strategy: Strategy, others: Iterable[Strategy]) -> str | None:
    """Another strategy holding this one's subaccount: one ever approved.

    Two strategies in one subaccount would share positions, so neither's limits would hold.
    One taken off may still hold positions there; one never approved holds nothing. A
    retired `rule` row can never run again, so it holds nothing: a strategy started on its
    subaccount starts only once that holds nothing its own items do not explain.
    """
    for other in others:
        if other.id == strategy.id or other.subaccount != strategy.subaccount:
            continue
        if other.kind != "rule" and (other.enabled or other.approved_hash is not None):
            return other.id
    return None


def held_manifests(
    strategies: Iterable[Strategy], store: ManifestStore
) -> dict[str, dict[str, Any] | None]:
    """The manifest last approved for each strategy, live or taken off, as the uid rule reads it.

    Only a manifest names a uid, so a retired `rule` row holds none, as it holds no subaccount.
    """
    return {
        s.id: stored_manifest(store, s.approved_hash)
        for s in strategies
        if s.kind != "rule" and s.approved_hash is not None
    }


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
    ) -> None:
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
            version_2 = isinstance(row.body, dict) and row.body.get("version") == 2
            reason: str | None
            if not version_2:
                reason = "version 1 is retired: a strategy is put live by its manifest"
            elif self._manifests is None:
                reason = "no manifest store"
            else:
                candidate = None
                if strategy is not None:
                    candidate = Candidate(
                        strategy.kind,
                        strategy.subaccount,
                        strategy.item_public_key,
                        strategy.approved_hash,
                        subaccount_owner(strategy, current.values()),
                        held_manifests(current.values(), self._manifests),
                        strategy.live_env(),
                    )
                reason = check_registration_v2(
                    row.id,
                    row.body,
                    row.assertion,
                    candidate,
                    self._manifests,
                    self._passkey,
                    self._now(),
                    MAX_LIFETIME,
                )
            if reason is not None:
                log.warning(f"registration {row.id[:12]}: refused: {reason}")
                continue
            assert strategy is not None
            expires = datetime.fromisoformat(row.body["expires_at"].replace("Z", "+00:00"))
            self._used.mark_used(row.id, expires)
            enable = row.body["action"] == "enable"
            # The manifest last approved stays named after a disable: the next version must
            # replace it, and an older approval cannot come back.
            approved = manifest_hash(row.body["manifest"]) if enable else strategy.approved_hash
            self._strategies.set_enabled(
                strategy.id,
                enable,
                approved,
                row.id if enable else None,
                row.body["env"] if enable else None,
            )
            log.warning(
                f"registration {row.id[:12]}: {strategy.id} "
                + (f"enabled for {row.body['env']}" if enable else "off")
            )
        return {s.id: s for s in self._strategies.rows() if s.runnable() and self._runs(s)}

    def _runs(self, s: Strategy) -> bool:
        """The signer's word on the registration applied for the approved manifest."""
        rid = s.approved_registration
        approval = None if rid is None or self._decisions is None else self._decisions.of(rid)
        return runs(Facts(enabled=s.enabled, approved=s.approved_hash, approval=approval))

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


def plan(
    wanted: Mapping[str, Strategy], running: Mapping[str, str]
) -> tuple[list[str], list[Strategy]]:
    """Which children to stop and which to start; `running` maps each to its `run_hash`."""
    stops = [
        name
        for name, approved in running.items()
        if name not in wanted or wanted[name].run_hash() != approved
    ]
    starts = [s for name, s in wanted.items() if name not in running or name in stops]
    return stops, starts
