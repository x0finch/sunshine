# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
import draws as W
from eng import *
from multiprocessing import Pool
import random


def build(a):
    leg, seed, n = a
    E = Eng(W.M)
    b, g = W.GRID[leg]
    r = random.Random(seed)
    out = []
    AL = dict(ma=(1, 0, 0), fly=(0, 1, 0), trend=(0, 0, 0.2))
    for _ in range(n):
        c = {p: r.choice(v) for p, v in g.items()}
        if leg == "fly":
            c["ahead"] = 2
        if leg == "trend":
            c["hour"] = 9
        out.append((c, W.slim(getattr(E, leg)(**c))))
    return leg, out


if __name__ == "__main__":
    W.M = pickle.load(open(OUT + "/m3.pkl", "rb"))
    with Pool(2) as p:
        L = dict(p.map(build, [("ma", 5, 150), ("fly", 6, 120), ("trend", 7, 150)], chunksize=1))
    r = np.random.default_rng(9)
    D = []
    for _ in range(3000):
        D.append(daily(combine(sum((L[g][r.integers(len(L[g]))][1] for g in L), []))))
    B = {g: pickle.load(open(f"{OUT}/legs_{g}.pkl", "rb"))["base"][1] for g in L}
    b = daily(combine(sum(B.values(), [])))
    np.savez(OUT + "/wide.npz", D=np.array(D))
    src = (
        open(os.path.dirname(os.path.abspath(__file__)) + "/q2.py")
        .read()
        .split("wf(D,b,'portfolio')")[0]
        .replace("/joint.npz", "/wide.npz")
        .replace("z['D']", "z['D']")
    )
    exec(
        src
        + "\nwf(D,b,'portfolio, WIDE ranges')\nq=lambda X,x:round(np.mean([ann(a)<ann(x) for a in X])*100)\nprint('fixed pct whole/early/late',q(D,b),q(D[:,:CUT],b[:CUT]),q(D[:,CUT:],b[CUT:]),'median whole',np.median([ann(a) for a in D]),np.median([dd(a) for a in D]),'share losing',np.mean([a.sum()<0 for a in D]))"
    )
