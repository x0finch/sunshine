# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
"""Independent engine, written from the rules before reading any existing backtest."""

import json, sqlite3, datetime as dt, math, bisect, collections

C = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/"
H = 3600000
D = 24 * H
U = dt.timezone.utc


def ms(y, m, d, h=0):
    return int(dt.datetime(y, m, d, h, tzinfo=U).timestamp() * 1000)


def day(t):
    return dt.datetime.fromtimestamp(t / 1000, U)


def iso(t):
    return day(t).strftime("%Y-%m-%d %H")


START, END = ms(2020, 2, 6), ms(2026, 12, 20, 23)
S = {int(r[0]): r[1] for r in json.load(open(C + "early_hourly.json"))}
S.update({int(r[0]): r[1] for r in json.load(open(C + "hourly.json"))})
DEL = {k: v for k, v in json.load(open(C + "delivery_btc.json")).items()}
DVOL = {int(k): v for k, v in json.load(open(C + "dvol_btc.json")).items()}
chain = collections.defaultdict(dict)  # expiry -> (K,type) -> (name,created)
for n, c, e in json.load(open(C + "instruments.json")):
    p = n.split("-")
    if len(p) == 4:
        chain[e][(float(p[2]), p[3])] = (n, c)
exps = sorted(chain)
db = sqlite3.connect("file:" + C + "candles.sqlite?mode=ro", uri=True)
bars = {}
for n, b in db.execute("select name,bars from candles"):
    if len(b) > 2:
        b = sorted(json.loads(b))
        bars[n] = ([int(x[0]) for x in b], b)
import os

_x = (
    str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/rebuild/"
) + "extra.json"
if os.path.exists(_x) and not os.environ.get("NOEXTRA"):  # leg C contracts the cache lacks
    for n, b in json.load(open(_x)).items():
        if b:
            bars[n] = ([int(x[0]) for x in b], b)
N = lambda x: 0.5 * math.erfc(-x / math.sqrt(2))
YR = 365 * D


def bs(F, K, T, v, c):
    if T <= 0 or v <= 0:
        return max(1 - K / F, 0) if c == "C" else max(K / F - 1, 0)
    s = v * math.sqrt(T / YR)
    d1 = math.log(F / K) / s + s / 2
    d2 = d1 - s
    return N(d1) - K / F * N(d2) if c == "C" else K / F * N(-d2) - N(-d1)


def delta(F, K, T, v, c):
    s = v * math.sqrt(T / YR)
    d = N(math.log(F / K) / s + s / 2)
    return d if c == "C" else 1 - d


def iv(p, F, K, T, c):
    if T <= 0:
        return None
    lo, hi = 0.05, 5.0
    if p <= bs(F, K, T, lo, c) + 1e-7 or p >= bs(F, K, T, hi, c):
        return None
    for _ in range(40):
        m = (lo + hi) / 2
        if bs(F, K, T, m, c) < p:
            lo = m
        else:
            hi = m
    return (lo + hi) / 2


def spot(t):
    while t not in S:
        t -= H
    return S[t]


_iv = {}


def bariv(n, i, e, K, c):
    k = (n, i)
    if k not in _iv:
        t = bars[n][0][i] + H
        _iv[k] = iv(bars[n][1][i][2], spot(t), K, e - t, c)
    return _iv[k]


def lastiv(e, K, c, t, maxage):
    """newest IV of this strike from bars closed by t; other type allowed with a 12h penalty"""
    best = None
    for ty in "CP":
        x = chain[e].get((K, ty))
        if not x or x[0] not in bars:
            continue
        ts = bars[x[0]][0]
        i = bisect.bisect_right(ts, t - H) - 1
        while i >= 0 and t - ts[i] - H <= maxage:
            v = bariv(x[0], i, e, K, ty)
            if v:
                a = t - ts[i] - H + (0 if ty == c else 12 * H)
                if best is None or a < best[0]:
                    best = (a, v)
                break
            i -= 1
    return best


