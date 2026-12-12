"""Write the version 2 contract vectors to /contracts/vectors.

manifest.json, code_bundle.json, registration.v2.json, item.v2.json, order_request.json,
resume.json, close_request.json, pause_request.json and limit_change.json.
Run after a change to one of their schemas, then `node scripts/make-intake-vector.ts` in
apps/signer (the version 2 key request names a manifest hash from here); review the diff.
Every implementation validates each valid case, reproduces its hash and refuses each invalid
case. A case marked "by": "code" passes the schema and is refused by the rules each reader
adds to it (arb.items.contracts and its TypeScript twins). A case marked "by": "held" is
judged by what a reader holds: the uid rule's answer given the manifests approved before.
"""

from __future__ import annotations

import copy
import json
import pathlib
from typing import Any

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from arb.items.codec import body_hash, client_order_id, seal

# RFC 8032 section 7.1, test 1: a published key, never used for anything real.
TEST_SEED = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
OUT = pathlib.Path(__file__).resolve().parents[3] / "contracts" / "vectors"

BUNDLE = {
    "version": 1,
    "type": "code_bundle",
    "files": {
        "strategy.py": (
            "from arb.hosted import HostedStrategy\n\n\n"
            "class Strategy(HostedStrategy):\n"
            "    def on_tick(self, now):\n"
            "        return None\n"
        ),
        # Non-ASCII on purpose: sizes are counted in UTF-8 bytes and the encoding keeps it.
        "lib/notes.md": "卖出看跌期权, strike at the 30-day average.\n",
    },
}
SETTINGS = {"family": "sma_strike", "target_days": 14, "size": "1"}
LIMITS = {
    "instruments": ["BTC-USD-"],
    "max_size": "5",
    "price_band": "0.05",
    "max_orders_per_day": 5,
    "max_open_contracts": "20",
    "max_notional": "2",
}
KEYS = [
    {"slot": "main-trade", "venue": "okx", "permission": "trade"},
    {"slot": "main-read", "venue": "okx", "permission": "read"},
]


def hosted() -> dict[str, Any]:
    return {
        "version": 1,
        "type": "strategy_manifest",
        "id": "SmaStrike-002",
        "title": "Sell two-week BTC puts at the 30-day average",
        "description": ("Sells one put about 14 days out, struck at the 30-day moving average."),
        "mode": "hosted",
        "subaccount": "sub-btc-01",
        "subaccount_uid": "448811",
        "code": {"hash": body_hash(BUNDLE), "entry": "strategy:Strategy"},
        "settings_hash": body_hash(SETTINGS),
        "risk": {"name": "risk.yaml", "hash": "ab" * 32},
        "keys": copy.deepcopy(KEYS),
        "limits": copy.deepcopy(LIMITS),
        "hosts": ["www.okx.com"],
        "previous": None,
    }


def remote(previous: str | None = None) -> dict[str, Any]:
    return {
        "version": 1,
        "type": "strategy_manifest",
        "id": "Remote-001",
        "title": "An agent's own strategy, run on its own machine",
        "description": "",
        "mode": "remote",
        "subaccount": "sub-btc-02",
        "subaccount_uid": "448812",
        # A risk file whose name has a dot after "risk", as config/risk.pm_updown.yaml.
        "risk": {"name": "risk.pm_updown.yaml", "hash": "cd" * 32},
        "keys": copy.deepcopy(KEYS),
        "limits": copy.deepcopy(LIMITS) | {"max_size": "1", "max_open_contracts": "2"},
        "hosts": [],
        "previous": previous,
    }


def changed(base: dict[str, Any], path: str, value: Any) -> dict[str, Any]:
    """A copy of base with path (a/b/0) set to value, or removed when value is ...."""
    out = copy.deepcopy(base)
    *parents, last = path.split("/")
    target: Any = out
    for p in parents:
        target = target[int(p)] if isinstance(target, list) else target[p]
    key: Any = int(last) if isinstance(target, list) else last
    if value is ...:
        del target[key]
    else:
        target[key] = value
    return out


def invalid(name: str, record: Any, by: str = "schema") -> dict[str, Any]:
    return {"name": name, "by": by, "record": record}


