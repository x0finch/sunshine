from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from enum import Enum


class RiskDirection(Enum):
    """Which way a parameter must move for the change to add risk."""

    NEUTRAL = 0
    HIGHER_IS_RISKIER = 1
    LOWER_IS_RISKIER = -1


class InvalidValue(Exception):
    """A value an operator sent that cannot be accepted; the message is shown to them."""


@dataclass(frozen=True, slots=True)
class Tunable:
    """One strategy parameter an operator may change at runtime.

    A strategy lists its tunables; the control layer builds every command and button
    from that list, so a new strategy needs no change there.
    """

    key: str
    label: str
    integer: bool
    minimum: Decimal
    maximum: Decimal
    choices: tuple[str, ...] = ()
    risk: RiskDirection = RiskDirection.NEUTRAL

    def parse(self, raw: str) -> Decimal:
        try:
            value = Decimal(raw.strip())
        except InvalidOperation as exc:
            raise InvalidValue(f"{self.label}必须是数字") from exc
        if not value.is_finite():
            raise InvalidValue(f"{self.label}必须是数字")
        if self.integer and value != value.to_integral_value():
            raise InvalidValue(f"{self.label}必须是整数")
        if not self.minimum <= value <= self.maximum:
            raise InvalidValue(f"{self.label}必须在 {self.minimum} 到 {self.maximum} 之间")
        return value

    def adds_risk(self, old: Decimal, new: Decimal) -> bool:
        if self.risk is RiskDirection.HIGHER_IS_RISKIER:
            return new > old
        if self.risk is RiskDirection.LOWER_IS_RISKIER:
            return new < old
        return False

    def show(self, value: Decimal) -> str:
        return str(int(value)) if self.integer else f"{value.normalize():f}"


def effective(
    tunables: tuple[Tunable, ...],
    defaults: Mapping[str, Decimal],
    overrides: Mapping[str, str],
) -> dict[str, Decimal]:
    """Defaults with valid overrides applied; a stored value that no longer parses is ignored."""
    values = dict(defaults)
    for tunable in tunables:
        raw = overrides.get(tunable.key)
        if raw is None:
            continue
        try:
            values[tunable.key] = tunable.parse(raw)
        except InvalidValue:
            continue
    return values
