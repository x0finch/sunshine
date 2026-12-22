"""What a human sets on the machine. No strategy, agent or page reaches any of it."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path


@dataclass(frozen=True)
class OwnerKey:
    """The owner's passkey, as the console's page 用户 shows it."""

    credential_id: str
    spki: str


@dataclass(frozen=True)
class ReadKey:
    key: str = field(repr=False)
    secret: str = field(repr=False)
    passphrase: str = field(repr=False)


@dataclass(frozen=True)
class Config:
    data: Path
    url: str
    token: str = field(repr=False)
    owner: tuple[OwnerKey, ...]
    rp_id: str
    origin: str
    sign_origin: str
    total_limit: Decimal
    order_limit: Decimal
    demo: bool = True
    trading: bool = False
    read_keys: Mapping[str, ReadKey] = field(default_factory=dict, repr=False)
    # Where a venue is really found; only a rehearsal points it at a stand-in.
    venue_urls: Mapping[str, str] = field(default_factory=dict)
    telegram_url: str = "https://api.telegram.org"
    telegram_token: str = field(default="", repr=False)
    telegram_chat: str = ""
    heartbeat_url: str = field(default="", repr=False)
    # Package code without the kernel's confinement: for a test on a machine that refuses it.
    unconfined: bool = False
    contracts: Path = Path(__file__).resolve().parents[4] / "contracts"

    def __post_init__(self) -> None:
        if not self.demo and self.unconfined:
            raise ValueError("live trading never runs package code unconfined")
        if not self.demo and self.venue_urls:
            raise ValueError("live trading never talks to a stand-in for the venue")
        if self.order_limit > self.total_limit or self.order_limit <= 0:
            raise ValueError("ORDER_LIMIT_USD must be above 0 and at most TOTAL_LIMIT_USD")


def _on(env: Mapping[str, str], name: str, default: bool) -> bool:
    text = env.get(name, str(default)).strip().lower()
    if text not in ("true", "false"):
        raise ValueError(f"{name} must be true or false")
    return text == "true"


def from_env(env: Mapping[str, str] = os.environ) -> Config:
    keys = {
        name.removeprefix("READ_KEY_").lower(): ReadKey(**json.loads(value))
        for name, value in env.items()
        if name.startswith("READ_KEY_") and value
    }
    return Config(
        data=Path(env["DATA_DIR"]),
        url=env["CONSOLE_URL"].rstrip("/"),
        token=env["ENGINE_TOKEN"],
        # [{"credential_id": "...", "spki": "..."}], copied from the console by a human.
        owner=tuple(OwnerKey(**k) for k in json.loads(env.get("OWNER_KEYS", "[]"))),
        rp_id=env["RP_ID"],
        origin=env["CONSOLE_ORIGIN"],
        sign_origin=env["SIGN_ORIGIN"],
        total_limit=Decimal(env["TOTAL_LIMIT_USD"]),
        order_limit=Decimal(env["ORDER_LIMIT_USD"]),
        demo=_on(env, "DRY_RUN", True),
        trading=_on(env, "TRADING_ENABLED", False),
        read_keys=keys,
        venue_urls=json.loads(env.get("VENUE_URLS", "{}")),
        telegram_url=env.get("TELEGRAM_URL", "https://api.telegram.org"),
        telegram_token=env.get("TELEGRAM_TOKEN", ""),
        telegram_chat=env.get("TELEGRAM_CHAT", ""),
        heartbeat_url=env.get("HEARTBEAT_URL", ""),
        unconfined=_on(env, "UNCONFINED", False),
        contracts=Path(env["CONTRACTS_DIR"]) if "CONTRACTS_DIR" in env else Config.contracts,
    )
