# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *
import time, random
from multiprocessing import Pool

MA0 = dict(
    window=30, hour=9, tenor=14, stop=1, near=0.01, far=0.2, least=0.002, off=0.0, nearest=False
)
FL0 = dict(wing=0.045, hour=16, ahead=2, body_off=0.0)
TR0 = dict(fast=6, slow=60, rank=0.38, dl=0.40, tenor=14, hour=9, kind="EMA", look=365)
GRID = {
    "ma": (
        MA0,
        dict(
            window=[20, 24, 27, 30, 33, 36, 40],
            hour=list(range(24)),
            tenor=[7, 10, 12, 14, 16, 18, 21],
            stop=[1, 2, 4, 8, 24],
            near=[0, 0.005, 0.01, 0.015, 0.02, 0.03],
            far=[0.1, 0.15, 0.2, 0.25, 0.3, 9],
            least=[0, 0.001, 0.002, 0.003, 0.004, 0.006],
            off=[-0.02, -0.01, 0.0, 0.01, 0.02],
            nearest=[False, True],
        ),
    ),
    "fly": (
        FL0,
        dict(
            wing=[0.025, 0.03, 0.035, 0.04, 0.045, 0.05, 0.055, 0.06, 0.07],
            hour=list(range(10, 24)) + [24, 28, 32, 36],
            ahead=[1, 2, 3],
            body_off=[-0.01, -0.005, 0.0, 0.005, 0.01],
        ),
    ),
    "trend": (
        TR0,
        dict(
            fast=[4, 5, 6, 7, 8, 10],
            slow=[40, 50, 55, 60, 65, 70, 80],
            rank=[0.25, 0.3, 0.35, 0.38, 0.42, 0.46, 0.5, 1.0],
            dl=[0.25, 0.3, 0.35, 0.4, 0.45, 0.5],
            tenor=[7, 10, 14, 18, 21, 30],
            hour=list(range(24)),
            kind=["EMA", "SMA"],
            look=[180, 270, 365, 450],
        ),
    ),
}
# joint draws: narrower neighbourhood, roughly +-1/3 of each value; hours within +-6 h for ma/fly
J = {
    "ma": dict(
        window=[24, 27, 30, 33, 36],
        hour=list(range(24)),
        tenor=[10, 12, 14, 16, 18],
        stop=[1, 2, 4],
        near=[0.005, 0.01, 0.015, 0.02],
        far=[0.15, 0.2, 0.25, 0.3],
        least=[0.001, 0.002, 0.003],
        off=[-0.01, 0.0, 0.01],
        nearest=[False],
    ),
    "fly": dict(
        wing=[0.035, 0.04, 0.045, 0.05, 0.055, 0.06],
        hour=list(range(12, 21)),
        ahead=[2],
        body_off=[-0.005, 0.0, 0.005],
    ),
    "trend": dict(
        fast=[5, 6, 7, 8],
        slow=[50, 55, 60, 65, 70],
        rank=[0.3, 0.34, 0.38, 0.42, 0.46],
        dl=[0.35, 0.4, 0.45],
        tenor=[10, 12, 14, 16, 18],
        hour=[9],
        kind=["EMA", "SMA"],
        look=[270, 365, 450],
    ),
}
NJ = {"ma": 160, "fly": 81, "trend": 160}


def slim(ts):
    for t in ts:
        t.pop("vols", None)
        t["marks"] = t["marks"].astype(np.float32)
    return ts


def build(leg):
    E = Eng(M)
    base, g = GRID[leg]
    f = getattr(E, leg)
    out = {}
    jobs = [("base", base)] + [
        ((p, v), base | {p: v}) for p, vs in g.items() for v in vs if v != base[p]
    ]
    r = random.Random(7)
    j = J[leg]
    if leg == "fly":
        combos = [
            dict(wing=w, hour=h, ahead=2, body_off=b)
            for w in j["wing"]
            for h in j["hour"]
            for b in j["body_off"]
        ]
        r.shuffle(combos)
        combos = combos[: NJ[leg]]
    else:
        combos = [{p: r.choice(v) for p, v in j.items()} for _ in range(NJ[leg])]
    jobs += [(("J", i), c) for i, c in enumerate(combos)]
    t = time.time()
    for k, c in jobs:
        out[k] = (c, slim(f(**c)))
    pickle.dump(out, open(f"{OUT}/legs_{leg}.pkl", "wb"), -1)
    print(leg, len(jobs), round(time.time() - t), flush=True)


if __name__ == "__main__":
    M = pickle.load(open(OUT + "/m3.pkl", "rb"))
    with Pool(2) as p:
        p.map(build, ["ma", "fly", "trend"], chunksize=1)
