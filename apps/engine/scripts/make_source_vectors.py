"""Write the data source contract vectors to /contracts/vectors: source_manifest.json.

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


def main() -> None:
    write("source_manifest.json", source_manifests())


if __name__ == "__main__":
    main()
