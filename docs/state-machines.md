# State machines

Where a piece of the service moves through states, and whether those states are written down.
A state machine is **explicit** when its states and the rules between them are defined in one
place (a `contracts/*.json` definition with shared vectors, an XState machine, an enum with
one transition function) and every reader takes them from there. It is **implicit** when the
states live in flags, nullable columns or string literals that several files interpret each
in their own way.

The rule this repository follows: a state that more than one component reads is defined in
`contracts/`, derived from facts already stored (nothing stores the state itself), and each
implementation reproduces the contract's cases in its tests. A state only one component uses
is defined once in that component.

## Explicit

| State | Definition | Implementations |
|---|---|---|
| What runs of a strategy (its lifecycle) | `contracts/strategy_lifecycle.json`, stored in `strategy_lifecycle` and `strategy_transitions` | `arb/supervisor/lifecycle.py` (the only writer); `apps/web/src/lib/lifecycle.ts` |
| How a human's approval went | `contracts/approval_states.json` | `apps/web/src/lib/approval-state.ts` |
| A receipt's status | `contracts/receipt_statuses.json` | `apps/web/src/lib/receipt-status.ts`; the signer's order machine; `arb/items/client.py` and `sunshine/exec_client.py` groupings |
| The signing machine's state | `contracts/signer_states.json` | `signerState` in `apps/signer/src/contracts.ts`; `apps/web/src/lib/health.ts` |
| An order at the signer | XState `orderMachine` (`apps/signer/src/order.ts`) | the signer |
| A registration at the signer | XState `registrationMachine` (`apps/signer/src/registration.ts`) | the signer |

## Made explicit or fixed in this pass

- **Receipt statuses.** The same 13 statuses were grouped and named by hand in about fifteen
  places across the three apps, and they disagreed (an expiry red on one page and not on
  another; a voided order 已撤回 in lists and 已撤销 on its page; a part fill dropped from an
  order's activity; a cancel shown as approved by a human, with a hold it never had). Now one
  contract, and every copy is tested against it.
- **The signer's state.** normal / tighten-only / halted was an inline ternary over two fields
  and three literals in the console. Now one contract with its transitions.
- **The lifecycle, where it could not move.** A start that started nothing (hosted mode
  refused, no route, the manifest not stored) left the strategy in starting for good; it is now
  told as an exit and backs off. A stop the supervisor did not finish left stopping stored with
  no way out, and a withdrawn strategy then raised on every pass, stalling every strategy after
  it and the key intake; stopping now finishes on the next pass, and one strategy's failure no
  longer stops the others.
- **The run board's heartbeat** was a second, unwritten "beat lost" machine beside the
  lifecycle's: it judged the last beat of any run, so a strategy started again showed 心跳中断,
  and restarting showed two alarms. It now counts only the current run's beat, and loses it only
  while running. The lifecycle's colours were two copies that disagreed; now one.
- **A released version's page** said 启动中 for good whenever the lifecycle was not running; it
  now says what the lifecycle says.
- **An order the human rejected** showed as 已过期 in the approvals history (the signer, never
  told, lets it expire). It now shows 已拒绝, as its page does.
- **Order and version pages** kept the previous page's flags when the next item opened in the
  same route (TanStack keeps the component), and `?after=1` re-armed the move-on on Back.
- **The enable page** silently swapped a chosen key that dropped out of the library for the
  first one offered. It now asks the human to choose again.
- **The forced close's give-up phase** could not be entered; removed.
- **The signer's resume** was a hand-written copy of the hold beside the `holding()` fragment
  the order and registration machines share. It is now `resumeMachine`, built from that
  fragment, and every way out (applied, undone in Telegram or the console, refused at the check
  or at the release) is walked by a test.
- **Request outcomes in the supervisor** are a contract (`contracts/request_outcomes.json`):
  applied, undone, expired, refused. One step records, alerts and marks the request used. A
  request that expired after a failed attempt was recorded as refused; it is now expired, with
  the failure as its reason.
- **刷新** says whether the strategy answered: asking, then 策略暂未回应 when no new report
  came, or 未能发出刷新请求 when the request itself failed.
- **A command press** taken by a process that died before answering stayed taken for good. The
  next warden ends it with a platform answer saying the result is unknown; handing it over again
  could act on it twice.
- **A key added again** showed the holder's answer to the earlier add until the holder decided
  the new one. A report on an older request now reads 核验中, except for a stored key, which a
  refused add never changes.
- **A dialog opened again** showed the last attempt's error; each dialog clears it as it closes.
- **The signer's venue book** keeps one entry per strategy with what its key may do (place, or
  only query and cancel), instead of two sets that could disagree.
