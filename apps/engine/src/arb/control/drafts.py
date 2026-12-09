"""What an agent may do through the console: propose strategies, never put one live.

An agent submits code bundles, manifests and settings, each stored by its hash and never
changed, and may ask a human to look at a manifest. None of it makes anything run: the
supervisor and the signer act only on a human's passkey over a manifest hash, and read these
rows only to find the content of that hash. The console authenticates the agent and passes
its identity on; every row records who submitted it, and an agent sees only its own.
"""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Protocol

import psycopg

from arb.items.codec import body_hash
from arb.items.contracts import (
    bundle_hash,
    bundle_problems,
    manifest_hash,
    manifest_problems,
    read_slots,
)
from arb.supervisor.agents import (
    previous_problem,
    risk_file_problem,
    risk_file_text,
    settings_problems,
)
from arb.supervisor.secrets import read_kind
from arb.supervisor.strategies import Strategy, strategy_rows

AGENT_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")
HASH = re.compile(r"^[0-9a-f]{64}$")
STRATEGY_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,63}$")
# An agent strategy's row in the strategy list: its content is its manifest, not a class.
AGENT_PATH = "agent"
# Every stored row is kept for good, so one agent token must not be able to fill the database
# or take every strategy name.
MAX_STRATEGIES_PER_AGENT = int(os.environ.get("AGENT_MAX_STRATEGIES", "20"))
MAX_STORED_PER_AGENT = int(os.environ.get("AGENT_MAX_STORED", "500"))


class BadRequest(Exception):
    pass


class NotFound(Exception):
    pass


class Forbidden(Exception):
    pass


@dataclass(frozen=True)
class StoredManifest:
    hash: str
    strategy: str
    body: dict[str, Any]
    submitted_by: str
    submitted_at: str

    def to_json(self) -> dict[str, Any]:
        return {
            "hash": self.hash,
            "strategy": self.strategy,
            "body": self.body,
            "submittedBy": self.submitted_by,
            "submittedAt": self.submitted_at,
        }


@dataclass(frozen=True)
class EnableRequest:
    pos: int
    strategy: str
    manifest: str
    requested_by: str
    requested_at: str


class DraftTables(Protocol):
    def strategies(self) -> list[Strategy]: ...
    def create_agent_strategy(self, strategy: str, subaccount: str, agent: str) -> None: ...
    def insert_manifest(
        self, hash_: str, strategy: str, body: Mapping[str, Any], agent: str
    ) -> None: ...
    def manifest(self, hash_: str) -> StoredManifest | None: ...
    def manifests_of(self, strategy: str) -> list[StoredManifest]: ...
    def insert_content(
        self, kind: str, hash_: str, body: Mapping[str, Any], agent: str
    ) -> None: ...
    def content(self, kind: str, hash_: str) -> dict[str, Any] | None: ...
    def submitted(self, kind: str, hash_: str, agent: str) -> bool: ...
    def insert_enable_request(self, strategy: str, manifest: str, agent: str) -> None: ...
    def enable_requests(self) -> list[EnableRequest]: ...
    def read_keys(self, strategy: str) -> dict[str, str]: ...
    def stored_by(self, agent: str) -> int: ...


_CONTENT_TABLE = {"code_bundle": "code_bundles", "settings": "strategy_settings"}


