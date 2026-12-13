"""Write /contracts/vectors/vectors.json from the bodies below.

Run after a schema change, review the diff, commit it. Every implementation must
reproduce each canonical form, hash, client order id and signature exactly.
"""

from __future__ import annotations

import json
import pathlib

import rfc8785
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.items.codec import body_hash, client_order_id, seal

# RFC 8032 section 7.1, test 1: a published key, never used for anything real.
TEST_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
OUT = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "vectors.json"


def bodies() -> list[tuple[str, str, dict]]:
    open_item = {
        "version": 3,
        "type": "item",
        "strategy": "SmaStrike-001",
        "request_id": "req-0007",
        "nonce": 7,
        "expires_at": "2026-12-08T09:15:00Z",
        "env": "demo",
        "action": {
            "kind": "open",
            "order": {
                "instrument": "BTC-USD-261218-92000-P",
                "side": "sell",
                "size": "12",
                "price": "0.0155",
            },
        },
    }
    parent = body_hash(open_item)
    reprice = {
        # Keys out of order on purpose: the encoding sorts them.
        "action": {"price": "0.015", "parent": parent, "kind": "reprice"},
        "type": "item",
        "request_id": "req-0008",
        "version": 3,
        "strategy": "SmaStrike-001",
        "nonce": 8,
        "env": "demo",
        "expires_at": "2026-12-08T09:20:00Z",
    }
    # A close names no parent: it reduces what the venue holds.
    close = {
        "version": 3,
        "type": "item",
        "strategy": "SmaStrike-001",
        "request_id": "req-0009",
        "nonce": 9,
        "expires_at": "2026-12-08T09:25:00Z",
        "env": "live",
        "action": {
            "kind": "close",
            "order": {
                "instrument": "BTC-USD-261218-92000-P",
                "side": "buy",
                "size": "12",
                "price": "0.02",
            },
        },
    }
    receipt0 = {
        "version": 1,
        "type": "receipt",
        "seq": 0,
        "prev": "0" * 64,
        "ts": "2026-12-08T09:00:05Z",
        "status": "accepted",
        "item": parent,
        # Non-ASCII on purpose: the encoding keeps it as UTF-8, unescaped.
        "detail": "通过, 价格在范围内",
    }
    receipt1 = {
        "version": 1,
        "type": "receipt",
        "seq": 1,
        "prev": body_hash(receipt0),
        "ts": "2026-12-08T09:03:41Z",
        "status": "filled",
        "item": parent,
        "fill": {"size": "12", "avg_price": "0.0155"},
    }
    # Decisions about a strategy registration: chained like any other, naming the request and
    # its strategy, never anything of a key. The key request and binding decisions after them
    # are retired but stay readable: the chain the item store holds has them.
    registration = "5e" * 32
    key_request = "7c" * 32
    held = {
        "version": 1,
        "type": "receipt",
        "seq": 2,
        "prev": body_hash(receipt1),
        "ts": "2026-12-08T09:04:00Z",
        "status": "held",
        "registration": registration,
        "strategy": "SmaStrike-001",
        "hold_ends": "2026-12-08T09:04:10Z",
    }
    applied = {
        "version": 1,
        "type": "receipt",
        "seq": 3,
        "prev": body_hash(held),
        "ts": "2026-12-08T09:04:10Z",
        "status": "applied",
        "registration": registration,
        "strategy": "SmaStrike-001",
        "detail": "SmaStrike-001 is live on uid 448811",
    }
    key_held = {
        "version": 1,
        "type": "receipt",
        "seq": 4,
        "prev": body_hash(applied),
        "ts": "2026-12-08T09:05:00Z",
        "status": "held",
        "key_request": key_request,
        "strategy": "SmaStrike-001",
        "slot": "main-trade",
        "hold_ends": "2026-12-08T09:05:10Z",
    }
    key_refused = {
        "version": 1,
        "type": "receipt",
        "seq": 5,
        "prev": body_hash(key_held),
        "ts": "2026-12-08T09:05:10Z",
        "status": "refused",
        "key_request": key_request,
        "strategy": "SmaStrike-001",
        "slot": "main-trade",
        "detail": "trade key 1a2b3c4d refused: withdrawal permission",
    }
    # An unbind undoes a key binding: it names the binding as the key request it decides on.
    unbound = {
        "version": 1,
        "type": "receipt",
        "seq": 6,
        "prev": body_hash(key_refused),
        "ts": "2026-12-08T09:06:00Z",
        "status": "undone",
        "key_request": "b1" * 32,
        "strategy": "SmaStrike-001",
        "slot": "main-trade",
        "detail": "unbound: key 1a2b3c4d5e6f removed",
    }
    return [
        ("item.v3", "open a short put", open_item),
        ("item.v3", "reprice the order above", reprice),
        ("item.v3", "buy the put back", close),
        ("receipt", "first receipt of the chain", receipt0),
        ("receipt", "second receipt, chained to the first", receipt1),
        ("receipt", "a registration held, with the end of its hold", held),
        ("receipt", "the registration applied", applied),
        ("receipt", "a trade key request held, naming its slot", key_held),
        ("receipt", "the trade key refused, with the reason", key_refused),
        ("receipt", "a key binding's slot unbound", unbound),
    ]


def main() -> None:
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(TEST_SEED))
    public = key.public_key().public_bytes_raw().hex()
    cases = []
    for schema, name, body in bodies():
        sealed = seal(body, key)
        case = {
            "name": name,
            "schema": schema,
            "body": body,
            "canonical": rfc8785.dumps(body).decode(),
            "id": sealed["id"],
            "signature": sealed["signature"],
        }
        if schema == "item.v3":
            case["client_order_id"] = client_order_id(sealed["id"])
        cases.append(case)
    doc = {"test_private_key_seed": TEST_SEED, "test_public_key": public, "cases": cases}
    OUT.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
    print(f"wrote {len(cases)} cases to {OUT}")


if __name__ == "__main__":
    main()
