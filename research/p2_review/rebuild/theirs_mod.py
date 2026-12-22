# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
"""Run their code with single changes, from a patched in-memory copy (repo untouched)."""

import sys, types, pickle

RD = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/"
sys.path.insert(0, RD)
v = sys.argv[1]
src = open(RD + "p1p2_replicate.py").read()


def sub(a, b):
    global src
    assert src.count(a) == 1, (a, src.count(a))
    src = src.replace(a, b)


if "past" in v or "late" in v:
    if "past" in v:
        sub("(at - hours * HOUR, at + 2 * HOUR + 1)", "(at - hours * HOUR, at + 1)")
        sub(
            "i, j = np.searchsorted(table[:, 1], (at - 3 * HOUR, at + 3 * HOUR + 1))",
            "\n        for back in (3, 6, 12, 30, 72):\n            i, j = np.searchsorted(table[:, 1], (at - back * HOUR, at + 1))\n            if len(set(table[i:j, 2])) >= 4 or back == 72: break",
        )
    if "strict" in v:  # not even the opening print of the decision hour
        src = src.replace(
            "(at - hours * HOUR, at + 1)", "(at - hours * HOUR, at - HOUR / 2)"
        ).replace("(at - back * HOUR, at + 1)", "(at - back * HOUR, at - HOUR / 2)")
if "listed" in v:
    sub(
        "near = [e for e in m.listed if 15 <= (e - day).days <= 60]",
        "near = [e for e in m.listed if 15 <= (e - day).days <= 60 and any(c <= now for _, c in m.listed[e])]",
    )
if "vols" in v or "listed" in v:
    sub(
        "    equity, held, marks = 1.0, [], []\n    for i, day in enumerate(every):",
        "    globals()['VOLS'] = dict(zip(every, vols))\n    equity, held, marks = 1.0, [], []\n    for i, day in enumerate(every):",
    )
if "dvol" in v:
    sub("vol = dvol.get(now)", "vol = dvol.get(now - HOUR)")
mod = types.ModuleType("p1p2_replicate")
mod.__file__ = RD + "p1p2_replicate.py"
sys.modules["p1p2_replicate"] = mod
if "strict" in v:
    src = src.replace(
        "rows.append((expiry, at, strike, put, price, s))",
        "rows.append((expiry, at - (HOUR if False else 0), strike, put, price, s))",
    )
exec(compile(src, mod.__file__, "exec"), mod.__dict__)
if "extra" in v:  # add the leg C contracts the cache lacks
    import json, sqlite3

    X = json.load(
        open(
            (
                str(__import__("pathlib").Path(__file__).resolve().parents[2])
                + "/.cache/p2_review/rebuild/"
            )
            + "extra.json"
        )
    )

    class Con:
        def execute(s, q):
            d = dict(sqlite3.connect("file:%s?mode=ro" % mod.DB, uri=True).execute(q))
            d.update({k: json.dumps(b) for k, b in X.items() if b and (k not in d or d[k] == "[]")})
            return d.items()

    mod.sqlite3 = types.SimpleNamespace(connect=lambda *_: Con())
import p2_account as a
from p1p2_three_ways import IMPROVED

m = a.Market()
sig = a.signals_at(m, 9)
if "vols" in v or "listed" in v:
    import pickle

    pickle.dump(
        {str(d): x for d, x in mod.VOLS.items()},
        open(
            (
                str(__import__("pathlib").Path(__file__).resolve().parents[2])
                + "/.cache/p2_review/rebuild/"
            )
            + "vols_%s.pkl" % v,
            "wb",
        ),
    )
for name, sc in (("ABC", (1, 1, 0.2)), ("A", (1, 0, 0)), ("B", (0, 1, 0)), ("C", (0, 0, 0.2))):
    r = a.result(a.run(m, sig, a.okx, scale=sc, hour=9, rule=IMPROVED))
    print(
        v,
        name,
        "whole %.1f/%.1f  -22 %.1f/%.1f  23+ %.1f/%.1f" % (r[4], r[5], r[0], r[1], r[2], r[3]),
        len(sig) if name == "C" else "",
        flush=True,
    )
if "dump" in v:
    print(sorted(map(str, sig)))
