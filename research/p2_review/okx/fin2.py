# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
from real import *
import real

SANE = lambda r, l: r.get(l) is not None and abs(r[l] - r["mid"]) < 0.02


def book(l):
    return {key(r): r[l] for r in rowsA if SANE(r, l)}


bad = [
    (r["day"], r["role"], r["px"], round(r["mid"], 4))
    for r in rowsA
    if r.get("px") is not None and not SANE(r, "px")
]
print("rejected quotes", bad)
W = collections.defaultdict(list)
for r in rowsA:
    if r["p"]["leg"] == "fly":
        W[r["at"]].append(SANE(r, "px"))
miss = {at for at, x in W.items() if not all(x)}
nofile = {
    at
    for at, _, w, p, _ in ev
    if p["leg"] == "fly" and dd(at) >= "2023-01-01" and dd(at) not in days
}
print(
    "weekends since 2023",
    len(W) + len(nofile),
    "missing a leg at that strike",
    len(miss),
    "archive day missing",
    len(nofile),
    collections.Counter(dd(t)[:4] for t in miss),
)
import p2_account


def skiprun(R, skip, scale=a.FULL, **k):
    ns["SKIP"] = skip
    keep = real.src
    real.src = keep.replace("day.weekday() == 4 and", "day.weekday() == 4 and at not in SKIP and")
    assert real.src != keep
    try:
        return real_run(R, scale=scale, **k)
    finally:
        real.src = keep


R = book("px")
a.show("A coded", a.result(v0))
a.show("B OKX fees", a.result(real_run({})))
a.show("C coded fees, real books", a.result(real_run(R, okxfee=False)))
a.show("D OKX fees, real books 16:00:00", a.result(real_run(R)))
a.show("E D, skip weekends lacking a quote", a.result(skiprun(R, miss)))
Q = dict(body=0.00096, wing=0.00038, open=0.00057, stop=0.0011, trend=0.0005)


def early(price, sell, short, k=1):
    c = (
        (Q["body"] if price >= 0.005 else Q["wing"])
        if short
        else (Q["open"] if sell else Q["stop"])
    )
    c *= k
    return max(price - c, 0) if sell else price + c


a.show("F D + 2020-22 and gaps at 2023 cost", a.result(real_run(R, fill=early)))
a.show("F with coded fees", a.result(real_run(R, fill=early, okxfee=False)))
OLD = {at for at, _, w, p, _ in ev if p["leg"] == "fly" and at < ms(dt.date(2020, 7, 24))}
a.show("G F, no fly before 24 Jul 2020", a.result(skiprun(R, OLD, fill=early)))
a.show("H G and skip weekends lacking quote", a.result(skiprun(R, OLD | miss, fill=early)))
a.show(
    "I G, 2020-22 costs doubled", a.result(skiprun(R, OLD, fill=lambda p, s, h: early(p, s, h, 2)))
)
a.show("G half size", a.result(skiprun(R, OLD, fill=early, scale=(0.5, 0.5, 0.1))))
for n, s in (("ma", (1, 0, 0)), ("fly", (0, 1, 0)), ("trend", (0, 0, 0.2))):
    a.show("   G " + n, a.result(skiprun(R, OLD, fill=early, scale=s)))
lg = []
skiprun(R, OLD, fill=early, log=lg)
print("inhour G", a.inside_the_hour(lg))

for w, n in (
    (lambda r: r["day"][:4] == "2023", "2023"),
    (lambda r: r["day"][:4] == "2024", "2024"),
    (lambda r: r["day"][:4] == "2025", "2025"),
    (lambda r: r["day"][:4] == "2026", "2026"),
):
    u = [r for r in rowsA if w(r) and r["p"]["leg"] == "fly"]
    print(
        n,
        "fly legs unlisted at that strike",
        sum(not r["listed"] for r in u),
        "of",
        len(u),
        "; ma unlisted",
        sum(
            not r["listed"] for r in rowsA if w(r) and r["p"]["leg"] == "ma" and r["what"] == "open"
        ),
        "; both body legs unlisted weekends",
        sum(not r["listed"] for r in u if r["role"] == "body") // 2,
    )
# strikes OKX did list that day vs the coded one
g = []
for r in rowsA:
    if r["what"] == "open" and not r["listed"]:
        e = code(r["p"]["expiry"])
        c = "P" if r["p"]["put"] else "C"
        ks = [float(k) for x, k, q in names[r["day"]] if x == e and q == c]
        g.append(
            (
                r["role"],
                r["day"][:4],
                e and len(ks),
                min((abs(k / r["k"] - 1) for k in ks), default=9),
            )
        )
print("unlisted: expiry itself missing", sum(x[2] == 0 for x in g), "of", len(g))
for role in ("body", "wing", "ma", "trend"):
    z = [x[3] for x in g if x[0] == role and x[2]]
    print(
        role,
        len(z),
        "nearest OKX strike off by: median %.2f%% max %.2f%%" % (100 * np.median(z), 100 * max(z))
        if z
        else "",
    )
