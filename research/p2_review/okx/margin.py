# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
from base import *
import json
from p1p2_replicate import prices

v, log = pickle.load(open(D + "log.pkl", "rb"))
M, S = load()
bars = {r[0]: (r[1], r[2], r[3]) for r in json.loads((CACHE / "hourly.json").read_text())}
C = 0.03


def state(cash, held, spot, at, volx=1.0, cap=9.0, c=C):
    """equity, long value, MMR (+7%-capped liquidation fee), IMR ; spot may be an array"""
    s = np.asarray(spot, float)
    eq = cash + 0 * s
    L = 0 * s
    mm = 0 * s
    im = 0 * s
    for p in held:
        y = max(p["expiry"] - at, HOUR / 4) / YEAR
        m = np.maximum(prices(s, p["strike"], y, min(p["vol"] * volx, cap), p["put"]), 0)
        eq = eq + p["qty"] * m
        if p["qty"] > 0:
            L = L + p["qty"] * m
        else:
            q = -p["qty"]
            otm = np.maximum((s - p["strike"] if p["put"] else p["strike"] - s) / s, 0)
            mm = mm + q * (
                (np.maximum(c, c * m) if p["put"] else c) + m + np.minimum(0.0003, 0.07 * m)
            )
            im = im + q * (np.maximum(0.1, 0.15 - otm) + m)
    return eq, L, mm, im


