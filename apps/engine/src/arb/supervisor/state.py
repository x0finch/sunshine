"""A strategy's state, derived from facts already in the databases.

The definition is `contracts/strategy_states.json`; the console derives the same states in
TypeScript, and both reproduce `contracts/vectors/strategy_state.json`. The supervisor uses it
where it decides whether a strategy's process may start. No state machine library: the
state is a pure function of the facts, and nothing stores it.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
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

# The states in which the strategy is enabled with an approved manifest: its process runs.
RUNS: frozenset[State] = frozenset({"held", "waiting_for_keys", "running", "new_version"})


@dataclass(frozen=True)
class Request:
    """An enable request, with the `previous` of the manifest it names."""

    manifest: str
    previous: str | None
    requested_at: datetime


@dataclass(frozen=True)
class Registration:
    """The strategy's latest registration; `manifest` is the hash it enables or takes off."""

    action: Literal["enable", "disable"]
    manifest: str
    submitted_at: datetime
    expires_at: datetime


@dataclass(frozen=True)
class Facts:
    now: datetime
    enabled: bool
    approved: str | None
    hold_seconds: float = 0
    requests: Sequence[Request] = ()
    registration: Registration | None = None
    read_slots: Sequence[str] = ()
    read_keys: frozenset[str] = field(default_factory=frozenset)


@dataclass(frozen=True)
class StrategyState:
    state: State
    # The read slots it waits for; empty in any other state.
    slots: tuple[str, ...] = ()

    @property
    def runs(self) -> bool:
        return self.state in RUNS


def derive(f: Facts) -> StrategyState:
    open_requests = [r for r in f.requests if r.manifest != f.approved and r.previous == f.approved]
    reg = f.registration
    if f.enabled and f.approved is not None:
        if (
            reg is not None
            and reg.action == "enable"
            and reg.manifest == f.approved
            and f.now < reg.submitted_at + timedelta(seconds=f.hold_seconds)
        ):
            return StrategyState("held")
        missing = tuple(s for s in f.read_slots if s not in f.read_keys)
        if missing:
            return StrategyState("waiting_for_keys", missing)
        return StrategyState("new_version" if open_requests else "running")
    if (
        reg is not None
        and reg.action == "enable"
        and reg.expires_at <= f.now
        and not any(r.requested_at > reg.submitted_at for r in open_requests)
    ):
        return StrategyState("refused")
    if open_requests:
        return StrategyState("enable_requested")
    return StrategyState("taken_off" if f.approved is not None else "draft")
