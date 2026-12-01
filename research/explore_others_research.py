"""Seller structures other than the SMA-strike rule, on real Deribit data, 2019-07 to 2026-11.

Every variant runs in-sample (2019-07-01 to 2022-12-31) filled at mark and as a taker.
The selection rule is fixed before looking at later data: the highest in-sample taker
return whose in-sample drawdown, at mark and as a taker, is no deeper than -30%. The
chosen variants then run untouched out of sample (2023-01-01 to 2026-11-28) and over the
whole period, each starting flat with 1 BTC.

"Taker" uses the measured median taker discount / markup against mark, per option price
bucket (`explore_others_data.bucket_crossing`): cheap far out-of-the-money options cost
far more of their premium to cross than near-the-money ones.

    uv run python research/explore_others_research.py
"""

from __future__ import annotations

import json
import multiprocessing
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parent))

from explore_others_data import OUT, load
from explore_others_engine import END, IS_END, IS_START, OOS_START, Market, Spec, simulate

DD_LIMIT = -30.0
HOURS_6 = (6, 12, 18)
EVERY_HOUR = tuple(range(1, 24))
TENORS = {7: (4, 10, 7), 14: (8, 21, 14), 28: (21, 28, 28), 45: (35, 50, 45)}
ROUND_ONE_TENORS = (7, 14, 28)


def variants() -> list[Spec]:
    out = [Spec("baseline SMA strike 14d", structure="sma", breach=True)]
    # Unhedged short strangles, delta-selected.
    for d in (0.1, 0.2, 0.3):
        for t in ROUND_ONE_TENORS:
            lo, hi, tg = TENORS[t]
            for breach in (False, True):
                name = f"strangle {d:.2f}d {t}d {'breach' if breach else 'hold'}"
                out.append(Spec(name, delta=d, lo=lo, hi=hi, target=tg, breach=breach))
    for t in (14, 28):
        lo, hi, tg = TENORS[t]
        for d in (0.2, 0.3):
            out.append(
                Spec(
                    f"strangle {d:.2f}d {t}d delta-exit 0.5",
                    delta=d,
                    lo=lo,
                    hi=hi,
                    target=tg,
                    delta_exit=0.5,
                )
            )
            out.append(
                Spec(
                    f"strangle {d:.2f}d {t}d stop 2x premium",
                    delta=d,
                    lo=lo,
                    hi=hi,
                    target=tg,
                    stop=1.0,
                )
            )
            out.append(
                Spec(
                    f"strangle {d:.2f}d {t}d breach, 2 staggered",
                    delta=d,
                    lo=lo,
                    hi=hi,
                    target=tg,
                    breach=True,
                    stagger=2,
                )
            )
    # Iron condors: the same strangle with bought wings.
    for d, w in ((0.2, 0.05), (0.3, 0.1)):
        for t in (14, 28):
            lo, hi, tg = TENORS[t]
            for breach in (False, True):
                out.append(
                    Spec(
                        f"condor {d:.2f}/{w:.2f}d {t}d {'breach' if breach else 'hold'}",
                        structure="condor",
                        delta=d,
                        wing_delta=w,
                        lo=lo,
                        hi=hi,
                        target=tg,
                        breach=breach,
                    )
                )
    # Covered call: on a coin account this is a short call and nothing else.
    for d in (0.1, 0.2, 0.3):
        for t in (7, 14, 28):
            lo, hi, tg = TENORS[t]
            out.append(
                Spec(
                    f"covered call {d:.2f}d {t}d",
                    structure="call",
                    delta=d,
                    lo=lo,
                    hi=hi,
                    target=tg,
                )
            )
    # Delta-hedged short straddles and strangles with the perpetual.
    hedges = {
        "daily": dict(hedge_hours=()),
        "12h": dict(hedge_hours=(12,)),
        "6h": dict(hedge_hours=HOURS_6),
        "1h": dict(hedge_hours=EVERY_HOUR),
        "band 5%": dict(hedge_hours=EVERY_HOUR, hedge_band=0.05),
        "band 10%": dict(hedge_hours=EVERY_HOUR, hedge_band=0.10),
        "band 20%": dict(hedge_hours=EVERY_HOUR, hedge_band=0.20),
    }
    for structure, d in (("straddle", 0.5), ("strangle", 0.25)):
        for t in (7, 14, 28):
            lo, hi, tg = TENORS[t]
            for label, h in hedges.items():
                out.append(
                    Spec(
                        f"hedged {structure} {t}d {label}",
                        structure=structure,
                        delta=d,
                        lo=lo,
                        hi=hi,
                        target=tg,
                        **h,
                    )
                )
    # Delta-selected short option on the SMA side (put above the average, call below).
    for d in (0.2, 0.3, 0.4):
        for t in (14, 28):
            lo, hi, tg = TENORS[t]
            out.append(
                Spec(
                    f"trend-side {d:.2f}d {t}d breach",
                    structure="strangle",
                    delta=d,
                    lo=lo,
                    hi=hi,
                    target=tg,
                    breach=True,
                    trend="sma",
                )
            )
    return out + round_two()


