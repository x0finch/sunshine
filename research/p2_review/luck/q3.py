# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *

L = {g: pickle.load(open(f"{OUT}/legs_{g}.pkl", "rb"))["base"][1] for g in ("ma", "fly", "trend")}
AL = dict(ma=(1, 0, 0), fly=(0, 1, 0), trend=(0, 0, 0.2))
yr = np.array([d.year for d in DAYS])
YS = range(2020, 2027)
r = np.random.default_rng(3)
rec = []
v = combine(sum(L.values(), []), pnl=rec)
print("base", stats(v).round(1))
print("\nCONCENTRATION: pnl/equity at open, inside the portfolio")
allt = []
for g in L:
    d = {}
    for t, q, p, eq in rec:
        if t["leg"] == g:
            d[t["i0"], t["k"] if g == "trend" else 0] = (
                d.get((t["i0"], t["k"] if g == "trend" else 0), 0) + p / eq * 100
            )
    x = np.array(list(d.values()))
    y = np.array([DAYS[k[0] // 24].year for k in d])
    s = np.sort(x)[::-1]
    n = len(x)
    bs_ = r.choice(x, (4000, n)).sum(1)
    print(
        f"{g}: {n} trades, sum {x.sum():.1f}%, mean {x.mean():.2f}% t {x.mean() / x.std(ddof=1) * n**0.5:.2f}, win {np.mean(x > 0) * 100:.0f}%, best {s[:5].round(1)}, worst {s[-5:].round(1)}, without best 3/5/10: {s[3:].sum():.1f}/{s[5:].sum():.1f}/{s[10:].sum():.1f}; P(sum<0) {np.mean(bs_ < 0):.3f}; trades making half the net: {np.argmax(np.cumsum(s) >= x.sum() / 2) + 1}"
    )
    for a, z in ((2020, 2022), (2023, 2026)):
        m = (y >= a) & (y <= z)
        print(
            f"    {a}-{z}: n {m.sum()} sum {x[m].sum():.1f} t {x[m].mean() / x[m].std(ddof=1) * m.sum() ** 0.5:.2f} without best 3 {np.sort(x[m])[:-3].sum():.1f}"
        )
    for Yy in YS:
        m = y == Yy
        if m.sum() > 1:
            q = np.percentile(r.choice(x[m], (4000, m.sum())).sum(1), [5, 95])
            print(f"      {Yy}: n {m.sum()} sum {x[m].sum():+.1f} [90% {q[0]:+.1f},{q[1]:+.1f}]")


def lr(v):
    return np.diff(np.log(np.r_[1, v]))


H = lr(v)
nw = len(H) // 168
W = H[: nw * 168].reshape(nw, 168)


def rd(P):  # paths of hourly logs
    c = np.cumsum(P, 1)
    d = np.exp((c - np.maximum.accumulate(np.maximum(c, 0), 1)).min(1)) - 1
    return c[:, -1], d * 100


w = W.sum(1)
s = np.sort(w)[::-1]
yrs = nw / 52.18
for k in (5, 10, 18):
    print(
        f"without best {k} of {nw} weeks: {(np.exp((w.sum() - s[:k].sum()) / yrs) - 1) * 100:.1f}% a year; without worst {k}: {(np.exp((w.sum() - s[-k:].sum()) / yrs) - 1) * 100:.1f}"
    )


def boot(W, weeks, bl, n=2000, shift=0.0):
    R, Dd = [], []
    for c in range(n // 100):
        st = r.integers(0, len(W), (100, weeks // bl + 1))
        ix = ((st[:, :, None] + np.arange(bl)) % len(W)).reshape(100, -1)[:, :weeks]
        a, d = rd((W[ix] + shift / 168).reshape(100, -1))
        R.append(a)
        Dd.append(d)
    return (np.exp(np.concatenate(R) / (weeks / 52.18)) - 1) * 100, np.concatenate(Dd)


P = lambda x: np.percentile(x, [2.5, 5, 25, 50, 75, 95, 97.5]).round(1)
print("\nBOOTSTRAP pct [2.5,5,25,50,75,95,97.5]")
for bl in (1, 4, 13, 26):
    a, d = boot(W, nw, bl)
    print(f"portfolio whole, block {bl}w: ret", P(a), "dd", P(d))
for lab, sl in (("2020-22", slice(None, CUT // 7)), ("2023-26", slice(CUT // 7, None))):
    a, d = boot(W[sl], len(W[sl]), 4)
    print(lab, "ret", P(a), "dd", P(d))
for g in L:
    h = lr(combine(L[g], AL[g]))[: nw * 168].reshape(nw, 168)
    for lab, sl in (
        ("whole", slice(None)),
        ("2020-22", slice(None, CUT // 7)),
        ("2023-26", slice(CUT // 7, None)),
    ):
        a, d = boot(h[sl], len(h[sl]), 4, 1000)
        print(g, lab, "ret", P(a), "dd", P(d), "P(<0)", np.mean(a < 0).round(3))
print("\nFORWARD: same weekly paths, drift lowered to a target (median %/yr), horizon")
mu = w.mean() * 52.18
for tgt in (35, 25, 20, 15, 10, 5):
    for ywk in (52, 156, 365):
        a, d = boot(W, ywk, 4, 1000, (np.log1p(tgt / 100) - mu) / 52.18)
        print(
            f"  target {tgt}% horizon {ywk}w: ret",
            P(a),
            "dd",
            P(d),
            "P(loss)",
            np.mean(a < 0).round(2),
            "P(dd<-17.2)",
            np.mean(d < -17.2).round(2),
            "P(dd<-25)",
            np.mean(d < -25).round(2),
        )
print("\nYEAR BY YEAR (standalone legs, return %, 90% week-bootstrap)")
wy = np.array([DAYS[i * 7].year for i in range(nw)])
for g in ("port", *L):
    h = W.sum(1) if g == "port" else lr(combine(L[g], AL[g]))[: nw * 168].reshape(nw, 168).sum(1)
    out = []
    for Yy in YS:
        x = h[wy == Yy]
        q = np.percentile(np.expm1(r.choice(x, (4000, len(x))).sum(1)), [5, 95]) * 100
        out.append(f"{Yy}: {np.expm1(x.sum()) * 100:+.0f} [{q[0]:+.0f},{q[1]:+.0f}]")
    t = np.arange(nw) / 52.18
    A_ = np.c_[np.ones(nw), t - t.mean()]
    c = np.linalg.lstsq(A_, h, rcond=None)[0]
    e = h - A_ @ c
    se = (e.var() * nw / (nw - 2) / ((t - t.mean()) ** 2).sum()) ** 0.5
    print(
        g,
        "; ".join(out),
        f"| trend in yearly log return per year {c[1] * 52.18 * 100:+.1f}pp (se {se * 52.18 * 100:.1f})",
    )
