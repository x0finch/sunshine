# ruff: noqa
# Part of the OKX order-book replay; see research/p2_review/README.md.
import sys, os, pickle, time

sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[2]))
sys.dont_write_bytecode = True
import numpy as np
import p2_account as a
from ma30_drawdown_check import DAYS, CUT
from p1p2_replicate import Market, HOUR, YEAR, fee, payoff
from p1p2_three_ways import IMPROVED
from p1p2_fetch_candles import ms, DAY, CACHE
from ma_strike_backtest import bs
import datetime as dt

D = str(__import__("pathlib").Path(__file__).resolve().parents[2]) + "/.cache/p2_review/okx/"


def load():
    p = D + "mkt.pkl"
    if os.path.exists(p):
        M, S = pickle.load(open(p, "rb"))
    else:
        M = Market()
        S = a.signals_at(M, 9)
        pickle.dump((M, S), open(p, "wb"))
    return M, S


def go(M, S, fill=a.okx, scale=a.FULL, **k):
    return a.run(M, S, fill, scale=scale, hour=9, rule=IMPROVED, **k)
