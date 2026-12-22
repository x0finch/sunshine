# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *
import sqlite3, urllib.request, urllib.parse, time, urllib.error
from concurrent.futures import ThreadPoolExecutor

S = json.loads((CACHE / "hourly.json").read_text())
spot = {r[0]: r[1] for r in S}
inst = json.loads((CACHE / "instruments.json").read_text())
name = {}
for n, c, e in inst:
    k = n.split("-")
    name[(e, float(k[2]), k[3] == "P")] = (n, c)
have = {
    n
    for f in ("candles",)
    for (n,) in sqlite3.connect(f"file:{CACHE}/{f}.sqlite?mode=ro", uri=True).execute(
        "select name from candles"
    )
}
want = {}


def add(e, k, p, a, b):
    x = name.get((e, k, p))
    if x and x[0] not in have:
        o = want.get(x[0])
        a = max(a, x[1])
        want[x[0]] = (min(a, o[0]), max(b, o[1])) if o else (a, b)


for g in ("ma", "trend"):
    for c, ts in pickle.load(open(f"{OUT}/legs_{g}.pkl", "rb")).values():
        for t in ts:
            add(
                t["expiry"],
                t["k"],
                t["put"],
                T0 + (t["i0"] - 6) * HOUR,
                min(t["expiry"], T0 + t["i1"] * HOUR + HOUR),
            )
a = len(want)
# benchmark: every Friday 09:00, nearest-14-day expiry, ATM and 7%/12% OTM both sides
by = {}
for (e, k, p), (n, c) in name.items():
    by.setdefault(e, []).append((k, p, c))
day = DAYS[0]
while day < DAYS[-1]:
    now = ms(day, 9)
    sp = spot[now]
    for ah in sorted(range(8, 22), key=lambda a: (abs(a - 14), a)):
        e = ms(day + ah * DAY, 8)
        ks = sorted({k for k, p, c in by.get(e, []) if c <= now})
        if len(ks) < 5:
            continue
        for o in (0, 0.07, 0.12):
            for p in (True, False):
                k = min(ks, key=lambda k: abs(k - sp * (1 - o if p else 1 + o)))
                add(e, k, p, now - 6 * HOUR, e)
        break
    day += DAY  # every day: a roll can fall on any weekday
print("variants", a, "all", len(want), flush=True)
db = sqlite3.connect(OUT + "/extra.sqlite")
db.execute("create table if not exists candles(name text primary key,bars text)")
done = {n for (n,) in db.execute("select name from candles")}


def get(it):
    n, (a, b) = it
    q = urllib.parse.urlencode(
        dict(instrument_name=n, start_timestamp=int(a), end_timestamp=int(b), resolution=60)
    )
    for i in range(6):
        try:
            with urllib.request.urlopen(
                urllib.request.Request(
                    "https://history.deribit.com/api/v2/public/get_tradingview_chart_data?" + q,
                    headers={"User-Agent": "Mozilla/5.0"},
                ),
                timeout=30,
            ) as r:
                x = json.load(r)["result"]
            return n, json.dumps(
                [z for z in zip(x["ticks"], x["open"], x["close"], x["volume"]) if z[3] > 0]
            )
        except urllib.error.HTTPError as err:
            if err.code == 400:
                return n, "[]"
            time.sleep(1.5 * (i + 1))
        except OSError:
            time.sleep(1.5 * (i + 1))


todo = [w for w in want.items() if w[0] not in done]
bad = 0
t = time.time()
with ThreadPoolExecutor(8) as p:
    for i in range(0, len(todo), 400):
        r = list(p.map(get, todo[i : i + 400]))
        bad += sum(x is None for x in r)
        db.executemany("insert or replace into candles values(?,?)", [x for x in r if x])
        db.commit()
        if i % 2000 == 0:
            print(i, bad, round(time.time() - t), flush=True)
print("done", len(todo), bad, round(time.time() - t))
