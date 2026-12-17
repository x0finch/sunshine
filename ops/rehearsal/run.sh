#!/usr/bin/env bash
# Local rehearsal of the whole v2 path, every component as its own process and DB role:
# fake OKX, console, a human with a virtual passkey, supervisor (with each strategy's warden and
# confined node as its children), signer. The console and the engine share no port: they hand
# over through the main database and the item store only.
#
# Needs: Docker, Node 26 with Playwright's Chromium, and a scratch PostgreSQL superuser URL:
#   docker build -t sunshine-signer -f apps/signer/Dockerfile .
#   docker build -t sunshine-web -f apps/web/Dockerfile .
#   docker build -t sunshine-engine-v2 -f apps/engine/Dockerfile.v2 .
#   REHEARSAL_PG=postgresql://postgres@localhost:5432 bash ops/rehearsal/run.sh
# REHEARSAL_STRICT=1 exits non-zero when ops/rehearsal/verdict.sh reads the report as wrong.
# REHEARSAL_VIDEO=<dir> also records the browser, with captions, and writes rehearsal.mp4
# there (needs ffmpeg).
# It drops and recreates the databases itemsim, mainsim and signersim there. Every key it uses
# is a throwaway made for the run; it never touches a real exchange.
set -u
R=$(cd "$(dirname "$0")/../.." && pwd)
HERE=$R/ops/rehearsal
S=${REHEARSAL_DIR:-$(mktemp -d)}
chmod 755 "$S"
# The browser runs from the work directory: the template whose title it picks goes with it.
cp $HERE/fake-okx.mjs $HERE/browser.cjs $R/contracts/templates/sma_strike.json "$S"/
export NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
PG=${REHEARSAL_PG:?set REHEARSAL_PG to a scratch PostgreSQL superuser URL}
H=${PG#postgresql://*@}
node "$HERE/make-keys.mjs" > "$S/keys.env"
(cd $R/apps/engine && uv run -q python - >> "$S/keys.env" <<'PY'
import secrets
from cryptography.hazmat.primitives import serialization as s
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
for name in ("STRATEGY", "RECEIPT"):
    seed = secrets.token_bytes(32)
    pub = Ed25519PrivateKey.from_private_bytes(seed).public_key()
    raw = pub.public_bytes(s.Encoding.Raw, s.PublicFormat.Raw)
    print(f"{name}_SEED={seed.hex()}\n{name}_PUB={raw.hex()}")
PY
)
set -a; . "$S/keys.env"; set +a
echo "work directory: $S"
pkill -f "fake-okx.mjs"; docker rm -f sim-web sim-sup sim-signer >/dev/null 2>&1; sleep 1
for d in itemsim mainsim signersim; do psql -q $PG/postgres -c "DROP DATABASE IF EXISTS $d" -c "CREATE DATABASE $d" 2>/dev/null; done
# The same script the Release workflow runs; the URLs it hands out are the only
# passwords the components get.
DBURLS=$S/db-urls.txt; rm -f $DBURLS
# Every statement is logged, so the report can show no generated password reaches the server.
psql -q $PG/postgres -c "ALTER SYSTEM SET log_statement = 'all'" -c "SELECT pg_reload_conf()" >/dev/null
OWNERS="MAIN_DB_ADMIN_URL=$PG/mainsim HANDOFF_DB_ADMIN_URL=$PG/itemsim SIGNER_DB_ADMIN_URL=$PG/signersim"
roles() { (cd $R/apps/engine && env $OWNERS uv run -q python $R/ops/db/roles.py "$@"); }
# The server's log: REHEARSAL_PG_LOG names a command that prints it, else a postgres container
# (CI's service) or the Debian package's log file.
pglog() {
  if [ -n "${REHEARSAL_PG_LOG:-}" ]; then eval "$REHEARSAL_PG_LOG"
  elif c=$(docker ps -q --filter ancestor=postgres:17 | head -1) && [ -n "$c" ]; then docker logs "$c" 2>&1
  else cat /var/log/postgresql/*.log 2>/dev/null; fi
}
# Roles belong to the server and outlive the databases dropped above: start from none that can log in.
psql -q $PG/postgres -c "DO \$\$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['arb_supervisor','arb_strategy','arb_console','item_supervisor','item_engine','item_signer','item_console','signer_state'] LOOP IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('ALTER ROLE %I NOLOGIN PASSWORD NULL', r); END IF; END LOOP; END \$\$;"
env $OWNERS bash $R/ops/db/migrate.sh $DBURLS
url() { awk -v r="$1" '$3 == r { print $4 }' $DBURLS; }
rm -f $S/agent-token.txt $S/agent-proposed.json $S/agent-orders-done $S/token-revoked $S/agent-finished $S/human-done $S/checks.txt $S/signer.json $S/passkey.json $S/*.png $S/*.log

node $S/fake-okx.mjs > $S/okx.log 2>&1 &
docker run -d --name sim-web --network host -e PORT=3210 \
  -e MAIN_DATABASE_URL=$(url arb_console) \
  -e ITEM_STORE_URL=$(url item_console) \
  -e BETTER_AUTH_URL=http://localhost:3210 -e BETTER_AUTH_SECRET=sim-only-secret-sim-only-secret-0123456789 \
  -e SIGNER_INTAKE_PUBLIC_KEY=$SIGNER_INTAKE_PUB -e SUPERVISOR_INTAKE_PUBLIC_KEY=$SUPERVISOR_INTAKE_PUB \
  sunshine-web >/dev/null
for i in $(seq 60); do curl -s --noproxy '*' -o /dev/null http://localhost:3210/login && break; sleep 1; done

# The browser's cards show the other components' logs as they happen.
(while true; do
  docker logs sim-sup > $S/supervisor.tmp 2>&1 && mv $S/supervisor.tmp $S/supervisor.log
  docker logs sim-signer > $S/signer.tmp 2>&1 && mv $S/signer.tmp $S/signer.log
  sleep 1
done) &
LOGS=$!
node $S/browser.cjs > $S/human.log 2>&1 &
HUMAN=$!
for i in $(seq 60); do [ -f $S/passkey.json ] && break; sleep 1; done

# Where the host runs AppArmor (GitHub's Ubuntu runners), docker-default denies the supervisor the
# mounts its confinement needs even with SYS_ADMIN; its children stay confined by the supervisor.
CONFINE=""
if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then CONFINE="--security-opt apparmor=unconfined"; fi
# SYS_ADMIN lets the supervisor confine hosted code in namespaces and NET_ADMIN lets it bring
# up the loopback inside one; /sim holds the run's keys.
docker run -d --name sim-sup --network host $CONFINE --cap-add SYS_ADMIN --cap-add NET_ADMIN -e HOSTED_HIDE=/sim -v $S:/sim:ro \
  -e SUPERVISOR_DATABASE_URL=$(url arb_supervisor) \
  -e ITEM_STORE_SUPERVISOR_URL=$(url item_supervisor) \
  -e ITEM_STORE_ENGINE_URL=$(url item_engine) \
  -e SUPERVISOR_MASTER_KEY=$SUPERVISOR_MASTER -e SUPERVISOR_INTAKE_KEY=$SUPERVISOR_INTAKE_KEY \
  -e APPROVAL_PASSKEY="$(cat $S/passkey.json)" \
  -e SIGNER_RECEIPT_PUBLIC_KEY=$RECEIPT_PUB \
  -e DATABASE_URL=$(url arb_strategy) \
  -e OKX_REST_BASE_URL=http://localhost:4200 -e HOSTED_STAND_IN_VENUE=1 \
  -e CONSOLE_URL=http://localhost:3210 \
  -e ARB_ENV=rehearsal -e DRY_RUN=false -e TRADING_ENABLED=true sunshine-engine-v2 >/dev/null

# The supervisor is up once it has read its key library.
for i in $(seq 60); do docker logs sim-sup 2>&1 | grep -q "key library" && break; sleep 1; done
# The signer starts knowing no strategy: each is registered later by a human's passkey.
node -e '
const [, passkeyPath, out] = process.argv;
const passkey = JSON.parse(require("fs").readFileSync(passkeyPath, "utf8"));
require("fs").writeFileSync(out, JSON.stringify({
  passkey,
  // The address the fake OKX reports every key bound to: a library key must be bound to it.
  egress_ips: ["127.0.0.1"],
  // 2 s instead of 10: nothing here acts during a hold, and every approval waits one out.
  approval_hold_seconds: 2,
}, null, 2));' $S/passkey.json $S/signer.json.tmp && mv $S/signer.json.tmp $S/signer.json

cp $S/signer.json $S/signer-config.json; chmod 644 $S/signer-config.json
docker run -d --name sim-signer --network host -v $S/signer-config.json:/config/signer.json:ro \
  -e SIGNER_CONFIG=/config/signer.json \
  -e ITEM_STORE_URL=$(url item_signer) -e OKX_BASE_URL=http://localhost:4200 \
  -e SIGNER_DB_URL=$(url signer_state) -e SIGNER_RECEIPT_KEY_SEED=$RECEIPT_SEED \
  -e SIGNER_MASTER_KEY=$SIGNER_MASTER -e SIGNER_INTAKE_KEY=$SIGNER_INTAKE_KEY \
  -e CONSOLE_URL=http://localhost:3210 \
  sunshine-signer >/dev/null

# The outside agent works only through the console's MCP endpoint, with the token the human
# issues on the Agents page.
(cd $R/apps/engine && uv run -q python $HERE/mcp_agent.py $S http://localhost:3210 2>&1 | grep --line-buffered -v UV_NATIVE > $S/agent.log) &
for i in $(seq 1500); do [ -f $S/human-done ] && break; kill -0 $HUMAN 2>/dev/null || break; sleep 1; done
sleep 1
docker logs sim-sup > $S/supervisor.log 2>&1; docker logs sim-signer > $S/signer.log 2>&1
{
  echo "receipts (seq | status | item | fill):"
  psql $PG/itemsim -tAc "SELECT seq, body->>'status', left(body->>'item',12), body->'fill' FROM receipts ORDER BY seq" | sed 's/^/  /'
  echo "strategies (id | enabled | item key | approved):"
  psql $PG/mainsim -tAc "SELECT id, enabled, left(item_public_key,16), approved_hash IS NOT NULL FROM strategies" | sed 's/^/  /'
  echo "registrations (action | strategy): $(psql $PG/itemsim -tAc "SELECT string_agg(body->>'action' || ' ' || strategy, ', ' ORDER BY pos) FROM registrations")"
  echo "the seller's book, recorded from the venue on its first start (#77): $(psql $PG/mainsim -tAc "SELECT value FROM strategy_state WHERE strategy = 'SmaStrike-001' AND key = 'book'")"
  echo "the seller's opens: $(psql $PG/itemsim -tAc "SELECT count(*) FROM items WHERE strategy = 'SmaStrike-001' AND body->'action'->>'kind' = 'open'"); its closes filled at the venue: $(grep -cE 'filled .* buy .* on sma$' $S/okx.log)"
  echo "the flat remote strategy stopped once taken off: $(docker logs sim-sup 2>&1 | grep -c "stopped Agent-Remote-001") times"
  echo "key requests left in the item store: $(psql $PG/itemsim -tAc 'SELECT count(*) FROM key_requests')"
  echo "strategy_secrets (strategy | kind | shown | sealed, first 16 chars):"
  psql $PG/mainsim -tAc "SELECT strategy, kind, left(public_info,16), left(sealed,16) FROM strategy_secrets ORDER BY kind" | sed 's/^/  /'
  echo "signer rows holding a plaintext secret: $(psql $PG/signersim -tAc "SELECT count(*) FROM library_keys l WHERE l::text LIKE '%-trade-%secret%'") (key library)"
  echo "trade keys of strategies in the signer's registry (strategy | key | uid): $(psql $PG/signersim -tAc "SELECT string_agg(strategy || ' ' || left(trade_key, 12) || ' ' || uid, ', ' ORDER BY strategy) FROM registry WHERE trade_key IS NOT NULL")"
  echo "item store role reading the signer's database: $(psql "$(url item_signer | sed "s#/itemsim#/signersim#")" -tAc 'SELECT count(*) FROM library_keys' 2>&1 | head -1)"
  echo "rows holding a plaintext secret: $(psql $PG/mainsim -tAc "SELECT count(*) FROM strategy_secrets WHERE sealed LIKE '%sim-%'") (main), $(psql $PG/itemsim -tAc "SELECT count(*) FROM receipts WHERE body::text LIKE '%sim-%secret%'") (item store)"
  echo "engine role reading key requests: $(psql "$(url item_engine)" -tAc 'SELECT count(*) FROM key_requests' 2>&1 | head -1)"
  echo "supervisor role reading fills: $(psql "$(url arb_supervisor)" -tAc 'SELECT count(*) FROM fills' 2>&1 | head -1)"
  echo "strategy processes' role (wardens, remote hosts) reading sealed keys: $(psql "$(url arb_strategy)" -tAc 'SELECT count(*) FROM strategy_secrets' 2>&1 | head -1)"
  echo "fills recorded (strategy | side | contracts | fee): $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || side || ' ' || contracts || ' ' || coalesce(fee::text, 'none'), '; ') FROM fills")"
  suffixed=$(psql $PG/itemsim -tAc "SELECT body->'action'->'order'->>'instrument' FROM items WHERE strategy = 'Agent-Remote-001' ORDER BY pos LIMIT 1").OKX
  echo "the venue, for an order on $suffixed: $(curl -s --noproxy '*' -X POST http://localhost:4200/api/v5/trade/order -H 'ok-access-key: live-trade-agentremote' -H 'ok-access-sign: x' -H 'ok-access-timestamp: x' -H 'ok-access-passphrase: x' -d "{\"instId\":\"$suffixed\",\"clOrdId\":\"suffixcheck\",\"side\":\"sell\",\"sz\":\"1\",\"px\":\"0.015\",\"ordType\":\"limit\",\"tdMode\":\"isolated\"}")"
  echo "orders placed per account and environment (#74): $(grep -o 'placed .* on [a-z]* \(demo\|live\)$' $S/okx.log | awk '{print $(NF-1)"/"$NF}' | sort | uniq -c | awk '{print $2"="$1}' | tr '\n' ' ')"
  echo "strategy environments (#74): $(psql $PG/mainsim -tAc "SELECT string_agg(id || ' ' || env, ', ' ORDER BY id) FROM strategies")"
  # The supervisor has no Telegram token here: its outbox logs each message instead.
  told=0; missing=0
  while IFS='|' read -r h rows; do
    [ -n "$h" ] || continue
    n=$(grep -cF "等你审核：http://localhost:3210/manifest/$h" $S/supervisor.log)
    if [ "$n" = "$rows" ]; then told=$((told + rows)); else missing=$((missing + rows)); fi
  done < <(psql $PG/mainsim -tAc "SELECT manifest, count(*) FROM enable_requests GROUP BY manifest")
  echo "review requests told on Telegram: $(psql $PG/mainsim -tAc 'SELECT count(*) FROM enable_requests') requests, $told told once each with their review link, $missing not"
  echo "signer's link to the console's approval page: $(grep -q 'CONSOLE_URL is not set' $S/signer.log && echo off || echo on)"
  echo "outside agent, over MCP:"
  sed 's/^/  /' $S/agent.log
  echo "  hosted code that ran: $(docker logs sim-sup 2>&1 | grep -o "Agent-Hosted-001: code [0-9a-f]* laid out" | sort -u | tr '\n' ' ')"
  echo "  unapproved code version $(head -c 12 $S/agent-unapproved-code.txt 2>/dev/null) laid out: $(docker logs sim-sup 2>&1 | grep -c "code $(head -c 12 $S/agent-unapproved-code.txt 2>/dev/null) laid out") times"
  echo "  the seller's decision, kept by its warden (main database): $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || key || '=' || value, ', ') FROM strategy_state")"
  echo "  hosted orders (item store: strategy | kind | instrument | side | size | price): $(psql $PG/itemsim -tAc "SELECT string_agg(strategy || ' ' || (body->'action'->>'kind') || ' ' || (body->'action'->'order'->>'instrument') || ' ' || (body->'action'->'order'->>'side') || ' ' || (body->'action'->'order'->>'size') || ' ' || (body->'action'->'order'->>'price'), '; ' ORDER BY pos) FROM items WHERE strategy IN ('SmaStrike-001', 'Agent-Hosted-001')")"
  echo "  reports kept by the wardens (#92): $(psql $PG/mainsim -tAc "SELECT coalesce(string_agg(strategy || ' ' || coalesce(report->>'state', '-') || ' ' || coalesce(report->>'summary', '-'), '; ' ORDER BY strategy), 'none') FROM strategy_reports")"
  echo "  heartbeats (#92): $(psql $PG/mainsim -tAc "SELECT coalesce(string_agg(strategy || ' ' || (beat_at IS NOT NULL), '; ' ORDER BY strategy), 'none') FROM strategy_reports")"
  echo "lifecycle transitions (#93), as the supervisor stored them:"
  psql $PG/mainsim -tAc "SELECT strategy || ': ' || string_agg(from_state || '>' || to_state || '(' || event || ')', ' ' ORDER BY pos) FROM strategy_transitions GROUP BY strategy ORDER BY strategy" | sed 's/^/  /'
  echo "lifecycle now (#93): $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || state, ', ' ORDER BY strategy) FROM strategy_lifecycle")"
  echo "  rows written to the display tables since #92: $(psql $PG/mainsim -tAc "SELECT (SELECT count(*) FROM strategy_accounts) + (SELECT count(*) FROM equity_snapshots)")"
  echo "  remote host: $(docker logs sim-sup 2>&1 | grep -m1 -o "remote hosts[^\"]*")"
  echo "the console and the engine hand over through the databases only:"
  (cd $R/apps/engine && uv run -q python $HERE/handover.py "$PG" "$H" sim-sup "$(url arb_console)" "$(url item_console)" 2>&1 | grep -v UV_NATIVE) | sed 's/^/  /'
  echo "hosted code confinement (in the engine image, hostile strategies):"
  docker run --rm $CONFINE --cap-add SYS_ADMIN --cap-add NET_ADMIN sunshine-engine-v2 python -m arb.hosted.selftest 2>&1 | grep "^PASS\|^FAIL\|passed," | sed 's/^/  /'
  echo "  without CAP_SYS_ADMIN: $(docker run --rm $CONFINE sunshine-engine-v2 python -m arb.hosted.selftest --expect-refusal 2>&1 | grep "^PASS\|^FAIL")"
  echo "  supervisor: $(docker logs sim-sup 2>&1 | grep -m1 "hosted mode")"
  sleep 3
  # The local server trusts local connections without a password, so whether a password
  # changed is read from the server's own record, as a digest, never printed.
  roles="'arb_supervisor','arb_strategy','arb_console','item_supervisor','item_engine','item_signer','item_console','signer_state'"
  passwords() { psql $PG/postgres -tAc "SELECT string_agg(rolname || ':' || coalesce(rolpassword, ''), ',' ORDER BY rolname) FROM pg_authid WHERE rolname IN ($roles)" | sha256sum; }
  before=$(passwords)
  again=$(env $OWNERS bash $R/ops/db/migrate.sh $S/db-urls-again.txt 2>&1 | grep "^roles given a login")
  same=$([ "$(passwords)" = "$before" ] && echo unchanged || echo CHANGED)
  echo "migrations run again (#50): $again; component passwords: $same; console schema owner can log in: $(psql $PG/mainsim -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'console_owner'")"
  echo "commands on a run page (#72, #86):"
  grep -oE "[A-Za-z]+-[A-Za-z]*-?001 (paused from its page|resumed from its page|pause undone in its hold|leverage chosen from its page|closed from its page):.*" $S/human.log | sed 's/^/  /'
  echo "dark mode (#72):"
  grep -oE "dark mode \(#72\) .*" $S/human.log | sed 's/^/  /'
  grep -oE "(the seller took over the venue's position: .*|the seller holds a position: its 下线 is .*|Agent-Remote-001 taken off once flat|the seller's report .*|the seller's figures: .*|Agent-Remote-001 after its host was killed: .*|Agent-Remote-001 newer version approved: .*)" $S/human.log | sed 's/^/  /'
  echo "  strategies in the list (id | kind | enabled | approved): $(psql $PG/mainsim -tAc "SELECT string_agg(id || ' | ' || kind || ' | ' || enabled || ' | ' || (approved_hash IS NOT NULL), '; ' ORDER BY id) FROM strategies")"
  echo "  version 1 registrations and items: $(psql $PG/itemsim -tAc "SELECT (SELECT count(*) FROM registrations WHERE (body->>'version')::int = 1) || ' registrations, ' || (SELECT count(*) FROM items WHERE (body->>'version')::int = 1) || ' items'")"
  # Last, because it takes logins away: the console's staging succeeded, the signer's failed.
  psql -q $PG/postgres -c "ALTER ROLE arb_console NOLOGIN PASSWORD NULL" -c "ALTER ROLE item_signer NOLOGIN PASSWORD NULL"
  rm -f $S/db-urls-partial.txt; roles grant $S/db-urls-partial.txt >/dev/null
  kept=$(psql $PG/postgres -tAc "SELECT rolpassword FROM pg_authid WHERE rolname = 'arb_console'" | sha256sum)
  roles take-back $S/db-urls-partial.txt sunshine-console >/dev/null
  echo "take-back after a partial staging (#50): staged arb_console can log in: $(psql $PG/postgres -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'arb_console'"), its password kept: $([ "$(psql $PG/postgres -tAc "SELECT rolpassword FROM pg_authid WHERE rolname = 'arb_console'" | sha256sum)" = "$kept" ] && echo yes || echo no); unstaged item_signer can log in: $(psql $PG/postgres -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'item_signer'")"
  pglog > $S/pg.log
  leaked=0; given=0
  for f in $DBURLS $S/db-urls-partial.txt; do
    while read -r _ _ _ u; do
      given=$((given + 1))
      pw=$(python3 -c 'import sys, urllib.parse as u; print(u.urlsplit(sys.stdin.read().strip()).password)' <<< "$u")
      grep -qF -- "$pw" $S/pg.log && leaked=$((leaked + 1))
    done < $f
  done
  echo "server log (#50): ALTER ROLE statements logged: $(grep -c 'ALTER ROLE' $S/pg.log); generated passwords in it: $leaked of $given"
  rm -f $S/pg.log
} > $S/checks.tmp && mv $S/checks.tmp $S/checks.txt
wait $HUMAN
kill $LOGS 2>/dev/null
for f in okx human agent signer supervisor; do echo "== $f"; grep -v "UV_NATIVE\|GET /\|POST /" $S/$f.log | cut -c1-220; done
echo "== checks"; cat $S/checks.txt
if [ -n "${REHEARSAL_VIDEO:-}" ]; then
  webm=$(ls -t $REHEARSAL_VIDEO/*.webm | head -1)
  ffmpeg -loglevel error -y -i "$webm" -c:v libx264 -pix_fmt yuv420p -crf 23 -movflags +faststart "$REHEARSAL_VIDEO/rehearsal.mp4"
  echo "video: $REHEARSAL_VIDEO/rehearsal.mp4"
fi
pkill -f "fake-okx.mjs"; docker rm -f sim-web sim-sup sim-signer >/dev/null 2>&1
psql -q $PG/postgres -c "ALTER SYSTEM RESET log_statement" -c "SELECT pg_reload_conf()" >/dev/null
# REHEARSAL_STRICT=1 (CI) fails the run on anything the report shows as wrong.
if [ -n "${REHEARSAL_STRICT:-}" ]; then bash "$HERE/verdict.sh" "$S"; fi
