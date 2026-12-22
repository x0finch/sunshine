# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
from base import *

M, S = load()
P = ((True), (False))


def fam(week=1.0, fly_=1.0, stop=1.0, trend_=1.0, extra=0.0):
    # half spread by leg/side: selling MA open, buying MA stop (short=False,selling=False, same as trend buy)
    def f(price, selling, short):
        c = a.OKX_COST[short, price >= 0.005] * (fly_ if short else (week if selling else stop))
        return max(price - c, 0.0) if selling else price + c

    return f


class R:
    pass


if __name__ == "__main__":
    part = sys.argv[1]
    if part == "cost":
        for x in (0, 0.5, 1, 1.5, 2, 3):
            a.show(f"all x{x}", a.result(go(M, S, fam(x, x, x))))
        for leg, s in (("ma", (1, 0, 0)), ("fly", (0, 1, 0)), ("trend", (0, 0, 0.2))):
            for x in (0, 1, 2, 3, 4, 6, 8):
                a.show(f"{leg} alone x{x}", a.result(go(M, S, fam(x, x, x), scale=s)))
        for x in (2, 3, 5, 8, 12):
            a.show(f"portfolio, stop (+trend buy) x{x}", a.result(go(M, S, fam(1, 1, x))))
        for sf in (0, 0.0001, 0.0003):
            a.show(f"settle fee {sf}", a.result(go(M, S, settle_fee=sf)))