def openbar(e, K, c, t):
    x = chain[e].get((K, c))
    if not x or x[0] not in bars:
        return None
    ts, b = bars[x[0]]
    i = bisect.bisect_left(ts, t)
    return b[i][1] if i < len(ts) and ts[i] == t else None


def listed(e, t, c):
    return sorted(K for (K, ty), (n, cr) in chain[e].items() if ty == c and cr <= t)


LOOK = 24 * H


def smile(e, K, c, t):
    """IV for a strike with no recent trade of its own: neighbours of the same expiry"""
    pts = []
    F = spot(t)
    for Q in {q for q, _ in chain[e]}:
        if abs(math.log(Q / K)) > 0.05:
            continue
        r = lastiv(e, Q, "P" if Q < F else "C", t, LOOK)
        if r:
            pts.append((Q, r[1]))
        else:
            ty = "P" if Q < F else "C"
            o = openbar(e, Q, ty, t)
            v = o and iv(o, F, Q, e - t, ty)
            if v:
                pts.append((Q, v))
    if not pts:
        return None
    lo = [p for p in pts if p[0] <= K]
    hi = [p for p in pts if p[0] >= K]
    if lo and hi:
        a, b = max(lo), min(hi)
        return a[1] if a[0] == b[0] else a[1] + (b[1] - a[1]) * (K - a[0]) / (b[0] - a[0])
    return min(pts, key=lambda p: abs(p[0] - K))[1]


stats = collections.Counter()
FILL = "print"


def otmiv(e, K, t, opening):
    """causal IV of a strike: out-of-the-money prints of either type; newest closed bar, optionally averaged
    with the opening print of the decision hour"""
    F = spot(t)
    best = None
    op = None
    for ty in "CP":
        if (K < F * 0.998) if ty == "C" else (K > F * 1.002):
            continue
        x = chain[e].get((K, ty))
        if not x or x[0] not in bars:
            continue
        ts = bars[x[0]][0]
        i = bisect.bisect_right(ts, t - H) - 1
        while i >= 0 and t - ts[i] - H <= LOOK:
            v = bariv(x[0], i, e, K, ty)
            if v:
                if best is None or ts[i] > best[0]:
                    best = (ts[i], v)
                break
            i -= 1
        o = openbar(e, K, ty, t)
        if o is not None:
            v = iv(o, F, K, e - t, ty)
            if v:
                op = v if op is None else (op + v) / 2
    if opening and op:
        return (op + best[1]) / 2 if best and t - best[0] <= 4 * H else op
    return best and best[1]


def quote(e, K, c, t, force=False):
    """(mid, iv, source) at the top of hour t, or None"""
    if FILL != "print":
        v = otmiv(e, K, t, FILL == "mix")
        if v is None:
            r = lastiv(e, K, c, t, LOOK)
            v = r[1] if r else smile(e, K, c, t)
        return v and (bs(spot(t), K, e - t, v, c), v, "model")
    F = spot(t)
    o = openbar(e, K, c, t)
    if o is not None:
        intr = bs(F, K, 0, 0, c)
        v = iv(o, F, K, e - t, c)
        return (o, v or 0.6, "trade")
    r = lastiv(e, K, c, t, 10**15 if force else LOOK)
    v = r[1] if r else smile(e, K, c, t)
    if v is None:
        return None
    return (bs(F, K, e - t, v, c), v, "own" if r else "smile")


def fee(p):
    return min(0.0003, 0.125 * p)


def half(p, T):
    return 0.0001 if p < 0.005 else (0.0006 if T < 4 * D else 0.0005)


class Pos:
    def __init__(s, leg, e, K, c, n, t, q):
        s.leg, s.e, s.K, s.c, s.n, s.t, s.v, s.vt = leg, e, K, c, n, t, q[1], t

    def mark(s, t):
        if t == s.t:
            return s.p0
        r = lastiv(s.e, s.K, s.c, t, t - s.t)  # only trades after entry; else entry IV
        return bs(spot(t), s.K, s.e - t, r[1] if r else s.v, s.c)


