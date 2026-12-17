"""Chinese wording for the notifications the maintainer reads on Telegram.

The platform's own notices only: process exits, key checks, command delivery, reviews and
the warden's fills and refusals. Logs stay in English; this turns them into Chinese at the
edge. Anything unrecognised passes through as is.
"""

from __future__ import annotations

import re
from html import escape

INTENTS = {
    "BUY_OPEN": "买入开仓",
    "SELL_OPEN": "卖出开仓",
    "BUY_CLOSE": "买入平仓",
    "SELL_CLOSE": "卖出平仓",
}
SIDES = {"SELL": "卖出", "BUY": "买入"}
RULES = {"kill_switch": "总开关", "action": "操作"}

ENVS = {"demo": "模拟盘", "live": "实盘"}
HOLDERS = {"signer": "签名机", "supervisor": "进程管理器"}

_PATTERNS: list[tuple[str, str]] = [
    (r"TRADING_ENABLED is not true", "交易总开关未打开"),
]
_COMPILED = [(re.compile(pattern), replacement) for pattern, replacement in _PATTERNS]

# Why a contract check failed, as contracts/vectors and the three apps spell it. The hand-written
# ones are said in Chinese; a schema validator's own sentence passes through.
_PROBLEMS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^id: not the hash of the body$"), "编号不是内容的哈希"),
    (re.compile(r"^strategy: differs from the manifest's id$"), "策略名与策略描述里的不一致"),
    (re.compile(r"^keys: one key as both$"), "交易密钥和只读密钥是同一把"),
    (re.compile(r"^subaccount uid (\S+) belongs to (.+)$"), r"子账户 UID \1 已属于策略 \2"),
    (re.compile(r"^envelope: not the hash the body names$"), "密钥信封与请求写明的哈希不符"),
    (
        re.compile(r"^envelope: sealed to another recipient than the body names$"),
        "密钥信封的收件方与请求写明的不同",
    ),
    (
        re.compile(r"^key_id: not the hash of the API key in the envelope$"),
        "密钥编号不是信封里那把 API 密钥的哈希",
    ),
    (re.compile(r"^files: (\d+) bytes, more than (\d+)$"), r"代码共 \1 字节，超过上限 \2"),
    (re.compile(r"^command (\S+) is declared twice$"), r"命令 \1 声明了两次"),
    (
        re.compile(r"^command (\S+): current is none of its buttons$"),
        r"命令 \1 的当前值不是它的任何一个按钮",
    ),
]

# The reason a holder gives for each OKX answer that rules a key out, stored as the contract
# spells it (contracts/okx_key_errors.json) and said in Chinese here.
_KEY_REASONS = {
    "OKX blocked the key's account": "OKX 封禁了密钥所属的账户",
    "OKX says the key's account does not exist": "OKX 说密钥所属的账户不存在",
    "OKX froze the key": "OKX 冻结了这把密钥",
    "the key is not for this OKX environment (live or demo)": (
        "密钥不属于这个 OKX 环境（实盘或模拟盘）"
    ),
    "OKX says the key's passphrase is wrong": "OKX 说密钥的口令不对",
    "the key's IP whitelist does not admit this machine": "密钥的 IP 白名单不包含这台机器",
    "OKX does not know the key": "OKX 不认识这把密钥",
    "OKX says the key's secret does not sign": "OKX 说密钥的私钥签名无效",
    "OKX says the key does not exist": "OKX 说这把密钥不存在",
    "OKX says the key may not read its account": "OKX 说这把密钥无权读取账户",
}


def env(name: str) -> str:
    return ENVS.get(name, name)


def holder(name: str) -> str:
    return HOLDERS.get(name, name)


def problem(text: str) -> str:
    for pattern, said in _PROBLEMS:
        if pattern.match(text):
            return pattern.sub(said, text)
    return text


def key_reason(text: str) -> str:
    return _KEY_REASONS.get(text, text)


def rule(name: str) -> str:
    """The name of the check that refused an order, as the human reads it."""
    return RULES.get(name, name)


def translate(text: str) -> str:
    for pattern, replacement in _COMPILED:
        text = pattern.sub(replacement, text)
    return text


# The process manager (arb.supervisor) -------------------------------------------------


def press_held(strategy: str, text: str, code: str, seconds: int, noun: str = "策略") -> str:
    return (
        f"🎛️ 已收到命令「{escape(text)}」 {escape(strategy)}\n"
        f"请求 {code}，{seconds} 秒后交给{noun}，之前可在控制台撤销"
    )


def press_refused(strategy: str, text: str, refusal: str) -> str:
    return f"🎛️ 命令「{escape(text)}」被拒绝 {escape(strategy)}\n{escape(refusal)}"