A = lambda eq, L, mm, cash: (
    cash / np.maximum(mm, 1e-9)
)  # cash (longs not collateral) over MMR (which holds the shorts' mark)
B = lambda eq, L, mm, cash: (
    (eq - L) / np.maximum(mm, 1e-9)
)  # strictest reading: shorts' mark also deducted from equity
if __name__ == "__main__":
    rows = []
    for at, spot, cash, equity, held in log:
        lo, hi = min(bars[at][1:]), max(bars[at][1:])
        x = [state(cash, held, s, at, k) for s, k in ((spot, 1), (lo, 1.15), (hi, 1.15))]
        rows.append(
            (
                at,
                x[0][3] / cash,
                min(9, A(*x[0][:3], cash)),
                min(9, A(*x[1][:3], cash), A(*x[2][:3], cash)),
                min(9, B(*x[0][:3], cash)),
                min(9, B(*x[1][:3], cash), B(*x[2][:3], cash)),
                x[0][2] / cash,
            )
        )
    R = np.array(rows, float)
    sh = lambda i: dt.datetime.fromtimestamp(R[i, 0] / 1000, dt.UTC).strftime("%Y-%m-%d %H")
    print(
        "IMR/cash: median(held) %.2f p99 %.2f max %.2f at %s"
        % (
            np.median(R[R[:, 1] > 0, 1]),
            np.percentile(R[:, 1], 99),
            R[:, 1].max(),
            sh(R[:, 1].argmax()),
        )
    )
    for j, n in ((2, "A hourly"), (3, "A in hour"), (4, "B hourly"), (5, "B in hour")):
        i = R[:, j].argmin()
        print(
            n,
            "min margin ratio %.2f at %s" % (R[i, j], sh(i)),
            "hours<3: %d, <2: %d, <1: %d" % tuple((R[:, j] < k).sum() for k in (3, 2, 1)),
        )
    # order blocks: requirement at each open
    ev = pickle.load(open(D + "ev.pkl", "rb"))
    free = [1 - r[1] for r in rows]
    print("lowest free margin after orders, share of cash: %.2f" % min(free))
    # wipe-out moves
    g = np.r_[np.arange(-0.95, 0, 0.01), np.arange(0, 3, 0.02)]
    out = []
    for at, spot, cash, equity, held in log[::3]:
        if not held:
            out.append((-1, 9, -1, 9, -1, 9, 0))
            continue
        eq, L, mm, im = state(cash, held, spot * (1 + g), at, 1.5, 3.0)

        def edge(bad):
            d = g[(g < 0) & bad]
            u = g[(g >= 0) & bad]
            return (d.max() if len(d) else -1), (u.min() if len(u) else 9)

        legs = {p["leg"] for p in held}
        k = ("ma" in legs) + 2 * ("fly" in legs)
        pt = any(p["leg"] == "ma" and p["put"] for p in held)
        out.append((*edge(eq <= 0), *edge(cash <= mm), *edge(eq - L <= mm), k + (10 if pt else 0)))
    O = np.array(out)
    for k, n in (
        (0, "flat/trend"),
        (1, "short call"),
        (11, "short put"),
        (2, "fly only"),
        (3, "short call+fly"),
        (13, "short put+fly"),
    ):
        q = O[O[:, 6] == k]
        if len(q):
            print(
                n,
                "share %.2f" % (len(q) / len(O)),
                "| equity 0: down med %.0f%% worst %.0f%%, up med %.0f%% worst %.0f%%"
                % (
                    100 * np.median(q[:, 0]),
                    100 * q[:, 0].max(),
                    100 * np.median(q[:, 1]),
                    100 * q[:, 1].min(),
                ),
                "| liq A: %.0f/%.0f up %.0f/%.0f"
                % (
                    100 * np.median(q[:, 2]),
                    100 * q[:, 2].max(),
                    100 * np.median(q[:, 3]),
                    100 * q[:, 3].min(),
                ),
                "| liq B: %.0f/%.0f up %.0f/%.0f"
                % (
                    100 * np.median(q[:, 4]),
                    100 * q[:, 4].max(),
                    100 * np.median(q[:, 5]),
                    100 * q[:, 5].min(),
                ),
            )

    # replays
    def replay(day, volx, hrs=48, stopcost=1, starts=log[::6], flip=False, h0=0, delay=0):
        t0 = ms(day, h0)
        b = [bars[t0 + i * HOUR] for i in range(hrs + 1)]
        s0 = b[0][0]
        f = (lambda x: s0 / x) if flip else (lambda x: x / s0)
        res = []
        for at, spot, cash, equity, held in starts:
            low = 0.0
            ra = rb = 9.0
            held = list(held)
            end = None
            for i in range(0, hrs):
                now = at + i * HOUR
                op = spot * f(b[i][0])
                keep = []
                for p in held:
                    if p["expiry"] <= now:
                        cash += p["qty"] * payoff(p["strike"], p["put"], op)
                        continue
                    if (
                        i
                        and p["leg"] == "ma"
                        and p["expiry"] - now >= 2 * HOUR
                        and (op <= p["strike"] if p["put"] else op >= p["strike"])
                    ):
                        w = float(
                            prices(
                                op,
                                p["strike"],
                                (p["expiry"] - now) / YEAR,
                                min(p["vol"] * volx, 3.0),
                                p["put"],
                            )
                        )
                        w += stopcost * 0.0005
                        cash += p["qty"] * (w + 0.0003)
                        continue
                    keep.append(p)
                held = keep
                for s in (op, spot * f(b[i][1]), spot * f(b[i][2])):
                    eq, L, mm, im = state(cash, held, s, now + HOUR / 2, 1 if i == 0 else volx, 3.0)
                    low = min(low, eq / equity - 1)
                    if mm > 0:
                        ra = min(ra, A(eq, L, mm, cash))
                        rb = min(rb, B(eq, L, mm, cash))
            res.append((low, ra, rb))
        return np.array(res, float)

    pickle.dump(0, open(D + "x", "wb"))
    for n, day, vx, fl, sc, h0 in (
        ("12-13 Mar 2020", dt.date(2020, 3, 12), 2, 0, 1, 0),
        ("12-13 Mar 2020, stops pay 10 ticks", dt.date(2020, 3, 12), 2, 0, 10, 0),
        ("12-13 Mar 2020 from 10:00", dt.date(2020, 3, 12), 2, 0, 4, 10),
        ("19 May 2021", dt.date(2021, 5, 19), 1.6, 0, 1, 0),
        ("19 May 2021 from 12:00, stops 10 ticks", dt.date(2021, 5, 19), 1.6, 0, 10, 12),
        ("Mar 2020 mirrored up", dt.date(2020, 3, 12), 2, 1, 4, 0),
    ):
        r = replay(day, vx, flip=fl, stopcost=sc, h0=h0, hrs=40 if h0 else 48)
        print(
            n,
            "low: median %.0f p5 %.0f p1 %.0f worst %.0f%%"
            % tuple(100 * np.percentile(r[:, 0], [50, 5, 1, 0])),
            "| ratio A min %.2f, starts liquidated %.1f%% | B min %.2f, %.1f%%"
            % (
                r[:, 1].min(),
                100 * (r[:, 1] <= 1).mean(),
                r[:, 2].min(),
                100 * (r[:, 2] <= 1).mean(),
            ),
            "n",
            len(r),
            flush=True,
        )
