"""OKX, options only: one leg, filled at once or canceled (immediate-or-cancel).

An order is {"instrument", "side", "size", "price"}, the price of one coin's worth in that coin.
Only options settled in their own coin: then what is paid, lost and held is all in it. Several
legs are refused: OKX's order endpoint cannot fill them as one.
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
    "50007": "OKX 冻结了这个账户",
    "50008": "OKX 说这个账户不存在",
    "50100": "OKX 冻结了这把密钥",
    "50101": "这把密钥不是实盘的",
    "50105": "OKX 说密钥的口令不对",
    "50110": "密钥绑定的 IP 不是引擎的出口 IP",
    "50111": "OKX 不认识这把密钥",
    "50113": "OKX 说密钥的 Secret 不对",
    "50119": "OKX 说这把密钥不存在",
    "50120": "OKX 说这把密钥没有读取权限",
}


# What a person has to know of the refusals met most; the rest are shown in OKX's own words.
REFUSED = {
    "50011": "请求太频繁",
    "51008": "余额不足",
    "51010": "账户模式不支持这种订单",
    "51020": "数量低于最小下单量",
}


def _number(order, name):
    try:
        value = Decimal(str(order[name]))
    except (KeyError, InvalidOperation):
        raise ValueError(f"{name} 不是数字") from None
    if not value.is_finite() or value <= 0:
        raise ValueError(f"{name} 要大于 0")
    return value


def _read(order):
    if "legs" in order:
        raise ValueError("OKX 不能把几条腿当一张单成交，一次只能提一条")
    if set(order) != {"instrument", "side", "size", "price"}:
        raise ValueError("订单要正好有 instrument、side、size、price")
    parts = str(order["instrument"]).split("-")
    if len(parts) != 5 or parts[4] not in RIGHTS:
        raise ValueError("只支持期权，比如 BTC-USD-270108-100000-C")
    if order["side"] not in SIDES:
        raise ValueError("side 只能是 buy 或 sell")
    return parts, _number(order, "size"), _number(order, "price")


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
        # A clock that is off, too many requests, OKX being busy: that says nothing of the key.
        return {"unknown": code}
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
        raise ValueError("OKX 没有说明账户的设置")
    if row.get("opAuth") == "0":
        raise ValueError("这个 OKX 账户还没有开通期权交易")
    return "cash" if row["acctLv"] == "1" else "cross"


def _instrument(order, facts):
    code, row = _row(facts["instrument"])
    if code != "0" or row.get("instId") != order["instrument"]:
        raise ValueError(f"OKX 没有 {order['instrument']}")
    if row.get("state") != "live":
        raise ValueError(f"{order['instrument']} 现在不能交易")
    coin = order["instrument"].split("-")[0]
    if row.get("settleCcy") != coin:
        raise ValueError(f"{order['instrument']} 不是用 {coin} 结算的，只支持币本位期权")
    size, lot, least = (Decimal(str(v)) for v in (order["size"], row["lotSz"], row["minSz"]))
    if size < least or size % lot:
        raise ValueError(f"数量要是 {lot} 的倍数，至少 {least}")
    # OKX rounds a price that is off the tick; then it would trade at another than was signed.
    if Decimal(str(order["price"])) % Decimal(row["tickSz"]):
        raise ValueError(f"价格要是 {row['tickSz']} 的倍数")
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
                "price": f"{_plain(price)} {coin}",
            }
        ],
        "price": f"每 {coin} {'不高于' if buying else '不低于'} {_plain(price)} {coin}，"
        f"合计{'不超过' if buying else '不少于'} {total} {coin}，不含手续费",
    }


def max_loss(order, facts):
    """A bought option loses at most what it cost; a sold one is not bounded."""
    _, size, price = _read(order)
    row = _instrument(order, facts)
    if order["side"] != "buy":
        return None
    amount = price * size * Decimal(row["ctVal"]) * Decimal(row["ctMult"])
    return {"amount": _plain(amount), "coin": row["settleCcy"]}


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
        "px": _plain(price),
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
    words = row.get("sMsg") or answer.get("msg", "")
    if said in REFUSED:
        text = f"{REFUSED[said]}（OKX {said}）"
    else:
        text = f"OKX {said} {words}".strip() if said else ""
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
