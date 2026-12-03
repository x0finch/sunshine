"""Paper-simulate a slow two-sided reward quote on live books.

    uv run python research/pm_profit_mechanical_rewards_sim.py record MINUTES [EVERY_S]
    uv run python research/pm_profit_mechanical_rewards_sim.py simulate

`record` polls the YES books of the TOP markets of the latest rewards report every
EVERY_S seconds. `simulate` places, at each snapshot, a bid and an ask DELTA_FRAC of the
max qualifying spread away from the previous snapshot's adjusted midpoint (so every
requote is one poll late, much slower than the 2-3 s an order takes) and counts a fill
whenever the next book trades through the quote (best ask at or below our bid, or best
bid at or above our ask). Fills are marked to the midpoint MARK_S later and at the end.
Reward accrues per snapshot as rate * our score / (our score + resting score).
Fills from takers who hit our level without moving the book are not seen, so fill
counts are a lower bound; the fills that are seen are the toxic ones.
"""

from __future__ import annotations

import glob
import json
import math
import pathlib
import sys
import time

import pm_profit_mechanical_common as c
import pm_profit_mechanical_rewards as rw

TOP = 40
QUOTE_USD = 500.0
DELTA_FRAC = 0.5
MARK_S = (300, 1800)
DEPTH_C = 10


def record(minutes: float, every: float) -> None:
    rep = json.loads((c.CACHE / "rewards_report.json").read_text())
    picks = rep["ranked"][:TOP]
    meta = {r["token"]: r for r in picks}
    out = c.CACHE / f"rewards_sim_{int(time.time())}.jsonl"
    out.with_suffix(".meta.json").write_text(json.dumps(meta))
    stop = time.time() + minutes * 60
    while time.time() < stop:
        t0 = time.time()
        bk = c.books(list(meta))
        with out.open("a") as fh:
            for tok, b in bk.items():
                mid0 = meta[tok]["mid"]
                keep = lambda p, mid0=mid0: abs(p - mid0) <= 0.5  # noqa: E731
                fh.write(
                    json.dumps(
                        {
                            "t": t0,
                            "tok": tok,
                            "bids": [x for x in b["bids"] if keep(x[0])][:40],
                            "asks": [x for x in b["asks"] if keep(x[0])][:40],
                        }
                    )
                    + "\n"
                )
        time.sleep(max(0, every - (time.time() - t0)))


def tick_round(p: float, tick: float, down: bool) -> float:
    k = p / tick
    return round((math.floor(k + 1e-9) if down else math.ceil(k - 1e-9)) * tick, 6)


def simulate() -> list[dict]:
    files = sorted(glob.glob(str(c.CACHE / "rewards_sim_*.jsonl")))
    f = files[-1]
    meta = json.loads(pathlib.Path(f.replace(".jsonl", ".meta.json")).read_text())
    series: dict[str, list] = {}
    for line in pathlib.Path(f).read_text().splitlines():
        r = json.loads(line)
        series.setdefault(r["tok"], []).append(r)
    results = []
    for tok, snaps in series.items():
        m = meta[tok]
        v, mn, rate = m["v"], m["min_size"], m["rate"]
        fine = any(round(p * 1000) % 10 for s in snaps for p, _ in s["bids"] + s["asks"])
        tick = 0.001 if fine else 0.01
        mids, reward, fills = [], 0.0, []
        prev_mid = None
        for i, s in enumerate(snaps):
            if not s["bids"] or not s["asks"]:
                mids.append(None)
                continue
            mid = rw.adjusted_mid(s["bids"], s["asks"], mn)
            mids.append(mid)
            if prev_mid is not None:
                delta = v * DELTA_FRAC
                bid = tick_round(prev_mid - delta / 100, tick, True)
                ask = tick_round(prev_mid + delta / 100, tick, False)
                shares = max(QUOTE_USD / max(bid + 1 - ask, 0.05), mn)
                best_bid, best_ask = s["bids"][0][0], s["asks"][0][0]
                if best_ask <= bid:
                    fills.append((i, +1, bid, shares))
                if best_bid >= ask:
                    fills.append((i, -1, ask, shares))
                # reward for this interval with our quote resting at prev_mid +/- delta
                d_bid = (mid - bid) * 100
                d_ask = (ask - mid) * 100
                s_us = min(
                    ((v - d_bid) / v) ** 2 * shares if 0 <= d_bid < v else 0.0,
                    ((v - d_ask) / v) ** 2 * shares if 0 <= d_ask < v else 0.0,
                )
                q1 = rw.score_side([x for x in s["bids"] if x[1] >= mn], mid, v)
                q2 = rw.score_side([x for x in s["asks"] if x[1] >= mn], mid, v)
                others = max(min(q1, q2), max(q1, q2) / 3) if 0.1 <= mid <= 0.9 else min(q1, q2)
                dt_day = (s["t"] - snaps[i - 1]["t"]) / 86400
                reward += rate * dt_day * (s_us / (s_us + others) if s_us + others > 0 else 0)
            prev_mid = mid
        span_day = (snaps[-1]["t"] - snaps[0]["t"]) / 86400
        marks = {}
        for h in MARK_S:
            pnl = 0.0
            for i, d, px, sh in fills:
                j = next(
                    (
                        k
                        for k in range(i, len(snaps))
                        if snaps[k]["t"] >= snaps[i]["t"] + h and mids[k] is not None
                    ),
                    None,
                )
                ref = mids[j] if j is not None else next(x for x in reversed(mids) if x is not None)
                pnl += d * (ref - px) * sh
            marks[h] = pnl
        end_mid = next(x for x in reversed(mids) if x is not None)
        pnl_end = sum(d * (end_mid - px) * sh for _, d, px, sh in fills)
        results.append(
            {
                "question": m["question"],
                "rate": rate,
                "snaps": len(snaps),
                "span_h": span_day * 24,
                "reward": reward,
                "reward_day": reward / span_day if span_day else 0,
                "n_fills": len(fills),
                "fill_shares": sum(x[3] for x in fills),
                "pnl_5m": marks[300],
                "pnl_30m": marks[1800],
                "pnl_end": pnl_end,
                "net_day_30m": (reward + marks[1800]) / span_day if span_day else 0,
                "mid_first": next((x for x in mids if x is not None), None),
                "mid_last": end_mid,
            }
        )
    c.save("rewards_sim_result.json", results)
    return results


if __name__ == "__main__":
    if sys.argv[1] == "record":
        record(float(sys.argv[2]), float(sys.argv[3]) if len(sys.argv) > 3 else 20)
    else:
        res = simulate()
        tot_r = sum(r["reward"] for r in res)
        tot_p = sum(r["pnl_30m"] for r in res)
        span = max(r["span_h"] for r in res)
        print(
            f"markets={len(res)} span_h={span:.2f} "
            f"capital~{QUOTE_USD * len(res):.0f} reward={tot_r:.2f} "
            f"fill_pnl_30m={tot_p:.2f} "
            f"pnl_end={sum(r['pnl_end'] for r in res):.2f}"
        )
        for r in sorted(res, key=lambda r: -r["net_day_30m"]):
            print(
                f"rew/d={r['reward_day']:7.2f} fills={r['n_fills']:3d} "
                f"pnl30m={r['pnl_30m']:8.2f} pnlEnd={r['pnl_end']:8.2f} "
                f"net/d={r['net_day_30m']:8.2f} mid "
                f"{r['mid_first']:.3f}->{r['mid_last']:.3f} | "
                f"{r['question'][:60]}"
            )
