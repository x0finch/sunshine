# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
"""Leg-by-leg engine: every leg setting -> list of trades with unit hourly marks; legs are
then combined with sizes from total equity, in the same order as p2_account.run."""

import sys, json, glob, os, math, pickle, datetime as dt

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[2]))
sys.dont_write_bytecode = True
import numpy as np
import p2_account as A
from p2_account import okx, CUT, DAYS
from p1p2_replicate import Market, fee, payoff, prices, HOUR, YEAR
from p1p2_fetch_candles import CACHE, DAY, ms, sma
from trend_long_options import delta, ema
from ma_strike_backtest import bs

T0 = ms(DAYS[0])
NH = len(DAYS) * 24
OUT = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/luck"
SET = 0.0002


def augmented():
    m = Market()
    exp = {n: e for n, _, e in json.loads((CACHE / "instruments.json").read_text())}
    rows = []
    for f in sorted(glob.glob(str(CACHE / "20??-??-??.json"))):
        for r in json.load(open(f)):
            e = exp.get(r[0])
            iv = r[2]
            if e and iv and 5 < iv < 500 and e - r[4] > 1.5 * HOUR:
                k = r[0].split("-")
                rows.append((e, r[4], math.log(float(k[2])), k[3] == "P", iv / 100))
    t = np.array(rows, float)
    for e in np.unique(t[:, 0]):
        part = t[t[:, 0] == e]
        old = m.table.get(int(e))
        p = part if old is None else np.r_[old, part]
        m.table[int(e)] = p[np.argsort(p[:, 1], kind="stable")]
    m.cache = {}
    return m


def idx(at):
    return (at - T0) // HOUR


def spots(m):
    return np.array([m.spot[T0 + i * HOUR] for i in range(NH)])


