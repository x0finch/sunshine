"""Key bindings at the supervisor: a read slot of a strategy's approved manifest pointed at a
library key by a human's passkey.

These drive the supervisor's key intake as its loop does, over the item store's
`key_requests` rows the console writes, with a fake venue and clock. What an outsider sees is
the key a strategy's process is handed, whether it waits for keys, which strategies' processes
the loop stops, the status the console reads and the alerts.
"""

from __future__ import annotations

import copy
import dataclasses
import json
from collections.abc import Mapping
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from arb.items.codec import body_hash
from arb.items.contracts import key_id, library_status_problems, manifest_hash
from arb.runtime.okx_rest import ANSWERED_ENV, DeadKey
from arb.supervisor.agents import prepare
from arb.supervisor.bindings import KeyBindings, ReadKeys
from arb.supervisor.envelope import ApiKey, intake_key
from arb.supervisor.hosted import read_key_env
from arb.supervisor.intake import KeyRequestRow, ReadKeyIntake
from arb.supervisor.library import LibraryIntake
from arb.supervisor.secrets import SecretStore
from tests.test_key_library import (
    INTAKE_KEYS,
    MASTER,
    NOW,
    READ_ADD,
    READ_KEY_ID,
    MemoryLibrary,
    Refusals,
    add_request,
    remove_request,
)
from tests.test_supervisor import MemoryRequests, MemorySecrets, SoftPasskey

VECTORS = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "key_binding.json").read_text()
)
HELD = {case["name"]: case for case in VECTORS["held"]}
# SmaStrike-002 on uid 448811, with slots main-trade and main-read.
MANIFEST: dict[str, Any] = HELD["both slots of the approved manifest"]["manifest"]
SID = MANIFEST["id"]
OTHER_KEY = "test-binding-second-read-key"
HOUR = timedelta(hours=1)


def other_manifest(**over: Any) -> dict[str, Any]:
    m = copy.deepcopy(MANIFEST)
    m.update(over)
    return m


class Venue:
    """What OKX says of each key (`/api/v5/account/config`), by API key; a key in `silent`
    gets no answer, one in `dead` an error code saying it cannot be used. Every key is a demo
    key unless `says` names another environment (`ANSWERED_ENV`), as the supervisor's check
    reports the endpoint that answered."""

    def __init__(self) -> None:
        self.answers: dict[str, dict[str, str]] = {}
        self.silent: set[str] = set()
        self.dead: dict[str, str] = {}
        self.asked: list[str] = []

    def says(self, api_key: str, **over: str) -> None:
        self.answers[api_key] = {**self.answers.get(api_key, {}), **over}

    def config(self, key: ApiKey) -> dict[str, str] | DeadKey | None:
        self.asked.append(key.api_key)
        if key.api_key in self.silent:
            return None
        if key.api_key in self.dead:
            return DeadKey(self.dead[key.api_key])
        return {
            "perm": "read_only",
            "ip": "",
            "uid": "448811",
            "mainUid": "448800",
            "label": "sun-read",
            "type": "1",
            ANSWERED_ENV: "demo",
            **self.answers.get(key.api_key, {}),
        }


class Strategies:
    """The strategy list as the supervisor's book reads it."""

    def __init__(self) -> None:
        self.approved: dict[str, dict[str, Any]] = {SID: MANIFEST}
        self.enabled: set[str] = {SID}
        # The environment each enable chose; demo unless a test enables one for live.
        self.envs: dict[str, str] = {}

    def live(self, sid: str) -> dict[str, Any] | None:
        return self.approved.get(sid) if sid in self.enabled else None

    def env_of(self, sid: str) -> str | None:
        return self.envs.get(sid, "demo") if sid in self.enabled else None

    def pending(self, sid: str) -> bool:
        """Whether a registration for the strategy is stored and not yet decided."""
        return False


class Clock:
    def __init__(self) -> None:
        self.at = NOW

    def __call__(self) -> datetime:
        return self.at