def manifests() -> dict[str, Any]:
    h, r = hosted(), remote()
    r2 = remote(previous=body_hash(r)) | {"title": "An agent's own strategy, second version"}
    valid = [
        {"name": "hosted", "manifest": h, "hash": body_hash(h)},
        {"name": "remote", "manifest": r, "hash": body_hash(r)},
        {"name": "remote, replacing the one above", "manifest": r2, "hash": body_hash(r2)},
    ]
    bad = [
        invalid("a venue other than okx", changed(h, "keys/0/venue", "binance")),
        invalid(
            "a permission other than trade or read", changed(h, "keys/1/permission", "withdraw")
        ),
        invalid("no read slot", changed(h, "keys", [KEYS[0]])),
        invalid("no trade slot", changed(h, "keys", [KEYS[1]])),
        invalid("a slot name in capitals", changed(h, "keys/0/slot", "Main")),
        invalid("a slot name twice", changed(h, "keys", [*KEYS, KEYS[0]]), by="code"),
        invalid(
            "a limit left out: max_open_contracts", changed(h, "limits/max_open_contracts", ...)
        ),
        invalid("a limit left out: max_notional", changed(h, "limits/max_notional", ...)),
        invalid("a limit as a float", changed(h, "limits/max_notional", 2.0)),
        invalid("a negative size", changed(h, "limits/max_size", "-1")),
        invalid("an unknown limit", changed(h, "limits/max_leverage", "3")),
        invalid("hosted without code", changed(h, "code", ...)),
        invalid("hosted without settings", changed(h, "settings_hash", ...)),
        invalid("remote with code", changed(r, "code", h["code"])),
        invalid("remote with settings", changed(r, "settings_hash", h["settings_hash"])),
        invalid("an unknown mode", changed(h, "mode", "local")),
        invalid("an entry that leaves the bundle", changed(h, "code/entry", "../x:Strategy")),
        invalid("a host with a scheme", changed(h, "hosts", ["https://www.okx.com"])),
        invalid("a host with a wildcard", changed(h, "hosts", ["*.okx.com"])),
        invalid(
            "a risk file outside the release's risk files", changed(h, "risk/name", "../risk.yaml")
        ),
        invalid("no previous field", changed(h, "previous", ...)),
        invalid("no subaccount uid", changed(h, "subaccount_uid", ...)),
        invalid("a subaccount uid that is not digits", changed(h, "subaccount_uid", "sub-01")),
        invalid("a subaccount uid as a number", changed(h, "subaccount_uid", 448811)),
        invalid("an unknown field", changed(h, "owner", "agent")),
        invalid("a strategy id that is a path", changed(h, "id", "../SmaStrike")),
    ]
    return {
        "description": (
            "Strategy manifests (contracts/schemas/manifest.schema.json). Each valid "
            "manifest's hash is the SHA-256 of its RFC 8785 encoding; each invalid one is "
            "refused."
        ),
        "valid": valid,
        "invalid": bad,
    }


def bundles() -> dict[str, Any]:
    def files(f: dict[str, str]) -> dict[str, Any]:
        return {"version": 1, "type": "code_bundle", "files": f}

    return {
        "description": (
            "Code bundles of hosted strategies (contracts/schemas/code_bundle.schema.json). A"
            " case with `generate` is built by the reader: `count` files named f0.py, f1.py, "
            "... each holding `char` repeated `size` times."
        ),
        "valid": [{"name": "two files", "bundle": BUNDLE, "hash": body_hash(BUNDLE)}],
        "invalid": [
            invalid("a path with ..", files({"../strategy.py": ""})),
            invalid("a path segment ..", files({"lib/../strategy.py": ""})),
            invalid("an absolute path", files({"/strategy.py": ""})),
            invalid("an empty segment", files({"lib//strategy.py": ""})),
            invalid("a path with a backslash", files({"lib\\strategy.py": ""})),
            invalid("no files", files({})),
            invalid("a file that is not text", files({"strategy.py": 1})),
            {"name": "65 files", "by": "schema", "generate": {"count": 65, "size": 1, "char": "x"}},
            {
                "name": "one file over 262144 characters",
                "by": "schema",
                "generate": {"count": 1, "size": 262145, "char": "x"},
            },
            {
                "name": "1.2 MB in UTF-8 though under the per-file character bound",
                "by": "code",
                "generate": {"count": 5, "size": 120000, "char": "é"},
            },
        ],
    }


