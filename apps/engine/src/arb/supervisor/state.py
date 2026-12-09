"""A strategy's state, derived from facts already in the databases.

The definition is `contracts/strategy_states.json`; the console derives the same states in
TypeScript, and both reproduce `contracts/vectors/strategy_state.json`. What the signer decided
about a registration comes from its receipts, never from a guess at its hold. The supervisor
uses the state where it decides whether a strategy's process may start. No state machine
library: the state is a pure function of the facts, and nothing stores it.
"""

from __future__ import annotations

from collections.abc import Sequence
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
class Facts:
    enabled: bool
    approved: str | None
    requests: Sequence[Request] = ()
    registration: Registration | None = None
    read_slots: Sequence[str] = ()
    read_keys: frozenset[str] = field(default_factory=frozenset)
    trade_slots: Sequence[str] = ()
    trade_keys: frozenset[str] = field(default_factory=frozenset)


@dataclass(frozen=True)
class StrategyState:
    state: State
    # The slots it waits for; empty in any other state.
    slots: tuple[str, ...] = ()
    hold_ends: str | None = None
    reason: str | None = None


def derive(f: Facts) -> StrategyState:
    open_requests = [r for r in f.requests if r.manifest != f.approved and r.previous == f.approved]
    reg = f.registration
    # Only an enable's decision changes what the strategy is: a disable is off at once.
    enable = reg if reg is not None and reg.action == "enable" else None
    decided = None if enable is None else enable.decision
    if decided is not None and decided.status == "held":
        return StrategyState("held", hold_ends=decided.hold_ends)
    if f.enabled and f.approved is not None:
        if enable is not None and decided is not None and enable.manifest == f.approved:
            if decided.status == "undone":
                return StrategyState("taken_off")
            if decided.status == "refused":
                return StrategyState("refused", reason=decided.detail)
        missing = tuple(s for s in f.read_slots if s not in f.read_keys) + tuple(
            s for s in f.trade_slots if s not in f.trade_keys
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

    Enabled with an approved manifest, and the signer holds or applied the enable of that
    manifest: one it undid, refused or has not decided yet runs nothing. A later registration
    the supervisor did not apply (another version, a disable) leaves the approved one as it is.
    """
    reg = f.registration
    if not f.enabled or f.approved is None or reg is None:
        return False
    if reg.action != "enable" or reg.manifest != f.approved:
        return True
    return reg.decision is not None and reg.decision.status in ("held", "applied")
