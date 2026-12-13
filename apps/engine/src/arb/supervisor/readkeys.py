"""Each strategy's read-only key: the library key its human's enable names.

The enable (registration.v3.schema.json) names the strategy's two keys; the read key is the
supervisor's, which hands it to the strategy's processes only. Before an enable applies, the
venue is asked about the key: read-only, a subaccount's, of the uid and environment the enable
names, and serving no other enabled strategy. Every held key is asked again once an hour; a
definite refusal takes it out of use, and its strategy's processes stop until a human enables
the strategy again with a key that passes.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import replace
from datetime import datetime, timedelta

from arb.obs import zh
from arb.supervisor.envelope import ApiKey
from arb.supervisor.intake import KeyCheck, env_refusal, library_read_key_refusal
from arb.supervisor.library import LibraryTables, Status, reported
from arb.supervisor.secrets import SecretStore
from arb.supervisor.strategies import Strategy

log = logging.getLogger(__name__)

# The design's default: every held key is asked about again once an hour.
DEFAULT_RECHECK = timedelta(hours=1)
NO_ANSWER = "OKX did not answer the key check"
NOT_ANSWERED = "OKX did not answer the last re-check"
OTHER_UID = "the key is not of the enable's subaccount (uid)"
UNREPORTABLE = "OKX's answer about the key does not fit the status contract"


class ReadKeys:
    def __init__(
        self,
        tables: LibraryTables,
        secrets: SecretStore,
        strategies: Callable[[], list[Strategy]],
        now: Callable[[], datetime],
        check_key: KeyCheck,
        alert: Callable[[str], None],
        recheck_every: timedelta = DEFAULT_RECHECK,
    ) -> None:
        self._tables = tables
        self._secrets = secrets
        self._strategies = strategies
        self._now = now
        self._check_key = check_key
        self._alert = alert
        self._every = recheck_every
        self._last_check: datetime | None = None
        self._unanswered: set[str] = set()
        # Strategies whose read key went out of use since the last tick.
        self._changed: set[str] = set()

    def _enabled(self) -> dict[str, Strategy]:
        """Each enabled strategy by the key it reads with."""
        return {
            s.read_key: s
            for s in self._strategies()
            if s.kind == "agent" and s.enabled and s.read_key is not None
        }

    def serving(self, key_id: str) -> str | None:
        """The enabled strategy the key serves, or None."""
        s = self._enabled().get(key_id)
        return None if s is None else s.id

    def removal_refusal(self, key_id: str) -> str | None:
        """Why the key may not be removed: it serves an enabled strategy."""
        strategy = self.serving(key_id)
        if strategy is None:
            return None
        return f"the key serves {strategy}, an enabled strategy: take it off first"

    def enable_refusal(self, strategy: str, key_id: str, uid: str, env: str) -> str | None:
        """Why the key may not serve the strategy an enable puts live, or None; on None the
        key's status says it serves the strategy."""
        statuses = {s.key_id: s for s in self._tables.statuses()}
        sealed = self._tables.sealed()
        status = statuses.get(key_id)
        if key_id not in sealed or status is None or status.state != "stored":
            return f"read key {key_id[:12]} is not in the library"
        other = self.serving(key_id)
        if other is not None and other != strategy:
            return f"read key {key_id[:12]} serves {other}"
        try:
            key = self._secrets.open_library_key(key_id, sealed[key_id])
        except Exception:
            return f"read key {key_id[:12]} does not open"
        config = self._check_key(key)
        if config is None:
            return f"read key {key_id[:12]} refused: {NO_ANSWER}"
        refusal = library_read_key_refusal(config)
        if refusal is None and isinstance(config, Mapping) and str(config.get("uid", "")) != uid:
            refusal = OTHER_UID
        refusal = refusal or env_refusal(config, env)
        labels = reported(config)
        if refusal is None and labels is None:
            refusal = UNREPORTABLE
        if refusal is not None:
            return f"read key {key_id[:12]} refused: {refusal}"
        now = self._now()
        written = [replace(status, checked_at=now, reason=None, reported=labels, bound=strategy)]
        # The key it read with before, if another, serves it no longer.
        written += [
            replace(s, bound=None)
            for s in statuses.values()
            if s.bound == strategy and s.key_id != key_id
        ]
        self._tables.update(written)
        return None

    def read_key(self, strategy: Strategy) -> ApiKey | None:
        """The key the strategy's processes read with, while it is held, stored and of the
        environment the strategy is enabled for; None otherwise."""
        kid = strategy.read_key
        if kid is None:
            return None
        sealed = self._tables.sealed().get(kid)
        status = next((s for s in self._tables.statuses() if s.key_id == kid), None)
        if sealed is None or status is None or status.state != "stored":
            return None
        if status.reported is None or status.reported.env != strategy.env:
            return None
        return self._secrets.open_library_key(kid, sealed)

    def tick(self) -> list[str]:
        """Frees the keys of strategies taken off, re-checks the held keys once per interval
        and returns the strategies whose read key went out of use since the last tick."""
        self._free()
        self._recheck()
        changed = sorted(self._changed)
        self._changed.clear()
        return changed

    def _free(self) -> None:
        enabled = self._enabled()
        freed = [
            replace(s, bound=None)
            for s in self._tables.statuses()
            if s.bound is not None and (s.key_id not in enabled or enabled[s.key_id].id != s.bound)
        ]
        if freed:
            self._tables.update(freed)

    def _recheck(self) -> None:
        """Asks the venue about every held key, once per interval. A definite refusal takes
        the key out of use: OKX says it cannot be used (contracts/okx_key_errors.json), it can
        withdraw or trade, is not read-only, is a main account's, is of another account than
        when it was added or than its strategy's subaccount. Only a new enable puts it back. A
        venue that does not answer changes nothing but the status's check time and reason."""
        now = self._now()
        if self._last_check is not None and now - self._last_check < self._every:
            return
        self._last_check = now
        sealed = self._tables.sealed()
        enabled = self._enabled()
        for status in self._tables.statuses():
            if status.state != "stored" or status.key_id not in sealed:
                continue
            kid = status.key_id
            try:
                key = self._secrets.open_library_key(kid, sealed[kid])
            except Exception:
                # Reported at start (`LibraryIntake.start`); it serves no strategy.
                continue
            config = self._check_key(key)
            if config is None:
                self._not_answered(status, now, NOT_ANSWERED)
                continue
            self._unanswered.discard(kid)
            serves = enabled.get(kid)
            labels = reported(config)
            refusal = library_read_key_refusal(config)
            if refusal is None and isinstance(config, Mapping):
                uid = str(config.get("uid", ""))
                before = None if status.reported is None else status.reported.uid
                if before is not None and uid != before:
                    refusal = "the key's account (uid) changed"
                elif serves is not None and uid != serves.subaccount_uid:
                    refusal = OTHER_UID
            if refusal is None and labels is None:
                # Every check passed on an answer the status cannot show: kept, and said so.
                self._not_answered(status, now, UNREPORTABLE)
                continue
            if refusal is None:
                self._tables.update([replace(status, checked_at=now, reason=None, reported=labels)])
                continue
            out = Status(
                kid, "venue_refused", refusal, now, status.request, labels or status.reported, None
            )
            self._tables.update([out])
            self._alert(zh.library_key_venue_refused(kid[:12], refusal))
            if serves is not None:
                self._changed.add(serves.id)

    def _not_answered(self, status: Status, now: datetime, reason: str) -> None:
        self._tables.update([replace(status, checked_at=now, reason=reason)])
        if status.key_id not in self._unanswered:
            self._unanswered.add(status.key_id)
            fp = status.key_id[:12]
            self._alert(
                zh.library_key_not_answered(fp)
                if reason == NOT_ANSWERED
                else zh.library_key_unreportable(fp)
            )
