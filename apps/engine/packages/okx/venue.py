"""OKX, options only: one leg, filled at once or canceled (immediate-or-cancel).

An order is {"instrument", "side", "size", "price_usd"}. Several legs are refused: OKX's order
endpoint cannot fill them as one.
"""

import json
from decimal import Decimal, InvalidOperation

SIDES = {"buy": "买入", "sell": "卖出"}
RIGHTS = {"C": "看涨", "P": "看跌"}
# "The service did not finish": the order may or may not exist.
NOT_FINISHED = {"50001", "50004", "50013", "50026"}
EXPIRED = {"50102"}
NO_SUCH_ORDER = "51603"
# What OKX answers for a key that can never be used here.
DEAD = {
    "50100": "OKX 冻结了这把密钥",
    "50101": "这把密钥不是实盘的",
    "50105": "OKX 说密钥的口令不对",
    "50110": "密钥绑定的 IP 不是引擎的出口 IP",
    "50111": "OKX 不认识这把密钥",
    "50113": "OKX 说密钥的 Secret 不对",
    "50119": "OKX 说这把密钥不存在",
}


def _number(order, name):
    try:
        value = Decimal(str(order[name]))
    except (KeyError, InvalidOperation):
        raise ValueError(f"{name} is not a number") from None
    if not value.is_finite() or value <= 0:
        raise ValueError(f"{name} must be above 0")
    return value


def _read(order):
    if "legs" in order:
        raise ValueError("OKX cannot fill several legs as one; propose one leg")
    if set(order) != {"instrument", "side", "size", "price_usd"}:
        raise ValueError("an order has instrument, side, size and price_usd")
    parts = str(order["instrument"]).split("-")
    if len(parts) != 5 or parts[4] not in RIGHTS:
        raise ValueError("only options are supported, such as BTC-USD-270108-100000-C")
    if order["side"] not in SIDES:
        raise ValueError("side is buy or sell")
    return parts, _number(order, "size"), _number(order, "price_usd")


def _row(answer):
    if not isinstance(answer, dict):
        return "", {}
    data = answer.get("data")
    row = data[0] if isinstance(data, list) and data and isinstance(data[0], dict) else {}
    return str(answer.get("code", "")), row


def _plain(value):
    return f"{Decimal(str(value)).normalize():f}"


def needs(order):
    parts, _, _ = _read(order)
    query = {"instType": "OPTION", "instId": order["instrument"], "instFamily": "-".join(parts[:2])}
    return {
        "instrument": {"path": "/api/v5/public/instruments", "query": query},
        "account": {"path": "/api/v5/account/config", "query": {}},
    }


def read_identity(answer):
    """Whose key it is and what it may do, from /api/v5/account/config."""
    code, row = _row(answer)
    if code in DEAD:
        return {"refused": DEAD[code]}
    if code != "0" or not row.get("uid"):
        return {"refused": f"OKX 没有认出这把密钥（{code}）"}
    words = {"read_only": "read", "trade": "trade", "withdraw": "withdraw"}
    given = [p.strip() for p in str(row.get("perm", "")).split(",") if p.strip()]
    return {
        "account": row["uid"],
        "main": row["uid"] == row.get("mainUid"),
        # A permission not known here counts, so a key that may do more is seen as such.
        "can": sorted({"read", *(words.get(p, p) for p in given)}),
        "bound": bool(str(row.get("ip", "")).strip()),
        "label": str(row.get("label", "")),
    }


def _trade_mode(facts):
    """How the account takes options: spot mode (1) buys them for cash, the others cross."""
    code, row = _row(facts["account"])
    if code != "0" or not row.get("acctLv"):
        raise ValueError("OKX did not say how the account is set up")
    if row.get("opAuth") == "0":
        raise ValueError("options trading is not activated on this OKX account")
    return "cash" if row["acctLv"] == "1" else "cross"


