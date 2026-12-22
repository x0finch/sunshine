# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
from base import *

t = time.time()
M, S = load()
print("load", time.time() - t)
log = []
v = go(M, S, log=log)
print("run", time.time() - t)
a.show("base", a.result(v))
for n, s in (("ma", (1, 0, 0)), ("fly", (0, 1, 0)), ("trend", (0, 0, 0.2)), ("ma+fly", (1, 1, 0))):
    a.show(n, a.result(go(M, S, scale=s)))
pickle.dump((v, log), open(D + "log.pkl", "wb"))
# events
ev = []
prev = []
for at, spot, cash, eq, held in log:
    k = lambda p: (p["leg"], p["expiry"], p["strike"], p["put"], p["opened"], p["qty"] > 0)
    A = {k(p): p for p in prev}
    B = {k(p): p for p in held}
    for q in B:
        if q not in A:
            ev.append((at, spot, "open", B[q], eq))
    for q in A:
        if q not in B and q[1] > at:
            ev.append((at, spot, "stop", A[q], eq))
    prev = held
pickle.dump(ev, open(D + "ev.pkl", "wb"))
import collections

print(collections.Counter((e[2], e[3]["leg"], e[0] >= ms(dt.date(2023, 3, 1))) for e in ev))
print("inhour", a.inside_the_hour(log))
c = a.replay_crash(M, log)
print("crash", np.percentile(c, [0, 5, 50]))
