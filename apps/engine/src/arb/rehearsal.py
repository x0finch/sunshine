"""Whether this process belongs to a local rehearsal (`ops/rehearsal`).

Stand-ins for the venue and the live node are allowed only there. The rehearsal names
itself with a value of ARB_ENV that nothing else uses; unset, demo, sandbox and live all
refuse them.
"""

from __future__ import annotations

from collections.abc import Mapping

REHEARSAL = "rehearsal"


def is_rehearsal(env: Mapping[str, str]) -> bool:
    return env.get("ARB_ENV") == REHEARSAL


def refuse_outside_rehearsal(env: Mapping[str, str], what: str) -> str | None:
    """Why `what` is refused here, or None in a rehearsal."""
    if is_rehearsal(env):
        return None
    return f"{what} is refused unless ARB_ENV is {REHEARSAL} (got {env.get('ARB_ENV')!r})"