class Eng:
    def __init__(s, m):
        s.m = m
        s.S = spots(m)
        s.smiles = {}
        s.volser = {}

    def trade(s, leg, expiry, k, put, price, at, side, end=None, stop_price=None):
        """dict: i0,i1 (exclusive of marks after close), cash at open per unit, marks, exit cash."""
        i0 = idx(at)
        ie = idx(expiry)
        i1 = ie if end is None else end
        i1c = min(i1, NH)
        n = i1c - i0
        vols = np.empty(n)
        v = 0.6
        for j in range(n):
            t = at + j * HOUR
            if expiry - t >= 2 * HOUR:
                if leg == "fly":
                    key = (expiry, t)
                    if key not in s.smiles:
                        s.smiles[key] = s.m.smile(expiry, t, s.S[i0 + j])
                    sm = s.smiles[key]
                    if len(sm[0]) >= 2:
                        v = float(np.interp(k, *sm))
                else:
                    v = s.m.vol(expiry, t, k, put) or v
            vols[j] = v
        yrs = (expiry - (at + np.arange(n) * HOUR)) / YEAR
        marks = prices(s.S[i0:i1c], k, yrs, vols, put) if n else np.zeros(0)
        got = okx(price, side < 0, leg == "fly")
        if end is None:
            if ie < NH:
                paid = payoff(k, put, s.m.settle(expiry, s.S[ie]))
                ex = side * paid - min(SET, 0.125 * paid)
            else:
                ex = None
        else:
            ex = side * stop_price - fee(stop_price)
        return dict(
            leg=leg,
            i0=i0,
            i1=i1,
            marks=marks,
            side=side,
            op=-(side * got + fee(got)),
            cost=got + fee(got),
            ex=ex,
            k=k,
            put=put,
            vols=vols,
            expiry=expiry,
            price=price,
        )

    def ma(
        s,
        window=30,
        hour=9,
        tenor=14,
        stop=1,
        near=0.01,
        far=0.2,
        least=0.002,
        off=0.0,
        nearest=False,
        mode="ma",
    ):
        m = s.m
        out = []
        busy = -1
        rng = {
            7: (4, 10),
            10: (6, 15),
            12: (7, 18),
            14: (8, 21),
            16: (9, 24),
            18: (10, 27),
            21: (12, 30),
        }[tenor]
        for d, day in enumerate(DAYS[:-1]):
            i = d * 24 + hour
            at = T0 + i * HOUR
            if i < busy:
                continue
            sp = s.S[i]
            avg = sum(m.spot[ms(day - j * DAY, hour)] for j in range(window)) / window
            put = sp > avg
            if not near <= abs(sp / avg - 1) <= far:
                continue
            want = avg * (1 + off * (1 if put else -1))
            for ah in sorted(range(rng[0], rng[1] + 1), key=lambda a: (abs(a - tenor), a)):
                ks = A.listed(m, day + ah * DAY, at)
                if not nearest:
                    ks = [k for k in ks if (k < sp if put else k > sp)]
                if not ks:
                    continue
                k = min(ks, key=lambda k: abs(k - want))
                e = ms(day + ah * DAY, 8)
                p = m.price(e, at, k, put, sp)
                if p is not None:
                    if p >= least:
                        end = None
                        sp_ = None
                        last = min(idx(e) - 2, NH - 1)
                        js = np.arange(i + 1, last + 1)
                        if stop == 24:
                            js = js[js % 24 == hour]
                        elif stop > 1:
                            js = js[(js - hour) % stop == 0]
                        x = s.S[js]
                        hit = js[(x <= k) if put else (x >= k)]
                        if stop and len(hit):
                            end = int(hit[0])
                            ps = m.price(e, T0 + end * HOUR, k, put, s.S[end])
                            sp_ = okx(payoff(k, put, s.S[end]) if ps is None else ps, False, False)
                        out.append(s.trade("ma", e, k, put, p, at, -1, end, sp_))
                        busy = end if end is not None else idx(e)
                    break
        return out

    def fly(s, wing=0.045, hour=16, ahead=2, body_off=0.0, start=4, wings=True):
        """start weekday 4 Friday; hour may exceed 23 (Saturday)."""
        m = s.m
        out = []
        for d, day in enumerate(DAYS):
            if day.weekday() != start or day > DAYS[-3]:
                continue
            i = d * 24 + hour
            at = T0 + i * HOUR
            e = ms(day + ahead * DAY, 8)
            sp = s.S[i]
            ks = A.listed(m, day + ahead * DAY, at)
            if e not in m.table or len(ks) < 3:
                continue
            sm = m.smile(e, at, sp)
            if len(sm[0]) < 2:
                continue
            b = min(ks, key=lambda k: abs(k - sp * (1 + body_off)))
            ab = [k for k in ks if k > b]
            be = [k for k in ks if k < b]
            if not ab or not be:
                continue
            a_ = min(ab, key=lambda k: abs(k - b * (1 + wing)))
            b_ = min(be, key=lambda k: abs(k - b * (1 - wing)))
            legs = ((a_, False, 1), (b_, True, 1), (b, False, -1), (b, True, -1))
            for k, put, side in legs if wings else legs[2:]:
                v = float(np.interp(k, *sm))
                p = bs(sp, k, (e - at) / YEAR, v, put) / sp
                out.append(s.trade("fly", e, k, put, p, at, side))
        return out

    def volser_(s, hour):
        if hour in s.volser:
            return s.volser[hour]
        m = s.m
        dv = s.__dict__.setdefault(
            "dv", {int(k): v for k, v in json.loads((CACHE / "dvol_btc.json").read_text()).items()}
        )
        first = dt.date(2018, 10, 2)
        every = [first + i * DAY for i in range((DAYS[-1] - first).days + 1)]
        vols = []
        for day in every:
            now = ms(day, hour)
            vol = dv.get(now)
            sp = m.spot[now]
            if vol is None and dt.date(2019, 1, 15) <= day < dt.date(2021, 4, 1):
                near = [e for e in m.listed if 15 <= (e - day).days <= 60]
                for e in sorted(near, key=lambda e: abs((e - day).days - 30))[:2]:
                    kn = [k for k, c in m.listed[e] if c <= now]
                    if kn and vol is None:
                        k = min(kn, key=lambda k: abs(k - sp))
                        seen = m.vol(ms(e, 8), now, k, k < sp)
                        vol = seen * 100 if seen else None
            vols.append(vol if vol is not None else (vols[-1] if vols else None))
        s.volser[hour] = (every, [m.spot[ms(d, hour)] for d in every], vols)
        return s.volser[hour]

    def trend(s, fast=6, slow=60, rank=0.38, dl=0.40, tenor=14, hour=9, kind="EMA", look=365):
        m = s.m
        every, sp, vols = s.volser_(hour)
        av = ema if kind == "EMA" else sma
        q, w = av(sp, fast), av(sp, slow)
        out = []
        lo, hi = max(3, round(tenor * 0.58)), round(tenor * 1.5)
        for i, day in enumerate(every):
            if day < DAYS[0]:
                continue
            put = q[i] < w[i]
            lv = vols[i]
            if put == (q[i - 1] < w[i - 1]) or not lv:
                continue
            past = [v for v in vols[i - look : i] if v]
            if not sum(v < lv for v in past) / len(past) < rank:
                continue
            now = ms(day, hour)
            x = sp[i]
            for ah in sorted(range(lo, hi + 1), key=lambda a: (abs(a - tenor), a)):
                e = ms(day + ah * DAY, 8)
                best = None
                for k, c in m.listed.get(day + ah * DAY, []):
                    if c > now or abs(k / x - 1) >= 0.2:
                        continue
                    v = m.vol(e, now, k, put)
                    if v:
                        y = (e - now) / YEAR
                        g = abs(abs(delta(x, k, y, v, put)) - dl)
                        if best is None or g < best[0]:
                            best = (g, k, bs(x, k, y, v, put) / x)
                if best:
                    out.append(s.trade("trend", e, best[1], put, best[2], now, 1))
                    break
        return out