def round_two() -> list[Spec]:
    """Added after round one failed out of sample; still chosen by the in-sample rule."""
    out = []
    # Short puts alone: the first leg of the wheel, which on a coin account is all of it.
    for d in (0.1, 0.2, 0.3):
        for t in (14, 28, 45):
            lo, hi, tg = TENORS[t]
            for breach in (False, True):
                out.append(
                    Spec(
                        f"short put {d:.2f}d {t}d {'breach' if breach else 'hold'}",
                        structure="put",
                        delta=d,
                        lo=lo,
                        hi=hi,
                        target=tg,
                        breach=breach,
                    )
                )
    lo, hi, tg = TENORS[45]
    for d in (0.1, 0.2, 0.3):
        for label, extra in (
            ("hold", {}),
            ("breach", dict(breach=True)),
            ("delta-exit 0.5", dict(delta_exit=0.5)),
        ):
            out.append(
                Spec(f"strangle {d:.2f}d 45d {label}", delta=d, lo=lo, hi=hi, target=tg, **extra)
            )
        out.append(
            Spec(f"covered call {d:.2f}d 45d", structure="call", delta=d, lo=lo, hi=hi, target=tg)
        )
    # Hedged straddles only when implied volatility is over 14-day realized.
    for t in (14, 28):
        lo, hi, tg = TENORS[t]
        for gap in (0.0, 0.05):
            for label, h in (
                ("6h", dict(hedge_hours=HOURS_6)),
                ("band 10%", dict(hedge_hours=EVERY_HOUR, hedge_band=0.10)),
            ):
                out.append(
                    Spec(
                        f"hedged straddle {t}d {label}, IV > RV+{gap:.2f}",
                        structure="straddle",
                        lo=lo,
                        hi=hi,
                        target=tg,
                        vol_filter=gap,
                        **h,
                    )
                )
    return out


MARKET: dict = {}


def spearman(xs, ys) -> float:
    def ranks(v):
        order = sorted(range(len(v)), key=lambda i: v[i])
        r = [0.0] * len(v)
        for rank, i in enumerate(order):
            r[i] = rank
        return r

    rx, ry = ranks(xs), ranks(ys)
    n = len(xs)
    mx, my = sum(rx) / n, sum(ry) / n
    cov = sum((a - mx) * (b - my) for a, b in zip(rx, ry, strict=True))
    vx = sum((a - mx) ** 2 for a in rx)
    vy = sum((b - my) ** 2 for b in ry)
    return cov / (vx * vy) ** 0.5


def _run(job):
    spec, mode, start, end = job
    return simulate(MARKET[mode], spec, start, end)


def run_all(jobs):
    with multiprocessing.get_context("fork").Pool(4) as pool:
        return pool.map(_run, jobs, chunksize=1)


def line(name, a, b, keys=("cagr%", "maxdd%", "worst_day%")):
    cells = " ".join(f"{a[k]:7}" for k in keys) + " |" + " ".join(f"{b[k]:7}" for k in keys)
    return f"{name:44} {cells} {a['trades']:5}"


def main() -> None:
    m = load()
    MARKET["mark"] = Market(m, "mark")
    MARKET["taker"] = Market(m, "bucket")
    MARKET["generic"] = Market(m, "generic")
    specs = variants()
    print(f"{len(specs)} variants, of which {len(specs) - 1} are new")

    jobs = [(s, mode, IS_START, IS_END) for s in specs for mode in ("mark", "taker")]
    results = run_all(jobs)
    ins = {s.name: (results[2 * i], results[2 * i + 1]) for i, s in enumerate(specs)}
    # Out of sample for every variant, shown only to measure how well in-sample ranks
    # carry forward; the selection below never reads it.
    later = dict(
        zip(
            (s.name for s in specs),
            run_all([(s, "taker", OOS_START, END) for s in specs]),
            strict=True,
        )
    )
    print(
        "\n## In sample 2019-07-01 to 2022-12-31: mark (cagr, maxdd, worst day) | taker, "
        "trades || out of sample taker cagr, maxdd"
    )
    for name, (a, b) in sorted(ins.items(), key=lambda kv: -kv[1][1]["cagr%"]):
        print(line(name, a, b), f"|| {later[name]['cagr%']:6} {later[name]['maxdd%']:6}")
    print(
        "rank correlation in-sample vs out-of-sample taker cagr:",
        round(
            spearman(
                [ins[s.name][1]["cagr%"] for s in specs], [later[s.name]["cagr%"] for s in specs]
            ),
            2,
        ),
    )

    eligible = [
        s
        for s in specs[1:]
        if ins[s.name][0]["maxdd%"] >= DD_LIMIT and ins[s.name][1]["maxdd%"] >= DD_LIMIT
    ]
    eligible.sort(key=lambda s: -ins[s.name][1]["cagr%"])
    chosen = [specs[0], *eligible[:6]]
    print("\n## Chosen by the in-sample rule (top six eligible), then untouched later")
    periods = {"in": (IS_START, IS_END), "out": (OOS_START, END), "all": (IS_START, END)}
    jobs = [
        (s, mode, a, b)
        for s in chosen
        for (a, b) in periods.values()
        for mode in ("mark", "taker", "generic")
    ]
    results = iter(run_all(jobs))
    table = {}
    for s in chosen:
        table[s.name] = {
            p: {mode: next(results) for mode in ("mark", "taker", "generic")} for p in periods
        }
        for p in periods:
            r = table[s.name][p]
            print(
                line(f"{s.name} [{p}]", r["mark"], r["taker"]),
                f"generic-taker {r['generic']['cagr%']}",
            )
        print(f"{'':44} by year (all, mark) {table[s.name]['all']['mark']['years']}")
        print(f"{'':44} by year (all, taker) {table[s.name]['all']['taker']['years']}")
        r = table[s.name]["all"]["mark"]
        print(
            f"{'':44} fees {r['fees']} hedge fees {r['hedge_fees']} funding {r['funding']}"
            f" closed early {r['closed_early']}"
        )
    (OUT / "results.json").write_text(
        json.dumps({"in_sample": ins, "chosen": table}, default=str, indent=1)
    )


if __name__ == "__main__":
    main()
