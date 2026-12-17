"""Write the data source contract vectors to /contracts/vectors: source_manifest.json and
source_enable.json.

Run after a change to one of their schemas; review the diff. The cases are read as those of
make_manifest_vectors.py are: every implementation accepts each valid case, reproduces its
hash and refuses each invalid one.
"""

from __future__ import annotations

from typing import Any

from make_manifest_vectors import changed, invalid, source, write

from arb.items.codec import body_hash


def source_manifests() -> dict[str, Any]:
    s = source()
    variants = [
        ("stored on a schedule", s),
        ("read when it is looked at", s | {"run": {"max_age_secs": 60}}),
        ("both", s | {"run": {"every_secs": 3600, "max_age_secs": 600}}),
        ("handed a read-only key", s | {"read_key": True}),
        ("saying it holds no key", s | {"read_key": False}),
        (
            "reaching two more hosts",
            changed(s, "code/hosts", ["www.deribit.com", "api.alternative.me"]),
        ),
        ("the shortest schedule and age", s | {"run": {"every_secs": 60, "max_age_secs": 10}}),
        ("the longest schedule and age", s | {"run": {"every_secs": 86400, "max_age_secs": 86400}}),
    ]
    return {
        "description": (
            "Data source manifests (contracts/schemas/source_manifest.schema.json). Each valid "
            "manifest's hash is the SHA-256 of its RFC 8785 encoding; each invalid one is "
            "refused."
        ),
        "valid": [{"name": n, "manifest": m, "hash": body_hash(m)} for n, m in variants],
        "invalid": [
            invalid("no code", changed(s, "code", ...)),
            invalid("code without an entry", changed(s, "code/entry", ...)),
            invalid("an entry that leaves the bundle", changed(s, "code/entry", "../x:Source")),
            invalid("a host with a scheme", changed(s, "code/hosts", ["https://www.deribit.com"])),
            invalid("no run", changed(s, "run", ...)),
            invalid("a run that says neither when", s | {"run": {}}),
            invalid("a schedule under a minute", s | {"run": {"every_secs": 59}}),
            invalid("a schedule over a day", s | {"run": {"every_secs": 86401}}),
            invalid("a schedule that is not whole seconds", s | {"run": {"every_secs": 90.5}}),
            invalid("an age under ten seconds", s | {"run": {"max_age_secs": 9}}),
            invalid("an age over a day", s | {"run": {"max_age_secs": 86401}}),
            invalid("a run with a cron line", s | {"run": {"cron": "*/5 * * * *"}}),
            invalid("a read key that is a key id", s | {"read_key": "cd" * 32}),
            invalid("a trade key", s | {"trade_key": True}),
            invalid("no title", changed(s, "title", ...)),
            invalid("an empty title", s | {"title": ""}),
            invalid("no description", changed(s, "description", ...)),
            invalid("version 2", s | {"version": 2}),
            invalid("a strategy manifest's type", s | {"type": "strategy_manifest"}),
            invalid(
                "a strategy manifest with a run", s | {"version": 2, "type": "strategy_manifest"}
            ),
            invalid("an id that is a path", s | {"id": "../Collars"}),
            invalid("an unknown field", s | {"owner": "agent"}),
        ],
    }


def source_enables() -> dict[str, Any]:
    s = source()
    enable = {
        "version": 1,
        "type": "source_enable",
        "action": "enable",
        "strategy": s["id"],
        "manifest_hash": body_hash(s),
        "env": "demo",
        "nonce": "0123456789abcdef0123456789abcdef",
        "expires_at": "2026-12-09T09:10:00Z",
    }
    keyed = enable | {"read_key": "cd" * 32, "subaccount_uid": "448811"}
    disable = {
        "version": 1,
        "type": "source_enable",
        "action": "disable",
        "strategy": s["id"],
        "manifest_hash": body_hash(s),
        "nonce": "fedcba9876543210fedcba9876543210",
        "expires_at": "2026-12-09T09:20:00Z",
    }

    def rec(body: dict[str, Any]) -> dict[str, Any]:
        return {"id": body_hash(body), "body": body}

    return {
        "description": (
            "Source enables (contracts/schemas/source_enable.schema.json): the passkey signs "
            "the id. Each names the first manifest of source_manifest.json by its hash. "
            "Whether an enable must name a read-only key is the manifest's to say, which the "
            "supervisor checks from the manifest it holds; no case here covers it."
        ),
        "valid": [
            {"name": "enable a source that holds no key", "source_enable": rec(enable)},
            {"name": "enable a source with its read-only key", "source_enable": rec(keyed)},
            {"name": "enable for live", "source_enable": rec(keyed | {"env": "live"})},
            {"name": "disable", "source_enable": rec(disable)},
        ],
        "invalid": [
            invalid("a read key without its uid", rec(changed(keyed, "subaccount_uid", ...))),
            invalid("a uid without a read key", rec(changed(keyed, "read_key", ...))),
            invalid("a uid that is not digits", rec(keyed | {"subaccount_uid": "sub-01"})),
            invalid("a read key that is not a key id", rec(keyed | {"read_key": "main-read"})),
            invalid("a trade key", rec(keyed | {"keys": {"trade": "ab" * 32, "read": "cd" * 32}})),
            invalid("an item key", rec(enable | {"item_public_key": "ab" * 32})),
            invalid("an enable carrying the manifest", rec(enable | {"manifest": s})),
            invalid(
                "an enable without a manifest hash", rec(changed(enable, "manifest_hash", ...))
            ),
            invalid("an enable without an environment", rec(changed(enable, "env", ...))),
            invalid("an enable for a legacy environment name", rec(enable | {"env": "release"})),
            invalid("a disable naming an environment", rec(disable | {"env": "demo"})),
            invalid("a disable naming a read key", rec(disable | {"read_key": "cd" * 32})),
            invalid("no source", rec(changed(enable, "strategy", ...))),
            invalid("every source", rec(enable | {"strategy": "*"})),
            invalid("an unknown action", rec(enable | {"action": "restart"})),
            invalid("no expiry", rec(changed(enable, "expires_at", ...))),
            invalid("a nonce too short", rec(enable | {"nonce": "0011"})),
            invalid("a strategy registration", rec(enable | {"type": "strategy_registration"})),
            invalid("version 2", rec(enable | {"version": 2})),
            invalid("an id that is not the body's hash", {"id": "0" * 64, "body": enable}, "code"),
        ],
    }


def main() -> None:
    write("source_manifest.json", source_manifests())
    write("source_enable.json", source_enables())


if __name__ == "__main__":
    main()
