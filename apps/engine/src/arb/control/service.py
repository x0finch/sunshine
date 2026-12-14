from __future__ import annotations

import logging
import re
import secrets
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from decimal import Decimal
from html import escape

from arb.control.tunables import InvalidValue, Tunable, effective
from arb.control.types import Action, Button, ControlStore, Keyboard, Reply, Section, Status

log = logging.getLogger(__name__)

CONFIRM_TTL = timedelta(seconds=60)
STATE_NAMES = {"ACTIVE": "正常", "REDUCING": "只许平仓", "HALTED": "停机"}
NO_PERMISSION = "无权操作"
ADMIN_ONLY = "仅管理员可操作"
READ_COMMANDS = ("start", "status", "help")
READ_BUTTONS = ("open", "status", "view", "section", "ask")
EXPIRED = "按钮已过期，请重新发送 /status"
TAG = re.compile(r"<[^>]+>")
HELP_FOOTER = (
    "点 /status 下方的按钮即可操作。\n"
    "按钮里没有的数值：<code>/set 参数 数值</code>，例如 <code>/set leverage 1.2</code>\n"
    "恢复默认：<code>/reset 参数</code>\n"
    "解除停机只能在服务器上执行，不能在这里操作。"
)


@dataclass(frozen=True, slots=True)
class StrategyControl:
    """What a strategy exposes to the operator. Registering one is all a new strategy needs."""

    name: str
    title: str
    tunables: tuple[Tunable, ...]
    defaults: Mapping[str, Decimal]
    # Hard ceilings from the risk limits; an operator can never set past them.
    caps: Mapping[str, Decimal]
    validate: Callable[[Mapping[str, Decimal]], None]

    def tunable(self, key: str) -> Tunable | None:
        return next((t for t in self.tunables if t.key == key), None)


@dataclass(frozen=True, slots=True)
class _Outcome:
    """The result of one operator request, before it is shaped for a command or a button."""

    ok: bool
    text: str
    strategy: str = ""
    ask: Reply | None = None


@dataclass(frozen=True, slots=True)
class _HeldAction:
    user: str
    verb: str
    strategy: str
    title: str


# What a held pause, resume or close does, in the words of its notices.
_HELD_WORDS = {"pause": "暂停开仓", "resume": "恢复开仓", "close": "平仓并暂停开仓"}


def _timer(seconds: float, fire: Callable[[], None]) -> Callable[[], None]:
    """Runs `fire` after `seconds` on its own thread; returns a cancel."""
    timer = threading.Timer(seconds, fire)
    timer.daemon = True
    timer.start()
    return timer.cancel


class HeldActions:
    """Pauses, resumes and closes from the chat in their hold (#72), with their cancels.

    Shared by the services the operator bot rebuilds as strategies come and go, so that an
    undo button pressed after a rebuild still finds its action.
    """

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.actions: dict[str, tuple[_HeldAction, Callable[[], None]]] = {}


@dataclass(frozen=True, slots=True)
class _Pending:
    user_id: int
    verb: str
    args: tuple[str, ...]
    expires: datetime


