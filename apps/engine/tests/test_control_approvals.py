from __future__ import annotations

import copy
import json
import urllib.error
import urllib.request
from collections.abc import Iterator, Mapping
from pathlib import Path
from typing import Any

import pytest

from arb.control.approvals import ApprovalService, Pending, serve

TOKEN = "t" * 40
ITEM = "a" * 64
ASSERTION = {
    "credentialId": "cred",
    "authenticatorData": "auth",
    "clientDataJson": "client",
    "signature": "sig",
}


class FakeTables:
    def __init__(self) -> None:
        self.items = [Pending(ITEM, {"strategy": "s"}, "2026-12-08T09:00:00+00:00")]
        self.approvals: list[tuple[str, dict[str, str]]] = []
        self.keys: list[tuple[str, str]] = []
        self.registrations: list[str] = []

    def pending(self) -> list[Pending]:
        return list(self.items)

    def insert_approval(self, item: str, assertion: Mapping[str, str]) -> None:
        self.approvals.append((item, dict(assertion)))

    def insert_key_request(
        self,
        request_id: str,
        role: str,
        recipient: str,
        body: Mapping[str, Any],
        envelope: Mapping[str, Any],
        assertion: Mapping[str, str],
    ) -> None:
        self.keys.append((role, recipient))

    def insert_registration(
        self, registration_id: str, body: Mapping[str, Any], assertion: Mapping[str, str]
    ) -> None:
        self.registrations.append(registration_id)


@pytest.fixture
def api() -> Iterator[tuple[str, FakeTables]]:
    tables = FakeTables()
    server = serve(ApprovalService(tables), TOKEN, "127.0.0.1", 0)
    yield f"http://127.0.0.1:{server.server_address[1]}", tables
    server.shutdown()


def call(url: str, token: str | None = TOKEN, body: Any = None) -> tuple[int, Any]:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    if token is not None:
        req.add_header("authorization", f"Bearer {token}")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=5) as r:
            raw = r.read()
            return r.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"null")


def test_refuses_a_missing_or_wrong_token(api: tuple[str, FakeTables]) -> None:
    base, _ = api
    assert call(f"{base}/v1/items/pending", token=None)[0] == 401
    assert call(f"{base}/v1/items/pending", token="x" * 40)[0] == 401


def test_lists_and_fetches_pending_items(api: tuple[str, FakeTables]) -> None:
    base, _ = api
    status, items = call(f"{base}/v1/items/pending")
    assert status == 200 and [i["id"] for i in items] == [ITEM]
    assert call(f"{base}/v1/items/pending/{ITEM}")[1]["body"] == {"strategy": "s"}
    assert call(f"{base}/v1/items/pending/{'b' * 64}")[0] == 404
    assert call(f"{base}/v1/items/pending/not-an-id")[0] == 400


def test_records_an_approval_for_a_pending_item(api: tuple[str, FakeTables]) -> None:
    base, tables = api
    status, _ = call(f"{base}/v1/approvals", body={"item": ITEM, "assertion": ASSERTION})
    assert status == 204
    assert tables.approvals == [(ITEM, ASSERTION)]


def test_refuses_approvals_for_items_not_pending(api: tuple[str, FakeTables]) -> None:
    base, tables = api
    body = {"item": "b" * 64, "assertion": ASSERTION}
    assert call(f"{base}/v1/approvals", body=body)[0] == 404
    assert tables.approvals == []


@pytest.mark.parametrize(
    "body",
    [
        {"item": ITEM},
        {"item": ITEM, "assertion": {**ASSERTION, "signature": ""}},
        {"item": ITEM, "assertion": {**ASSERTION, "signature": 3}},
        {"item": "short", "assertion": ASSERTION},
        [1, 2],
    ],
)
def test_refuses_malformed_approvals(api: tuple[str, FakeTables], body: Any) -> None:
    base, tables = api
    assert call(f"{base}/v1/approvals", body=body)[0] == 400
    assert tables.approvals == []


def test_refuses_a_short_token() -> None:
    with pytest.raises(ValueError):
        serve(ApprovalService(FakeTables()), "short", "127.0.0.1", 0)


VECTOR = json.loads(
    (Path(__file__).resolve().parents[3] / "contracts" / "vectors" / "key_intake.json").read_text()
)


def test_passes_a_key_request_on_to_each_recipient(api: tuple[str, FakeTables]) -> None:
    base, tables = api
    body = {"request": VECTOR["request"], "assertion": ASSERTION}
    assert call(f"{base}/v1/keys", body=body)[0] == 204
    assert sorted(tables.keys) == [("read", "supervisor"), ("trade", "signer")]


def test_refuses_a_key_request_whose_envelope_was_swapped(api: tuple[str, FakeTables]) -> None:
    base, tables = api
    request = copy.deepcopy(VECTOR["request"])
    request["envelopes"]["read"] = request["envelopes"]["trade"] | {"recipient": "supervisor"}
    assert call(f"{base}/v1/keys", body={"request": request, "assertion": ASSERTION})[0] == 400
    request = copy.deepcopy(VECTOR["request"])
    request["body"]["subaccount"] = "other"
    assert call(f"{base}/v1/keys", body={"request": request, "assertion": ASSERTION})[0] == 400
    assert tables.keys == []
