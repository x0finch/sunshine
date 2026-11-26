from __future__ import annotations

from math import erf, log, sqrt

from arb.core.types import OptionKind


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + erf(x / sqrt(2.0)))


def bs_delta(spot: float, strike: float, years: float, vol: float, kind: OptionKind) -> float:
    """Black-Scholes delta with zero rates, the convention the backtest selected strikes by."""
    if years <= 0 or vol <= 0:
        raise ValueError("years and vol must be positive")
    d1 = (log(spot / strike) + 0.5 * vol * vol * years) / (vol * sqrt(years))
    call = _norm_cdf(d1)
    return call if kind is OptionKind.CALL else call - 1.0