@dataclasses.dataclass
class Supervisor:
    """The supervisor's intake over the databases it reaches; `restart` keeps the databases."""

    library_tables: MemoryLibrary
    secret_tables: MemorySecrets
    passkey: SoftPasskey
    venue: Venue
    strategies: Strategies
    clock: Clock
    requests: MemoryRequests = dataclasses.field(default_factory=MemoryRequests)
    alerts: list[str] = dataclasses.field(default_factory=list)
    refusals: list[tuple[str, str, str, str]] = dataclasses.field(default_factory=list)

    def __post_init__(self) -> None:
        self.store = SecretStore(self.secret_tables, MASTER)
        key = intake_key(INTAKE_KEYS["supervisor"])
        self.bindings = KeyBindings(
            self.library_tables,
            self.store,
            self.passkey.config,
            self.clock,
            self.venue.config,
            self.alerts.append,
            self.strategies.live,
            self.strategies.approved.get,
            strategy_env=self.strategies.env_of,
            registration_pending=self.strategies.pending,
        )
        self.library = LibraryIntake(
            self.library_tables,
            self.store,
            key,
            self.passkey.config,
            self.clock,
            self.venue.config,
            self.alerts.append,
            self.bindings,
        )
        self.intake = ReadKeyIntake(
            self.requests,
            self.store,
            self.secret_tables,
            key,
            self.passkey.config,
            self.strategies.approved.get,
            self.clock,
            self.venue.config,
            Refusals(self.refusals),
            self.alerts.append,
            self.library,
            self.bindings,
            self.strategies.env_of,
        )
        self.read_keys = ReadKeys(self.store, self.bindings, self.strategies.env_of)

    def restart(self) -> Supervisor:
        return Supervisor(
            self.library_tables,
            self.secret_tables,
            self.passkey,
            self.venue,
            self.strategies,
            self.clock,
        )

    def tick(self) -> list[str]:
        """One pass of the loop: the requests, then which strategies' processes stop."""
        self.intake.tick()
        return self.bindings.tick()

    def ask(self, request: Mapping[str, Any], role: str = "library") -> None:
        self.requests.items.append(
            KeyRequestRow(
                len(self.requests.items) + 100,
                request["id"],
                role,
                copy.deepcopy(dict(request["body"])),
                copy.deepcopy(request.get("envelope")),
                self.passkey.approve(request["id"]),
            )
        )

    def add(self, api_key: str) -> str:
        request = READ_ADD["request"] if api_key == READ_ADD["opened"]["apiKey"] else None
        self.ask(request or add_request(api_key, nonce=key_id(api_key)[:32]))
        self.tick()
        assert self.status(key_id(api_key))["state"] == "stored"  # type: ignore[index]
        return key_id(api_key)

    def binding(
        self, keys: Mapping[str, str], m: Mapping[str, Any] = MANIFEST, **over: Any
    ) -> dict[str, Any]:
        """A binding of `keys`; `nonce` only tells two bindings of the same keys apart."""
        salt = over.pop("nonce", "")
        body = {
            "version": 1,
            "type": "key_binding",
            "strategy": m["id"],
            "subaccount": m["subaccount"],
            "subaccount_uid": m["subaccount_uid"],
            "manifest": manifest_hash(m),
            "keys": dict(keys),
            "nonce": body_hash([dict(keys), m["id"], salt])[:32],
            "expires_at": "2026-12-09T09:10:00Z",
        }
        body.update(over)
        return {"id": body_hash(body), "body": body}

    def bind(
        self,
        binding: Mapping[str, Any],
        rows: list[str] | None = None,
        assertion: dict[str, str] | None = None,
    ) -> list[str]:
        """The console's rows of a binding addressed to the supervisor (one per read slot),
        then one pass of the loop."""
        for slot in rows or [s for s in binding["body"]["keys"] if s.endswith("read")]:
            self.requests.items.append(
                KeyRequestRow(
                    len(self.requests.items) + 100,
                    binding["id"],
                    slot,
                    copy.deepcopy(dict(binding["body"])),
                    None,
                    assertion or self.passkey.approve(binding["id"]),
                )
            )
        return self.tick()

    def status(self, kid: str = READ_KEY_ID) -> dict[str, Any] | None:
        found = [s.record() for s in self.library_tables.statuses() if s.key_id == kid]
        return found[0] if found else None

    def handed(self, sid: str = SID, m: Mapping[str, Any] = MANIFEST) -> str | None:
        """The API key a strategy's process is handed, or None while it waits."""
        env = read_key_env(self.read_keys, sid, m)
        return env.get("OKX_API_KEY")

    def waits(self, sid: str = SID, m: Mapping[str, Any] = MANIFEST) -> str | None:
        """Why the strategy's process does not start for want of keys, or None."""
        run = prepare(
            manifest_hash(m),
            m["subaccount"],
            Manifests({manifest_hash(m): m}),
            lambda slot: self.read_keys.version_2(sid, slot),
            lambda slot: self.read_keys.binding(sid, slot),
        )
        return run if isinstance(run, str) and run.startswith("waits") else None