ORDER = {"ma": 0, "str": 0, "fly": 1, "trend": 2}


def combine(trades, scale=(1, 1, 0.2), pnl=None):
    """hourly equity; trades of all legs. pnl (dict) collects per-trade contribution/equity at open."""
    sc = {"ma": scale[0], "str": scale[0], "fly": scale[1], "trend": scale[2] * 0.05}
    ev = sorted((t for t in trades if sc[t["leg"]]), key=lambda t: (t["i0"], ORDER[t["leg"]]))
    # groups sized off the same equity: fly legs of one i0
    cash = np.zeros(NH)
    val = np.zeros(NH)
    cashnow = 1.0
    # sequential: need equity at i0 = 1+sum cash flows so far + marks
    n = 0
    G = []
    while n < len(ev):
        g = [ev[n]]
        n += 1
        while n < len(ev) and ev[n]["i0"] == g[0]["i0"] and ev[n]["leg"] == g[0]["leg"]:
            g.append(ev[n])
            n += 1
        G.append(g)
    rec = []
    act = []
    cash0 = 1.0
    for g in G:
        i = g[0]["i0"]
        keep = []
        for q, t in act:
            if t["i1"] <= i:
                cash0 += q * t["ex"]
            else:
                keep.append((q, t))
        act = keep
        eq = cash0 + sum(q * t["side"] * t["marks"][i - t["i0"]] for q, t in act)
        for t in g:
            q = sc[t["leg"]] * eq if t["leg"] != "trend" else sc["trend"] * eq / t["cost"]
            cash0 += q * t["op"]
            act.append((q, t))
            rec.append((q, t, eq))
    c = np.zeros(NH)
    for q, t, eq in rec:
        i0, i1 = t["i0"], t["i1"]
        c[i0] += q * t["op"]
        e = min(i1, NH)
        val[i0:e] += q * t["side"] * t["marks"][: e - i0]
        if i1 < NH:
            c[i1] += q * t["ex"]
        if pnl is not None:
            pnl.append(
                (
                    t,
                    q / eq,
                    q
                    * (
                        t["op"]
                        + (
                            t["ex"]
                            if t["ex"] is not None and i1 < NH
                            else t["side"] * t["marks"][-1]
                        )
                    ),
                    eq,
                )
            )
    return 1 + np.cumsum(c) + val


def stats(v):
    """return, dd for early, late, whole; then sharpe (daily) for the 3."""
    r = A.result(v)
    d = v[23::24]
    x = np.diff(np.log(np.r_[1, d]))
    sh = [y.mean() / y.std() * 365**0.5 if y.std() else 0 for y in (x[:CUT], x[CUT:], x)]
    return np.array(r + sh)


def daily(v):
    return np.diff(np.log(np.r_[1, v[23::24]]))
