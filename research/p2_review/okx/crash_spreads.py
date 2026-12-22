# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
import os

os.chdir(str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/okx")
import pickle, glob, json, collections, statistics as s, datetime as dt

bars = {
    r[0]: r
    for r in json.load(
        open(str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/hourly.json")
    )
}
for f in sorted(glob.glob("cr_*.pkl")):
    R = pickle.load(open(f, "rb"))
    g = collections.defaultdict(list)
    for d, k, c, t, b, a in R:
        h = t // 3600000 * 3600000
        if h not in bars:
            continue
        sp = bars[h][1]
        if abs(k / sp - 1) > 0.02:
            continue
        g[("2d" if d < 3 else "14d"), h].append((a[0] - b[0]) / 2 if a and b else None)
    for w in ("2d", "14d"):
        z = [
            (h, [x for x in v if x is not None], sum(x is None for x in v) / len(v))
            for (q, h), v in g.items()
            if q == w
        ]
        if not z:
            continue
        al = [x for _, v, _ in z for x in v]
        al.sort()
        m = max(z, key=lambda y: s.mean(y[1]) if y[1] else 0)
        print(
            f[3:13],
            w,
            "ATM half: median %.5f p90 %.5f max %.4f"
            % (s.median(al), al[int(0.9 * len(al))], al[-1]),
            "worst hour",
            dt.datetime.fromtimestamp(m[0] / 1000, dt.UTC).strftime("%H:00"),
            "mean %.5f" % s.mean(m[1]),
            "one-sided %.0f%%" % (100 * m[2]),
            "| hour range %.1f%%" % (100 * abs(bars[m[0]][2] / bars[m[0]][3] - 1)),
        )
