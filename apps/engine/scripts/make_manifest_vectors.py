"""Write the strategy contract vectors to /contracts/vectors.

manifest.json, code_bundle.json, registration.v3.json, item.v3.json, order_request.json,
resume.json, command_request.json and panel.json.
Run after a change to one of their schemas; review the diff.
Every implementation validates each valid case, reproduces its hash and refuses each invalid
case. A case marked "by": "code" passes the schema and is refused by the rules each reader
adds to it (arb.items.contracts and its TypeScript twins). A case marked "by": "held" is
judged by what a reader holds: the uid rule's answer given the strategies enabled before.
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


def hosted() -> dict[str, Any]:
    return {
        "version": 2,
        "type": "strategy_manifest",
        "id": "SmaStrike-002",
        "title": "Sell two-week BTC puts at the 30-day average",
        "description": "Sells one put about 14 days out, struck at the 30-day moving average.",
        "code": {"hash": body_hash(BUNDLE), "entry": "strategy:Strategy"},
    }


def hosted_reaching() -> dict[str, Any]:
    return changed(hosted(), "code/hosts", ["www.deribit.com", "api.alternative.me"])


def remote() -> dict[str, Any]:
    return {
        "version": 2,
        "type": "strategy_manifest",
        "id": "Remote-001",
        "title": "An agent's own strategy, run on its own machine",
        "description": "",
    }


def source() -> dict[str, Any]:
    """A data source's manifest (make_source_vectors.py writes its vectors)."""
    return {
        "version": 1,
        "type": "source_manifest",
        "id": "Collars-001",
        "title": "领口期权报价",
        "description": "每五分钟读一次期权报价并列出当前可做的领口组合。",
        "code": {"hash": body_hash(BUNDLE), "entry": "source:Source"},
        "run": {"every_secs": 300},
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
    with_hosts = hosted_reaching()
    eight = changed(h, "code/hosts", [f"h{i}.example.com" for i in range(8)])
    valid = [
        {"name": "hosted", "manifest": h, "hash": body_hash(h)},
        {"name": "remote", "manifest": r, "hash": body_hash(r)},
        {
            "name": "hosted, reaching two more hosts",
            "manifest": with_hosts,
            "hash": body_hash(with_hosts),
        },
        {"name": "hosted, reaching eight more hosts", "manifest": eight, "hash": body_hash(eight)},
    ]

    def hosts(name: str, value: Any) -> dict[str, Any]:
        return invalid(name, changed(h, "code/hosts", value))

    bad = [
        invalid("an entry that leaves the bundle", changed(h, "code/entry", "../x:Strategy")),
        invalid("code without an entry", changed(h, "code/entry", ...)),
        invalid("no title", changed(h, "title", ...)),
        invalid("an empty title", changed(h, "title", "")),
        invalid("no description", changed(h, "description", ...)),
        invalid("version 1", changed(h, "version", 1)),
        invalid("a subaccount, as version 1 had", h | {"subaccount": "sub-btc-01"}),
        invalid(
            "key slots, as version 1 had",
            h | {"keys": [{"slot": "main-trade", "venue": "okx", "permission": "trade"}]},
        ),
        invalid("limits, as version 1 had", h | {"limits": {"max_size": "5"}}),
        invalid("hosts, as version 1 had", h | {"hosts": ["www.okx.com"]}),
        invalid("an unknown field", changed(h, "owner", "agent")),
        hosts("no hosts, listed", []),
        hosts("nine hosts", [f"h{i}.example.com" for i in range(9)]),
        hosts("a host twice", ["www.deribit.com", "www.deribit.com"]),
        hosts("hosts that are not a list", "www.deribit.com"),
        hosts("a host that is not text", [443]),
        hosts("a host in capitals", ["WWW.Deribit.com"]),
        hosts("a host with a scheme", ["https://www.deribit.com"]),
        hosts("a host with a port", ["www.deribit.com:443"]),
        hosts("a host with a path", ["www.deribit.com/api"]),
        hosts("a wildcard", ["*.deribit.com"]),
        hosts("an IPv4 literal", ["10.0.0.1"]),
        hosts("an IPv6 literal", ["[::1]"]),
        hosts("a name of one label", ["localhost"]),
        hosts("a name ending in a dot", ["www.deribit.com."]),
        hosts("a label that starts with a hyphen", ["-x.deribit.com"]),
        hosts("a name over 253 characters", [".".join(["a" * 60] * 4) + ".example.com"]),
        hosts("a name with a space", ["www.deribit.com evil.example"]),
        hosts("a name with a line break after it", ["www.deribit.com\n"]),
        invalid("hosts on a remote strategy", r | {"hosts": ["www.deribit.com"]}),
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
        "version": 3,
        "type": "strategy_registration",
        "action": "enable",
        "strategy": h["id"],
        "env": "demo",
        "manifest": h,
        "keys": {"trade": "ab" * 32, "read": "cd" * 32},
        "subaccount_uid": "448811",
        "item_public_key": public,
        "nonce": "0123456789abcdef0123456789abcdef",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    disable = {
        "version": 3,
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
    reaching = hosted_reaching()
    return {
        "description": (
            "Version 3 registrations (contracts/schemas/registration.v3.schema.json). An "
            "enable carries the whole manifest (the hosted one in manifest.json) and the two "
            "library keys; its item_public_key is the RFC 8032 test key of vectors.json. "
            "`held` cases are judged by what a reader holds: the subaccount uid of each "
            "strategy enabled before; `problem` is what subaccount_uid_problem answers, null "
            "when it accepts."
        ),
        "valid": [
            {"name": "enable", "registration": reg(enable), "manifest_hash": body_hash(h)},
            {"name": "disable", "registration": reg(disable), "manifest_hash": body_hash(h)},
            {
                "name": "enable for live",
                "registration": reg(enable | {"env": "live"}),
                "manifest_hash": body_hash(h),
            },
            {
                "name": "enable a remote strategy",
                "registration": reg(enable | {"strategy": "Remote-001", "manifest": remote()}),
                "manifest_hash": body_hash(remote()),
            },
            {
                "name": "enable a strategy whose code reaches another host",
                "registration": reg(enable | {"manifest": reaching}),
                "manifest_hash": body_hash(reaching),
            },
        ],
        "invalid": [
            invalid("a strategy other than the manifest's id", reg(other), by="code"),
            invalid(
                "one key as both",
                reg(enable | {"keys": {"trade": "ab" * 32, "read": "ab" * 32}}),
                by="code",
            ),
            invalid(
                "an id that is not the body's hash", {"id": "00" * 32, "body": enable}, by="code"
            ),
            invalid(
                "an enable whose manifest is invalid",
                reg(changed(enable, "manifest/version", 1)),
            ),
            invalid("an enable without a read key", reg(changed(enable, "keys/read", ...))),
            invalid("an enable without a trade key", reg(changed(enable, "keys/trade", ...))),
            invalid("an enable without a uid", reg(changed(enable, "subaccount_uid", ...))),
            invalid("a uid that is not digits", reg(enable | {"subaccount_uid": "sub-01"})),
            invalid(
                "an enable with a manifest hash beside it",
                reg(enable | {"manifest_hash": body_hash(h)}),
            ),
            invalid("an enable without an item key", reg(changed(enable, "item_public_key", ...))),
            invalid("an enable without an environment", reg(changed(enable, "env", ...))),
            invalid("an enable for a legacy environment name", reg(enable | {"env": "release"})),
            invalid("a disable naming an environment", reg(disable | {"env": "demo"})),
            invalid("a disable carrying a manifest", reg(disable | {"manifest": h})),
            invalid("version 2", reg(changed(enable, "version", 2))),
            invalid(
                "an enable carrying a data source's manifest",
                reg(enable | {"strategy": source()["id"], "manifest": source()}),
            ),
        ],
        "held": [
            {
                "name": "a uid held by another strategy",
                "by": "held",
                "held": {"Other-001": "448811"},
                "registration": reg(enable),
                "problem": "subaccount uid 448811 belongs to Other-001",
            },
            {
                "name": "its own uid, with another strategy on another uid",
                "by": "held",
                "held": {h["id"]: "448811", "Other-001": "448899"},
                "registration": reg(enable),
                "problem": None,
            },
            {
                "name": "a new version on another uid",
                "by": "held",
                "held": {h["id"]: "448899"},
                "registration": reg(enable),
                "problem": None,
            },
        ],
    }


def resumes() -> dict[str, Any]:
    signer = {
        "version": 1,
        "type": "resume",
        "target": "signer",
        "from": "tighten_only",
        "seen": "local storage was lost",
        "nonce": "ffeeddccbbaa99887766554433221100",
        "expires_at": "2026-12-09T09:10:00Z",
    }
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

    def rec(body: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(body), "body": body}

    return {
        "description": (
            "Resume requests (contracts/schemas/resume.schema.json): the passkey signs the id. "
            "Only the signer is resumed this way; the engine keeps no trading state (#86)."
        ),
        "valid": [{"name": "the signer, tighten-only", "resume": rec(signer)}],
        "invalid": [
            invalid("the engine, retired", rec(engine)),
            invalid("the signer naming a strategy", rec(signer | {"strategy": "SmaStrike-002"})),
            invalid("the signer from HALTED", rec(signer | {"from": "HALTED"})),
            invalid("an unknown target", rec(signer | {"target": "venue"})),
            invalid("without what the human saw", rec(changed(signer, "seen", ...))),
            invalid(
                "an id that is not the body's hash", {"id": "00" * 32, "body": signer}, by="code"
            ),
        ],
    }


def command_requests() -> dict[str, Any]:
    body = {
        "version": 1,
        "type": "command_request",
        "strategy": "SmaStrike-002",
        "command": "leverage",
        "data": "1.5",
        "text": "杠杆 1.5 倍",
        "nonce": "00112233445566778899aabbccddeeff",
        "expires_at": "2026-12-09T09:10:00Z",
    }

    def rec(b: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(b), "body": b}

    return {
        "description": (
            "Command presses (contracts/schemas/command_request.schema.json): the passkey signs "
            "the id. One strategy, one command, the callback data of the button pressed or null."
        ),
        "valid": [
            {"name": "a button of a strategy's command", "command_request": rec(body)},
            {
                "name": "a default command without buttons",
                "command_request": rec(
                    body | {"command": "pause", "data": None, "text": "暂停开仓"}
                ),
            },
            {
                "name": "callback data of 64 bytes",
                "command_request": rec(body | {"data": "x" * 64}),
            },
        ],
        "invalid": [
            invalid("no strategy", rec(changed(body, "strategy", ...))),
            invalid("every strategy", rec(body | {"strategy": "*"})),
            invalid("a command in capitals", rec(body | {"command": "Leverage"})),
            invalid("a command with a slash", rec(body | {"command": "/leverage"})),
            invalid("callback data over 64 bytes", rec(body | {"data": "x" * 65})),
            invalid("callback data that is not text", rec(body | {"data": 1.5})),
            invalid("data left out", rec(changed(body, "data", ...))),
            invalid("no text", rec(body | {"text": ""})),
            invalid("no expiry", rec(changed(body, "expires_at", ...))),
            invalid("a nonce too short", rec(body | {"nonce": "0011"})),
            invalid("a pause request of #72", rec(body | {"type": "pause_request"})),
            invalid("an id that is not the body's hash", {"id": "0" * 64, "body": body}, "code"),
        ],
    }


def panels() -> dict[str, Any]:
    leverage = {
        "command": "leverage",
        "description": "杠杆",
        "inline_keyboard": [
            [
                {"text": "1 倍", "callback_data": "1"},
                {"text": "1.5 倍", "callback_data": "1.5"},
                {"text": "2 倍", "callback_data": "2"},
            ]
        ],
        "current": "1",
    }
    panel = {
        "defaults": [
            {"command": "pause", "description": "暂停开仓"},
            {"command": "close", "description": "立刻平仓"},
        ],
        "commands": [leverage],
        "status": [
            {"label": "下次决策", "at": "2026-12-15T09:30:00Z"},
            {"label": "持仓", "text": "BTC-USD-261226-90000-P 卖 3 张"},
        ],
    }
    many = [{"text": str(i), "callback_data": str(i)} for i in range(9)]
    return {
        "description": (
            "Strategy panels (contracts/schemas/panel.schema.json): commands in Telegram's "
            "shape and a few status lines, as a strategy declares them."
        ),
        "valid": [
            {"name": "defaults, one command and two status lines", "panel": panel},
            {"name": "nothing to show", "panel": {"defaults": [], "commands": [], "status": []}},
            {
                "name": "a command without buttons",
                "panel": panel | {"commands": [{"command": "rebalance", "description": "调仓"}]},
            },
        ],
        "invalid": [
            invalid("no defaults", changed(panel, "defaults", ...)),
            invalid("a command in capitals", panel | {"commands": [leverage | {"command": "Lev"}]}),
            invalid(
                "a row of nine buttons",
                panel | {"commands": [leverage | {"inline_keyboard": [many]}]},
            ),
            invalid("an empty row", panel | {"commands": [leverage | {"inline_keyboard": [[]]}]}),
            invalid(
                "a button without callback data",
                panel | {"commands": [leverage | {"inline_keyboard": [[{"text": "1 倍"}]]}]},
            ),
            invalid(
                "a status line with a local time",
                panel | {"status": [{"label": "下次决策", "at": "2026-12-15T17:30:00+08:00"}]},
            ),
            invalid("a status line without a label", panel | {"status": [{"text": "x"}]}),
            invalid(
                "seven status lines",
                panel | {"status": [{"label": str(i), "text": "x"} for i in range(7)]},
            ),
            invalid("a field the channels do not know", panel | {"title": "x"}),
            invalid(
                "a command declared twice",
                panel | {"commands": [leverage, leverage]},
                by="code",
            ),
            invalid(
                "a current value that is none of its buttons",
                panel | {"commands": [leverage | {"current": "3"}]},
                by="code",
            ),
        ],
    }


def items(key: Ed25519PrivateKey) -> dict[str, Any]:
    open_item = {
        "version": 3,
        "type": "item",
        "strategy": "SmaStrike-002",
        "request_id": "req-0001",
        "nonce": 1,
        "expires_at": "2026-12-09T09:15:00Z",
        "env": "demo",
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
    close = changed(
        open_item,
        "action",
        {
            "kind": "close",
            "order": {
                "instrument": "BTC-USD-261225-90000-P",
                "side": "buy",
                "size": "2",
                "price": "0.017",
            },
        },
    ) | {"nonce": 3, "request_id": "req-0003"}
    reprice = changed(
        open_item, "action", {"kind": "reprice", "parent": body_hash(close), "price": "0.018"}
    ) | {"nonce": 4, "request_id": "req-0004"}
    cases = []
    for name, body in (
        ("open", open_item),
        ("cancel it", cancel),
        ("a close", close),
        ("its reprice", reprice),
    ):
        sealed = seal(body, key)
        cases.append(sealed | {"name": name, "client_order_id": client_order_id(sealed["id"])})
    return {
        "description": (
            "Version 3 items (contracts/schemas/item.v3.schema.json), signed with the RFC "
            "8032 test key of vectors.json. Every implementation reproduces id and signature."
        ),
        "valid": cases,
        "invalid": [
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
            invalid("a slot, as version 2 had", seal(open_item | {"slot": "main-trade"}, key)),
            invalid(
                "a subaccount, as version 2 had", seal(open_item | {"subaccount": "sub-01"}, key)
            ),
            invalid("version 2", seal(changed(open_item, "version", 2), key)),
            invalid(
                "a close naming a parent",
                seal(changed(close, "action/parent", body_hash(open_item)), key),
            ),
            invalid("no environment", seal(changed(open_item, "env", ...), key)),
        ],
    }


def order_requests() -> dict[str, Any]:
    order = {"instrument": "BTC-USD-261225-90000-P", "side": "sell", "size": "1", "price": "0.0155"}
    base = {"version": 2, "type": "order_request", "strategy": "Remote-001"}
    open_ = base | {"request_id": "req-0001", "action": {"kind": "open", "order": order}}
    reprice = base | {
        "request_id": "req-0002",
        "action": {"kind": "reprice", "parent": "req-0001", "price": "0.015"},
    }
    close = base | {
        "request_id": "req-0003",
        "action": {"kind": "close", "order": order | {"side": "buy"}},
    }
    cancel = base | {"request_id": "req-0004", "action": {"kind": "cancel", "parent": "req-0001"}}
    return {
        "description": (
            "Order requests of a remote strategy "
            "(contracts/schemas/order_request.schema.json). Not signed; a parent is the "
            "request_id of an earlier open or close."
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
            invalid("a slot, as version 1 had", open_ | {"slot": "main-trade"}),
            invalid("a close with a parent", changed(close, "action/parent", "req-0001")),
        ],
    }


def write(name: str, doc: dict[str, Any]) -> None:
    (OUT / name).write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")


def main() -> None:
    key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(TEST_SEED))
    write("manifest.json", manifests())
    write("code_bundle.json", bundles())
    write("registration.v3.json", registrations(key))
    write("item.v3.json", items(key))
    write("order_request.json", order_requests())
    write("resume.json", resumes())
    write("command_request.json", command_requests())
    write("panel.json", panels())
    print(f"wrote the strategy vectors to {OUT}")


if __name__ == "__main__":
    main()
