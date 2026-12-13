#!/usr/bin/env bash
# Reads a rehearsal's report (run.sh writes checks.txt in its work directory) and fails on
# anything a reviewer would read as wrong, so CI can run the rehearsal unattended.
# Usage: bash ops/rehearsal/verdict.sh <work directory>
set -u
S=${1:?work directory}
C=$S/checks.txt
bad=0
fail() { echo "REHEARSAL FAIL: $1"; bad=1; }
has() { grep -qE -- "$1" "$C" || fail "$2"; }
hasnt() { ! grep -qE -- "$1" "$C" || fail "$2"; }

[ -f "$S/human-done" ] || fail "the human's browser did not finish (human.log)"
[ -f "$C" ] || { echo "REHEARSAL FAIL: no report"; exit 1; }
has '^  [0-9]+ passed, 0 failed' "the confinement self-test did not pass"
hasnt '^  FAIL' "a confinement check failed"
has 'without CAP_SYS_ADMIN: PASS' "hosted code ran without the confinement it needs"
has 'rows holding a plaintext secret: 0 \(main\), 0 \(item store\)' "a plaintext secret in a database"
has 'signer rows holding a plaintext secret: 0 \(key library\)$' "a plaintext secret in the signer's database"
has 'orders placed per account and environment \(#74\): .*agentremote/live=[1-9]' "the live strategy placed no order with its live key"
has 'orders placed per account and environment \(#74\): .*sma/demo=[1-9]' "the demo seller placed no order with its demo key"
hasnt 'orders placed per account and environment \(#74\): .*(agentremote/demo|sma/live)' "an order went to the other environment"
has 'strategy environments \(#74\): .*Agent-Remote-001 live' "the remote strategy is not enabled for live"
has 'engine role reading key requests: .*permission denied' "the engine's role reads key requests"
has 'supervisor role reading fills: .*permission denied' "the supervisor's role reads fills"
has "strategy processes' role .* reading sealed keys: .*permission denied" "a strategy's role reads sealed keys"
has 'item store role reading the signer.s database: .*(denied|FATAL|failed)' "the item store's role reaches the signer's database"
has "laid out: 0 times" "unapproved code was laid out"
has 'version 1 registrations and items: 0 registrations, 0 items' "a version 1 row was written"
has 'migrations run again \(#50\): roles given a login: 0; component passwords: unchanged; console schema owner can log in: f$' \
  "a second migration run changed a role, or a component's password stopped working"
has 'take-back after a partial staging \(#50\): staged arb_console can log in: t, its password kept: yes; unstaged item_signer can log in: f$' \
  "a failed staging took back a login an app had received, or kept one it had not"
has 'server log \(#50\): ALTER ROLE statements logged: [1-9][0-9]*; generated passwords in it: 0 of [1-9]' \
  "a generated password reached the database server, or its log could not be read"
has 'equity snapshots per strategy \(#72\): .*SmaStrike-001 [1-9]' \
  "the seller's host wrote no equity snapshot for the run board"
has 'resume with a passkey \(#48 A4\): Agent-Hosted-001 after the passkey resume: ACTIVE' \
  "a halted strategy did not come back with the human's passkey"
has '^  Agent-Hosted-001 paused from its page: 暂停开仓 · 引擎：已生效; strategy_pause row: true$' \
  "a pause from the run page did not pause the strategy"
has '^  Agent-Hosted-001 resumed from its page: 恢复开仓 · 引擎：已生效; strategy_pause row: false$' \
  "a resume from the run page did not resume the strategy"
has '^  Agent-Hosted-001 pause undone in its hold: 暂停开仓 · 引擎：已撤销; strategy_pause row: false$' \
  "a pause undone in its hold changed something"
has '^  Agent-Hosted-001 sell discount lowered from its page: 卖价低于标记价上限 → 10% · 引擎：已生效; in force: 0.1$' \
  "a limit lowered from the parameters page did not apply at once"
has '^  Agent-Hosted-001 unsigned sell discount raise: 卖价低于标记价上限 → 15% · 引擎：已拒绝（a raise needs the passkey）; in force: 0.1$' \
  "an unsigned raise was not refused, or changed the value in force"
has '^  Agent-Hosted-001 sell discount raised back with the passkey: 卖价低于标记价上限 → 20% · 引擎：已生效; in force: (0.2|cap)$' \
  "a limit raised with the passkey did not apply after its hold"
has "the seller's book, recorded from the venue on its first start \(#77\): .*-P.*-1" \
  "the seller did not take over the position its subaccount held"
has "^  the seller took over the venue's position: book .*-1" \
  "the human did not see the seller record the position it took over"
has "the seller's opens: 0; its closes filled at the venue: [1-9]" \
  "the seller opened, or its close of the position it took over did not fill"
has '^  SmaStrike-001 closed from its page: 平仓 · 引擎：已生效; closes at the venue: [1-9][0-9]*; each approved with the passkey: [1-9][0-9]*; filled: [1-9][0-9]*; strategy_pause row: true$' \
  "close now did not pause the seller, or its closes did not each wait for an approval and fill"
has '^  a close of 2 with 1 held, at the gate: refused \(.*exceeds short 1.*\)$' \
  "the gate let a close pass the position the venue holds"
has '^  the close of the 1 held: submitted, then filled$' \
  "a close of the position held did not go through with the human's signature"
has '^  the seller holds a position: its 下线 is disabled$' \
  "a strategy holding a position could be taken off"
has '^  Agent-Remote-001 taken off once flat$' "the flat strategy was not taken off"
has '^  dark mode \(#72\) approval page: .*readable: yes$' \
  "the approval page is not readable in dark mode, or did not switch to it"
has '^  dark mode \(#72\) run board: .*readable: yes$' \
  "the run board is not readable in dark mode, or did not switch to it"
has '^  dark mode \(#72\) run page: .*readable: yes$' \
  "the run page is not readable in dark mode, or did not switch to it"
has '^  dark mode \(#72\) parameters page: .*readable: yes$' \
  "the parameters page is not readable in dark mode, or did not switch to it"
has '^review requests told on Telegram: ([1-9][0-9]*) requests, \1 told once each with their review link, 0 not$' \
  "a review request was not told on Telegram exactly once with its link to the console"
has "^signer's link to the console's approval page: on$" "the signer started without the console's URL"
exit $bad
