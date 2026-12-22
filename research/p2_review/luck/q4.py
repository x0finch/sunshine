# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *

M = pickle.load(open(OUT + "/m3.pkl", "rb"))
E = Eng(M)
yr = np.array([d.year for d in DAYS])
YS = range(2020, 2027)
r = np.random.default_rng(5)
S = E.S
leg = {"ma": E.ma(), "fly": E.fly(), "trend": E.trend()}


def hedged(t):
    i0, i1 = t["i0"], min(t["i1"], NH - 1)
    n = i1 - i0
    if n < 1:
        return None
    sp = S[i0 : i1 + 1]
    x = 1 / sp
    y = (t["expiry"] - (T0 + np.arange(i0, i1) * HOUR)) / YEAR
    v = t["vols"][:n]
    h = 1e-4
    cx = (
        prices(1 / (x[:-1] * (1 + h)), t["k"], y, v, t["put"])
        - prices(1 / (x[:-1] * (1 - h)), t["k"], y, v, t["put"])
    ) / (2 * h * x[:-1])
    hp = (cx * np.diff(x)).sum()
    raw = t["op"] + (
        t["ex"] if t["ex"] is not None and t["i1"] < NH else t["side"] * t["marks"][-1]
    )
    ideal = -t["side"] * t["price"] + (
        t["ex"] if t["ex"] is not None and t["i1"] < NH else t["side"] * t["marks"][-1]
    )
    return raw, raw - t["side"] * hp, ideal - t["side"] * hp


