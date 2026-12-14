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

## Still implicit

Ranked by how much an explicit definition would help. Each says what to do and why it waits.

1. **Resume of the signer** (`apps/signer/src/resume.ts`). A hand-written copy of the hold
   (held, then applied, undone or refused) beside the XState `holding()` fragment the order and
   registration machines share. Do: a `resumeMachine` built from `holding()`. Waits: it is on
   the signer's loosening path, so it deserves its own reviewed change with tests that walk
   every way out.
2. **Passkey-signed request holds in the supervisor** (`arb/supervisor/held.py`, commands in
   `commands.py`). Outcomes `applied | refused | undone | expired` go to `request_outcomes`, which
   the console reads with its own type and guesses the hold from its own clock. A request that
   expires after a failed attempt is recorded as refused, and an undo after release leaves no
   outcome. Do: put the outcomes in a contract beside `approval_states.json`, with one transition
   that records, alerts and marks used together.
3. **Where the console lists a strategy** (`apps/web/src/lib/strategy-lists.ts`,
   `service.ts` run board). Placement is by the lifecycle alone: an approved strategy sits under
   saved until the supervisor moves it, one stopping vanishes from the board mid-stop, and with
   no stored row (`lifecycle.ts` `unstored`) an approved one reads 已下线 even while it runs.
4. **A strategy's report is not tied to its run** (`strategy_reports`, one row per strategy):
   after a restart or a newer version the previous run's report and its free-text state are still
   shown. The 刷新 request has no answered or unanswered state.
5. **The command press** (`strategy_commands`: pressed, taken, answered by nullable columns). A
   press taken by a process that dies before answering stays taken; the console's "applied,
   waiting for the reply" state has no word.
6. **Key library states** (`library_status`, both holders and the console). The database checks
   shape but not transitions; the console's `pending` never ends and ignores the status row's
   `request`, so a re-added key shows its old state until the holder reports.
7. **The strategy process's order following** (`sunshine/exec_client.py`): unanswered requests
   are retried without end, and the terminal handling repeats status names inline.
8. **The signer's VenueBook** (placing / cancel-only / none from two sets): `restrict` before
   `set` silently does nothing.
9. **The signer's dead `CANCEL` / `canceling` states** (`order.ts`): no runtime code sends
   `CANCEL`; cancels go to the venue beside the machine. The signer's rebuild also maps receipts
   back to machine states by hand (`signer.ts` `rebuild`), and puts an accepted cancel into a
   hold it never had.
10. **The console's passkey action** (`apps/web/src/lib/use-action.ts`): an error stays until the
    next action, so a reopened dialog shows the last one.
11. **The lifecycle's `stopping`** moves to off as soon as stop is called, while the contract
    says once the processes have exited; `procs.py` gives up on a process after 60 seconds and
    forgets it whether or not it exited.
12. Small, not worth a machine: retry counters and alert-once latches, Telegram message
    bookkeeping, the runner's paused flag, the login screen.

The `signer_status.state` column has no CHECK constraint; one belongs with the next item-store
migration.
