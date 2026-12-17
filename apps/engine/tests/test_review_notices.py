"""An agent's request for review reaches the human on Telegram, once, with the console's link.

The console writes the request (`enable_requests`); the supervisor tells the human, naming the
strategy by its newest version's title and the version by its number. The same behaviour
against PostgreSQL, with each role's grants, is in `test_databases_pg.py`.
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
        "title": "30 日均线卖期权",
        "description": "Sells one call near the 30-day average.",
    } | over


class MainDb:
    """The rows the console writes and the supervisor's cursor, as the main database keeps them."""

    def __init__(self) -> None:
        self.manifests: dict[str, Any] = {}
        self.requests: list[EnableRequest] = []
        self.approved_hash: str | None = None
        self.cursor = 0

    def submit(self, body: dict[str, Any]) -> str:
        h = body_hash(body)
        self.manifests.setdefault(h, body)
        return h

    def request(self, body: dict[str, Any], by: str = AGENT, name: str | None = "claude") -> str:
        h = self.submit(body)
        pos = len(self.requests) + 1
        self.requests.append(EnableRequest(pos, body["id"], h, by, name))
        return h

    def manifest(self, hash_: str) -> Any:
        return self.manifests.get(hash_)

    def bundle(self, hash_: str) -> Any:
        return None

    def versions(self, strategy: str) -> list[str]:
        return [h for h, m in self.manifests.items() if m["id"] == strategy]

    def after_cursor(self, limit: int) -> list[EnableRequest]:
        return [r for r in self.requests if r.pos > self.cursor][:limit]

    def previous(self, strategy: str, pos: int) -> str | None:
        before = [r for r in self.requests if r.strategy == strategy and r.pos < pos]
        return before[-1].manifest if before else None

    def approved(self, strategy: str) -> str | None:
        return self.approved_hash

    def advance(self, pos: int) -> None:
        self.cursor = max(self.cursor, pos)


def supervisor(db: MainDb, sent: list[str], console: str | None = CONSOLE) -> ReviewNotices:
    return ReviewNotices(db, db, console_url(console), sent.append)


def test_a_review_request_sends_one_message_naming_the_strategy_version_and_agent() -> None:
    db, sent = MainDb(), []
    h = db.request(manifest())
    notices = supervisor(db, sent)
    notices.tick()
    notices.tick()
    assert sent == [f"30 日均线卖期权 v1 由 claude 提交，等你审核：{CONSOLE}/manifest/{h}"]


def test_a_newer_version_closes_the_waiting_one_and_says_so_first() -> None:
    db, sent = MainDb(), []
    db.request(manifest())
    db.request(manifest(description="Two weeks out."))
    supervisor(db, sent).tick()
    newest = db.request(manifest(title="30 日均线卖期权（小仓位）", description="Smaller."))
    sent.clear()
    supervisor(db, sent).tick()
    # Every message names the strategy by its newest title.
    assert sent == [
        "30 日均线卖期权（小仓位） v2 已被 v3 取代，不用处理。",
        f"30 日均线卖期权（小仓位） v3 由 claude 提交，等你审核：{CONSOLE}/manifest/{newest}",
    ]


def test_the_version_that_runs_is_not_called_closed_by_a_newer_one() -> None:
    db, sent = MainDb(), []
    db.approved_hash = db.request(manifest())
    supervisor(db, sent).tick()
    sent.clear()
    db.request(manifest(description="Two weeks out."))
    supervisor(db, sent).tick()
    assert len(sent) == 1 and sent[0].startswith("30 日均线卖期权 v2 由 claude 提交")


def test_a_request_for_a_version_already_overtaken_sends_nothing() -> None:
    db, sent = MainDb(), []
    old = manifest()
    db.submit(old)
    db.submit(manifest(description="Two weeks out."))
    db.request(old)
    supervisor(db, sent).tick()
    assert sent == []


def test_a_restarted_supervisor_does_not_send_a_request_again_but_sends_a_new_one() -> None:
    db, sent = MainDb(), []
    db.request(manifest())
    supervisor(db, sent).tick()
    db.approved_hash = db.requests[0].manifest
    newer = db.request(manifest(title="Sell a call"))
    restarted: list[str] = []
    supervisor(db, restarted).tick()
    assert len(sent) == 1
    assert restarted == [f"Sell a call v2 由 claude 提交，等你审核：{CONSOLE}/manifest/{newer}"]


def test_without_a_console_url_the_message_has_no_link() -> None:
    db, sent = MainDb(), []
    db.request(manifest())
    supervisor(db, sent, console=None).tick()
    assert sent == ["30 日均线卖期权 v1 由 claude 提交，等你审核。"]
    assert console_url("sunshine-console.fly.dev") is None
    assert console_url(f"{CONSOLE}/") == CONSOLE


def test_an_agent_the_console_has_no_name_for_is_named_by_its_id() -> None:
    db, sent = MainDb(), []
    db.request(manifest(), name=None)
    supervisor(db, sent).tick()
    assert sent[0].startswith("30 日均线卖期权 v1 由代理 agt_5736… 提交，等你审核：")


def test_a_version_started_from_a_template_is_named_as_the_humans_own() -> None:
    db, sent = MainDb(), []
    db.request(manifest(), by="human:u1", name=None)
    supervisor(db, sent).tick()
    assert sent[0].startswith("30 日均线卖期权 v1 从模板新建，等你审核：")


def test_an_agents_title_cannot_add_markup_or_a_line_of_its_own() -> None:
    db, sent = MainDb(), []
    db.request(manifest(title="<b>ok</b>\n签名机已停止"), name="<i>x</i>")
    supervisor(db, sent).tick()
    assert sent[0].startswith("&lt;b&gt;ok&lt;/b&gt; 签名机已停止 v1 由 &lt;i&gt;x&lt;/i&gt; 提交")
    assert "\n" not in sent[0]


def test_a_stored_manifest_that_does_not_match_its_hash_is_named_by_the_strategy_id() -> None:
    db, sent = MainDb(), []
    h = db.request(manifest())
    db.manifests[h] = manifest(title="changed after it was hashed")
    supervisor(db, sent).tick()
    assert sent == [f"SmaStrike-001 v1 由 claude 提交，等你审核：{CONSOLE}/manifest/{h}"]


def test_a_data_source_is_named_by_its_title_as_a_strategy_is() -> None:
    db, sent = MainDb(), []
    source = {
        "version": 1,
        "type": "source_manifest",
        "id": "Collar-001",
        "title": "领口提示",
        "description": "每天读一次，只提示，不下单。",
        "code": {"hash": "ab" * 32, "entry": "collar:Collar"},
        "run": {"every_secs": 300},
    }
    h = db.request(source)
    supervisor(db, sent).tick()
    assert sent == [f"领口提示 v1 由 claude 提交，等你审核：{CONSOLE}/manifest/{h}"]