print(
    "DELTA HEDGED (hourly, free hedge), % of notional, sum by year: raw | hedged net of option costs"
)
for g, ts in leg.items():
    d = {}
    for t in ts:
        q = 1 if g != "trend" else 0.01 / t["cost"]
        h = hedged(t)
        if h:
            k = (t["i0"], t["k"] if g == "trend" else 0)
            d[k] = d.get(k, np.zeros(3)) + 100 * q * np.array(h)
    X = np.array(list(d.values()))
    y = np.array([DAYS[k[0] // 24].year for k in d])
    tt = lambda x: x.mean() / x.std(ddof=1) * len(x) ** 0.5
    print(
        g,
        "all raw %.1f (t %.2f) hedged %.1f (t %.2f) hedged before entry cost %.1f"
        % (X[:, 0].sum(), tt(X[:, 0]), X[:, 1].sum(), tt(X[:, 1]), X[:, 2].sum()),
    )
    for a, b in [(q, q) for q in YS] + [(2020, 2022), (2023, 2024), (2025, 2026)]:
        m = (y >= a) & (y <= b)
        z = X[m]
        if len(z) > 2:
            se = z.std(0, ddof=1) * len(z) ** 0.5
            print(
                f"   {a}-{b}: n {len(z)} raw {z[:, 0].sum():+.1f} (se {se[0]:.1f}) | hedged {z[:, 1].sum():+.1f} (se {se[1]:.1f}) | before entry cost {z[:, 2].sum():+.1f}"
            )
print("\nVOL PREMIUM: 14-day ATM (weekly, Fri 09:00) and weekend ATM (Fri 16:00 -> Sun 08:00)")
L = np.diff(np.log(S))
R = []
Wk = []
for d, day in enumerate(DAYS):
    if day.weekday() != 4:
        continue
    i = d * 24 + 9
    at = T0 + i * HOUR
    for ah in sorted(range(8, 22), key=lambda a: (abs(a - 14), a)):
        ks = A.listed(M, day + ah * DAY, at)
        if not ks:
            continue
        k = min(ks, key=lambda k: abs(k - S[i]))
        e = ms(day + ah * DAY, 8)
        v = M.vol(e, at, k, False)
        if v and idx(e) < NH:
            seg = L[i : idx(e)]
            rv = (seg @ seg / len(seg) * 8766) ** 0.5
            p = 2 * 0 + sum(
                max(bs(S[i], k, (e - at) / YEAR, v, q) / S[i], 0) for q in (True, False)
            )
            po = abs(S[idx(e)] - k) / S[idx(e)]
            R.append((day.year, v * 100, rv * 100, (p - po) * 100, p * 100))
            break
    i = d * 24 + 16
    at = T0 + i * HOUR
    e = ms(day + 2 * DAY, 8)
    if day <= DAYS[-3] and e in M.table:
        sm = M.smile(e, at, S[i])
        if len(sm[0]) >= 2:
            v = float(np.interp(S[i], *sm))
            seg = L[i : idx(e)]
            rv = (seg @ seg / len(seg) * 8766) ** 0.5
            Wk.append((day.year, v * 100, rv * 100))
for nm, Q in (("14d", np.array(R)), ("weekend", np.array(Wk))):
    for a, b in [(q, q) for q in YS] + [(2020, 2022), (2023, 2024), (2025, 2026)]:
        z = Q[(Q[:, 0] >= a) & (Q[:, 0] <= b)]
        dv = z[:, 1] - z[:, 2]
        k = 2 if nm == "14d" else 1
        print(
            f"  {nm} {a}-{b}: n {len(z)} IV {z[:, 1].mean():.1f} RV {z[:, 2].mean():.1f} IV-RV {dv.mean():+.1f} (se {dv.std(ddof=1) * (k / len(z)) ** 0.5:.1f}) IV>RV {np.mean(dv > 0) * 100:.0f}%"
            + (
                f" straddle kept {z[:, 3].mean():+.2f}% of notional per 14d, premium {z[:, 4].mean():.1f}"
                if nm == "14d"
                else ""
            )
        )
print("\nBENCHMARKS")
sb = sum(leg.values(), [])
P = combine(sb)
pd = daily(P)
tv = pd.std()


def short(ot, put_w=1, call_w=1, every="flat"):
    out = []
    busy = -1
    miss = 0
    for d, day in enumerate(DAYS[:-1]):
        i = d * 24 + 9
        at = T0 + i * HOUR
        if i < busy:
            continue
        for ah in sorted(range(8, 22), key=lambda a: (abs(a - 14), a)):
            ks = A.listed(M, day + ah * DAY, at)
            e = ms(day + ah * DAY, 8)
            if len(ks) < 5:
                continue
            g = []
            for put, w in ((True, put_w), (False, call_w)):
                if not w:
                    continue
                k = min(ks, key=lambda k: abs(k - S[i] * (1 - ot if put else 1 + ot)))
                p = M.price(e, at, k, put, S[i])
                if p:
                    g.append((k, put, p, w))
            if len(g) == (put_w > 0) + (call_w > 0):
                for k, put, p, w in g:
                    t = E.trade("str", e, k, put, p, at, -1)
                    out.append(t)
                busy = idx(e)
                break
            miss += 1
    return out


live = E.ma(stop=24, near=0, far=9, least=0)
C = {
    "live rule alone": live,
    "improved MA30 alone": leg["ma"],
    "butterfly alone": leg["fly"],
    "trend alone": leg["trend"],
    "live + fly": live + leg["fly"],
    "improved + fly": leg["ma"] + leg["fly"],
    "live+fly+trend": live + leg["fly"] + leg["trend"],
    "sell straddle ATM 14d": short(0),
    "sell strangle 7% 14d": short(0.07),
    "sell strangle 12% 14d": short(0.12),
    "sell puts ATM": short(0, 1, 0),
    "sell calls ATM": short(0, 0, 1),
}


def scaled(ts, s):
    return combine(ts, (s, s, 0.2 * s))


def solve(ts, f, target):
    lo, hi = 0.02, 12
    for _ in range(22):
        mid = (lo + hi) / 2
        v = scaled(ts, mid)
        bad = v.min() <= 0.02 or f(v) > target
        lo, hi = (lo, mid) if bad else (mid, hi)
    return lo


DY = {}
print(
    f"{'':26} n   1x: r1/d1 r2/d2 r/d sharpe(1,2,all) | at portfolio's daily vol: x r1 r2 r/d | at -17.2% dd: x r1 r2 r/d"
)
print("portfolio", stats(P).round(1))
for n, ts in C.items():
    v = scaled(ts, 1)
    s = stats(v)
    a = solve(ts, lambda v: daily(v).std(), tv)
    b = solve(ts, lambda v: -(v / np.maximum.accumulate(v) - 1).min(), 0.1719)
    x, y = stats(scaled(ts, a)), stats(scaled(ts, b))
    DY[n] = daily(scaled(ts, a))
    print(
        f"{n:26}{len(ts):4} {s[0]:.1f}/{s[1]:.1f} {s[2]:.1f}/{s[3]:.1f} {s[4]:.1f}/{s[5]:.1f} S {s[6]:.2f} {s[7]:.2f} {s[8]:.2f} | {a:.2f}x {x[0]:.1f} {x[2]:.1f} {x[4]:.1f}/{x[5]:.1f} | {b:.2f}x {y[0]:.1f} {y[2]:.1f} {y[4]:.1f}/{y[5]:.1f}"
    )
w = lambda x: x[: len(x) // 7 * 7].reshape(-1, 7).sum(1)
c2 = CUT // 7
gs = {
    g: w(daily(combine(ts, dict(ma=(1, 0, 0), fly=(0, 1, 0), trend=(0, 0, 0.2))[g])))
    for g, ts in leg.items()
}
gs["live"] = w(daily(combine(live, (1, 0, 0))))
gs["btc"] = w(np.r_[0, np.diff(np.log(S[23::24]))])
print("weekly corr", list(gs))
print(np.corrcoef(list(gs.values())).round(2))
print("weekly corr 2023+")
print(np.corrcoef([v[c2:] for v in gs.values()]).round(2))


def reg(y, X, l):
    for lab, sl in (("whole", slice(None)), ("2023+", slice(c2, None))):
        yy = y[sl]
        Z = np.c_[np.ones(len(yy)), *[x[sl] for x in X]]
        b = np.linalg.lstsq(Z, yy, rcond=None)[0]
        e = yy - Z @ b
        cov = np.linalg.inv(Z.T @ Z) @ (Z.T * (e**2)) @ Z @ np.linalg.inv(Z.T @ Z)
        print(
            f"  {l} {lab}: alpha {b[0] * 5218:.1f}%/yr (t {b[0] / cov[0, 0] ** 0.5:.2f}) betas {b[1:].round(2)} (t {(b[1:] / np.diag(cov)[1:] ** 0.5).round(1)})"
        )


pw = w(pd)
reg(pw, [gs["live"]], "portfolio on live")
reg(pw, [gs["live"], gs["fly"]], "portfolio on live, fly")
reg(gs["ma"], [gs["live"]], "improved MA on live")
reg(gs["fly"], [gs["live"]], "fly on live")
reg(gs["trend"], [gs["live"], gs["fly"]], "trend on live, fly")
reg(gs["ma"], [gs["btc"], abs(gs["btc"])], "ma on btc,|btc|")
reg(pw, [gs["btc"], abs(gs["btc"])], "portfolio on btc,|btc|")
ix = r.integers(0, len(pw) // 4, (4000, len(pw) // 4))
bl = lambda x: x[: len(x) // 4 * 4].reshape(-1, 4).sum(1)[ix]
for n in (
    "live rule alone",
    "butterfly alone",
    "live + fly",
    "improved + fly",
    "sell straddle ATM 14d",
):
    a, b = w(pd), w(DY[n])
    f = lambda x: bl(x).mean(1) / (bl(x).std(1))
    dif = (f(a) - f(b)) * (365.25 / 28) ** 0.5
    print(
        f"  Sharpe(4w) portfolio minus {n}: {dif.mean():.2f} [90% {np.percentile(dif, 5):.2f},{np.percentile(dif, 95):.2f}]"
    )
# causal prices
print("\nENTRY/STOP PRICES from later prints only")
base_vol = type(M)._vol
tab = M.table


def later(self, expiry, at, strike, put, lo=1, hi=3):
    t = tab.get(expiry)
    if t is None:
        return None
    i, j = np.searchsorted(t[:, 1], (at + lo * HOUR, at + hi * HOUR + 1))
    n = t[i:j]
    if not len(n):
        return None
    gap = abs(n[:, 2] - math.log(strike))
    if gap.min() >= 0.06:
        return None
    q = np.exp(-gap / 0.015 - abs(n[:, 1] - at) / HOUR / 3 - (n[:, 3] != put) * 2)
    return float(q @ n[:, 4] / q.sum())


for lab, lo, hi in (("later prints 1-3h", 1, 3), ("past prints 0-6h", -6, 0)):
    hit = [0, 0]
    out = []
    for g, ts in leg.items():
        for t in ts:
            t = dict(t)
            at = T0 + t["i0"] * HOUR
            v = None
            if g == "fly":
                rows = tab[t["expiry"]]
                i, j = np.searchsorted(rows[:, 1], (at + lo * HOUR, at + hi * HOUR + 1))
                pts = {}
                for _, w_, lk, pu, vv in rows[i:j]:
                    k = round(math.exp(lk), 4)
                    then = M.spot.get(int(w_), S[t["i0"]])
                    if k <= then * 1.002 if pu else k >= then * 0.998:
                        pts.setdefault(k, []).append(vv)
                if len(pts) >= 2:
                    ks = sorted(pts)
                    v = float(np.interp(t["k"], ks, [np.mean(pts[k]) for k in ks]))
            else:
                v = later(M, t["expiry"], at, t["k"], t["put"], lo, hi)
            hit[1] += 1
            if v:
                hit[0] += 1
                p = bs(S[t["i0"]], t["k"], (t["expiry"] - at) / YEAR, v, t["put"]) / S[t["i0"]]
                got = okx(p, t["side"] < 0, g == "fly")
                t["op"] = -(t["side"] * got + fee(got))
                t["cost"] = got + fee(got)
            if g == "ma" and t["i1"] < idx(t["expiry"]):
                e = t["i1"]
                v = later(M, t["expiry"], T0 + e * HOUR, t["k"], t["put"], lo, hi)
                if v:
                    p = okx(
                        bs(S[e], t["k"], (t["expiry"] - T0 - e * HOUR) / YEAR, v, t["put"]) / S[e],
                        False,
                        False,
                    )
                    t["ex"] = -p - fee(p)
            out.append(t)
    print(
        lab,
        f"priced {hit[0]}/{hit[1]}",
        stats(combine(out)).round(1),
        "legs",
        [
            stats(combine(out, a))[[0, 2, 4]].round(1).tolist()
            for a in ((1, 0, 0), (0, 1, 0), (0, 0, 0.2))
        ],
    )
s = A.signals_at(M, 9)
log = []
A.run(M, s, okx, hour=9, trend_hour=9, rule=__import__("p1p2_three_ways").IMPROVED, log=log)
print("inside hour", A.inside_the_hour(log))
lo = A.replay_crash(M, log)
print("March 2020 replay median/p5/worst", np.percentile(lo, [50, 5, 0]).round(0))