class ControlService:
    """Operator commands, independent of any chat platform.

    Rules it enforces: only listed operators; a change that adds risk needs a second
    press; nothing can exceed a risk cap; and it only ever loosens what an operator
    tightened here (a pause), never a halt raised by the risk layer.
    """

    def __init__(
        self,
        strategies: list[StrategyControl],
        store: ControlStore,
        admins: frozenset[int],
        status: Callable[[], Status | None],
        enqueue: Callable[[Action], None],
        now: Callable[[], datetime],
        boot: str | None = None,
        viewer_chats: frozenset[int] = frozenset(),
        sections: Sequence[Section] = (),
        hold: timedelta = timedelta(0),
        held: HeldActions | None = None,
        notify: Callable[[str], None] | None = None,
        schedule: Callable[[float, Callable[[], None]], Callable[[], None]] = _timer,
    ) -> None:
        self._strategies = {s.name: s for s in strategies}
        self._store = store
        self._admins = admins
        self._read_only = not admins
        # Chats whose members may look but not touch: they already see the notifications.
        self._viewer_chats = viewer_chats
        self._status = status
        # Advisors and the like: one line each on the overview, a page each behind a button.
        self._sections = {section.key: section for section in sections}
        self._enqueue = enqueue
        self._now = now
        # Buttons from before a restart carry an old value and are refused.
        self._boot = boot or secrets.token_hex(2)
        self._pending: dict[str, _Pending] = {}
        self._snapshots: dict[str, dict[str, Decimal]] = {}
        self._lock = threading.Lock()
        # Pause, resume and close wait out the approval hold and can be undone meanwhile, as
        # from the console (#72). No hold: they act at once.
        self._hold = hold
        self._held = held or HeldActions()
        self._notify = notify or (lambda _text: None)
        self._schedule = schedule

    # -- read side, used by the trading thread -----------------------------------------

    def params(self, strategy: str) -> dict[str, Decimal]:
        control = self._strategies[strategy]
        with self._lock:
            overrides = self._store.param_overrides().get(strategy, {})
        values = effective(control.tunables, control.defaults, overrides)
        for key, cap in control.caps.items():
            if key in values:
                values[key] = min(values[key], cap)
        return values

    def snapshot(self, strategy: str) -> dict[str, Decimal]:
        """The values a decision is about to run with; kept so an open can record them."""
        values = self.params(strategy)
        with self._lock:
            self._snapshots[strategy] = values
        return values

    def record_open(self, strategy: str) -> None:
        """Remember what the new position was opened with, to show pending changes later."""
        control = self._strategies[strategy]
        with self._lock:
            values = self._snapshots.get(strategy)
        if values is None:
            values = self.params(strategy)
        self._store.set_open_params(
            strategy, {t.key: t.show(values[t.key]) for t in control.tunables}
        )

    def describe_used(self, strategy: str) -> str:
        """One line for the decision notice: the parameter values this open ran with."""
        control = self._strategies[strategy]
        with self._lock:
            values = self._snapshots.get(strategy)
        if values is None:
            values = self.params(strategy)
        return " · ".join(
            f"{t.label} <code>{t.show(values[t.key])}</code>" for t in control.tunables
        )

    def is_paused(self, strategy: str) -> bool:
        with self._lock:
            return strategy in self._store.paused()

    # -- entry points ------------------------------------------------------------------

    def handle_command(
        self, user_id: int, user: str, text: str, chat_id: int | None = None
    ) -> Reply | None:
        """A typed command. Strangers get no answer at all, to keep group chats quiet."""
        admin = user_id in self._admins
        if not admin and chat_id not in self._viewer_chats:
            return None
        parts = text.strip().split()
        verb = parts[0].lstrip("/").split("@")[0].lower()
        args = tuple(parts[1:])
        if not admin and verb not in READ_COMMANDS:
            return Reply(text=f"{ADMIN_ONLY}。")
        if verb in ("start", "status"):
            return self._home()
        if verb == "help":
            return self._help()
        if verb not in ("set", "reset", "pause", "resume", "close", "halt"):
            return Reply(text="不认识这个指令。发送 /help 查看可用操作。")
        outcome = self._dispatch(user_id, user, verb, args, confirmed=False)
        if outcome.ask is not None:
            return outcome.ask
        return Reply(text=f"{'✅' if outcome.ok else '⚠️ 未修改：'}{outcome.text}")

    def handle_button(
        self, user_id: int, user: str, data: str, chat_id: int | None = None
    ) -> Reply:
        admin = user_id in self._admins
        if not admin and chat_id not in self._viewer_chats:
            return Reply(notice=NO_PERMISSION)
        boot, _, rest = data.partition("|")
        if boot != self._boot or not rest:
            return Reply(notice=EXPIRED, alert=True)
        verb, *args = rest.split("|")
        if not admin and verb not in READ_BUTTONS:
            return Reply(notice=ADMIN_ONLY)
        if verb == "open":
            # Pressed under a notification: answer below it, leave the notification intact.
            return self._home()
        if verb == "status":
            return replace(self._home(), edit=True, notice="已刷新")
        if verb == "view":
            control = self._strategies.get(args[0]) if args else None
            if control is None:
                return Reply(notice=EXPIRED, alert=True)
            return replace(self._detail(control), edit=True, notice="已刷新")
        if verb == "section":
            section = self._sections.get(args[0]) if args else None
            if section is None:
                return Reply(notice=EXPIRED, alert=True)
            return replace(self._section(section), edit=True, notice="已刷新")
        if verb == "ask":
            section = self._sections.get(args[0]) if args else None
            tools = {t.key: t for t in section.tools} if section else {}
            tool = tools.get(args[1]) if len(args) > 1 else None
            if tool is None:
                return Reply(notice=EXPIRED, alert=True)
            # A new message under the page: the answer is long and worth keeping.
            return Reply(text=tool.answer(), buttons=self.keyboard(), notice="已计算")
        if verb in ("ok", "no"):
            return self._resolve(user_id, user, verb, args[0] if args else "")
        if verb == "undo":
            return self._undo(user, args[0] if args else "")
        outcome = self._dispatch(user_id, user, verb, tuple(args), confirmed=False)
        if outcome.ask is not None:
            return outcome.ask
        plain = TAG.sub("", outcome.text)
        if not outcome.ok:
            return Reply(notice=plain, alert=True)
        return replace(self._page_after(outcome), edit=True, notice=plain[:190])

    def keyboard(self) -> Keyboard:
        """The single button placed under notifications; the pages hold the real controls."""
        label = "📊 查看状态" if self._read_only else "📊 查看状态与操作"
        return ((self._button(label, "open"),),)

    # -- commands ----------------------------------------------------------------------

    def _button(self, text: str, *parts: str) -> Button:
        return Button(text, "|".join((self._boot, *parts)))

    def _page(self, lines: list[str], rows: list[tuple[Button, ...]]) -> Reply:
        """With no operator at all, a page offers only what a viewer can press."""
        if self._read_only:
            allowed = tuple(f"{self._boot}|{verb}" for verb in READ_BUTTONS)
            kept = [tuple(b for b in row if b.data.startswith(allowed)) for row in rows]
            rows = [row for row in kept if row]
        return Reply(text="\n".join(lines), buttons=tuple(rows))

    def _pick(self, args: tuple[str, ...]) -> tuple[StrategyControl | None, tuple[str, ...]]:
        """The strategy name is optional while there is only one strategy."""
        if args and args[0] in self._strategies:
            return self._strategies[args[0]], args[1:]
        if len(self._strategies) == 1:
            return next(iter(self._strategies.values())), args
        return None, args

    def _dispatch(
        self, user_id: int, user: str, verb: str, args: tuple[str, ...], confirmed: bool
    ) -> _Outcome:
        if verb == "halt":
            if not confirmed:
                return self._ask(
                    user_id, verb, args, "停止全部交易并撤掉挂单？恢复只能在服务器上操作。"
                )
            self._enqueue(Action("halt"))
            return self._done(user, "halt", "已发出停机指令。")
        control, rest = self._pick(args)
        if control is None:
            return _Outcome(False, f"请指明策略：{escape('、'.join(self._strategies))}")
        name, title = control.name, control.title
        if verb == "close" and not confirmed:
            return self._ask(user_id, verb, (name,), f"{title}：立刻买回全部持仓，并暂停开仓？")
        if verb in _HELD_WORDS:
            action = _HeldAction(user, verb, name, title)
            if self._hold > timedelta(0):
                return self._hold_action(action)
            return _Outcome(True, self._apply(action), name)
        if verb in ("set", "reset"):
            return self._change(user_id, user, control, verb, rest, confirmed)
        return _Outcome(False, "未知操作")

    def _change(
        self,
        user_id: int,
        user: str,
        control: StrategyControl,
        verb: str,
        args: tuple[str, ...],
        confirmed: bool,
    ) -> _Outcome:
        if len(args) != (2 if verb == "set" else 1):
            usage = "/set 参数 数值" if verb == "set" else "/reset 参数"
            return _Outcome(False, f"用法：<code>{usage}</code>。发送 /help 查看参数。")
        tunable = control.tunable(args[0])
        if tunable is None:
            return _Outcome(False, f"没有这个参数：{escape(args[0])}。发送 /help 查看参数。")
        current = self.params(control.name)
        old = current[tunable.key]
        try:
            new = tunable.parse(args[1]) if verb == "set" else control.defaults[tunable.key]
            cap = control.caps.get(tunable.key)
            if cap is not None and new > cap:
                raise InvalidValue(f"{tunable.label}不能超过风控上限 {tunable.show(cap)}")
            control.validate(current | {tunable.key: new})
        except InvalidValue as exc:
            return _Outcome(False, escape(str(exc)), control.name)
        if new == old and verb == "set":
            return _Outcome(False, f"{tunable.label}已经是 {tunable.show(new)}。", control.name)
        change = f"{tunable.label} {tunable.show(old)} → <b>{tunable.show(new)}</b>"
        if tunable.adds_risk(old, new) and not confirmed:
            return self._ask(
                user_id,
                verb,
                (control.name, *args),
                f"{control.title}：{change}，风险会增加。确认修改？",
            )
        self._store.set_param_override(
            control.name, tunable.key, tunable.show(new) if verb == "set" else None
        )
        return self._done(
            user,
            f"{verb} {control.name} {' '.join(args)}",
            f"{control.title}：{change}。下次开仓生效，现有持仓不变。",
            control.name,
        )

    # -- the hold (#72) ----------------------------------------------------------------

    def _hold_action(self, action: _HeldAction) -> _Outcome:
        token = secrets.token_hex(4)
        seconds = int(self._hold.total_seconds())
        with self._held.lock:
            cancel = self._schedule(seconds, lambda: self._fire(token))
            self._held.actions[token] = (action, cancel)
        self._store.record_control(
            self._now(), action.user, f"{action.verb} {action.strategy}", "held"
        )
        words = _HELD_WORDS[action.verb]
        reply = Reply(
            text=f"⏳ {escape(action.title)}：{seconds} 秒后{words}，之前可以撤销。",
            buttons=((self._button("↩️ 撤销", "undo", token),),),
            notice=f"{seconds} 秒后{words}",
        )
        return _Outcome(True, "", action.strategy, ask=reply)

    def _fire(self, token: str) -> None:
        with self._held.lock:
            entry = self._held.actions.pop(token, None)
        if entry is None:
            return
        action = entry[0]
        try:
            text = self._apply(action)
        except Exception as error:
            # The timer's thread has nobody to show the failure to: the operator is told here.
            log.exception(f"telegram {action.verb} {action.strategy}: could not be carried out")
            words = _HELD_WORDS[action.verb]
            self._notify(f"⚠️ {escape(action.title)}：{words}未能执行：{escape(str(error))}")
            return
        self._notify(f"✅ {text}")

    def _apply(self, action: _HeldAction) -> str:
        name, title = action.strategy, escape(action.title)
        if action.verb == "pause":
            self._store.set_paused(name, True)
            text = f"{title}：已暂停开仓，现有持仓不受影响。"
        elif action.verb == "resume":
            self._store.set_paused(name, False)
            text = f"{title}：已恢复开仓，下次决策生效。"
        else:
            self._store.set_paused(name, True)
            self._enqueue(Action("close", name))
            text = f"{title}：已发出平仓指令，并暂停开仓。"
        self._done(action.user, f"{action.verb} {name}", text, name)
        return text

    def _undo(self, user: str, token: str) -> Reply:
        """Any operator may undo an action in its hold: an undo only keeps things as they were."""
        with self._held.lock:
            entry = self._held.actions.pop(token, None)
        if entry is None:
            return Reply(notice="已生效或已撤销", alert=True)
        action, cancel = entry
        cancel()
        self._store.record_control(
            self._now(), user, f"undo {action.verb} {action.strategy}", "undone"
        )
        words = _HELD_WORDS[action.verb]
        return Reply(
            text=f"↩️ {escape(action.title)}：已撤销{words}，没有改变。", edit=True, notice="已撤销"
        )

    # -- confirmation ------------------------------------------------------------------

    def _ask(self, user_id: int, verb: str, args: tuple[str, ...], question: str) -> _Outcome:
        token = secrets.token_hex(4)
        with self._lock:
            self._pending[token] = _Pending(user_id, verb, args, self._now() + CONFIRM_TTL)
        reply = Reply(
            text=f"❓ {question}\n（{int(CONFIRM_TTL.total_seconds())} 秒内有效）",
            buttons=((self._button("✅ 确认", "ok", token), self._button("取消", "no", token)),),
            notice="请确认",
        )
        return _Outcome(True, "", ask=reply)

    def _resolve(self, user_id: int, user: str, verb: str, token: str) -> Reply:
        with self._lock:
            pending = self._pending.get(token)
            # Only the person who asked may answer, so a stranger's press leaves it open.
            if pending is not None and pending.user_id == user_id:
                del self._pending[token]
        if pending is None:
            return Reply(notice="确认已过期，请重新操作", alert=True)
        if pending.user_id != user_id:
            return Reply(notice=NO_PERMISSION)
        if pending.expires < self._now():
            return Reply(text="⌛ 确认已过期，未执行。", edit=True, notice="确认已过期，请重新操作")
        if verb == "no":
            return Reply(text="已取消。", edit=True, notice="已取消")
        outcome = self._dispatch(user_id, user, pending.verb, pending.args, confirmed=True)
        if outcome.ask is not None:
            # A confirmed close in its hold: the question turns into the countdown and its undo.
            return replace(outcome.ask, edit=True)
        mark = "✅" if outcome.ok else "⚠️ 未修改："
        # The question turns into its own result, so the chat keeps one line per action.
        return Reply(text=f"{mark}{outcome.text}", edit=True, notice="已执行" if outcome.ok else "")

    def _done(self, user: str, command: str, text: str, strategy: str = "") -> _Outcome:
        self._store.record_control(self._now(), user, command, "applied")
        return _Outcome(True, text, strategy)

    # -- pages -------------------------------------------------------------------------

    def _home(self) -> Reply:
        """One strategy: straight to its page. Several: an overview with a button each."""
        if len(self._strategies) == 1 and not self._sections:
            return self._detail(next(iter(self._strategies.values())))
        return self._overview()

    def _page_after(self, outcome: _Outcome) -> Reply:
        control = self._strategies.get(outcome.strategy)
        return self._detail(control) if control is not None else self._home()

    def _account_lines(self, status: Status | None) -> list[str]:
        title = "<b>📊 当前状态</b>"
        if status is None:
            return [title, "程序刚启动，账户数据还没读到，请稍后点刷新。"]
        if status.dry_run:
            title += "（演练，不下单）"
        state = STATE_NAMES.get(status.trading_state, status.trading_state)
        if status.accounts:
            # Each strategy's own account is on its line; this is the state for them all, if
            # the node keeps one (the supervisor's bot does not, #86).
            if not state:
                return [title]
            return [title, f"<blockquote>全部策略：<b>{state}</b></blockquote>"]
        equity = "—" if status.equity is None else f"{status.equity:.5f}"
        margin = "—" if status.margin_ratio is None else f"{status.margin_ratio:.2f}"
        box = (
            f"交易状态：<b>{state}</b>\n"
            f"权益：<code>{equity}</code> BTC　保证金率：<code>{margin}</code>"
        )
        return [title, f"<blockquote>{box}</blockquote>"]

    def _overview(self) -> Reply:
        status = self._status()
        paused = self._store.paused()
        lines = [*self._account_lines(status), ""]
        for control in self._strategies.values():
            running = "⏸ 已暂停" if control.name in paused else "运行中"
            held = (status.positions.get(control.name) if status else None) or "无持仓"
            lines.append(f"⚙️ <b>{escape(control.title)}</b> · {running} · {held}")
            if status is not None and control.name in status.accounts:
                lines.append(f"<blockquote>{status.accounts[control.name]}</blockquote>")
        if self._sections:
            lines.append("")
            lines += [section.summary() for section in self._sections.values()]
        names = [self._button(c.title, "view", c.name) for c in self._strategies.values()]
        names += [self._button(s.title, "section", s.key) for s in self._sections.values()]
        rows = [tuple(names[i : i + 2]) for i in range(0, len(names), 2)]
        rows.append((self._button("🔄 刷新", "status"), self._button("🛑 全部停机", "halt")))
        return self._page(lines, rows)

    def _section(self, section: Section) -> Reply:
        rows: list[tuple[Button, ...]] = []
        if section.tools:
            rows.append(
                tuple(self._button(t.label, "ask", section.key, t.key) for t in section.tools)
            )
        rows.append(
            (self._button("← 返回", "status"), self._button("🔄 刷新", "section", section.key))
        )
        return self._page(section.lines(), rows)

    def _detail(self, control: StrategyControl) -> Reply:
        status = self._status()
        single = len(self._strategies) == 1 and not self._sections
        paused = control.name in self._store.paused()
        held = status.positions.get(control.name) if status else None
        used = self._store.open_params().get(control.name, {}) if held else {}
        lines = [
            *self._account_lines(status),
            "",
            f"⚙️ <b>{escape(control.title)}</b> · {'⏸ 已暂停开仓' if paused else '运行中'}",
            "",
        ]
        if status is not None and control.name in status.accounts:
            lines += [f"<blockquote>{status.accounts[control.name]}</blockquote>", ""]
        if held:
            box = [held, *(status.notes.get(control.name, ()) if status else ())]
            if used:
                box.append(
                    " · ".join(
                        f"{t.label} {escape(used[t.key])}"
                        for t in control.tunables
                        if t.key in used
                    )
                )
            lines += [
                "📦 <b>当前持仓</b>（按开仓时的参数）",
                "<blockquote>" + "\n".join(box) + "</blockquote>",
            ]
        else:
            lines.append("📦 <b>当前持仓</b>：无")
        settings: list[str] = []
        values = self.params(control.name)
        for tunable in control.tunables:
            cap = control.caps.get(tunable.key)
            suffix = f"（上限 {tunable.show(cap)}）" if cap is not None else ""
            shown = tunable.show(values[tunable.key])
            # Only a recorded value can differ; a position opened before values were
            # recorded shows no marker rather than a guess.
            pending = " ← 与当前持仓不同" if used.get(tunable.key, shown) != shown else ""
            settings.append(f"{tunable.label}：<code>{shown}</code>{suffix}{pending}")
        if settings:
            lines += [
                "",
                "🎛 <b>下次开仓</b>",
                "<blockquote>" + "\n".join(settings) + "</blockquote>",
            ]

        rows: list[tuple[Button, ...]] = [
            tuple(
                self._button(f"{tunable.label} {choice}", "set", control.name, tunable.key, choice)
                for choice in tunable.choices
            )
            for tunable in control.tunables
            if tunable.choices
        ]
        toggle = (
            self._button("▶️ 恢复开仓", "resume", control.name)
            if paused
            else self._button("⏸ 暂停开仓", "pause", control.name)
        )
        rows.append((toggle, self._button("🚪 立刻平仓", "close", control.name)))
        refresh = self._button("🔄 刷新", "view", control.name)
        if single:
            rows.append((refresh, self._button("🛑 全部停机", "halt")))
        else:
            rows.append((self._button("← 返回", "status"), refresh))
        return self._page(lines, rows)

    def _help(self) -> Reply:
        lines = ["<b>📖 可用操作</b>", "/status 查看状态并显示操作按钮", ""]
        for control in self._strategies.values():
            lines.append(f"<b>{escape(control.title)}</b>（<code>{control.name}</code>）可调参数：")
            for tunable in control.tunables:
                low, high = tunable.show(tunable.minimum), tunable.show(tunable.maximum)
                lines.append(f"<code>{tunable.key}</code> {tunable.label}，{low} 到 {high}")
            lines.append("")
        lines.append(HELP_FOOTER)
        return Reply(text="\n".join(lines))
