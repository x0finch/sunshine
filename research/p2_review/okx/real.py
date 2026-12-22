# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
from base import *
import glob, inspect, collections

M, S = load()
ev = pickle.load(open(D + "ev.pkl", "rb"))
v0, log = pickle.load(open(D + "log.pkl", "rb"))
B = {}
names = {}
days = set()
for f in glob.glob(D + "bk/*.pkl"):
    n, rows = pickle.load(open(f, "rb"))
    d = f[-14:-4]
    days.add(d)
    names[d] = set(n)
    for e, k, c, t, b, s, seen in rows:
        B[e, k, c, t] = (b, s, (t - seen) / 1000)
code = lambda e: dt.datetime.fromtimestamp(e / 1000, dt.UTC).strftime("%y%m%d")
dd = lambda t: str(dt.datetime.fromtimestamp(t / 1000, dt.UTC).date())


def quote(expiry, k, put, t):
    return B.get((code(expiry), k, "P" if put else "C", t))


def fillat(q, sell, size=100):
    """walk the book for `size` contracts"""
    left, tot = size, 0.0
    for p, s in q[0] if sell else q[1]:
        x = min(left, s)
        tot += x * p
        left -= x
        if left <= 0:
            return tot / size
    return None


FEE7 = lambda p: min(0.0003, 0.07 * p)
Mfee = fee


def modelprice(p, at, spot, sell):
    if p["leg"] == "fly":
        mid = (
            bs(
                spot,
                p["strike"],
                (p["expiry"] - at) / YEAR,
                float(np.interp(p["strike"], *M.smile(p["expiry"], at, spot))),
                p["put"],
            )
            / spot
        )
    else:
        mid = M.price(p["expiry"], at, p["strike"], p["put"], spot)
    return mid


rowsA = []
for at, spot, what, p, eq in ev:
    if dd(at) not in days:
        continue
    leg = p["leg"]
    sell = (p["qty"] < 0) == (what == "open")
    mid = modelprice(p, at, spot, sell)
    q = quote(p["expiry"], p["strike"], p["put"], at)
    role = leg if leg != "fly" else ("body" if p["qty"] < 0 else "wing")
    ok = q is not None and len(q[0]) > 0 and len(q[1]) > 0
    r = dict(
        at=at,
        day=dd(at),
        what=what,
        role=role,
        sell=sell,
        mid=mid,
        spot=spot,
        k=p["strike"],
        listed=q is not None
        and (code(p["expiry"]), f"{p['strike']:g}", "P" if p["put"] else "C") in names[dd(at)],
        ok=ok,
        p=p,
    )
    if ok:
        b, s = q[0][0], q[1][0]
        r.update(
            bid=b[0],
            ask=s[0],
            bs=b[1],
            as_=s[1],
            half=(s[0] - b[0]) / 2,
            okmid=(s[0] + b[0]) / 2,
            age=q[2],
            px=fillat(q, sell),
            px10=fillat(q, sell, 1000),
        )
        for m, l in (
            (60000, "1m"),
            (300000, "5m"),
            (1800000, "30m"),
            (HOUR if leg == "fly" else HOUR - 1000, "60m"),
        ):
            z = quote(p["expiry"], p["strike"], p["put"], at + m)
            if z:
                r["px" + l] = fillat(z, sell)
            if z and z[0] and z[1]:
                r["half" + l] = (z[1][0][0] - z[0][0][0]) / 2
    elif q is not None:
        r["px"] = fillat(q, sell)
    rowsA.append(r)


def REPL(key, default="model", shift=None, mult=1):
    pass