def nine(t):
    return spot(t)


def expiries(t):
    d0 = t // D
    return sorted(
        [e for e in exps if 8 <= e // D - d0 <= 21 and any(cr <= t for _, cr in chain[e].values())],
        key=lambda e: abs(e // D - d0 - 14),
    )


# leg C signals
days9 = [t for t in range(ms(2018, 10, 2, 9), END, D)]


def emas(n):
    a = 2 / (n + 1)
    x = None
    o = []
    for t in days9:
        x = spot(t) if x is None else x + a * (spot(t) - x)
        o.append(x)
    return o


f6, f60 = emas(6), emas(60)


def atm30(t):
    F = spot(t)
    best = []
    for e in sorted(
        [
            e
            for e in exps
            if 15 <= e // D - t // D <= 60 and any(cr <= t for _, cr in chain[e].values())
        ],
        key=lambda e: abs(e // D - t // D - 30),
    )[:3]:
        for K in sorted(
            {k for (k, ty), (n, cr) in chain[e].items() if cr <= t}, key=lambda k: abs(k - F)
        )[:2]:
            r = lastiv(e, K, "P" if K < F else "C", t, 3 * D)
            if r:
                best.append(r[1])
        if best:
            return 100 * sum(best) / len(best)
    return None


def volidx(t):
    return DVOL.get(t - H) if t >= ms(2021, 4, 1) else atm30(t)


VOL = {}


def sigC():
    sig = {}
    for t in days9:
        if t >= ms(2019, 1, 15):
            VOL[t] = volidx(t)
    for i in range(1, len(days9)):
        t = days9[i]
        if t < START:
            continue
        up, pu = f6[i] > f60[i], f6[i - 1] > f60[i - 1]
        if up != pu:
            w = [VOL.get(x) for x in days9[i - 365 : i]]
            w = [x for x in w if x]
            v = VOL[t]
            r = sum(x < v for x in w) / len(w) if v and w else None
            sig[t] = ("C" if up else "P", r, len(w))
    return sig


SIG = sigC()


def run(legs="ABC", stop9=False, feeC=True, scale=(1, 1), verbose=False):
    cash = 1.0
    pos = []
    eq = []
    log = []
    last_stop = -1

    def add(leg, e, K, c, n, t, q, m):
        nonlocal cash
        T = e - t
        h = half(q[0], T)
        px = max(q[0] - h, 0) if n < 0 else q[0] + h
        cash += -n * px - abs(n) * fee(q[0])
        p = Pos(leg, e, K, c, n, t, q)
        p.p0 = q[0]
        pos.append(p)
        p.net = -n * px - abs(n) * fee(q[0])
        p.eq = m
        p.src = q[2]
        p.S0 = spot(t)

    def done(p, t, flow, why, px):
        nonlocal cash
        cash += flow
        pos.remove(p)
        log.append(
            dict(
                leg=p.leg,
                t=p.t,
                e=p.e,
                K=p.K,
                c=p.c,
                n=p.n,
                eq=p.eq,
                p0=p.p0,
                src=p.src,
                out=t,
                why=why,
                p1=px,
                pnl=(p.net + flow) / p.eq,
            )
        )

    for t in range(START, END + 1, H):
        dd = day(t)
        for p in [p for p in pos if p.e <= t]:
            X = DEL[dd.strftime("%Y-%m-%d")]
            pay = bs(X, p.K, 0, 0, p.c)
            done(p, t, p.n * pay - abs(p.n) * min(0.0002, 0.125 * pay), "exp", pay)
        for p in [p for p in pos if p.leg == "A" and p.t < t <= p.e - 2 * H]:
            F = spot(t)
            if (F <= p.K) if p.c == "P" else (F >= p.K):
                q = quote(p.e, p.K, p.c, t) or (p.mark(t), p.v, "mark")
                stats["stop " + q[2]] += 1
                done(
                    p,
                    t,
                    p.n * (q[0] + half(q[0], p.e - t)) - abs(p.n) * fee(q[0]),
                    "stop " + q[2],
                    q[0],
                )
                last_stop = t
        M = cash + sum(p.n * p.mark(t) for p in pos)
        if dd.hour == 9:
            if "A" in legs and not any(p.leg == "A" for p in pos) and (stop9 or last_stop != t):
                F = spot(t)
                av = sum(spot(t - i * D) for i in range(30)) / 30
                g = abs(F / av - 1)
                if 0.01 <= g <= 0.2:
                    c = "P" if F > av else "C"
                    ok = False
                    for e in expiries(t):
                        ks = [K for K in listed(e, t, c) if (K < F if c == "P" else K > F)]
                        if not ks:
                            continue
                        K = min(ks, key=lambda k: abs(k - av))
                        q = quote(e, K, c, t)
                        if q is None:
                            stats["A noprice"] += 1
                            continue
                        ok = True
                        stats["A " + q[2]] += 1
                        if q[0] < 0.002:
                            stats["A small"] += 1
                        else:
                            add("A", e, K, c, -M, t, q, M)
                        break
                    if not ok:
                        stats["A skipped nodata"] += 1
            if "C" in legs and t in SIG and SIG[t][1] is not None and SIG[t][1] < 0.38:
                c = SIG[t][0]
                F = spot(t)
                for e in expiries(t):
                    b = []
                    for K in listed(e, t, c):
                        if not -0.02 <= (K / F - 1) * (1 if c == "C" else -1) <= 0.16:
                            continue
                        r = lastiv(e, K, c, t, LOOK)
                        v = r[1] if r else smile(e, K, c, t)
                        if v:
                            b.append((abs(delta(F, K, e - t, v, c) - 0.4), K))
                    if not b:
                        continue
                    K = min(b)[1]
                    q = quote(e, K, c, t)
                    if not q or q[0] <= 0:
                        continue
                    add("C", e, K, c, 0.01 * M / (q[0] + half(q[0], e - t) + fee(q[0])), t, q, M)
                    break
                else:
                    stats["C nodata"] += 1
        if dd.hour == 16 and dd.weekday() == 4 and "B" in legs:
            e = (t // D + 2) * D + 8 * H
            F = spot(t)
            ks = sorted(set(listed(e, t, "C")) & set(listed(e, t, "P"))) if e in chain else []
            if not ks:
                stats["B unlisted"] += 1
            else:
                K = min(ks, key=lambda k: abs(k - F))
                kc = min(ks, key=lambda k: abs(k - K * 1.045))
                kp = min(ks, key=lambda k: abs(k - K * 0.955))
                qs = [
                    (x, c, s, quote(e, x, c, t))
                    for x, c, s in ((K, "C", -1), (K, "P", -1), (kc, "C", 1), (kp, "P", 1))
                ]
                if any(q[3] is None for q in qs) or not kp < K < kc:
                    stats["B nodata"] += 1
                else:
                    stats["B"] += 1
                    for x, c, s, q in qs:
                        stats["B " + q[2]] += 1
                        add("B", e, x, c, s * M, t, q, M)
        eq.append((t, cash + sum(p.n * p.mark(t) for p in pos)))
    return eq, log


def met(eq, a=0, b=10**15):
    pre = [v for t, v in eq if t < a]
    w = [(t, v) for t, v in eq if a <= t < b]
    base = pre[-1] if pre else 1.0
    y = (w[-1][0] - w[0][0] + H) / (365.25 * D)
    pk = base
    dd = 0
    when = 0
    for t, v in w:
        pk = max(pk, v)
        if v / pk - 1 < dd:
            dd = v / pk - 1
            when = t
    return 100 * ((w[-1][1] / base) ** (1 / y) - 1), 100 * dd, iso(when)


M23 = ms(2023, 1, 1)


def show(name, eq):
    print(
        name,
        *[
            "%.1f%% / %.1f%% (%s)" % met(eq, a, b)
            for a, b in ((0, 10**15), (0, M23), (M23, 10**15))
        ],
        sep=" | ",
    )
