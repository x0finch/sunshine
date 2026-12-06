"""The Crypto Fear & Greed index from alternative.me: one public number a day, no key."""

from __future__ import annotations

from datetime import UTC, datetime

import httpx

from arb.core.collar import Mood

URL = "https://api.alternative.me/fng/"
TIMEOUT_SECS = 10.0


def fear_greed(client: httpx.Client | None = None) -> Mood:
    get = client.get if client is not None else httpx.get
    response = get(URL, params={"limit": "1"}, timeout=TIMEOUT_SECS)
    response.raise_for_status()
    row = response.json()["data"][0]
    return Mood(
        day=datetime.fromtimestamp(int(row["timestamp"]), UTC).date(),
        value=int(row["value"]),
        label=row["value_classification"],
    )