src = inspect.getsource(a.run)
acc = inspect.getsource(a.Account)
acc = acc.replace("class Account:", "class AccountR:").replace(
    'got = self.fill(price, qty < 0, leg == "fly")',
    'got = REAL.get((at,expiry,strike,put)); got = self.fill(price, qty < 0, leg == "fly") if got is None else got',
)
src = (
    src.replace("def run(", "def runR(")
    .replace("Account(m,", "AccountR(m,")
    .replace(
        "paid = fill(payoff(strike, put, spot) if price is None else price, False, False)",
        "paid = REAL.get((at,short['expiry'],strike,put)); paid = fill(price, False, False) if paid is None else paid",
    )
)
assert "REAL" in acc and "REAL" in src
# OKX fees: 7% cap; no exercise fee unless the expiry is a Friday
acc2 = acc.replace(
    "min(self.settle_fee, 0.125 * paid)",
    "(min(self.settle_fee,.07*paid) if OKXFEE==0 or dt.datetime.fromtimestamp(p['expiry']/1000,dt.UTC).weekday()==4 else 0)",
)
assert acc2 != acc
ns = a.__dict__
ns["dt"] = dt
ns["REAL"] = {}
ns["OKXFEE"] = 1


def real_run(REAL, okxfee=True, scale=a.FULL, fill=a.okx, log=None):
    ns["REAL"] = REAL
    a.SMILES.clear() if False else None
    exec(acc2 if okxfee else acc, ns)
    exec(src, ns)
    f0 = ns["fee"]
    ns["fee"] = FEE7 if okxfee else f0
    try:
        return ns["runR"](M, S, fill, scale=scale, hour=9, rule=IMPROVED, log=log)
    finally:
        ns["fee"] = f0


def key(r):
    return (r["at"], r["p"]["expiry"], r["k"], r["p"]["put"])


def fmt(x):
    return " ".join(f"{i:8.5f}" for i in x)