def press_undone(strategy: str, text: str, code: str, noun: str = "策略") -> str:
    return f"↩️ 命令「{escape(text)}」已撤销 {escape(strategy)}\n请求 {code}，没有交给{noun}"


def press_done(strategy: str, text: str, code: str, noun: str = "策略") -> str:
    return f"🎛️ 命令「{escape(text)}」已交给{noun} {escape(strategy)}\n请求 {code}"


_SOURCE_ACTIONS = {"enable": "启用", "disable": "停用"}


def _source_asked(action: str, env_name: str | None = None) -> str:
    where = f"（{env(env_name)}）" if action == "enable" and env_name else ""
    return f"{_SOURCE_ACTIONS.get(action, action)}数据源{where}"


def source_enable_held(
    source: str, action: str, env_name: str | None, code: str, seconds: int
) -> str:
    return (
        f"🛰️ 已收到{_source_asked(action, env_name)} {escape(source)}\n"
        f"请求 {code}，{seconds} 秒后生效，之前可在控制台撤销"
    )


def source_enable_refused(source: str, action: str, refusal: str) -> str:
    return f"🛰️ {_source_asked(action)}被拒绝 {escape(source)}\n{escape(refusal)}"


def source_enable_undone(source: str, action: str, code: str) -> str:
    return f"↩️ {_source_asked(action)}已撤销 {escape(source)}\n请求 {code}，没有生效"


def source_enable_done(source: str, action: str, env_name: str | None, code: str) -> str:
    done = "已启用，开始读数据" if action == "enable" else "已停用，不再读数据"
    where = f"（{env(env_name)}）" if action == "enable" and env_name else ""
    return f"🛰️ 数据源 {escape(source)} {done}{where}\n请求 {code}"


# Why the key library would not let a read-only key serve (`ReadKeys.enable_refusal`), which
# says it in English for the log.
_READ_KEY: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^read key (\S+) is not in the library$"), r"只读密钥 \1 不在密钥库里"),
    (re.compile(r"^read key (\S+) serves (.+)$"), r"只读密钥 \1 正在给 \2 用"),
    (re.compile(r"^read key (\S+) does not open$"), r"只读密钥 \1 解不开"),
]
_READ_KEY_REFUSED = re.compile(r"^read key (\S+) refused: (.*)$")


def read_key_refusal(text: str) -> str:
    refused = _READ_KEY_REFUSED.match(text)
    if refused is not None:
        return f"只读密钥 {refused[1]} 被拒绝：{key_reason(refused[2])}"
    for pattern, said in _READ_KEY:
        if pattern.match(text):
            return pattern.sub(said, text)
    return text


_WHY = {"exited": "进程退出", "key_refused": "只读密钥被拒", "beat_lost": "心跳中断"}

# A transition's detail is stored and logged in English (`strategy_transitions.detail`); each
# part of one is said in Chinese here. What the system itself reported (an OSError) stays.
_DETAILS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(pattern), said)
    for pattern, said in [
        (r"^not started: ", "未启动："),
        (r"hosted mode refused: ", "本机不能隔离托管代码："),
        (r"remote host refused: ", "本机不能隔离远程策略的网络："),
        (r"^(\S+) exited with (-?\d+)$", r"\1 退出，退出码 \2"),
        (r"^last beat (\S+)$", r"最后一次心跳 \1"),
        (r"approved manifest (\S+ )?is not stored", "已批准的策略描述没有存档"),
        (
            r"the platform interface \((.+)\) is not installed beside the service's code",
            r"平台接口（\1）没有装在服务代码旁边",
        ),
        (
            r"(\S+) is installed with the service's code \((.+)\), so hiding it fails",
            r"\1 和服务代码装在一起（\2），无法对托管代码隐藏",
        ),
        (
            r"the supervisor is not root, so it cannot start a child under another uid",
            "进程管理器不是 root，不能以别的用户启动子进程",
        ),
        (r"this Python has no os\.unshare", "这个 Python 没有 os.unshare"),
        (r"cannot create a control group: ", "建不了控制组："),
        (r"a confined test child failed to start: ", "隔离测试子进程启动失败："),
        (r"cannot prepare the hosted directory: ", "准备不了托管目录："),
        (r"a confined test child failed: ", "隔离测试子进程失败："),
        (r"the confined test child kept another uid", "隔离测试子进程还保留着别的用户身份"),
        (r"the confined test child could gain privileges", "隔离测试子进程还能提权"),
        (r"the confined test child kept capabilities", "隔离测试子进程还保留着特权能力"),
        (r"the confined test child could see other processes", "隔离测试子进程能看到别的进程"),
        (
            r"the confined test child is not in its control group",
            "隔离测试子进程不在自己的控制组里",
        ),
        (
            r"the confined test child could not import the interface alone: ",
            "隔离测试子进程不能单独导入平台接口：",
        ),
        (
            r"a network namespace could not be made \(needs (\S+) and (\S+)\)",
            r"建不了网络命名空间（需要 \1 和 \2）",
        ),
        (
            r"more than (\d+) readable files or (\d+)s: not scanned",
            r"可读文件超过 \1 个或用时超过 \2 秒：没有扫描完",
        ),
        (
            r"(\S+), readable by hosted code, holds the value of (\S+)",
            r"托管代码读得到的 \1 里有 \2 的值",
        ),
        (r"the scan ended early", "扫描提前结束"),
        (
            r"control groups need the supervisor to run as root",
            "控制组需要进程管理器以 root 运行",
        ),
        (
            r"no control group hierarchy holds memory, pids and cpu",
            "没有同时带 memory、pids、cpu 的控制组层级",
        ),
        (r"control groups: ", "控制组："),
        (
            r"(\S+): the supervisor's group (\S+) is not visible",
            r"\1：看不到进程管理器自己的控制组 \2",
        ),
        (r"the supervisor's group lacks the (.+) controller", r"进程管理器的控制组缺少 \1 控制器"),
        (r"no route to a database: ", "连不到数据库："),
        (
            r"a database URL must name one TCP host and port",
            "数据库地址须写明一个 TCP 主机和端口",
        ),
        (r"OKX_REST_BASE_URL names no host", "OKX_REST_BASE_URL 里没有主机名"),
        (
            r"(\S+) is refused unless ARB_ENV is (\S+) \(got (.+)\)",
            r"只有 ARB_ENV 为 \2 时才能设置 \1（现在是 \3）",
        ),
    ]
]


