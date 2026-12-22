# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *

L = {g: pickle.load(open(f"{OUT}/legs_{g}.pkl", "rb")) for g in ("ma", "fly", "trend")}
B = {g: L[g]["base"][1] for g in L}
base = stats(combine(B["ma"] + B["fly"] + B["trend"]))
print("base", base.round(1))
H = ["r1", "d1", "r2", "d2", "r", "d", "s1", "s2", "s"]
print("ONE AT A TIME (portfolio r1/d1 r2/d2 r/d sharpe; leg alone whole r/d, r1,r2)")
one = {}
for g in L:
    alone = (1, 0, 0) if g == "ma" else (0, 1, 0) if g == "fly" else (0, 0, 0.2)
    b = stats(combine(B[g], alone))
    print(g, "alone base", b.round(1))
    par = {}
    for k, (c, ts) in L[g].items():
        if k == "base" or k[0] == "J":
            continue
        x = stats(combine(ts + [t for h in B if h != g for t in B[h]]))
        y = stats(combine(ts, alone))
        par.setdefault(k[0], []).append((k[1], x, y))
    for p, rows in par.items():
        if p == "hour" and len(rows) > 12:
            z = np.array([r[1] for r in rows] + [base])
            print(
                f" {g}.{p} n={len(z)} port median {np.median(z, 0).round(1)} worst r {z[:, 4].min():.1f} worst d {z[:, 5].min():.1f} pct of base r {np.mean(z[:, 4] <= base[4]) * 100:.0f}% r1 {np.mean(z[:, 0] <= base[0]) * 100:.0f}% r2 {np.mean(z[:, 2] <= base[2]) * 100:.0f}% S {np.mean(z[:, 8] <= base[8]) * 100:.0f}%"
            )
            print("    by value r:", {r[0]: round(r[1][4], 1) for r in rows})
            continue
        for v, x, y in rows:
            print(
                f" {g}.{p}={v}: {x[0]:.1f}/{x[1]:.1f} {x[2]:.1f}/{x[3]:.1f} | {x[4]:.1f}/{x[5]:.1f} S{x[8]:.2f} | alone {y[0]:.1f} {y[2]:.1f} {y[4]:.1f}/{y[5]:.1f}"
            )
    allr = np.array([r[1] for rows in par.values() for r in rows])
    print(
        f" ==> {g}: share of {len(allr)} single changes worse than base: r {np.mean(allr[:, 4] < base[4]):.2f} r1 {np.mean(allr[:, 0] < base[0]):.2f} r2 {np.mean(allr[:, 2] < base[2]):.2f} d {np.mean(allr[:, 5] < base[5]):.2f} S {np.mean(allr[:, 8] < base[8]):.2f} median {np.median(allr, 0).round(1)}"
    )
print("JOINT")
r = np.random.default_rng(1)


def pct(z, b, tag):
    q = lambda p: np.percentile(z, p, axis=0).round(1)
    print(tag, "n", len(z))
    print("   cols", H)
    print("   base", b.round(1))
    print("   p5", q(5), "\n   p50", q(50), "\n   p95", q(95))
    print("   base percentile", (np.mean(z < b, 0) * 100).round(0))
    cal = z[:, 4] / -z[:, 5]
    print("   calmar pct", np.mean(cal < b[4] / -b[5]) * 100, "median", np.median(cal).round(2))


JJ = {g: [k for k in L[g] if k[0] == "J"] for g in L}
for g in L:
    alone = (1, 0, 0) if g == "ma" else (0, 1, 0) if g == "fly" else (0, 0, 0.2)
    pct(
        np.array([stats(combine(L[g][k][1], alone)) for k in JJ[g]]),
        stats(combine(B[g], alone)),
        g + " alone",
    )
    if g == "ma":
        nr = [k for k in JJ[g] if L[g][k][0]["hour"] in range(5, 14)]
        pct(
            np.array([stats(combine(L[g][k][1], alone)) for k in nr]),
            stats(combine(B[g], alone)),
            "ma alone hours 5-13",
        )
D = []
Z = []
K = []
for n in range(3000):
    k = [JJ[g][r.integers(len(JJ[g]))] for g in L]
    v = combine(sum((L[g][x][1] for g, x in zip(L, k)), []))
    Z.append(stats(v))
    D.append(daily(v).astype(np.float32))
    K.append(k)
Z = np.array(Z)
pct(Z, base, "portfolio, fixed weights")
np.savez(OUT + "/joint.npz", Z=Z, D=np.array(D))
pickle.dump(K, open(OUT + "/jointk.pkl", "wb"))
W = []
for n in range(1000):
    k = K[n]
    sc = (r.uniform(0.5, 1.5), r.uniform(0.5, 1.5), r.uniform(0.1, 0.3))
    W.append(stats(combine(sum((L[g][x][1] for g, x in zip(L, k)), []), sc)))
pct(np.array(W), base, "portfolio, random weights too")
W = np.array(
    [
        stats(
            combine(
                sum(B.values(), []), (r.uniform(0.5, 1.5), r.uniform(0.5, 1.5), r.uniform(0.1, 0.3))
            )
        )
        for _ in range(500)
    ]
)
pct(W, base, "base rules, random weights")
