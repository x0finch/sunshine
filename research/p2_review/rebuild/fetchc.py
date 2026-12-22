# ruff: noqa
# Part of the clean-room rebuild; see research/p2_review/README.md.
from eng import *
import eng
import urllib.request, time

out = {}
for t, s in SIG.items():
    if s[1] is None or s[1] >= 0.45:
        continue
    F = spot(t)
    e = expiries(t)[0]
    v = VOL[t] / 100
    for K in sorted(listed(e, t, s[0]), key=lambda K: abs(delta(F, K, e - t, v, s[0]) - 0.4))[:4]:
        n = chain[e][(K, s[0])][0]
        u = f"https://history.deribit.com/api/v2/public/get_tradingview_chart_data?instrument_name={n}&start_timestamp={t - 2 * D}&end_timestamp={e + H}&resolution=60"
        for a in range(4):
            try:
                r = json.load(urllib.request.urlopen(u, timeout=30))["result"]
                break
            except Exception as x:
                r = None
                err = x
                time.sleep(1)
        if r is None:
            print(n, err)
            continue
        out[n] = [b for b in zip(r["ticks"], r["open"], r["close"], r["volume"]) if b[3] > 0]
json.dump(out, open(eng._x, "w"))
print(len(out), sum(map(bool, out.values())))
