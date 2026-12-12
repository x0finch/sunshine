"""The supervisor's key bindings: read slots of strategies pointed at library keys.

A binding is a human's passkey-signed `key_binding` record (contracts/README.md, "Key
library"). The console writes one row per slot it names; the rows of its read slots come here,
the rows of its trade slots go to the signer, which decides those itself. A binding is decided
here as a whole: every read slot it names is bound, or none is.

A slot once bound never uses a key stored by key request version 2 again: its binding replaced
that key, and a binding that ends leaves the slot without a key until a new binding.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

from arb.items.contracts import binding_manifest_problem, key_binding_problems
from arb.obs import zh
from arb.supervisor import passkey
from arb.supervisor.envelope import ApiKey
from arb.supervisor.intake import (
    WAITS,
    KeyCheck,
    KeyRequestRow,
    env_refusal,
    library_read_key_refusal,
)
from arb.supervisor.library import MAX_LIFETIME, Binding, LibraryTables, Status, reported
from arb.supervisor.secrets import SecretStore

log = logging.getLogger(__name__)

# The design's default: every held key is asked about again once an hour.
DEFAULT_RECHECK = timedelta(hours=1)
NO_ANSWER = "OKX did not answer the key check"
NOT_ANSWERED = "OKX did not answer the last re-check"
OTHER_UID = "the key is not of the manifest's subaccount (uid)"
UNREPORTABLE = "OKX's answer about the key does not fit the status contract"


class Waits(Exception):
    """The binding's strategy has a registration stored that this supervisor has not decided
    yet: the console signs an enable and then its binding at once, so the binding may arrive
    first. It is decided once the registration is, and is not used up meanwhile."""


class Refused(Exception):
    def __init__(self, reason: str, used: bool) -> None:
        super().__init__(reason)
        self.reason = reason
        # The human's passkey verified: the request is used up, so it never passes later.
        self.used = used


class KeyBindings:
    def __init__(
        self,
        tables: LibraryTables,
        secrets: SecretStore,
        passkey_config: passkey.PasskeyConfig | None,
        now: Callable[[], datetime],
        check_key: KeyCheck,
        alert: Callable[[str], None],
        live_manifest: Callable[[str], Mapping[str, Any] | None],
        approved_manifest: Callable[[str], Mapping[str, Any] | None],
        recheck_every: timedelta = DEFAULT_RECHECK,
        strategy_env: Callable[[str], str | None] = lambda _: None,
        registration_pending: Callable[[str], bool] = lambda _: False,
    ) -> None:
        self._tables = tables
        # Whether a registration for the strategy is stored and not yet decided here.
        self._pending = registration_pending
        # Bindings said to wait, so each is logged once.
        self._waiting: set[str] = set()
        # The environment each enabled strategy trades in; None for one taken off.
        self._strategy_env = strategy_env
        # The slots whose key is of the wrong environment, already said.
        self._env_said: set[tuple[str, str, str, str]] = set()
        self._secrets = secrets
        self._passkey = passkey_config
        self._now = now
        self._check_key = check_key
        self._alert = alert
        # The approved manifest of an enabled strategy: only those are bound.
        self._live = live_manifest
        # The manifest last approved, enabled or not: what a binding in force is checked against.
        self._approved = approved_manifest
        self._every = recheck_every
        self._last_check: datetime | None = None
        self._unanswered: set[str] = set()
        # Strategies whose read keys changed since the last tick: their processes stop and
        # start again through the same start check as any start.
        self._changed: set[str] = set()

    # What the bindings say ------------------------------------------------------------------

    def active_for(self, key_id: str) -> Binding | None:
        """The binding in force that the key fills, or None."""
        for b in self._tables.bindings():
            if b.ended_at is None and b.key_id == key_id:
                return b
        return None

    def last(self, strategy: str, slot: str) -> Binding | None:
        """The slot's binding, in force or ended; None for a slot never bound."""
        for b in self._tables.bindings():
            if (b.strategy, b.slot) == (strategy, slot):
                return b
        return None

    def removal_refusal(self, key_id: str) -> str | None:
        """Why the key may not be removed: it fills a slot of an enabled strategy."""
        b = self.active_for(key_id)
        if b is None or self._live(b.strategy) is None:
            return None
        return (
            f"the key fills {b.strategy}/{b.slot} of an enabled strategy: bind the slot to "
            "another key or take the strategy off first"
        )

    def in_use(self, strategy: str, slot: str) -> bool | None:
        """None for a slot never bound; else whether its binding is in force with a held,
        stored key."""
        b = self.last(strategy, slot)
        if b is None:
            return None
        return b.ended_at is None and self._held(b.key_id) is not None and self._env_fits(b)

    def read_key(self, strategy: str, slot: str) -> ApiKey | None:
        """The library key the slot uses, or None."""
        b = self.last(strategy, slot)
        if b is None or b.ended_at is not None or not self._env_fits(b):
            return None
        sealed = self._held(b.key_id)
        return None if sealed is None else self._secrets.open_library_key(b.key_id, sealed)

    def _env_fits(self, b: Binding) -> bool:
        """Whether the bound key is of the environment its strategy is enabled for, by the key's
        last check. A strategy taken off and enabled again for the other environment keeps its
        bindings: its process then waits, and says why once, until the human binds a key of
        that environment."""
        strategy_env = self._strategy_env(b.strategy)
        if strategy_env is None:
            return True
        status = next((s for s in self._tables.statuses() if s.key_id == b.key_id), None)
        key_env = None if status is None or status.reported is None else status.reported.env
        if key_env == strategy_env:
            return True
        why = (
            "its environment is not known yet"
            if key_env is None
            else f"it is a {key_env} key and the strategy is enabled for {strategy_env}"
        )
        said = (b.strategy, b.slot, b.key_id, why)
        if said not in self._env_said:
            self._env_said.add(said)
            log.warning(f"{b.strategy}/{b.slot}: library key {b.key_id[:12]} not used: {why}")
            self._alert(zh.read_key_wrong_env(b.strategy, b.slot, b.key_id[:12], why))
        return False

    def _held(self, key_id: str) -> str | None:
        """The key's sealed copy while it is held and stored."""
        sealed = self._tables.sealed().get(key_id)
        if sealed is None:
            return None
        stored = any(s.key_id == key_id and s.state == "stored" for s in self._tables.statuses())
        return sealed if stored else None

    def ended(self, b: Binding) -> None:
        """A binding ended (here or by a removal): its strategy's processes stop."""
        self._changed.add(b.strategy)
        self._alert(zh.read_key_unbound(b.strategy, b.slot, b.key_id[:12], b.ended or ""))

    # Deciding a binding ---------------------------------------------------------------------

    def handle(self, rows: list[KeyRequestRow]) -> str:
        """Decide one binding from all its rows that reached the supervisor; the caller
        deletes them. Refused or bound, a binding is decided once."""
        first = rows[0]
        body = first.body
        strategy = str(body.get("strategy", "")) if isinstance(body, dict) else ""
        rows = self._own_rows(rows)
        if not rows:
            return "ignored: no read slot of the binding reached the supervisor"
        if self._tables.applied(first.id):
            # Delivered again after it applied (also after a newer binding replaced it): its
            # slots were bound, so it is not refused.
            log.warning(f"key binding {first.id[:12]}: delivered again after it applied")
            return "ignored: the binding already applied"
        try:
            outcome = self._bind(rows)
        except Waits:
            if first.id not in self._waiting:
                self._waiting.add(first.id)
                log.warning(f"key binding {first.id[:12]}: waits for {strategy}'s registration")
            return f"{WAITS}: {strategy} has a registration not yet decided"
        except Refused as r:
            if r.used:
                expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
                self._tables.mark_used(first.id, expires)
            self._alert(zh.read_key_binding_refused(strategy, r.reason))
            return f"refused: {r.reason}"
        self._changed.add(strategy)
        return outcome

    def _own_rows(self, rows: list[KeyRequestRow]) -> list[KeyRequestRow]:
        """The rows for read slots, or for slots this holder cannot place. A row for a slot the
        strategy's manifest gives trade permission is the signer's to decide: it is left out
        with an alert, and neither refuses nor uses up the binding here."""
        own: list[KeyRequestRow] = []
        for r in rows:
            body = r.body if isinstance(r.body, dict) else {}
            strategy = body.get("strategy")
            keys = body.get("keys")
            manifest = (
                None
                if not isinstance(strategy, str)
                else (self._live(strategy) or self._approved(strategy))
            )
            permission = (
                None
                if manifest is None
                else next((k["permission"] for k in manifest["keys"] if k["slot"] == r.role), None)
            )
            if isinstance(keys, dict) and r.role in keys and permission == "trade":
                self._alert(zh.read_key_binding_foreign_row(str(strategy), r.role))
                continue
            own.append(r)
        return own

    def _bind(self, rows: list[KeyRequestRow]) -> str:
        first = rows[0]
        for r in rows:
            if key_binding_problems({"id": r.id, "body": r.body}) or r.envelope is not None:
                raise Refused("does not match the contract", False)
        body = first.body
        for r in rows:
            if r.role not in body["keys"]:
                raise Refused(f"slot {r.role} is not named by the binding", False)
        expires = datetime.fromisoformat(body["expires_at"].replace("Z", "+00:00"))
        if expires <= self._now():
            raise Refused("expired", False)
        if expires - self._now() > MAX_LIFETIME:
            raise Refused("expires too late", False)
        if self._tables.used(first.id):
            raise Refused("request already used", False)
        if not passkey.verify(first.id, first.assertion, self._passkey):
            raise Refused("passkey did not verify", False)
        strategy = body["strategy"]
        manifest = self._live(strategy)
        if manifest is None:
            if self._pending(strategy):
                raise Waits
            raise Refused(f"{strategy} is not live", True)
        problem = binding_manifest_problem(body, manifest)
        if problem is not None:
            raise Refused(problem, True)
        permission = {k["slot"]: k["permission"] for k in manifest["keys"]}
        for r in rows:
            if permission.get(r.role) != "read":
                raise Refused(f"slot {r.role} is not a read slot", True)
        slots = sorted(s for s in body["keys"] if permission.get(s) == "read")
        statuses = {s.key_id: s for s in self._tables.statuses()}
        sealed = self._tables.sealed()
        found: list[tuple[str, str, ApiKey]] = []
        for slot in slots:
            kid = body["keys"][slot]
            status = statuses.get(kid)
            if kid not in sealed or status is None or status.state == "removed":
                raise Refused(f"key {kid[:12]} is not in the library", True)
            other = self.active_for(kid)
            if other is not None and (other.strategy, other.slot) != (strategy, slot):
                raise Refused(f"key {kid[:12]} fills {other.strategy}/{other.slot}", True)
            found.append((slot, kid, self._secrets.open_library_key(kid, sealed[kid])))
        # The venue last, every key, all or none.
        now = self._now()
        bindings: list[Binding] = []
        written: list[Status] = []
        for slot, kid, key in found:
            config = self._check_key(key)
            if config is None:
                # Not used up: the venue not answering may pass on a later attempt.
                raise Refused(f"read key {kid[:12]} refused: {NO_ANSWER}", False)
            refusal = library_read_key_refusal(config)
            if (
                refusal is None
                and isinstance(config, Mapping)
                and str(config.get("uid", "")) != manifest["subaccount_uid"]
            ):
                refusal = OTHER_UID
            refusal = refusal or env_refusal(config, self._strategy_env(strategy))
            labels = reported(config)
            if refusal is None and labels is None:
                refusal = "OKX's answer about the key does not fit the status contract"
            if refusal is not None:
                raise Refused(f"read key {kid[:12]} refused: {refusal}", True)
            bindings.append(Binding(strategy, slot, kid, first.id, now))
            # A key the venue refused before is back in use only by this, a new binding.
            written.append(
                Status(kid, "stored", None, now, statuses[kid].request, labels, (strategy, slot))
            )
            before = self.last(strategy, slot)
            if before is not None and before.ended_at is None and before.key_id != kid:
                old = statuses.get(before.key_id)
                if old is not None:
                    written.append(replace(old, bound=None))
        self._tables.bind(bindings, written, first.id, expires)
        for b in bindings:
            self._alert(zh.read_key_bound(strategy, b.slot, b.key_id[:12]))
        named = ", ".join(f"{b.slot} ({b.key_id[:12]})" for b in bindings)
        return f"bound {named} of {strategy}"

    # Ends -----------------------------------------------------------------------------------

    def tick(self) -> list[str]:
        """End bindings whose slot left the approved manifest, re-check the held keys once per
        interval, and return the strategies whose read keys changed since the last tick."""
        self._drop_slots_gone()
        self._recheck()
        changed = sorted(self._changed)
        self._changed.clear()
        return changed

    def _drop_slots_gone(self) -> None:
        for b in self._tables.bindings():
            if b.ended_at is not None:
                continue
            manifest = self._approved(b.strategy)
            if manifest is not None and any(
                k["slot"] == b.slot and k["permission"] == "read" for k in manifest["keys"]
            ):
                continue
            self._end(b, "unbound: the approved manifest no longer has the slot", [])

    def _end(self, b: Binding, why: str, statuses: list[Status]) -> None:
        ended = replace(b, ended_at=self._now(), ended=why[:500])
        freed = [s for s in self._tables.statuses() if s.key_id == b.key_id and s.bound]
        if not any(s.key_id == b.key_id for s in statuses):
            statuses = [*statuses, *(replace(s, bound=None) for s in freed)]
        self._tables.update(statuses, [ended])
        self.ended(ended)

    def _recheck(self) -> None:
        """Asks the venue about every held key, once per interval. A definite refusal takes
        the key out of use: OKX says it cannot be used (contracts/okx_key_errors.json), it can
        withdraw or trade, is not read-only, is a main account's, is of another account than
        when it was added or than its slot's subaccount. Its binding ends, and only a new
        binding puts it back. These are judged on the venue's raw answer, also one the status
        cannot show. A venue that does not answer changes nothing but the status's check time
        and reason."""
        now = self._now()
        if self._last_check is not None and now - self._last_check < self._every:
            return
        self._last_check = now
        sealed = self._tables.sealed()
        for status in self._tables.statuses():
            if status.state != "stored" or status.key_id not in sealed:
                continue
            kid = status.key_id
            try:
                key = self._secrets.open_library_key(kid, sealed[kid])
            except Exception:
                # Reported at start (`LibraryIntake.start`); it fills no slot.
                continue
            config = self._check_key(key)
            if config is None:
                self._not_answered(status, now, NOT_ANSWERED)
                continue
            self._unanswered.discard(kid)
            bound = self.active_for(kid)
            manifest = None if bound is None else self._approved(bound.strategy)
            labels = reported(config)
            refusal = library_read_key_refusal(config)
            if refusal is None and isinstance(config, Mapping):
                uid = str(config.get("uid", ""))
                before = None if status.reported is None else status.reported.uid
                if before is not None and uid != before:
                    refusal = "the key's account (uid) changed"
                elif manifest is not None and uid != manifest["subaccount_uid"]:
                    refusal = OTHER_UID
            if refusal is None and labels is None:
                # Every check passed on an answer the status cannot show: kept, and said so.
                self._not_answered(status, now, UNREPORTABLE)
                continue
            if refusal is None:
                fine = replace(status, checked_at=now, reason=None, reported=labels)
                self._tables.update([fine], [])
                continue
            out = Status(
                kid, "venue_refused", refusal, now, status.request, labels or status.reported, None
            )
            self._alert(zh.library_key_venue_refused(kid[:12], refusal))
            if bound is None:
                self._tables.update([out], [])
            else:
                self._end(bound, f"unbound: the venue refused the key: {refusal}", [out])

    def _not_answered(self, status: Status, now: datetime, reason: str) -> None:
        self._tables.update([replace(status, checked_at=now, reason=reason)], [])
        if status.key_id not in self._unanswered:
            self._unanswered.add(status.key_id)
            fp = status.key_id[:12]
            self._alert(
                zh.library_key_not_answered(fp)
                if reason == NOT_ANSWERED
                else zh.library_key_unreportable(fp)
            )