class Manifests:
    def __init__(self, by_hash: dict[str, Mapping[str, Any]]) -> None:
        self._by_hash = by_hash

    def manifest(self, hash_: str) -> Any:
        return self._by_hash.get(hash_)

    def bundle(self, hash_: str) -> Any:
        return None

    def settings(self, hash_: str) -> Any:
        return None


READ_API = READ_ADD["opened"]["apiKey"]


@pytest.fixture
def s() -> Supervisor:
    return Supervisor(
        MemoryLibrary(), MemorySecrets(), SoftPasskey(), Venue(), Strategies(), Clock()
    )


def test_a_bound_read_slot_hands_the_strategys_process_the_library_key(s: Supervisor) -> None:
    kid = s.add(READ_API)
    # Library key held, slot not bound: the process waits and is handed nothing.
    assert s.waits() == "waits for read keys: main-read"
    assert s.handed() is None
    assert s.bind(s.binding({"main-read": kid})) == [SID]
    assert s.handed() == READ_API
    assert s.waits() is None
    status = s.status(kid)
    assert status is not None and library_status_problems(status) == []
    assert status["bound"] == {"strategy": SID, "slot": "main-read"}
    assert any("只读密钥已绑定" in a and kid[:12] in a for a in s.alerts)
    # Nothing changes on the next pass.
    assert s.tick() == []


def test_a_strategy_process_is_handed_only_its_own_slots_keys(s: Supervisor) -> None:
    other = other_manifest(id="Other-001", subaccount="sub-other", subaccount_uid="448812")
    s.strategies.approved["Other-001"] = other
    s.strategies.enabled.add("Other-001")
    s.venue.says(OTHER_KEY, uid="448812")
    mine, theirs = s.add(READ_API), s.add(OTHER_KEY)
    s.bind(s.binding({"main-read": mine}))
    assert s.handed("Other-001", other) is None
    # A key of another account cannot fill this strategy's slot.
    s.bind(s.binding({"main-read": theirs}, nonce="1"))
    assert s.handed() == READ_API
    s.bind(s.binding({"main-read": theirs}, other))
    assert s.handed() == READ_API
    assert s.handed("Other-001", other) == OTHER_KEY


REFUSALS = [
    "a key of another uid",
    "a key not in the library",
    "a key bound to another strategy",
    "a wrong manifest hash",
    "a bad passkey",
    "expired",
    "replayed",
    "expires too late",
    "a strategy that is not live",
    "a key the venue says can withdraw",
]


