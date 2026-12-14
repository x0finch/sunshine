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
has "^  the seller's report after 刷新: 持仓中 持有 1 张 [0-9]+ 看跌空单，剩 [0-9]+ (天|小时)到期$" \
  "刷新 did not bring the seller's report of the position it holds to its run page"
has "^  the seller's report is marked 策略自报: yes; separators: none$" \
  "the seller's report is not marked as its own, or shows a separator glyph"
has "^  the seller's figures: 数据 现价 100,000 USD 距行权价 [0-9.]+% 名义 0.01 BTC 实际杠杆 " \
  "the seller's report does not carry the spot, the room to its strike, its notional and leverage"
has 'reports kept by the wardens \(#92\): .*SmaStrike-001 ' "the seller's warden kept no report"
has 'heartbeats \(#92\): .*SmaStrike-001 true' "the seller's warden did not beat"
has 'rows written to the display tables since #92: 0$' "a warden still writes the account or equity it read for display"
has '^  Agent-Hosted-001 paused from its page: 暂停开仓，已交给策略; strategy_pause row: true$' \
  "a pause from the run page did not pause the strategy"
has '^  Agent-Hosted-001 resumed from its page: 恢复开仓，已交给策略; strategy_pause row: false$' \
  "a resume from the run page did not resume the strategy"
has '^  Agent-Hosted-001 pause undone in its hold: 暂停开仓，已撤销; strategy_pause row: false$' \
  "a pause undone in its hold changed something"
has "the seller's book, recorded from the venue on its first start \(#77\): .*-P.*-1" \
  "the seller did not take over the position its subaccount held"
has "^  the seller took over the venue's position: book .*-1" \
  "the human did not see the seller record the position it took over"
has "the seller's opens: 0; its closes filled at the venue: [1-9]" \
  "the seller opened, or its close of the position it took over did not fill"
has '^  SmaStrike-001 leverage chosen from its page: 杠杆 1.5 倍，已交给策略; it answered "杠杆改为 1.5 倍，下次开仓起生效"; the menu shows "杠杆 ?1.5 倍"$' \
  "a press of the seller's own command did not reach it, or it did not keep the value it answered"
has '^  SmaStrike-001 closed from its page: 立刻平仓，已交给策略; closes at the venue: [1-9][0-9]*; each approved with the passkey: [1-9][0-9]*; filled: [1-9][0-9]*; strategy_pause row: true$' \
  "close now did not pause the seller, or its closes did not each wait for an approval and fill"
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
has '^review requests told on Telegram: ([1-9][0-9]*) requests, \1 told once each with their review link, 0 not$' \
  "a review request was not told on Telegram exactly once with its link to the console"
has "^signer's link to the console's approval page: on$" "the signer started without the console's URL"
# The lifecycle (#93): each strategy started on its approval and ran from its first heartbeat; a
# crash restarted one after its backoff; a newer version restarted one on it; a take-off
# stopped one.
has '^  SmaStrike-001: draft>starting\(approved\) starting>running\(heartbeat\)' \
  "the seller did not start on its approval and run from its first heartbeat"
has '^  Agent-Hosted-001: .*running>restarting\(exited\) restarting>starting\(backoff_ended\) starting>running\(heartbeat\)' \
  "a crashed strategy was not restarted after its backoff"
has '^  Agent-Hosted-001 after its warden was killed: the run page showed 重启中：[0-9]{2}:[0-9]{2}:[0-9]{2} 重启; then running$' \
  "the run page did not show 重启中 with when it restarts, or the strategy did not run again"
has '^  Agent-Remote-001: .*running>starting\(newer_approval\) starting>running\(heartbeat\).* running>stopping\(withdrawn\) stopping>off\(stopped\)$' \
  "a newer version did not restart the remote strategy on it, or its take-off did not stop it"
has '^  Agent-Remote-001 newer version approved: started again on newer_approval; now running on the newer version$' \
  "the remote strategy did not run the newer version a human approved"
has '^lifecycle now \(#93\): .*Agent-Remote-001 off' "the strategy taken off is not off"
exit $bad
