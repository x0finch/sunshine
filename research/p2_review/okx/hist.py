# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
import json, urllib.request, datetime as dt, time, sys


def files(module, day):
    t = int(dt.datetime.combine(day, dt.time(), dt.UTC).timestamp() * 1000)
    u = f"https://www.okx.com/api/v5/public/market-data-history?module={module}&instType=OPTION&instFamilyList=BTC-USD&dateAggrType=daily&begin={t}&end={t + 3600000}"
    for a in range(5):
        try:
            r = json.load(
                urllib.request.urlopen(
                    urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"}), timeout=20
                )
            )
            break
        except Exception:
            time.sleep(2)
    return [x for d in r["data"] for e in d["details"] for x in e["groupDetails"]]


if __name__ == "__main__":
    for m in (1, 4, 5, 6):
        for d in (
            "2022-01-07",
            "2022-07-01",
            "2023-03-03",
            "2023-06-02",
            "2023-09-01",
            "2024-03-01",
            "2024-08-02",
            "2025-03-07",
            "2025-09-05",
            "2025-10-10",
            "2026-03-06",
            "2026-10-02",
            "2026-12-18",
            "2026-12-20",
        ):
            f = files(m, dt.date.fromisoformat(d))
            print(m, d, len(f), [(x["filename"], x["sizeMB"]) for x in f[:2]])
            time.sleep(0.45)