@pytest.mark.parametrize("case", REFUSALS)
def test_a_binding_that_does_not_hold_leaves_the_slot_as_it_was(s: Supervisor, case: str) -> None:
    first = s.add(READ_API)
    s.venue.says(OTHER_KEY, uid="448812" if case == "a key of another uid" else "448811")
    second = s.add(OTHER_KEY)
    s.bind(s.binding({"main-read": first}))
    assert s.handed() == READ_API
    before = s.alerts[:]
    binding = s.binding({"main-read": second})
    rows: list[str] | None = None
    assertion = None
    if case == "a key not in the library":
        binding = s.binding({"main-read": key_id("test-binding-never-added")})
    if case == "a key bound to another strategy":
        other = other_manifest(id="Other-001", subaccount="sub-other")
        s.strategies.approved["Other-001"] = other
        s.strategies.enabled.add("Other-001")
        s.bind(s.binding({"main-read": second}, other))
        binding = s.binding({"main-read": second}, nonce="2")
    if case == "a wrong manifest hash":
        binding = s.binding({"main-read": second}, manifest="ab" * 32)
    if case == "a bad passkey":
        assertion = SoftPasskey().approve(binding["id"])
    if case == "expired":
        s.clock.at = NOW + timedelta(minutes=11)
    if case == "replayed":
        # Refused once its passkey verified (the venue then said the key can withdraw), so it
        # is used up: replayed once the venue allows the key, it is refused again. A replay of
        # a binding that applied is taken away without a refusal (test below).
        s.venue.says(OTHER_KEY, perm="read_only,withdraw")
        s.bind(binding)
        s.venue.says(OTHER_KEY, perm="read_only")
        assert s.handed() == READ_API
        before = s.alerts[:]
    if case == "expires too late":
        # Held back by the console: one that expires more than 15 minutes ahead.
        binding = s.binding({"main-read": second}, expires_at="2026-12-09T09:15:01Z")
    if case == "a strategy that is not live":
        s.strategies.enabled.discard(SID)
    if case == "a key the venue says can withdraw":
        s.venue.says(OTHER_KEY, perm="read_only,withdraw")
    assert s.bind(binding, rows, assertion) == []
    refused = [a for a in s.alerts[len(before) :] if "只读密钥绑定被拒绝" in a]
    assert len(refused) == 1
    assert s.requests.items == []
    if case != "a strategy that is not live":
        assert s.handed() == READ_API
    assert s.status(first)["bound"] == {"strategy": SID, "slot": "main-read"}  # type: ignore[index]
    if case not in ("a key not in the library", "a key bound to another strategy"):
        assert s.status(second)["bound"] is None  # type: ignore[index]
    assert READ_API not in refused[0] and OTHER_KEY not in refused[0]