- **A cancel cut short by a crash** stopped the signer starting once its database was lost:
  rebuild asked the venue about it as an order of its own. It is now sent again, with no hold.
  The order machine's unused `CANCEL` / `canceling` were removed.
- **`signer_status.state`** is held to the contract's three states by a CHECK constraint
  (item-store migration 0024).
- **A strategy process ends its order** from one table of the final statuses, checked against
  the receipt contract.
- **A child that ignores the request to stop** was forgotten after 60 seconds while it still
  ran, beside the process started next. It is now killed.

## Third pass

A fresh sweep of the three apps, looking only for what the first two passes missed.

- **A restarted warden announced every old fill again.** It judged fills against an empty
  book before the first read of its orders; it now waits for that read.
- **A forced close in dry run** waited for a fill that could never come; it ends at once and
  says nothing was placed. A close it repriced is followed through the whole reprice chain, one
  shared `chain()` in place of two copies, so a declined reprice no longer leaves two closes.
- **Close-all did not survive a restart**: the request lived in memory only. It is stored
  (`strategy_pause.closing_since`, migration 0032) and taken up again by the next warden.
  Cancel-all now also cancels the open and close orders sent before a restart.
- **A command press no warden ever took** stayed taken for good; one older than ten minutes is
  ended as untaken. A default command that could not reach the database said it had acted;
  it now says it could not.
- **A remote strategy's dry-run order** was recorded as applied; it is refused with "dry run:
  nothing was placed".
- **The supervisor's registrations** skipped a registration the venue did not answer, for good;
  it is retried on the next pass, and the request is marked used only after it was carried out.
- **An order the venue no longer knows** stayed working at the signer without end; after five
  minutes absent it ends with what it filled, and the human is told.
- **A strategy taken off** kept its waiting orders and its working ones; the signer declines
  the first and cancels the second, once.
- **A rebuild cut short** by a crash started over as if nothing were lost; the signer records
  the rebuild before it starts, and a second start keeps it tightened.
- **A registration released after its keys changed**, behind another enable's hold, or for a key
  the venue restricts, was applied without the checks it was taken with; the release checks
  again and refuses.
- **An approved order the signer has not taken up** was offered to the human again, and could
  be approved or rejected twice. It leaves the inbox and its page says 已批准，等签名机下单.
- **A version taken off or refused** had no way back from its page; it offers 再次启用 unless a
  newer version replaced it.
- **Pages waiting on the signer** read again every two or three seconds for as long as the wait
  lasted, hidden or not. They share `useRefreshWhile`: only while shown, at most three minutes.
- **A press with no answer** was settled on a guessed fifteen minutes; it is settled when its
  signature expires.
- **Back after signing an enable** showed the form again; the version page replaces it.
- **下线 sent and not yet applied** offered 下线 again; it reads 下线已发出 until the signer
  answers or the signature expires.
- **The agents page** froze its clock when it opened, so an agent that expired meanwhile still
  read as valid.

## Still implicit

Each of these was looked at and left, with the reason.

1. **Where the console lists a strategy**: an approved strategy sits under saved until the
   supervisor moves it, and one stopping leaves the run board. Kept: a test holds this placement
   on purpose, and stopping lasts as long as one stop call.
2. **A strategy's report is not tied to its run**: kept by design, as the platform keeps the
   last good report (CLAUDE.md).
3. **Unanswered order requests in a strategy process** are asked again without end. Kept: only
   the warden can say whether one was placed, and it answers a request id it has seen with that
   order, so asking again is safe and giving up is not.
4. Small, not worth a machine: retry counters and alert-once latches, Telegram message
   bookkeeping, the runner's paused flag, the login screen.
5. **A strategy's pause when the database is down** lets orders through. Kept: the main
   database is off the order path, and every order still waits for the human's passkey.
6. **A pause outlives a new enable.** Kept: the pause is the strategy's own command, not the
   platform's.
7. **An order's page** names the strategy's version and subaccount as they are now, not as they
   were when the order was made: the order does not carry them, and the history that would give
   them back is the signer's. The environment is the order's own.
8. **The undo of an order's approval** is offered for fifteen minutes after the signer accepted
   it; an order the signer still holds after that (the signer down) is undone in Telegram.
9. **The take-off dialog** closes with nothing said if the strategy leaves the page while it is
   open; the strategy's state on the page says what happened.
