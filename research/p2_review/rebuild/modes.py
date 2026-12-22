# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
import eng, pickle, numpy as np
from eng import *
from importlib import reload

R = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/rebuild/"
T = pickle.load(open(R + "theirs.pkl", "rb"))
import io, contextlib

with contextlib.redirect_stdout(io.StringIO()):
    import truth
out = {}
for f in ("print", "past", "mix"):
    eng.FILL = f
    print("FILL", f)
    for l in ("ABC", "A", "B", "C"):
        r = run(l)
        out[f, l] = r
        show(l, r[0])
    for leg, pth in (("B", C + "fri16/%s.json"), ("A", C + "%s.json")):
        g = collections.defaultdict(list)
        for p in out[f, leg][1]:
            r = truth.ref(pth % iso(p["t"])[:10], p["e"], p["K"], p["c"], p["t"], 20)
            if r:
                g["wing" if p["n"] > 0 else "short"].append(p["p0"] - r[0])
        print(
            "   vs Deribit mark",
            leg,
            {
                k: (len(v), round(float(np.mean(v)), 5), round(float(np.mean(np.abs(v))), 5))
                for k, v in g.items()
            },
        )
pickle.dump(out, open(R + "modes.pkl", "wb"))