def test_a_refused_binding_names_why(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.venue.says(READ_API, uid="448812")
    s.bind(s.binding({"main-read": kid}))
    assert s.alerts[-1].endswith(
        f"read key {kid[:12]} refused: the key is not of the manifest's subaccount (uid)"
    )


def test_a_binding_of_two_read_slots_binds_both_or_none(s: Supervisor) -> None:
    two = other_manifest(
        keys=[
            {"slot": "main-trade", "venue": "okx", "permission": "trade"},
            {"slot": "main-read", "venue": "okx", "permission": "read"},
            {"slot": "alt-read", "venue": "okx", "permission": "read"},
        ]
    )
    s.strategies.approved[SID] = two
    first = s.add(READ_API)
    s.venue.says(OTHER_KEY, uid="448812")
    second = s.add(OTHER_KEY)
    s.bind(s.binding({"main-read": first, "alt-read": second}, two))
    assert s.status(first)["bound"] is None  # type: ignore[index]
    assert s.waits(m=two) == "waits for read keys: main-read, alt-read"
    s.venue.says(OTHER_KEY, uid="448811")
    s.bind(s.binding({"main-read": first, "alt-read": second}, two, nonce="4"))
    assert s.waits(m=two) is None
    assert s.read_keys.read_key(SID, "alt-read") == ApiKey(OTHER_KEY, f"{OTHER_KEY}-secret", "pass")


def test_removing_a_key_bound_to_an_enabled_strategy_is_refused_and_the_slot_waits_after(
    s: Supervisor,
) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    s.ask(remove_request(kid))
    assert s.tick() == []
    assert s.handed() == READ_API
    assert s.status(kid)["state"] == "stored"  # type: ignore[index]
    assert "of an enabled strategy" in s.alerts[-1]
    # Taken off, the key may go: its binding ends with it, and the slot waits again.
    s.strategies.enabled.discard(SID)
    s.ask(remove_request(kid, nonce="e" * 32))
    assert s.tick() == [SID]
    status = s.status(kid)
    assert status is not None and (status["state"], status["bound"]) == ("removed", None)
    assert s.handed() is None
    assert s.waits() == "waits for read keys: main-read"
    assert "只读密钥已解除绑定" in s.alerts[-1] and "removed from the library" in s.alerts[-1]


VENUE_REFUSALS = {
    "gains withdraw": ({"perm": "read_only,withdraw"}, "the key can withdraw"),
    "gains trade": ({"perm": "read_only,trade"}, "the key can trade"),
    "loses read": ({"perm": ""}, "the key is not read-only"),
    "becomes a main account's key": ({"uid": "448800"}, "the key is a main account's key"),
    "changes uid": ({"uid": "448812"}, "the key's account (uid) changed"),
}


@pytest.mark.parametrize("case", sorted(VENUE_REFUSALS))
def test_a_key_the_venue_no_longer_allows_stops_the_process_until_a_new_binding(
    s: Supervisor, case: str
) -> None:
    over, reason = VENUE_REFUSALS[case]
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    s.venue.says(READ_API, **over)
    # Within the hour the venue is not asked again.
    asked = len(s.venue.asked)
    s.clock.at = NOW + timedelta(minutes=30)
    assert s.tick() == [] and len(s.venue.asked) == asked
    s.clock.at = NOW + HOUR
    assert s.tick() == [SID]
    status = s.status(kid)
    assert status is not None and library_status_problems(status) == []
    assert (status["state"], status["reason"], status["bound"]) == ("venue_refused", reason, None)
    assert s.handed() is None and s.waits() == "waits for read keys: main-read"
    # Allowed again at the venue, it stays out of use: only a new binding puts it back.
    s.venue.answers.pop(READ_API)
    s.clock.at = NOW + 2 * HOUR
    assert s.tick() == [] and s.handed() is None
    s.clock.at = NOW + 2 * HOUR + timedelta(minutes=1)
    s.bind(s.binding({"main-read": kid}, nonce="5", expires_at="2026-12-09T11:10:00Z"))
    assert s.handed() == READ_API
    assert s.status(kid)["state"] == "stored"  # type: ignore[index]


def test_a_venue_that_does_not_answer_keeps_the_binding_and_says_so(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    s.venue.silent.add(READ_API)
    for hours in (1, 2):
        s.clock.at = NOW + hours * HOUR
        assert s.tick() == []
    assert s.handed() == READ_API
    status = s.status(kid)
    assert status is not None and library_status_problems(status) == []
    assert (status["state"], status["reason"]) == ("stored", "OKX did not answer the last re-check")
    assert status["bound"] == {"strategy": SID, "slot": "main-read"}
    assert len([a for a in s.alerts if "无应答" in a]) == 1


def test_a_restart_recovers_bindings_and_rechecks_them_at_once(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    again = s.restart()
    assert again.handed() == READ_API
    asked = len(s.venue.asked)
    assert again.tick() == []
    assert len(s.venue.asked) == asked + 1
    # A key whose account changed while the supervisor was down is out at its first pass.
    s.venue.says(READ_API, uid="448812")
    third = again.restart()
    assert third.tick() == [SID]
    assert third.handed() is None


def test_a_slot_the_approved_manifest_no_longer_has_is_unbound(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    renamed = other_manifest(
        keys=[
            {"slot": "main-trade", "venue": "okx", "permission": "trade"},
            {"slot": "alt-read", "venue": "okx", "permission": "read"},
        ],
        previous=manifest_hash(MANIFEST),
    )
    s.strategies.approved[SID] = renamed
    assert s.tick() == [SID]
    assert s.status(kid)["bound"] is None  # type: ignore[index]
    assert s.waits(m=renamed) == "waits for read keys: alt-read"
    assert "no longer has the slot" in s.alerts[-1]


def test_a_slot_once_bound_never_uses_its_version_2_key_again(s: Supervisor) -> None:
    s.store.put_read_key(SID, ApiKey("v2-read-key", "s", "p"), "ab" * 32, "main-read", "demo")
    assert s.handed() == "v2-read-key"
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    assert s.handed() == READ_API
    s.strategies.enabled.discard(SID)
    s.ask(remove_request(kid))
    s.tick()
    # The binding ended: the slot waits, and the old key stays where it was, unused.
    assert s.handed() is None
    assert s.waits() == "waits for read keys: main-read"
    assert s.secret_tables.get(SID, "okx_read:main-read") is not None


def test_a_version_2_key_for_a_slot_once_bound_is_refused(s: Supervisor) -> None:
    v2 = json.loads(
        (
            Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "key_intake.v2.json"
        ).read_text()
    )["request"]
    assert v2["body"]["manifest"] == manifest_hash(MANIFEST)
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    s.requests.items.append(
        KeyRequestRow(
            1,
            v2["id"],
            "main-read",
            v2["body"],
            v2["envelopes"]["main-read"],
            s.passkey.approve(v2["id"]),
        )
    )
    assert s.intake.tick() == []
    assert s.refusals == [
        (
            SID,
            "main-read",
            v2["id"],
            "slot main-read is bound to the key library: bind a library key to it instead",
        )
    ]
    assert s.handed() == READ_API


def test_a_trade_slot_row_sent_to_the_supervisor_is_ignored_and_does_not_use_the_binding_up(
    s: Supervisor,
) -> None:
    kid = s.add(READ_API)
    binding = s.binding({"main-read": kid, "main-trade": key_id("test-trade")})
    assert s.bind(binding, ["main-trade"]) == []
    assert s.requests.items == []
    assert "交易密钥槽发到了监管进程" in s.alerts[-1]
    assert s.handed() is None
    # The same signed binding's read row still decides.
    assert s.bind(binding, ["main-read"]) == [SID]
    assert s.handed() == READ_API


def test_a_trade_slot_row_next_to_the_read_slots_leaves_only_the_read_slot_to_decide(
    s: Supervisor,
) -> None:
    kid = s.add(READ_API)
    binding = s.binding({"main-read": kid, "main-trade": key_id("test-trade")})
    assert s.bind(binding, ["main-trade", "main-read"]) == [SID]
    assert s.handed() == READ_API
    assert not any("只读密钥绑定被拒绝" in a for a in s.alerts)


def test_a_binding_delivered_again_after_it_applied_is_not_refused(s: Supervisor) -> None:
    kid = s.add(READ_API)
    binding = s.binding({"main-read": kid})
    s.bind(binding)
    before = s.alerts[:]
    assert s.bind(binding) == []
    assert s.requests.items == []
    assert s.alerts == before
    assert s.handed() == READ_API


def test_a_key_revoked_at_okx_stops_the_process_at_the_next_recheck(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    s.venue.dead[READ_API] = "OKX does not know the key"
    s.clock.at = NOW + HOUR
    assert s.tick() == [SID]
    status = s.status(kid)
    assert status is not None and library_status_problems(status) == []
    assert (status["state"], status["reason"], status["bound"]) == (
        "venue_refused",
        "OKX does not know the key",
        None,
    )
    assert s.handed() is None and s.waits() == "waits for read keys: main-read"


def test_an_answer_the_status_cannot_show_is_still_checked(s: Supervisor) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    # An account type the status contract does not take: every check passes, the key stays.
    s.venue.says(READ_API, type="custody")
    s.clock.at = NOW + HOUR
    assert s.tick() == []
    assert s.handed() == READ_API
    assert s.status(kid)["reason"] == (  # type: ignore[index]
        "OKX's answer about the key does not fit the status contract"
    )
    # The same answer showing the key can trade refuses it.
    s.venue.says(READ_API, perm="read_only,trade")
    s.clock.at = NOW + 2 * HOUR
    assert s.tick() == [SID]
    assert s.status(kid)["state"] == "venue_refused"  # type: ignore[index]
    assert s.status(kid)["reason"] == "the key can trade"  # type: ignore[index]
    assert s.handed() is None


def test_a_refused_remove_of_a_bound_key_cannot_be_replayed_after_the_take_off(
    s: Supervisor,
) -> None:
    kid = s.add(READ_API)
    s.bind(s.binding({"main-read": kid}))
    remove = remove_request(kid)
    s.ask(remove)
    s.tick()
    assert "of an enabled strategy" in s.alerts[-1]
    s.strategies.enabled.discard(SID)
    # The console delivers the same signed remove again once the strategy is off.
    s.ask(remove)
    assert s.tick() == []
    assert "request already used" in s.alerts[-1]
    assert s.status(kid)["state"] == "stored"  # type: ignore[index]
    assert s.read_keys.read_key(SID, "main-read") is not None


def test_a_late_row_of_a_binding_a_newer_one_replaced_is_not_refused_nor_applied(
    s: Supervisor,
) -> None:
    first_key, second_key = s.add(READ_API), s.add(OTHER_KEY)
    first = s.binding({"main-read": first_key})
    s.bind(first)
    s.bind(s.binding({"main-read": second_key}))
    assert s.handed() == OTHER_KEY
    before = s.alerts[:]
    assert s.bind(first) == []
    assert s.requests.items == []
    assert s.alerts == before
    assert s.handed() == OTHER_KEY
