# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
from eng import *
import eng, pickle

miss = [t for t in range(START, END, H) if t not in S]
print("missing spot hours", len(miss))
print("last spot", iso(max(S)))
print(
    "SIG",
    [
        (iso(t)[:10], s[0], s[1] and round(s[1], 2), s[2])
        for t, s in SIG.items()
        if s[1] is None or s[1] < 0.45
    ],
    len(SIG),
)
print(
    "missing vol",
    sum(v is None for t, v in VOL.items() if t >= START),
    sum(v is None for t, v in VOL.items() if t < START),
)
out = {}
for l in ("ABC", "A", "B", "C"):
    eng.stats.clear()
    r = run(l)
    out[l] = r
    show(l, r[0])
    print("  ", dict(eng.stats), len(r[1]))
eq, _ = run("ABC", stop9=True)
show("stop9 reentry", eq)
pickle.dump(
    out,
    open(
        (
            str(__import__("pathlib").Path(__file__).resolve().parents[2])
            + "/.cache/p2_review/rebuild/"
        )
        + "mine.pkl",
        "wb",
    ),
)
for l in "ABC":
    x = out[l][1]
    print(
        l,
        "worst",
        [
            (
                iso(p["t"]),
                p["K"],
                p["c"],
                round(p["p0"], 4),
                p["why"],
                round(p["p1"], 4),
                round(p["pnl"], 4),
            )
            for p in sorted(x, key=lambda p: p["pnl"])[:6]
        ],
    )
