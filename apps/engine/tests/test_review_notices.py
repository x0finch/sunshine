"""An agent's request for review reaches the human on Telegram, once, with the console's link.

The console writes the request (`enable_requests`); the supervisor tells the human. The same
behaviour against PostgreSQL, with each role's grants, is in `test_databases_pg.py`.
"""

from __future__ import annotations

from typing import Any

from arb.items.codec import body_hash
from arb.supervisor.reviews import EnableRequest, ReviewNotices, console_url

CONSOLE = "https://sunshine-console.fly.dev"
AGENT = "agt_5736a1b2c3d4e5f6a7b8c9d0"


def manifest(**over: Any) -> dict[str, Any]:
    return {
        "version": 2,
        "type": "strategy_manifest",
        "id": "SmaStrike-001",
        "title": "卖出期权 · 30 日均线行权价",
        "description": "Sells one call near the 30-day average.",
    } | over


class MainDb:
    """The rows the console writes and the supervisor's cursor, as the main database keeps them."""

    def __init__(self) -> None:
        self.manifests: dict[str, Any] = {}
        self.requests: list[EnableRequest] = []
        self.cursor = 0

    def request(self, body: dict[str, Any], by: str = AGENT) -> str:
        h = body_hash(body)
        self.manifests[h] = body
        self.requests.append(EnableRequest(len(self.requests) + 1, body["id"], h, by))
        return h

    def manifest(self, hash_: str) -> Any:
        return self.manifests.get(hash_)

    def bundle(self, hash_: str) -> Any:
        return None

    def after_cursor(self, limit: int) -> list[EnableRequest]:
        return [r for r in self.requests if r.pos > self.cursor][:limit]

    def advance(self, pos: int) -> None:
        self.cursor = max(self.cursor, pos)


def supervisor(db: MainDb, sent: list[str], console: str | None = CONSOLE) -> ReviewNotices:
    return ReviewNotices(db, db, console_url(console), sent.append)


def test_a_review_request_sends_one_message_naming_the_strategy_with_its_review_link() -> None:
    db, sent = MainDb(), []
    h = db.request(manifest())
    notices = supervisor(db, sent)
    notices.tick()
    notices.tick()
    assert sent == [
        f"SmaStrike-001（卖出期权 · 30 日均线行权价）由代理 agt_5736… 提交，等你审核："
        f"{CONSOLE}/manifest/{h}"
    ]


def test_a_restarted_supervisor_does_not_send_a_request_again_but_sends_a_new_one() -> None:
    db, sent = MainDb(), []
    db.request(manifest())
    supervisor(db, sent).tick()
    newer = db.request(manifest(title="Sell a call"))
    restarted: list[str] = []
    supervisor(db, restarted).tick()
    assert len(sent) == 1
    assert restarted == [
        f"SmaStrike-001（Sell a call）由代理 agt_5736… 提交，等你审核：{CONSOLE}/manifest/{newer}"
    ]


def test_without_a_console_url_the_message_has_no_link() -> None:
    db, sent = MainDb(), []
    db.request(manifest())
    supervisor(db, sent, console=None).tick()
    assert sent == ["SmaStrike-001（卖出期权 · 30 日均线行权价）由代理 agt_5736… 提交，等你审核。"]
    assert console_url("sunshine-console.fly.dev") is None
    assert console_url(f"{CONSOLE}/") == CONSOLE


def test_a_version_started_from_a_template_is_named_as_the_humans_own() -> None:
    db, sent = MainDb(), []
    db.request(manifest(), by="human:u1")
    supervisor(db, sent).tick()
    assert sent[0].startswith("SmaStrike-001（卖出期权 · 30 日均线行权价）从模板新建，等你审核：")


def test_an_agents_title_cannot_add_markup_or_a_line_of_its_own() -> None:
    db, sent = MainDb(), []
    db.request(manifest(title="<b>ok</b>\n签名机已停止"))
    supervisor(db, sent).tick()
    assert "（&lt;b&gt;ok&lt;/b&gt; 签名机已停止）" in sent[0]
    assert "\n" not in sent[0]


def test_a_stored_manifest_that_does_not_match_its_hash_is_named_without_its_title() -> None:
    db, sent = MainDb(), []
    h = db.request(manifest())
    db.manifests[h] = manifest(title="changed after it was hashed")
    supervisor(db, sent).tick()
    assert sent == [f"SmaStrike-001 由代理 agt_5736… 提交，等你审核：{CONSOLE}/manifest/{h}"]
