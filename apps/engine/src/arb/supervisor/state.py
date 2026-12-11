"""A strategy's state, derived from facts already in the databases.

The definition is `contracts/strategy_states.json`; the console derives the same states in
TypeScript, and both reproduce `contracts/vectors/strategy_state.json`. What the signer decided
about a registration comes from its receipts, never from a guess at its hold. The supervisor
uses the state where it decides whether a strategy's process may start. No state machine
library: the state is a pure function of the facts, and nothing stores it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

State = Literal[
    "draft",
    "enable_requested",
    "held",
    "waiting_for_keys",
    "running",
    "new_version",
    "taken_off",
    "refused",
]


@dataclass(frozen=True)
class Request:
    """An enable request, with the `previous` of the manifest it names."""

    manifest: str
    previous: str | None
    requested_at: datetime


@dataclass(frozen=True)
class Decision:
    """The latest receipt the signer wrote about a registration."""

    status: Literal["held", "applied", "undone", "refused"]
    detail: str | None = None
    hold_ends: str | None = None


@dataclass(frozen=True)
class Registration:
    """The strategy's latest registration; `manifest` is the hash it enables or takes off."""

    action: Literal["enable", "disable"]
    manifest: str
    submitted_at: datetime
    decision: Decision | None = None


@dataclass(frozen=True)
class KeyReceipt:
    """A receipt the signer wrote about a key request or key binding for one trade slot."""

    slot: str
    status: Literal["held", "applied", "undone", "refused"]
    detail: str | None = None


@dataclass(frozen=True)
class Facts:
    enabled: bool
    approved: str | None
    requests: Sequence[Request] = ()
    registration: Registration | None = None
    # The signer's word on the registration the supervisor applied for the approved manifest.
    approval: Decision | None = None
    read_slots: Sequence[str] = ()
    # Read slots with a key request version 2 key; they count only for a slot never bound.
    read_keys: frozenset[str] = field(default_factory=frozenset)
    # Each read slot ever bound to a library key: whether that binding is in force.
    read_bindings: Mapping[str, bool] = field(default_factory=dict)
    trade_slots: Sequence[str] = ()
    # The signer's key receipts naming the strategy, oldest first.
    trade_receipts: Sequence[KeyReceipt] = ()


@dataclass(frozen=True)
class StrategyState:
    state: State
    # The slots it waits for; empty in any other state.
    slots: tuple[str, ...] = ()
    hold_ends: str | None = None
    reason: str | None = None


def read_key_in_use(f: Facts, slot: str) -> bool:
    """A slot once bound uses only its binding; one never bound, its version 2 key."""
    bound = f.read_bindings.get(slot)
    return slot in f.read_keys if bound is None else bound


def trade_key_in_use(f: Facts, slot: str) -> bool:
    """Whether the latest receipt that applied a key to the slot or ended its binding applied
    one; a hold, a refusal or an undo in the hold changes nothing."""
    last = None
    for r in f.trade_receipts:
        if r.slot != slot:
            continue
        if r.status == "applied" or (
            r.status == "undone" and (r.detail or "").startswith("unbound")
        ):
            last = r.status
    return last == "applied"


def derive(f: Facts) -> StrategyState:
    open_requests = [r for r in f.requests if r.manifest != f.approved and r.previous == f.approved]
    reg = f.registration
    # Only an enable's decision changes what the strategy is: a disable is off at once.
    enable = reg if reg is not None and reg.action == "enable" else None
    decided = None if enable is None else enable.decision
    if decided is not None and decided.status == "held":
        return StrategyState("held", hold_ends=decided.hold_ends)
    if f.enabled and f.approved is not None:
        if f.approval is not None and f.approval.status == "undone":
            return StrategyState("taken_off")
        if f.approval is not None and f.approval.status == "refused":
            return StrategyState("refused", reason=f.approval.detail)
        missing = tuple(s for s in f.read_slots if not read_key_in_use(f, s)) + tuple(
            s for s in f.trade_slots if not trade_key_in_use(f, s)
        )
        if missing:
            return StrategyState("waiting_for_keys", missing)
        return StrategyState("new_version" if open_requests else "running")
    if (
        enable is not None
        and decided is not None
        and decided.status == "refused"
        and not any(r.requested_at > enable.submitted_at for r in open_requests)
    ):
        return StrategyState("refused", reason=decided.detail)
    if open_requests:
        return StrategyState("enable_requested")
    return StrategyState("taken_off" if f.approved is not None else "draft")


def runs(f: Facts) -> bool:
    """Whether the supervisor runs the strategy's processes (contracts/strategy_states.json).

    Enabled with an approved manifest, and the signer holds or applied the registration the
    supervisor applied for it. Rows after it change nothing until the supervisor applies one.
    """
    if not f.enabled or f.approved is None or f.approval is None:
        return False
    return f.approval.status in ("held", "applied")
