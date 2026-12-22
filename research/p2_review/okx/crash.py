# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
import os

os.chdir(str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/okx")
import orjson, tarfile, urllib.request, datetime as dt, pickle, hist, json, sys

H = 3600000
bars = {
    r[0]: r
    for r in json.load(
        open(str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/hourly.json")
    )
}


def go(day):
    f = hist.files(4, day)
    if not f:
        print(day, "not in archive", flush=True)
        return
    t0 = int(dt.datetime.combine(day, dt.time(), dt.UTC).timestamp() * 1000)
    lo = min(bars[t0 + i * H][3] for i in range(24) if t0 + i * H in bars)
    hi = max(bars[t0 + i * H][2] for i in range(24) if t0 + i * H in bars)
    lo, hi = min(lo, hi), max(lo, hi)
    T = [t0 + i * 600000 for i in range(1, 144)]
    out = []
    r = urllib.request.urlopen(
        urllib.request.Request(f[0]["url"], headers={"User-Agent": "Mozilla/5.0"}), timeout=60
    )
    for m in (t := tarfile.open(fileobj=r, mode="r|gz")):
        q = m.name.split("/")[-1].split("-")
        d = (dt.datetime.strptime(q[2], "%y%m%d").date() - day).days
        if d > 16:
            break
        if not (d in (1, 2) or 8 <= d <= 15) or not lo * 0.97 <= float(q[3]) <= hi * 1.03:
            continue
        B, A = {}, {}
        i = 0
        for l in t.extractfile(m):
            if l[:1] != b"{":
                continue
            j = orjson.loads(l)
            ts = int(j["ts"])
            while i < len(T) and ts > T[i]:
                out.append(
                    (
                        d,
                        float(q[3]),
                        q[4][0],
                        T[i],
                        max(((float(p), float(s)) for p, s in B.items()), default=None),
                        min(((float(p), float(s)) for p, s in A.items()), default=None),
                    )
                )
                i += 1
            if i >= len(T):
                break
            if j["action"] == "snapshot":
                B, A = {}, {}
            for side, S in (("bids", B), ("asks", A)):
                for x in j[side]:
                    if float(x[1]) == 0:
                        S.pop(x[0], None)
                    else:
                        S[x[0]] = x[1]
    r.close()
    pickle.dump(out, open(f"cr_{day}.pkl", "wb"))
    print(day, len(out), flush=True)


for d in sys.argv[1:]:
    go(dt.date.fromisoformat(d))