def transition_detail(text: str) -> str:
    for pattern, said in _DETAILS:
        text = pattern.sub(said, text)
    return text


def strategy_restarting(strategy: str, event: str, detail: str | None, seconds: int) -> str:
    why = _WHY.get(event, event) + (f"（{escape(transition_detail(detail))}）" if detail else "")
    return f"⚠️ <b>{escape(strategy)}</b> {why}，{seconds} 秒后重启"


def request_failing(words: str, strategy: str, error: object) -> str:
    """A held request whose hold ended could not be carried out; it is tried again each round."""
    return f"⚠️ {words}未能执行 · {strategy}\n{error}\n每轮重试，直到请求过期"


def receipts_broken(why: str) -> str:
    return f"⛔ 签名机回执链校验失败，所有策略已停止 · {why}\n需人工核查后重启进程管理器"


def library_key_refused(fingerprint: str, reason: str) -> str:
    return f"🔑 密钥库只读密钥被拒绝 · {fingerprint or '未知'}\n{key_reason(problem(reason))}"


def library_key_unusable(fingerprint: str, why: str) -> str:
    return f"🔑 密钥库只读密钥无法使用 · {fingerprint}\n{problem(why)}"


def library_key_venue_refused(fingerprint: str, reason: str) -> str:
    return f"🔑 密钥库只读密钥复查未通过，已停用 · {fingerprint}\n{key_reason(reason)}"


def library_key_not_answered(fingerprint: str) -> str:
    return f"🔑 密钥库只读密钥复查时交易所无应答，继续使用 · {fingerprint}"


def library_key_unreportable(fingerprint: str) -> str:
    return f"🔑 密钥库只读密钥复查通过，但交易所的应答无法显示，继续使用 · {fingerprint}"


def _version(name: str, version: int | None) -> str:
    """A strategy's name, as its newest version's title has it, with a version's number."""
    flat = escape(_one_line(name, 120))
    return flat if version is None else f"{flat} v{version}"


def review_requested(
    name: str,
    version: int | None,
    requested_by: str,
    requester_name: str | None,
    link: str | None,
) -> str:
    """An agent, or the human from a template, asks for a strategy version to be reviewed.

    The name and the submitter come from rows an agent or the console wrote: escaped, and on
    one line.
    """
    if requested_by.startswith("human:"):
        who = "从模板新建"
    else:
        agent = _one_line(requester_name or requested_by, 64)
        named = agent if requester_name else (agent[:8] + "…" if len(agent) > 8 else agent)
        who = f"由 {escape(named)} 提交" if requester_name else f"由代理 {escape(named)} 提交"
    return f"{_version(name, version)} {who}，等你审核" + ("。" if link is None else f"：{link}")


def version_overtaken(name: str, old: int, new: int) -> str:
    """A version still waiting for review was closed by a newer one of the same strategy."""
    return f"{_version(name, old)} 已被 v{new} 取代，不用处理。"


def _one_line(text: str, most: int) -> str:
    flat = re.sub(r"[\x00-\x1f\x7f  ]+", " ", text).strip()
    return flat if len(flat) <= most else flat[:most] + "…"