if __name__ == "__main__":
    print("days", len(days), min(days), max(days), "events", len(rowsA))
    for lo, hi in (
        ("2023", "2024"),
        ("2024", "2025"),
        ("2025", "2026"),
        ("2026", "2027"),
        ("2023", "2027"),
    ):
        print("==", lo, hi)
        for role, what in (
            ("body", "open"),
            ("wing", "open"),
            ("ma", "open"),
            ("ma", "stop"),
            ("trend", "open"),
        ):
            x = [
                r for r in rowsA if r["role"] == role and r["what"] == what and lo <= r["day"] < hi
            ]
            if not x:
                continue
            o = [r for r in x if r["ok"]]
            if not o:
                print(role, what, "n", len(x), "none two-sided")
                continue
            cost = np.array(
                [
                    (r["mid"] - r["px"] if r["sell"] else r["px"] - r["mid"])
                    for r in o
                    if r.get("px") is not None
                ]
            )
            assumed = np.array(
                [a.OKX_COST[r["role"] in ("body", "wing"), r["mid"] >= 0.005] for r in o]
            )
            half = np.array([r["half"] for r in o])
            bias = np.array([(r["okmid"] - r["mid"]) * (-1 if r["sell"] else 1) for r in o])
            print(
                f"{role:5}{what:5} n {len(x):4} listed {sum(r['listed'] for r in x)} two-sided {len(o)} | assumed {assumed.mean():.5f} | half mean {half.mean():.5f} med {np.median(half):.5f} p90 {np.percentile(half, 90):.5f} max {half.max():.4f} | total cost vs model mid mean {cost.mean():+.5f} med {np.median(cost):+.5f} | mid bias {bias.mean():+.5f} | top size med {np.median([r['bs'] if r['sell'] else r['as_'] for r in o]):.0f} min {min([r['bs'] if r['sell'] else r['as_'] for r in o]):.0f} | 10BTC extra {np.mean([abs(r['px10'] - r['px']) for r in o if r.get('px10') and r.get('px')]):.5f} short {sum(r.get('px10') is None for r in o)}"
            )
    a.show("coded", a.result(v0))
    a.show("coded, OKX fee rules", a.result(real_run({})))
    for l in ("px", "px1m", "px5m", "px30m", "px60m"):
        R = {key(r): r[l] for r in rowsA if r.get(l) is not None}
        a.show(f"2023+ real book {l} n={len(R)}", a.result(real_run(R)))
        if l == "px":
            for leg in ("fly", "ma", "trend"):
                a.show(
                    f"  only {leg} real",
                    a.result(
                        real_run(
                            {
                                k: v
                                for k, v in R.items()
                                if any(key(r) == k and r["p"]["leg"] == leg for r in rowsA)
                            }
                        )
                    ),
                )
            for n, s in (("ma", (1, 0, 0)), ("fly", (0, 1, 0)), ("trend", (0, 0, 0.2))):
                a.show(f"  {n} alone", a.result(real_run(R, scale=s)))
    H = {
        key(r): (r["mid"] - r["half"] if r["sell"] else r["mid"] + r["half"])
        for r in rowsA
        if r["ok"]
    }
    a.show("model mid +- real half spread", a.result(real_run(H)))
    # per-weekend credit, at OKX vs model, by year
    f = collections.defaultdict(dict)
    for r in rowsA:
        if r["p"]["leg"] == "fly":
            f[r["at"]][r["role"], r["p"]["put"]] = r
    Y = collections.defaultdict(list)
    for at, x in f.items():
        c = lambda g: sum((1 if r["sell"] else -1) * g(r) for r in x.values())
        if len(x) == 4 and all(r.get("px") is not None for r in x.values()):
            Y[dd(at)[:4] + ("a" if dd(at)[5:7] < "07" else "b")].append(
                (
                    c(lambda r: a.okx(r["mid"], r["sell"], True)),
                    c(lambda r: r["px"]),
                    c(lambda r: r["mid"]),
                    all(r["ok"] or r["role"] == "wing" for r in x.values()),
                )
            )
        else:
            Y[dd(at)[:4] + ("a" if dd(at)[5:7] < "07" else "b")].append(None)
    for y, z in sorted(Y.items()):
        g = [q for q in z if q]
        print(
            y,
            "weekends",
            len(z),
            "four legs priced",
            len(g),
            "credit: model mid %.5f, coded %.5f, OKX book %.5f"
            % tuple(np.mean([[q[2], q[0], q[1]] for q in g], 0))
            if g
            else "",
        )
    for r in rowsA:
        if r["day"] < "2024" and r["role"] != "wing" and r.get("px") is None:
            print(
                "no price",
                r["day"],
                r["role"],
                r["what"],
                r["k"],
                round(r["mid"], 4),
                "listed",
                r["listed"],
            )
    # half-spread by year for stops
    for r in sorted(
        (r for r in rowsA if r["what"] == "stop" and r["ok"]), key=lambda r: -r["half"]
    )[:8]:
        print(
            "widest stops",
            r["day"],
            round(r["mid"], 4),
            r["bid"],
            r["ask"],
            r["half"],
            {l: r.get("px" + l) for l in ("1m", "5m", "30m", "60m")},
        )
    n = [r for r in rowsA if r["what"] == "stop" and r["ok"]]
    for l in ("1m", "5m", "30m", "60m"):
        z = np.array([r["px" + l] - r["px"] for r in n if r.get("px" + l) and r["px"]])
        print(
            "stop slippage after",
            l,
            "mean %.5f p90 %.5f max %.5f" % (z.mean(), np.percentile(z, 90), z.max()),
            len(z),
        )
    for l in ("1m", "5m", "60m"):
        z = []
        for at, x in f.items():
            if len(x) == 4 and all(r.get("px") and r.get("px" + l) for r in x.values()):
                z.append(
                    sum((1 if r["sell"] else -1) * (r["px" + l] - r["px"]) for r in x.values())
                )
        z = np.array(z)
        print(
            "butterfly credit change after",
            l,
            "mean %.5f p10 %.5f min %.5f" % (z.mean(), np.percentile(z, 10), z.min()),
            len(z),
        )
    pickle.dump(rowsA, open(D + "rowsA.pkl", "wb"))
