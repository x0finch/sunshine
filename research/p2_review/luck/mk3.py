# ruff: noqa
# Part of the overfitting check; see research/p2_review/README.md.
from eng import *
import sqlite3, p1p2_replicate as R

f = OUT + "/merged.sqlite"
if os.path.exists(f):
    os.remove(f)
d = sqlite3.connect(f)
s = sqlite3.connect(f"file:{CACHE}/candles.sqlite?mode=ro", uri=True)
x = sqlite3.connect(OUT + "/extra.sqlite")
x.execute("create table if not exists candles(name text primary key,bars text)")
d.execute("create table candles(name text primary key,bars text)")
for c in (s, x):
    d.executemany(
        "insert or ignore into candles values(?,?)",
        c.execute("select name,bars from candles").fetchall(),
    )
d.commit()
R.DB = f
m = Market()
m.cache = {}
pickle.dump(m, open(OUT + "/m3.pkl", "wb"), -1)
e = Eng(m)
a, b, c = e.ma(), e.fly(), e.trend()
for sc in ((1, 1, 0.2), (1, 0, 0), (0, 1, 0), (0, 0, 0.2)):
    print(sc, stats(combine(a + b + c, sc)).round(2))