def registrations(key: Ed25519PrivateKey) -> dict[str, Any]:
    public = key.public_key().public_bytes_raw().hex()
    h = hosted()
    enable = {
        "version": 2,
        "type": "strategy_registration",
        "action": "enable",
        "strategy": h["id"],
        "env": "demo",
        "manifest": h,
        "item_public_key": public,
        "nonce": "0123456789abcdef0123456789abcdef",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    disable = {
        "version": 2,
        "type": "strategy_registration",
        "action": "disable",
        "strategy": h["id"],
        "manifest_hash": body_hash(h),
        "nonce": "fedcba9876543210fedcba9876543210",
        "expires_at": "2026-12-09T09:20:00Z",
    }

    def reg(body: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(body), "body": body}

    other = changed(enable, "strategy", "SmaStrike-003")
    # Another strategy, under another subaccount name, approved on the same uid.
    elsewhere = h | {"id": "Other-001", "subaccount": "other", "previous": None}
    moved = h | {"subaccount_uid": "448899"}
    return {
        "description": (
            "Version 2 registrations (contracts/schemas/registration.v2.schema.json). An "
            "enable carries the whole manifest (the hosted one in manifest.json); its "
            "item_public_key is the RFC 8032 test key of vectors.json."
        ),
        "valid": [
            {"name": "enable", "registration": reg(enable), "manifest_hash": body_hash(h)},
            {"name": "disable", "registration": reg(disable), "manifest_hash": body_hash(h)},
            {
                "name": "enable for live",
                "registration": reg(enable | {"env": "live"}),
                "manifest_hash": body_hash(h),
            },
        ],
        "invalid": [
            invalid("a strategy other than the manifest's id", reg(other), by="code"),
            invalid(
                "an id that is not the body's hash", {"id": "00" * 32, "body": enable}, by="code"
            ),
            invalid(
                "an enable whose manifest is invalid",
                reg(changed(enable, "manifest/keys", [KEYS[0]])),
            ),
            invalid(
                "an enable with a manifest hash beside it",
                reg(enable | {"manifest_hash": body_hash(h)}),
            ),
            invalid("an enable without an item key", reg(changed(enable, "item_public_key", ...))),
            invalid("an enable without an environment", reg(changed(enable, "env", ...))),
            invalid("an enable for a legacy environment name", reg(enable | {"env": "release"})),
            invalid("a disable naming an environment", reg(disable | {"env": "demo"})),
            invalid("a disable carrying a manifest", reg(disable | {"manifest": h})),
            invalid("version 1's clear fields", reg(enable | {"config_hash": "ab" * 32})),
        ],
        # Refused by what a reader holds ("by": "held"): the manifest last approved for each
        # strategy. `problem` is what subaccount_uid_problem answers, null when it accepts.
        "held": [
            {
                "name": "a uid held by another strategy under another name",
                "by": "held",
                "held": {"Other-001": elsewhere},
                "registration": reg(enable),
                "problem": f"subaccount uid {h['subaccount_uid']} belongs to Other-001",
            },
            {
                "name": "a new version that changes the uid",
                "by": "held",
                "held": {h["id"]: moved},
                "registration": reg(enable),
                "problem": (
                    f"{h['id']} trades in subaccount uid 448899; a new subaccount is a new strategy"
                ),
            },
            {
                "name": "its own uid, with another strategy on another uid",
                "by": "held",
                "held": {h["id"]: h, "Other-001": elsewhere | {"subaccount_uid": "448899"}},
                "registration": reg(enable),
                "problem": None,
            },
        ],
    }


def resumes() -> dict[str, Any]:
    engine = {
        "version": 1,
        "type": "resume",
        "target": "engine",
        "strategy": "SmaStrike-002",
        "from": "HALTED",
        "seen": "daily reconciliation: venue short 2, receipts short 1",
        "nonce": "00112233445566778899aabbccddeeff",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    signer = {
        "version": 1,
        "type": "resume",
        "target": "signer",
        "from": "tighten_only",
        "seen": "local storage was lost",
        "nonce": "ffeeddccbbaa99887766554433221100",
        "expires_at": "2026-12-09T09:10:00Z",
    }

    def rec(body: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(body), "body": body}

    return {
        "description": (
            "Resume requests (contracts/schemas/resume.schema.json): the passkey signs the id."
        ),
        "valid": [
            {"name": "the engine, one strategy halted", "resume": rec(engine)},
            {"name": "the engine, every strategy", "resume": rec(engine | {"strategy": "*"})},
            {
                "name": "the engine, one strategy reducing",
                "resume": rec(engine | {"from": "REDUCING"}),
            },
            {"name": "the signer, tighten-only", "resume": rec(signer)},
        ],
        "invalid": [
            invalid("the engine from ACTIVE", rec(engine | {"from": "ACTIVE"})),
            invalid("the engine without a strategy", rec(changed(engine, "strategy", ...))),
            invalid("the signer naming a strategy", rec(signer | {"strategy": "SmaStrike-002"})),
            invalid("the signer from HALTED", rec(signer | {"from": "HALTED"})),
            invalid("an unknown target", rec(engine | {"target": "venue"})),
            invalid("without what the human saw", rec(changed(signer, "seen", ...))),
            invalid(
                "an id that is not the body's hash", {"id": "00" * 32, "body": engine}, by="code"
            ),
        ],
    }


def close_requests() -> dict[str, Any]:
    short = {"instrument": "BTC-USD-261225-90000-P", "side": "short", "contracts": "2"}
    body = {
        "version": 1,
        "type": "close_request",
        "strategy": "SmaStrike-002",
        "positions": [short],
        "nonce": "00112233445566778899aabbccddeeff",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    two = body | {
        "positions": [
            short,
            {"instrument": "BTC-USD-261225-88000-P", "side": "long", "contracts": "1.5"},
        ]
    }

    def rec(b: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(b), "body": b}

    return {
        "description": (
            "Close requests (contracts/schemas/close_request.schema.json): the passkey signs the "
            "id. `positions` is what the human saw; each instrument once, never zero contracts."
        ),
        "valid": [
            {"name": "one short", "close_request": rec(body)},
            {"name": "a short and a long", "close_request": rec(two)},
        ],
        "invalid": [
            invalid("no positions", rec(body | {"positions": []})),
            invalid("no strategy", rec(changed(body, "strategy", ...))),
            invalid("every strategy", rec(body | {"strategy": "*"})),
            invalid("signed contracts", rec(body | {"positions": [short | {"contracts": "-2"}]})),
            invalid(
                "a side other than long or short",
                rec(body | {"positions": [short | {"side": "sell"}]}),
            ),
            invalid("a nonce too short", rec(body | {"nonce": "0011"})),
            invalid("an id that is not the body's hash", {"id": "0" * 64, "body": body}, "code"),
            invalid(
                "zero contracts", rec(body | {"positions": [short | {"contracts": "0"}]}), "code"
            ),
            invalid("an instrument twice", rec(body | {"positions": [short, short]}), "code"),
        ],
    }


def pause_requests() -> dict[str, Any]:
    body = {
        "version": 1,
        "type": "pause_request",
        "strategy": "SmaStrike-002",
        "action": "pause",
        "nonce": "00112233445566778899aabbccddeeff",
        "expires_at": "2026-12-09T09:10:00Z",
    }

    def rec(b: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(b), "body": b}

    return {
        "description": (
            "Pause requests (contracts/schemas/pause_request.schema.json): the passkey signs the "
            "id. One strategy; pause or resume its new positions."
        ),
        "valid": [
            {"name": "pause", "pause_request": rec(body)},
            {"name": "resume", "pause_request": rec(body | {"action": "resume"})},
        ],
        "invalid": [
            invalid("no strategy", rec(changed(body, "strategy", ...))),
            invalid("every strategy", rec(body | {"strategy": "*"})),
            invalid("another action", rec(body | {"action": "close"})),
            invalid("no expiry", rec(changed(body, "expires_at", ...))),
            invalid("a nonce too short", rec(body | {"nonce": "0011"})),
            invalid("an id that is not the body's hash", {"id": "0" * 64, "body": body}, "code"),
        ],
    }


def limit_changes() -> dict[str, Any]:
    body = {
        "version": 1,
        "type": "limit_change",
        "strategy": "SmaStrike-002",
        "manifest": body_hash(hosted()),
        "limit": "max_size",
        "value": "2.5",
        "nonce": "00112233445566778899aabbccddeeff",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    orders = body | {"limit": "max_orders_per_day", "value": "3"}

    def rec(b: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(b), "body": b}

    return {
        "description": (
            "Limit changes (contracts/schemas/limit_change.schema.json): one numeric limit of the "
            "live version the manifest hash names; the passkey signs the id of a raise. The value "
            "is a decimal of the limit's own type: a whole number for max_orders_per_day."
        ),
        "valid": [
            {"name": "a smaller order size", "limit_change": rec(body)},
            {"name": "fewer orders a day", "limit_change": rec(orders)},
            {"name": "no new positions", "limit_change": rec(body | {"value": "0"})},
            {
                "name": "a narrower price band",
                "limit_change": rec(body | {"limit": "price_band", "value": "0.01"}),
            },
            {
                "name": "fewer contracts open",
                "limit_change": rec(body | {"limit": "max_open_contracts", "value": "10"}),
            },
            {
                "name": "less notional open",
                "limit_change": rec(body | {"limit": "max_notional", "value": "1.25"}),
            },
        ],
        "invalid": [
            invalid("a negative value", rec(body | {"value": "-1"})),
            invalid("a value as a number", rec(body | {"value": 2})),
            invalid("a value with a trailing zero", rec(body | {"value": "2.50"})),
            invalid("an exponent", rec(body | {"value": "1e3"})),
            invalid("a value too long", rec(body | {"value": "1" * 41})),
            invalid("a fraction of an order", rec(orders | {"value": "2.5"})),
            invalid("the instruments", rec(body | {"limit": "instruments", "value": "1"})),
            invalid("no manifest", rec(changed(body, "manifest", ...))),
            invalid("every strategy", rec(body | {"strategy": "*"})),
            invalid("no expiry", rec(changed(body, "expires_at", ...))),
            invalid("a nonce too short", rec(body | {"nonce": "0011"})),
            invalid("an id that is not the body's hash", {"id": "0" * 64, "body": body}, "code"),
        ],
    }


def items(key: Ed25519PrivateKey) -> dict[str, Any]:
    open_item = {
        "version": 2,
        "type": "item",
        "strategy": "SmaStrike-002",
        "slot": "main-trade",
        "request_id": "req-0001",
        "nonce": 1,
        "expires_at": "2026-12-09T09:15:00Z",
        "env": "demo",
        "subaccount": "sub-btc-01",
        "action": {
            "kind": "open",
            "order": {
                "instrument": "BTC-USD-261225-90000-P",
                "side": "sell",
                "size": "2",
                "price": "0.0155",
            },
        },
    }
    cancel = changed(open_item, "action", {"kind": "cancel", "parent": body_hash(open_item)})
    # A request of its own: the request_id names the cancel, not the open it withdraws.
    cancel |= {"nonce": 2, "request_id": "req-0002"}
    request = "ab" * 32
    close = changed(
        open_item,
        "action",
        {
            "kind": "close",
            "parent": body_hash(open_item),
            "order": {
                "instrument": "BTC-USD-261225-90000-P",
                "side": "buy",
                "size": "2",
                "price": "0.017",
            },
            "close_request": request,
        },
    ) | {"nonce": 3, "request_id": "req-0003"}
    reprice = changed(
        open_item,
        "action",
        {
            "kind": "reprice",
            "parent": body_hash(close),
            "price": "0.018",
            "close_request": request,
        },
    ) | {"nonce": 4, "request_id": "req-0004"}
    cases = []
    for name, body in (
        ("open with a slot", open_item),
        ("cancel it", cancel),
        ("a close under a close request", close),
        ("its reprice under the same request", reprice),
    ):
        sealed = seal(body, key)
        cases.append(sealed | {"name": name, "client_order_id": client_order_id(sealed["id"])})
    return {
        "description": (
            "Version 2 items (contracts/schemas/item.v2.schema.json), signed with the RFC "
            "8032 test key of vectors.json. Every implementation reproduces id and signature."
        ),
        "valid": cases,
        "invalid": [
            invalid("no slot", seal(changed(open_item, "slot", ...), key)),
            invalid("no request id", seal(changed(open_item, "request_id", ...), key)),
            invalid(
                "a request id too short to be unique",
                seal(changed(open_item, "request_id", "r1"), key),
            ),
            invalid(
                "a request id with a space",
                seal(changed(open_item, "request_id", "req 0001"), key),
            ),
            invalid(
                "a request id over 64 characters",
                seal(changed(open_item, "request_id", "r" * 65), key),
            ),
            invalid(
                "version 1 with a request id",
                seal(changed(changed(open_item, "version", 1), "slot", ...), key),
            ),
            invalid("a slot name in capitals", seal(changed(open_item, "slot", "Main"), key)),
            invalid("version 1 with a slot", seal(changed(open_item, "version", 1), key)),
            invalid(
                "an open naming a close request",
                seal(changed(open_item, "action/close_request", request), key),
            ),
            invalid(
                "a cancel naming a close request",
                seal(changed(cancel, "action/close_request", request), key),
            ),
        ],
    }


def order_requests() -> dict[str, Any]:
    order = {"instrument": "BTC-USD-261225-90000-P", "side": "sell", "size": "1", "price": "0.0155"}
    base = {"version": 1, "type": "order_request", "strategy": "Remote-001"}
    open_ = base | {
        "request_id": "req-0001",
        "slot": "main-trade",
        "action": {"kind": "open", "order": order},
    }
    reprice = base | {
        "request_id": "req-0002",
        "action": {"kind": "reprice", "parent": "req-0001", "price": "0.015"},
    }
    close = base | {
        "request_id": "req-0003",
        "action": {"kind": "close", "parent": "req-0001", "order": order | {"side": "buy"}},
    }
    cancel = base | {"request_id": "req-0004", "action": {"kind": "cancel", "parent": "req-0001"}}
    return {
        "description": (
            "Order requests of a remote strategy "
            "(contracts/schemas/order_request.schema.json). Not signed; a parent is the "
            "request_id of an earlier open."
        ),
        "valid": [
            {"name": n, "request": r}
            for n, r in (
                ("open", open_),
                ("reprice", reprice),
                ("close", close),
                ("cancel", cancel),
            )
        ],
        "invalid": [
            invalid("a nonce", open_ | {"nonce": 3}),
            invalid("a signature", open_ | {"signature": "A" * 86}),
            invalid("a request id too short to be unique", open_ | {"request_id": "r1"}),
            invalid("an open with a parent", changed(open_, "action/parent", "req-0000")),
            invalid("a price as a float", changed(open_, "action/order/price", 0.0155)),
            invalid("a side other than buy or sell", changed(open_, "action/order/side", "long")),
            invalid("a reprice without a parent", changed(reprice, "action/parent", ...)),
            invalid("an unknown action", changed(open_, "action/kind", "withdraw")),
        ],
    }


def write(name: str, doc: dict[str, Any]) -> None:
    (OUT / name).write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")


def main() -> None:
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(TEST_SEED))
    write(
        "manifest.json", manifests() | {"settings": SETTINGS, "settings_hash": body_hash(SETTINGS)}
    )
    write("code_bundle.json", bundles())
    write("registration.v2.json", registrations(key))
    write("item.v2.json", items(key))
    write("order_request.json", order_requests())
    write("resume.json", resumes())
    write("close_request.json", close_requests())
    write("pause_request.json", pause_requests())
    write("limit_change.json", limit_changes())
    print(f"wrote version 2 vectors to {OUT}")


if __name__ == "__main__":
    main()
