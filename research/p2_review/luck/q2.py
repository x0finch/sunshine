# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *

L = {g: pickle.load(open(f"{OUT}/legs_{g}.pkl", "rb")) for g in ("ma", "fly", "trend")}
B = {g: L[g]["base"][1] for g in L}
AL = dict(ma=(1, 0, 0), fly=(0, 1, 0), trend=(0, 0, 0.2))
z = np.load(OUT + "/joint.npz")
D = z["D"]
yr = np.array([d.year for d in DAYS])
Y = range(2021, 2027)
b = daily(combine(sum(B.values(), [])))


def ann(x):
    return (np.exp(x.mean() * 365.25) - 1) * 100


def dd(x):
    v = np.exp(np.r_[0, np.cumsum(x)])
    return (v / np.maximum.accumulate(v) - 1).min() * 100


def sh(x):
    return x.mean(-1) / x.std(-1) * 365**0.5


def mdd(X):
    v = np.cumsum(X, 1)
    return (np.exp(v - np.maximum.accumulate(np.maximum(v, 0), 1)) - 1).min(1)


def crit(X):
    s = X.mean(1) * 365.25
    return dict(sharpe=sh(X), ret=s, calmar=s / -mdd(X))


def wf(X, base, name):
    print("\nWALK-FORWARD", name, "n", len(X))
    oos = yr >= 2021
    res = {}
    for c in ("sharpe", "ret", "calmar"):
        for top in (1, max(5, len(X) // 10)):
            out = np.zeros(len(yr))
            pcts = []
            for y in Y:
                k = np.argsort(-crit(X[:, yr < y])[c])[:top]
                m = yr == y
                out[m] = np.log1p((np.expm1(X[k][:, m])).mean(0))
                r = X[:, m].sum(1)
                pcts.append(np.mean(r < np.mean(r[k])) * 100)
            res[f"best {top} by {c}"] = (out, pcts)
    res["fixed rules"] = (
        base,
        [np.mean(X[:, yr == y].sum(1) < base[yr == y].sum()) * 100 for y in Y],
    )
    res["average of all draws"] = (np.log1p(np.expm1(X).mean(0)), [])
    print(
        f"{'':26} a year / dd(daily) sharpe | by year {list(Y)} | rank within neighbourhood that year"
    )
    for n, (o, p) in res.items():
        print(
            f"{n:26}{ann(o[oos]):6.1f} /{dd(o[oos]):6.1f} {sh(o[oos]):5.2f} |",
            [round((np.exp(o[yr == y].sum()) - 1) * 100) for y in Y],
            "|",
            np.round(p).astype(int),
            f"2023+: {ann(o[yr >= 2023]):.1f}",
        )
    q = X[:, oos]
    print(
        "   median single draw 2021-26:",
        np.round(np.median([(ann(x), dd(x), sh(x)) for x in q[:1000]], 0), 2),
        " 2023+",
        round(np.median([ann(x) for x in X[:1000][:, yr >= 2023]]), 1),
    )
    rk = lambda a: np.argsort(np.argsort(a))
    a, c = X[:, :CUT], X[:, CUT:]
    print(
        "   rank corr early vs late: ret %.2f sharpe %.2f"
        % (np.corrcoef(rk(a.sum(1)), rk(c.sum(1)))[0, 1], np.corrcoef(rk(sh(a)), rk(sh(c)))[0, 1])
    )
    pr = [np.corrcoef(rk(sh(X[:, yr < y])), rk(sh(X[:, yr == y])))[0, 1] for y in Y]
    print("   rank corr past vs next year sharpe", np.round(pr, 2))


wf(D, b, "portfolio")
X = {}
for g in L:
    X[g] = np.array(
        [
            daily(combine(ts, AL[g]))
            for k, (c, ts) in L[g].items()
            if k != "base" and k[1] not in (1, 3) or k == "base" or k[0] != "ahead"
        ]
    )
    J = np.array([daily(combine(ts, AL[g])) for k, (c, ts) in L[g].items() if k[0] == "J"])
    wf(J, daily(combine(B[g], AL[g])), g + " alone")
    C = np.corrcoef(J)
    w = np.linalg.eigvalsh(C)
    print(
        "   mean corr %.2f, participation-ratio N_eff %.1f"
        % (C[np.triu_indices(len(C), 1)].mean(), w.sum() ** 2 / (w**2).sum())
    )
# DEFLATED SHARPE
from statistics import NormalDist

N = NormalDist()
e = np.e
g_ = 0.5772
print("\nDEFLATED SHARPE (weekly returns)")


def dsr(x, trials, Ns, name):
    n = len(x) // 7 * 7
    w = x[:n].reshape(-1, 7).sum(1)
    T = len(w)
    s = w.mean() / w.std()
    u = (w - w.mean()) / w.std()
    sk, ku = (u**3).mean(), (u**4).mean()
    Wt = trials[:, :n].reshape(len(trials), -1, 7).sum(2)
    ts = Wt.mean(1) / Wt.std(1)
    sd = ts.std()
    se = ((1 - sk * s + (ku - 1) / 4 * s * s) / (T - 1)) ** 0.5
    print(
        f" {name}: SR {s * 52**0.5:.2f} skew {sk:.1f} kurt {ku:.1f} se {se * 52**0.5:.2f}; spread of trial SR {sd * 52**0.5:.2f}, mean trial SR {ts.mean() * 52**0.5:.2f}; PSR(>0) {N.cdf(s / se):.3f}"
    )
    for lab, v in (("observed spread", sd), ("noise-only spread", T**-0.5)):
        for M in Ns:
            m = v * ((1 - g_) * N.inv_cdf(1 - 1 / M) + g_ * N.inv_cdf(1 - 1 / (M * e)))
            print(
                f"    {lab}, N={M}: hurdle {m * 52**0.5:.2f} DSR {N.cdf((s - m) / se):.2f}, SR left {(s - m) * 52**0.5:.2f}"
            )


for cut, l in ((slice(None), "whole"), (slice(CUT, None), "2023+")):
    dsr(b[cut], D[:, cut], (20, 1000, 19000), "portfolio " + l)
    for g in L:
        dsr(daily(combine(B[g], AL[g]))[cut], X[g][:, cut], (20, 1000, 19000), g + " " + l)
