# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
"""Stream OKX's daily option L2 archive; keep book states of the expiries each event needs."""

import json, orjson, pickle, sys, tarfile, urllib.request, datetime as dt, time, os, io
from collections import defaultdict
import hist

H = 3600000
os.chdir(
    (str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/okx/")
)


def when(ts):
    return dt.datetime.fromtimestamp(ts / 1000, dt.UTC)


def plan():
    ev = pickle.load(open("ev.pkl", "rb"))
    P = defaultdict(lambda: defaultdict(set))
    for at, spot, what, p, eq in ev:
        if at < 1672531200000:
            continue
        d = when(at).date()
        e = when(p["expiry"]).strftime("%y%m%d")
        if p["leg"] == "fly":
            T = [
                12 * H,
                15 * H,
                16 * H,
                16 * H + 60000,
                16 * H + 300000,
                16 * H + 900000,
                17 * H,
                20 * H,
            ]
            T = [(at // (24 * H)) * 24 * H + x for x in T]
        else:
            T = [at, at + 60000, at + 300000, at + 1800000, at + H - 1000]
        cp = "CP" if p["leg"] == "fly" else ("P" if p["put"] else "C")
        for c in cp:
            P[d][e, c].update((t, spot, p["strike"]) for t in T)
    return P


def do(day, want, out):
    f = hist.files(4, day)
    if not f:
        return None
    last = max(e for e, _ in want)
    names = set()
    rows = []
    r = urllib.request.urlopen(
        urllib.request.Request(f[0]["url"], headers={"User-Agent": "Mozilla/5.0"}), timeout=60
    )
    t = tarfile.open(fileobj=r, mode="r|gz")
    for m in t:
        q = m.name.split("/")[-1].split("-")
        if len(q) < 5 or not m.isfile():
            continue
        e, k, c = q[2], q[3], q[4][0]
        names.add((e, k, c))
        if e > last:
            break
        if (e, c) not in want:
            continue
        T = sorted((t, s) for t, s, _ in want[e, c])
        K = [x[2] for x in want[e, c]]
        if not any(
            abs(float(k) / x - 1) < w for x in K for w in [0.006 if len(set(K)) > 1 else 0.03]
        ):
            continue
        B, A = {}, {}
        i = 0

        def snap(t):
            rows.append(
                (
                    e,
                    float(k),
                    c,
                    t,
                    sorted(((float(p), float(s)) for p, s in B.items()), reverse=True)[:8],
                    sorted((float(p), float(s)) for p, s in A.items())[:8],
                    seen,
                )
            )

        seen = 0
        for l in t.extractfile(m):
            if l[:1] != b"{":
                continue
            j = orjson.loads(l)
            ts = int(j["ts"])
            while i < len(T) and ts > T[i][0]:
                snap(T[i][0])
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
            seen = ts
        while i < len(T) and T[i][0] <= time.time() * 1000:
            snap(T[i][0])
            i += 1
    r.close()
    pickle.dump((sorted(names), rows), open(out, "wb"))
    return len(rows), len(names)


if __name__ == "__main__":
    P = plan()
    days = sorted(P, reverse=True)
    part, parts = int(sys.argv[1]), int(sys.argv[2])
    if len(sys.argv) > 3:
        days = [dt.date.fromisoformat(sys.argv[3])]
    os.makedirs("bk", exist_ok=True)
    print(len(days))
    for d in days[part::parts]:
        o = f"bk/{d}.pkl"
        if os.path.exists(o):
            continue
        t = time.time()
        for a in range(3):
            try:
                x = do(d, P[d], o)
                break
            except Exception as ex:
                x = repr(ex)
                time.sleep(3)
        print(
            d, dict((k, len(v)) for k, v in P[d].items()), x, round(time.time() - t, 1), flush=True
        )
