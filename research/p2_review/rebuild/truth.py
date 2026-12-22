# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
from eng import *
import pickle, numpy as np

R = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/rebuild/"
T = pickle.load(open(R + "theirs.pkl", "rb"))
M = pickle.load(open(R + "mine.pkl", "rb"))


def nm(e, K, c):
    return chain[e][(K, c)][0]


def ref(path, e, K, c, t, mins=60):
    """Deribit mark of this strike (own type first) nearest the top of the hour, repriced to the spot at t"""
    try:
        rows = json.load(open(path))
    except FileNotFoundError:
        return None
    for ty in (c, "P" if c == "C" else "C"):
        n = nm(e, K, ty)
        r = [x for x in rows if x[0] == n and x[6] and x[4] - t < mins * 60000]
        if r:
            x = min(r, key=lambda x: x[4])
            v = iv(x[6], x[3], K, e - x[4], ty)
            if v:
                return bs(spot(t), K, e - t, v, c), x
    return None


key = lambda p: (p["t"], p["K"], p["c"])
for leg, pth in (("B", C + "fri16/%s.json"), ("A", C + "%s.json")):
    tb = {key(p): p for p in T[leg][1]}
    res = collections.defaultdict(list)
    for p in M[leg][1]:
        q = tb.get(key(p))
        if not q or q["e"] != p["e"]:
            continue
        r = ref(pth % iso(p["t"])[:10], p["e"], p["K"], p["c"], p["t"], 20)
        if not r:
            continue
        g = ("wing" if p["n"] > 0 else "short", p["src"])
        res[g].append((p["p0"] - r[0], q["p0"] - r[0], r[0]))
        F = spot(p["t"])
        itm = (p["K"] < F) == (p["c"] == "C")
        if leg == "B" and p["n"] < 0:
            res["body ITM" if itm else "body OTM", p["src"]].append(res[g][-1])
    print(leg)
    for g, v in sorted(res.items()):
        v = np.array(v)
        se = v[:, :2].std(0) / len(v) ** 0.5
        print(
            "  ",
            g,
            len(v),
            "ref mean %.4f" % v[:, 2].mean(),
            "mine-ref %+.5f (se %.5f)" % (v[:, 0].mean(), se[0]),
            "theirs-ref %+.5f (se %.5f)" % (v[:, 1].mean(), se[1]),
            "abs %.5f %.5f" % tuple(abs(v[:, :2]).mean(0)),
        )
# prints against the mark: who is the taker in the ATM weekend options
s = collections.defaultdict(list)
import glob

for f in glob.glob(C + "fri16/202*.json"):
    d = f[-15:-5]
    y, m, dd = map(int, d.split("-"))
    t = ms(y, m, dd, 16)
    e = t - 16 * H + 2 * D + 8 * H
    if e not in chain:
        continue
    names = {n: (K, c) for (K, c), (n, _) in chain[e].items()}
    seen = set()
    for x in json.load(open(f)):
        if x[0] in names and x[6] and abs(names[x[0]][0] / x[3] - 1) < 0.006 and x[0] not in seen:
            seen.add(x[0])
            s[x[5]].append(x[1] - x[6])
print({k: (len(v), round(float(np.mean(v)), 5)) for k, v in s.items()})