def _instrument(order, facts):
    code, row = _row(facts["instrument"])
    if code != "0" or row.get("instId") != order["instrument"]:
        raise ValueError(f"OKX does not list {order['instrument']}")
    if row.get("state") != "live":
        raise ValueError(f"{order['instrument']} is not trading")
    size, lot, least = (Decimal(str(v)) for v in (order["size"], row["lotSz"], row["minSz"]))
    if size < least or size % lot:
        raise ValueError(f"size must be a multiple of {lot}, at least {least}")
    return row


def describe(order, facts):
    parts, size, price = _read(order)
    row = _instrument(order, facts)
    coin, day, strike, right = parts[0], parts[2], parts[3], parts[4]
    name = f"{coin} {int(strike):,} {RIGHTS[right]} {int(day[2:4])} 月 {int(day[4:6])} 日"
    buying = order["side"] == "buy"
    unit = Decimal(row["ctVal"]) * Decimal(row["ctMult"])
    total = _plain(price * size * unit)
    return {
        "title": f"{SIDES[order['side']]} {name} × {_plain(size)}",
        "legs": [
            {
                "side": order["side"],
                "name": name,
                "size": _plain(size),
                "price": f"${_plain(price)}",
            }
        ],
        "price": f"每 {coin} {'不高于' if buying else '不低于'} ${_plain(price)}，"
        f"合计{'不超过' if buying else '不少于'} ${total}，不含手续费",
    }


def max_loss(order, facts):
    """A bought option loses at most what it cost; a sold one is not bounded."""
    _, size, price = _read(order)
    row = _instrument(order, facts)
    if order["side"] != "buy":
        return None
    return _plain(price * size * Decimal(row["ctVal"]) * Decimal(row["ctMult"]))


def change(order):
    _, size, _ = _read(order)
    return _plain(size if order["side"] == "buy" else -size)


def request(order, order_id, facts):
    _, size, price = _read(order)
    body = {
        "instId": order["instrument"],
        "tdMode": _trade_mode(facts),
        "clOrdId": order_id,
        "side": order["side"],
        "ordType": "ioc",
        "pxUsd": _plain(price),
        "sz": _plain(size),
    }
    return {
        "method": "POST",
        "path": "/api/v5/trade/order",
        "body": json.dumps(body, separators=(",", ":")),
    }


def lookup(order, order_id):
    query = {"instId": order["instrument"], "clOrdId": order_id}
    return {"path": "/api/v5/trade/order", "query": query}


def position(order):
    return {"path": "/api/v5/account/positions", "query": {"instId": order["instrument"]}}


def held(order, answer):
    code, _ = _row(answer)
    if code != "0":
        return None
    total = Decimal(0)
    for row in answer["data"]:
        if row.get("instId") == order["instrument"]:
            size = Decimal(row.get("pos") or "0")
            total += -abs(size) if row.get("posSide") == "short" else size
    return _plain(total)


def read_send(answer):
    code, row = _row(answer)
    inner = str(row.get("sCode", ""))
    if code == "0" and inner == "0":
        return {"result": "taken", "text": ""}
    said = inner if inner not in ("", "0") else code
    text = f"OKX {said} {row.get('sMsg') or answer.get('msg', '')}".strip() if said else ""
    if said in EXPIRED:
        return {"result": "expired", "text": text}
    if said in ("", "0") or said in NOT_FINISHED:
        return {"result": "unknown", "text": text}
    return {"result": "refused", "text": text}


def read_lookup(answer):
    code, row = _row(answer)
    if code == NO_SUCH_ORDER:
        return {"result": "absent"}
    if code != "0" or not row:
        return {"result": "unknown"}
    state, filled = row.get("state"), Decimal(row.get("accFillSz") or "0")
    if state in ("filled", "canceled", "mmp_canceled") and filled > 0:
        part = "" if state == "filled" else f"（只成交了 {_plain(filled)} 张）"
        coin = str(row.get("instId", "")).split("-")[0]
        shown = f"均价 {_plain(row.get('avgPx') or '0')} {coin}"
        return {"result": "filled", "fill": shown + part}
    if state in ("canceled", "mmp_canceled"):
        return {"result": "canceled", "text": "这个价格没有人成交"}
    return {"result": "live"}