class ReadKeys:
    """The read key each slot of a strategy uses, as a strategy process is handed it.

    A slot ever bound uses its library key while the binding is in force, and no key once it
    ended; a slot never bound uses the key stored by key request version 2, as before.
    """

    def __init__(
        self,
        secrets: SecretStore,
        bindings: KeyBindings | None,
        strategy_env: Callable[[str], str | None] = lambda _: None,
    ) -> None:
        self._secrets = secrets
        self._bindings = bindings
        self._strategy_env = strategy_env
        self._said: set[tuple[str, str, str]] = set()

    def binding(self, strategy: str, slot: str) -> bool | None:
        return None if self._bindings is None else self._bindings.in_use(strategy, slot)

    def version_2(self, strategy: str, slot: str) -> bool:
        return self._secrets.has_read_key(strategy, slot) and self._version_2_fits(strategy, slot)

    def read_key(self, strategy: str, slot: str) -> ApiKey | None:
        if self._bindings is None or self._bindings.last(strategy, slot) is None:
            if not self._version_2_fits(strategy, slot):
                return None
            return self._secrets.read_key(strategy, slot)
        return self._bindings.read_key(strategy, slot)

    def _version_2_fits(self, strategy: str, slot: str) -> bool:
        """Whether the slot's key request version 2 key is of the strategy's environment. One
        stored before its environment was asked is not used: a new key request stores it again
        with the environment OKX answers for."""
        strategy_env = self._strategy_env(strategy)
        if strategy_env is None:
            return True
        key_env = self._secrets.read_key_env(strategy, slot)
        if key_env == strategy_env:
            return True
        why = (
            "its environment is not known"
            if key_env is None
            else f"it is a {key_env} key and the strategy is enabled for {strategy_env}"
        )
        if (strategy, slot, why) not in self._said:
            self._said.add((strategy, slot, why))
            log.warning(f"{strategy}/{slot}: the key request version 2 key is not used: {why}")
        return False