class PgDraftTables:
    """The main database through the control API's account: it appends and reads."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn

    def strategies(self) -> list[Strategy]:
        return strategy_rows(self._dsn)

    def create_agent_strategy(self, strategy: str, subaccount: str, agent: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO strategies (id, subaccount, strategy_path, config_path, config, "
                "kind, agent) VALUES (%s,%s,%s,%s,'{}','agent',%s) ON CONFLICT (id) DO NOTHING",
                (strategy, subaccount, AGENT_PATH, AGENT_PATH, agent),
            )

    def insert_manifest(
        self, hash_: str, strategy: str, body: Mapping[str, Any], agent: str
    ) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO manifests (hash, strategy, body, submitted_by) "
                "VALUES (%s,%s,%s,%s) ON CONFLICT (hash) DO NOTHING",
                (hash_, strategy, json.dumps(body), agent),
            )

    _MANIFEST = "SELECT hash, strategy, body, submitted_by, submitted_at FROM manifests "

    @staticmethod
    def _manifest(r: Any) -> StoredManifest:
        return StoredManifest(r[0], r[1], r[2], r[3], r[4].isoformat())

    def manifest(self, hash_: str) -> StoredManifest | None:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(self._MANIFEST + "WHERE hash=%s", (hash_,)).fetchone()
        return None if r is None else self._manifest(r)

    def manifests_of(self, strategy: str) -> list[StoredManifest]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                self._MANIFEST + "WHERE strategy=%s ORDER BY submitted_at, hash", (strategy,)
            ).fetchall()
        return [self._manifest(r) for r in rows]

    def insert_content(self, kind: str, hash_: str, body: Mapping[str, Any], agent: str) -> None:
        table = _CONTENT_TABLE[kind]
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                f"INSERT INTO {table} (hash, body) VALUES (%s,%s) ON CONFLICT (hash) DO NOTHING",
                (hash_, json.dumps(body)),
            )
            conn.execute(
                "INSERT INTO submissions (kind, hash, agent) VALUES (%s,%s,%s) "
                "ON CONFLICT DO NOTHING",
                (kind, hash_, agent),
            )

    def content(self, kind: str, hash_: str) -> dict[str, Any] | None:
        table = _CONTENT_TABLE[kind]
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(f"SELECT body FROM {table} WHERE hash=%s", (hash_,)).fetchone()
        return None if r is None else r[0]

    def submitted(self, kind: str, hash_: str, agent: str) -> bool:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT 1 FROM submissions WHERE kind=%s AND hash=%s AND agent=%s",
                (kind, hash_, agent),
            ).fetchone()
        return r is not None

    def insert_enable_request(self, strategy: str, manifest: str, agent: str) -> None:
        with psycopg.connect(self._dsn) as conn:
            conn.execute(
                "INSERT INTO enable_requests (strategy, manifest, requested_by) VALUES (%s,%s,%s)",
                (strategy, manifest, agent),
            )

    def enable_requests(self) -> list[EnableRequest]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT pos, strategy, manifest, requested_by, requested_at "
                "FROM enable_requests ORDER BY pos DESC LIMIT 200"
            ).fetchall()
        return [EnableRequest(r[0], r[1], r[2], r[3], r[4].isoformat()) for r in rows]

    def read_keys(self, strategy: str) -> dict[str, str]:
        with psycopg.connect(self._dsn) as conn:
            rows = conn.execute(
                "SELECT kind, public_info FROM strategy_secrets "
                "WHERE strategy=%s AND kind LIKE 'okx_read%%'",
                (strategy,),
            ).fetchall()
        return {r[0]: r[1] for r in rows}

    def stored_by(self, agent: str) -> int:
        with psycopg.connect(self._dsn) as conn:
            r = conn.execute(
                "SELECT (SELECT count(*) FROM manifests WHERE submitted_by=%s)"
                " + (SELECT count(*) FROM submissions WHERE agent=%s)",
                (agent, agent),
            ).fetchone()
        return int(r[0]) if r else 0


def agent_id(value: str | None) -> str:
    if value is None or not AGENT_ID.match(value):
        raise BadRequest("bad agent identity")
    return value


def _hash(value: str) -> str:
    if not HASH.match(value):
        raise BadRequest("bad hash")
    return value


class DraftService:
    def __init__(
        self,
        tables: DraftTables,
        max_strategies: int = MAX_STRATEGIES_PER_AGENT,
        max_stored: int = MAX_STORED_PER_AGENT,
    ) -> None:
        self._tables = tables
        self._max_strategies = max_strategies
        self._max_stored = max_stored

    def _room(self, agent: str) -> None:
        if self._tables.stored_by(agent) >= self._max_stored:
            raise Forbidden(
                f"this agent has stored {self._max_stored} versions, the most it may; "
                "ask a human to raise AGENT_MAX_STORED"
            )

    # What any reader of a strategy needs ------------------------------------------------

    def strategy(self, sid: str) -> Strategy | None:
        for s in self._tables.strategies():
            if s.id == sid:
                return s
        return None

    def approved_manifest(self, strategy: Strategy) -> dict[str, Any] | None:
        if strategy.kind != "agent" or strategy.approved_hash is None:
            return None
        stored = self._tables.manifest(strategy.approved_hash)
        return None if stored is None else stored.body

    def stored_manifest(self, hash_: str) -> StoredManifest | None:
        return self._tables.manifest(hash_)

    def owned(self, sid: str, agent: str) -> Strategy:
        s = self.strategy(sid)
        # Another agent's strategy reads as missing: an agent learns nothing of it.
        if s is None or s.kind != "agent" or s.agent != agent:
            raise NotFound(sid)
        return s

    def _detail(self, s: Strategy, agent: str | None) -> dict[str, Any]:
        manifest = self.approved_manifest(s)
        keys = self._tables.read_keys(s.id)
        slots: dict[str, Any] = {}
        for slot in read_slots(manifest) if manifest else []:
            held = keys.get(read_kind(slot))
            # A fingerprint is for the human; an agent only learns whether a slot waits.
            slots[slot] = (held is not None) if agent is not None else held
        return {
            **s.to_json(),
            "versions": [
                {
                    "hash": m.hash,
                    "mode": m.body["mode"],
                    "previous": m.body["previous"],
                    "submittedBy": m.submitted_by,
                    "submittedAt": m.submitted_at,
                    "approved": m.hash == s.approved_hash,
                }
                for m in self._tables.manifests_of(s.id)
            ],
            "readKeys": slots,
        }

    # The human's console -----------------------------------------------------------------

    def human_strategy(self, sid: str) -> dict[str, Any]:
        s = self.strategy(sid)
        if s is None:
            raise NotFound(sid)
        return self._detail(s, None)

    def human_manifest(self, hash_: str) -> dict[str, Any]:
        stored = self._tables.manifest(_hash(hash_))
        if stored is None:
            raise NotFound(hash_)
        return stored.to_json()

    def human_content(self, kind: str, hash_: str) -> dict[str, Any]:
        body = self._tables.content(kind, _hash(hash_))
        if body is None:
            raise NotFound(hash_)
        return body

    def human_risk_file(self, name: str) -> dict[str, Any]:
        """The risk file a manifest names, so the human approving it reads the caps themselves.
        The text is sent whole: the console hashes it and compares with the manifest's."""
        found = risk_file_text(name)
        if found is None:
            raise NotFound(name)
        return {"name": name, "hash": found[0], "text": found[1]}

    def human_enable_requests(self) -> list[dict[str, Any]]:
        approved = {s.id: s.approved_hash for s in self._tables.strategies() if s.enabled}
        return [
            {
                "pos": r.pos,
                "strategy": r.strategy,
                "manifest": r.manifest,
                "requestedBy": r.requested_by,
                "requestedAt": r.requested_at,
                "live": approved.get(r.strategy) == r.manifest,
            }
            for r in self._tables.enable_requests()
        ]

    # An agent, through the console -------------------------------------------------------

    def agent_strategies(self, agent: str) -> list[dict[str, Any]]:
        return [
            s.to_json() for s in self._tables.strategies() if s.kind == "agent" and s.agent == agent
        ]

    def agent_strategy(self, agent: str, sid: str) -> dict[str, Any]:
        return self._detail(self.owned(sid, agent), agent)

    def agent_manifest(self, agent: str, hash_: str) -> dict[str, Any]:
        stored = self._tables.manifest(_hash(hash_))
        if stored is None:
            raise NotFound(hash_)
        self.owned(stored.strategy, agent)
        return stored.to_json()

    def agent_content(self, agent: str, kind: str, hash_: str) -> dict[str, Any]:
        if not self._tables.submitted(kind, _hash(hash_), agent):
            raise NotFound(hash_)
        body = self._tables.content(kind, hash_)
        if body is None:
            raise NotFound(hash_)
        return body

    def submit_bundle(self, agent: str, payload: Any) -> dict[str, Any]:
        bundle = payload.get("bundle") if isinstance(payload, dict) else None
        problems = bundle_problems(bundle)
        if problems:
            raise BadRequest(f"not a code bundle: {problems[0]}")
        assert isinstance(bundle, dict)
        h = bundle_hash(bundle)
        if not self._tables.submitted("code_bundle", h, agent):
            self._room(agent)
        self._tables.insert_content("code_bundle", h, bundle, agent)
        return {"hash": h}

    def submit_manifest(self, agent: str, payload: Any) -> dict[str, Any]:
        """Store a manifest version; with hosted settings, store those too."""
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        manifest = payload.get("manifest")
        problems = manifest_problems(manifest)
        if problems:
            raise BadRequest(f"not a manifest: {problems[0]}")
        assert isinstance(manifest, dict)
        sid = manifest["id"]
        existing = self.strategy(sid)
        if existing is not None and (existing.kind != "agent" or existing.agent != agent):
            raise Forbidden(f"strategy id {sid} is taken")
        if existing is not None and manifest["subaccount"] != existing.subaccount:
            raise BadRequest(
                f"{sid} trades in {existing.subaccount}; a new subaccount is a new strategy"
            )
        # A retired `rule` row can never run again, so it holds no subaccount.
        if any(
            s.id != sid and s.kind != "rule" and s.subaccount == manifest["subaccount"]
            for s in self._tables.strategies()
        ):
            # Not named: it may be another agent's.
            raise BadRequest(f"subaccount {manifest['subaccount']} is another strategy's")
        if existing is None:
            owned = sum(s.agent == agent for s in self._tables.strategies())
            if owned >= self._max_strategies:
                raise Forbidden(
                    f"this agent has {self._max_strategies} strategies, the most it may; "
                    "ask a human to raise AGENT_MAX_STRATEGIES"
                )
        h = manifest_hash(manifest)
        if self._tables.manifest(h) is None:
            self._room(agent)
        last = existing.approved_hash if existing is not None else None
        reason = previous_problem(manifest, last)
        if reason is not None:
            raise BadRequest(f"previous: {reason}")
        reason = risk_file_problem(manifest["risk"])
        if reason is not None:
            raise BadRequest(reason)
        settings = payload.get("settings")
        if manifest["mode"] == "hosted":
            if not self._tables.submitted("code_bundle", manifest["code"]["hash"], agent):
                raise BadRequest("code: submit the code bundle first")
            if settings is not None:
                problems = settings_problems(settings)
                if problems:
                    raise BadRequest(problems[0])
                if body_hash(settings) != manifest["settings_hash"]:
                    raise BadRequest("settings: do not hash to settings_hash")
                self._tables.insert_content("settings", manifest["settings_hash"], settings, agent)
            elif not self._tables.submitted("settings", manifest["settings_hash"], agent):
                raise BadRequest("settings: send the settings with the manifest")
        elif settings is not None:
            raise BadRequest("settings: a remote strategy has none")
        if existing is None:
            self._tables.create_agent_strategy(sid, manifest["subaccount"], agent)
            created = self.strategy(sid)
            if created is None or created.agent != agent:
                raise Forbidden(f"strategy id {sid} is taken")
        self._tables.insert_manifest(h, sid, manifest, agent)
        return {"hash": h}

    def request_enable(self, agent: str, payload: Any) -> dict[str, Any]:
        """Ask a human to look at a manifest; this enables nothing."""
        if not isinstance(payload, dict):
            raise BadRequest("expected an object")
        sid, h = payload.get("strategy"), payload.get("manifest")
        if not isinstance(sid, str) or not STRATEGY_ID.match(sid) or not isinstance(h, str):
            raise BadRequest("expected strategy and manifest")
        s = self.owned(sid, agent)
        stored = self._tables.manifest(_hash(h))
        if stored is None or stored.strategy != s.id:
            raise NotFound(h)
        reason = previous_problem(stored.body, s.approved_hash)
        if reason is not None:
            raise BadRequest(f"previous: {reason}")
        self._tables.insert_enable_request(s.id, h, agent)
        return {"strategy": s.id, "manifest": h}
