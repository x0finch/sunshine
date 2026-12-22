# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
import sys

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[2]))
import p2_account as a, pickle, json, datetime as dt
from p1p2_three_ways import IMPROVED

m = a.Market()
sig = a.signals_at(m, 9)
out = {"sig": {str(d): v for d, v in sig.items()}}
tr = []
oo, oe = a.Account.open, a.Account.expire


def op(s, leg, expiry, strike, put, price, at, *, qty=0.0, spend=0.0):
    eq = s.equity(at, m.spot[at])
    oo(s, leg, expiry, strike, put, price, at, qty=qty, spend=spend)
    tr.append(
        dict(
            leg=leg,
            e=expiry,
            K=strike,
            c="P" if put else "C",
            t=at,
            p0=price,
            n=s.held[-1]["qty"],
            eq=eq,
            out=None,
        )
    )


a.Account.open = op
for name, sc in (("ABC", (1, 1, 0.2)), ("A", (1, 0, 0)), ("B", (0, 1, 0)), ("C", (0, 0, 0.2))):
    tr.clear()
    log = []
    v = a.run(m, sig, a.okx, scale=sc, hour=9, rule=IMPROVED, log=log)
    print(name, [round(x, 1) for x in a.result(v)], len(tr))
    # recover leg A exits from the log
    held = [
        (l[0], {(p["leg"], p["expiry"], p["strike"], p["put"], p["opened"]) for p in l[4]})
        for l in log
    ]
    alive = {}
    for t, h in held:
        for k in h:
            alive[k] = t
    for x in tr:
        x["last"] = alive.get((x["leg"], x["e"], x["K"], x["c"] == "P", x["t"]))
    out[name] = ([(l[0], l[3]) for l in log], [dict(x) for x in tr])
pickle.dump(
    out,
    open(
        (
            str(__import__("pathlib").Path(__file__).resolve().parents[2])
            + "/.cache/p2_review/rebuild/"
        )
        + "theirs.pkl",
        "wb",
    ),
)
