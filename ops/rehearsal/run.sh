#!/usr/bin/env bash
# Local rehearsal of the whole v2 path, every component as its own process and DB role:
# fake OKX, console (the Worker build, under wrangler dev), a human with a virtual passkey, supervisor (with each strategy's warden and
# confined node as its children), signer. The console and the engine share no port: they hand
# over through the main database and the item store only (decision D12).
#
# Needs: Docker, Node 26 with Playwright's Chromium, and a scratch PostgreSQL superuser URL:
#   docker build -t sunshine-signer -f apps/signer/Dockerfile .
#   pnpm --filter @sunshine/web build
#   docker build -t sunshine-engine-v2 -f apps/engine/Dockerfile.v2 .
#   REHEARSAL_PG=postgresql://postgres@localhost:5432 bash ops/rehearsal/run.sh
# REHEARSAL_STRICT=1 exits non-zero when ops/rehearsal/verdict.sh reads the report as wrong.
# REHEARSAL_VIDEO=<dir> also records the browser, with captions, and writes rehearsal.mp4
# there (needs ffmpeg).
# REHEARSAL_CONSOLE_URL=<url> uses a console already deployed there instead of wrangler dev
# (workflow CF CPU test): REHEARSAL_PHASE=prepare makes the keys, databases and roles and the
# console's settings, then stops so the console can be deployed with them; REHEARSAL_PHASE=run
# then runs the rest with the same REHEARSAL_DIR.
# It drops and recreates the databases itemsim, mainsim and signersim there, from the database
# REHEARSAL_PG_DB (postgres). A role with only CREATEDB and CREATEROLE is enough (Neon's and
# Supabase's default role); the three #50 checks that read the server's log or pg_authid need
# a superuser and say "not checked" without one. Every key it uses
# is a throwaway made for the run; it never touches a real exchange.
set -u
R=$(cd "$(dirname "$0")/../.." && pwd)
HERE=$R/ops/rehearsal
S=${REHEARSAL_DIR:-$(mktemp -d)}
chmod 755 "$S"
PHASE=${REHEARSAL_PHASE:-all}
CONSOLE=${REHEARSAL_CONSOLE_URL:-http://localhost:3210}
cp $HERE/fake-okx.mjs $HERE/browser.cjs "$S"/
export NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
PG=${REHEARSAL_PG:?set REHEARSAL_PG to a scratch PostgreSQL superuser URL}
H=${PG#postgresql://*@}
if [ "$PHASE" != run ]; then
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
fi
set -a; . "$S/keys.env"; set +a
echo "work directory: $S"
pkill -f "fake-okx.mjs"; pkill -f "wrangler.* dev .*--port 3211"; pkill -f "rehearsal/cpu.mjs"; docker rm -f sim-sup sim-signer >/dev/null 2>&1; sleep 1
DBURLS=$S/db-urls.txt
ADMIN_DB=${REHEARSAL_PG_DB:-postgres}
SUPER=$(psql $PG/$ADMIN_DB -tAc "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
# Without a superuser, PostgreSQL 16 and later give a CREATEROLE role no use of the roles it
# creates, and migration 0013's DROP OWNED BY arb_control needs it: the role takes it, for
# this run's connections only.
if [ "$SUPER" != t ]; then
  [ "$(psql $PG/$ADMIN_DB -tAc 'SHOW server_version_num')" -ge 160000 ] || { echo "needs PostgreSQL 16 or later, or a superuser"; exit 1; }
  export PGOPTIONS="-c createrole_self_grant=set,inherit"
fi
# REHEARSAL_PG_QUERY (such as ?sslmode=require) rides on the owner URLs into every URL handed out.
# REHEARSAL_DOCKER_ARGS adds arguments to the supervisor's and the signer's docker run (such as
# a CA for a test server's certificate).
Q=${REHEARSAL_PG_QUERY:-}
OWNERS="MAIN_OWNER_URL=$PG/mainsim$Q ITEM_STORE_OWNER_URL=$PG/itemsim$Q SIGNER_DB_OWNER_URL=$PG/signersim$Q"
roles() { (cd $R/apps/engine && env $OWNERS uv run -q python $R/ops/db/roles.py "$@"); }
url() { awk -v r="$1" '$3 == r { print $4 }' $DBURLS; }
# The server's log: REHEARSAL_PG_LOG names a command that prints it, else a postgres container
# (CI's service) or the Debian package's log file.
pglog() {
  if [ -n "${REHEARSAL_PG_LOG:-}" ]; then eval "$REHEARSAL_PG_LOG"
  elif c=$(docker ps -q --filter ancestor=postgres:17 | head -1) && [ -n "$c" ]; then docker logs "$c" 2>&1
  else cat /var/log/postgresql/*.log 2>/dev/null; fi
}
if [ "$PHASE" != run ]; then
for d in itemsim mainsim signersim; do psql -q $PG/$ADMIN_DB -c "DROP DATABASE IF EXISTS $d" -c "CREATE DATABASE $d" 2>/dev/null; done
# The same script the Release workflow runs (#50); the URLs it hands out are the only
# passwords the components get.
rm -f $DBURLS
# Every statement is logged, so the report can show no generated password reaches the server.
[ "$SUPER" = t ] && psql -q $PG/$ADMIN_DB -c "ALTER SYSTEM SET log_statement = 'all'" -c "SELECT pg_reload_conf()" >/dev/null
# Roles belong to the server and outlive the databases dropped above: start from none that can log in.
psql -q $PG/$ADMIN_DB -c "DO \$\$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['arb_supervisor','arb_strategy','arb_console','item_supervisor','item_engine','item_signer','item_console','signer_state'] LOOP IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('ALTER ROLE %I NOLOGIN PASSWORD NULL', r); END IF; END LOOP; END \$\$;"
env $OWNERS bash $R/ops/db/migrate.sh $DBURLS || { echo "REHEARSAL FAIL: the migrations did not run"; exit 1; }
# The console's settings, which a deployed Worker holds as secrets.
(umask 077; cat > $S/console.vars <<EOF
BETTER_AUTH_URL=$CONSOLE
BETTER_AUTH_SECRET=sim-only-secret-sim-only-secret-0123456789
ALLOWED_EMAILS=me@example.com
SIGNER_INTAKE_PUBLIC_KEY=$SIGNER_INTAKE_PUB
SUPERVISOR_INTAKE_PUBLIC_KEY=$SUPERVISOR_INTAKE_PUB
EOF
)
fi
if [ "$PHASE" = prepare ]; then echo "prepared: deploy the console at $CONSOLE, then run REHEARSAL_PHASE=run"; exit 0; fi
rm -f $S/enroll-link.txt $S/agent-token.txt $S/agent-proposed.json $S/agent-orders-done $S/token-revoked $S/agent-finished $S/human-done $S/checks.txt $S/signer.json $S/passkey.json $S/*.png $S/*.log

node $S/fake-okx.mjs > $S/okx.log 2>&1 &
# The console runs as it does on Cloudflare: the Worker build in workerd, its secrets read from
# an env file the way a deployed Worker reads them, and each database reached through its
# Hyperdrive binding, which wrangler dev points straight at the database.
rm -f $S/cpu.stop $S/cpu.json $S/probes-browser.jsonl
if [ -n "${REHEARSAL_CONSOLE_URL:-}" ]; then
  # The browser goes to the deployed console itself (its passkeys belong to that origin); the
  # agent goes through ops/rehearsal/cpu.mjs on 3210, which tags its requests for cpu-report.mjs.
  node $HERE/cpu.mjs 3210 $CONSOLE $R/apps/web/dist/server $S/cpu.stop $S/cpu.json > $S/cpu.log 2>&1 &
  for i in $(seq 60); do curl -s -o /dev/null $CONSOLE/login && break; sleep 1; done
else
(cd $R/apps/web && CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_MAIN_DB=$(url arb_console) \
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_ITEM_STORE=$(url item_console) \
  exec node_modules/.bin/wrangler dev -c dist/server/wrangler.json --port 3211 \
  --inspector-port ${REHEARSAL_INSPECTOR_PORT:-9230} --env-file $S/console.vars \
  --show-interactive-dev-session=false > $S/console.log 2>&1) &
# Everyone reaches the console on 3210 through ops/rehearsal/cpu.mjs, which writes the CPU
# time of each request to cpu.json at the end.
node $HERE/cpu.mjs 3210 3211 $R/apps/web/dist/server $S/cpu.stop $S/cpu.json > $S/cpu.log 2>&1 &
for i in $(seq 60); do curl -s --noproxy '*' -o /dev/null http://localhost:3210/login && break; sleep 1; done
fi

# The browser's cards show the other components' logs as they happen.
(while true; do
  docker logs sim-sup > $S/supervisor.tmp 2>&1 && mv $S/supervisor.tmp $S/supervisor.log
  docker logs sim-signer > $S/signer.tmp 2>&1 && mv $S/signer.tmp $S/signer.log
  sleep 1
done) &
LOGS=$!
# The human's sign-in passkey, as docs/v2-setup.md has them make it: a token from the one-file
# script on their computer, its hash stored by the workflow Enroll's own step, the link opened
# in their browser.
enroll=$(bash $R/ops/enroll/sunshine-enroll.sh $CONSOLE)
(umask 077; grep -o "$CONSOLE/enroll#[0-9a-f]\{64\}" <<< "$enroll" > $S/enroll-link.txt)
(cd $R/apps/engine && env MAIN_OWNER_URL=$PG/mainsim$Q ALLOWED_EMAILS=me@example.com ENROLL_EMAIL=me@example.com \
  ENROLL_TOKEN_SHA256=$(grep token_sha256 <<< "$enroll" | grep -o '[0-9a-f]\{64\}') \
  uv run -q python $R/ops/db/roles.py console-owner -- pnpm -s --dir $R/apps/web enroll:record 2>&1 | grep -v UV_NATIVE)
REHEARSAL_CONSOLE_URL=${REHEARSAL_CONSOLE_URL:-} node $S/browser.cjs > $S/human.log 2>&1 &
HUMAN=$!
for i in $(seq 60); do [ -f $S/passkey.json ] && break; sleep 1; done

# Where the host runs AppArmor (GitHub's Ubuntu runners), docker-default denies the supervisor the
# mounts its confinement needs even with SYS_ADMIN; its children stay confined by the supervisor.
CONFINE=""
if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then CONFINE="--security-opt apparmor=unconfined"; fi
# SYS_ADMIN lets the supervisor confine hosted code in namespaces and NET_ADMIN lets it bring
# up the loopback inside one; /sim holds the run's keys.
docker run -d --name sim-sup --network host ${REHEARSAL_DOCKER_ARGS:-} $CONFINE --cap-add SYS_ADMIN --cap-add NET_ADMIN -e HOSTED_HIDE=/sim -v $S:/sim:ro \
  -e SUPERVISOR_DATABASE_URL=$(url arb_supervisor) \
  -e ITEM_STORE_SUPERVISOR_URL=$(url item_supervisor) \
  -e ITEM_STORE_ENGINE_URL=$(url item_engine) \
  -e SUPERVISOR_MASTER_KEY=$SUPERVISOR_MASTER -e SUPERVISOR_INTAKE_KEY=$SUPERVISOR_INTAKE_KEY \
  -e APPROVAL_PASSKEY="$(cat $S/passkey.json)" \
  -e SIGNER_RECEIPT_PUBLIC_KEY=$RECEIPT_PUB \
  -e DATABASE_URL=$(url arb_strategy) \
  -e OKX_REST_BASE_URL=http://localhost:4200 -e HOSTED_STAND_IN_VENUE=1 \
  -e ARB_ENV=rehearsal -e DRY_RUN=false -e TRADING_ENABLED=true sunshine-engine-v2 >/dev/null

# The supervisor is up once it has published the release's risk files for the console.
for i in $(seq 60); do [ "$(psql $PG/mainsim -tAc 'SELECT count(*) FROM risk_files')" != 0 ] && break; sleep 1; done
# The signer starts knowing no strategy: each is registered later by a human's passkey.
node -e '
const [, passkeyPath, out] = process.argv;
const passkey = JSON.parse(require("fs").readFileSync(passkeyPath, "utf8"));
require("fs").writeFileSync(out, JSON.stringify({
  env: "preview", passkey,
  rules: { instruments: ["BTC-USD-"], maxSize: "1", priceBand: 0.2 },
}, null, 2));' $S/passkey.json $S/signer.json.tmp && mv $S/signer.json.tmp $S/signer.json

cp $S/signer.json $S/signer-config.json; chmod 644 $S/signer-config.json
docker run -d --name sim-signer --network host ${REHEARSAL_DOCKER_ARGS:-} -v $S/signer-config.json:/config/signer.json:ro \
  -e SIGNER_CONFIG=/config/signer.json \
  -e ITEM_STORE_URL=$(url item_signer) -e OKX_BASE_URL=http://localhost:4200 \
  -e SIGNER_DB_URL=$(url signer_state) -e SIGNER_RECEIPT_KEY_SEED=$RECEIPT_SEED \
  -e SIGNER_MASTER_KEY=$SIGNER_MASTER -e SIGNER_INTAKE_KEY=$SIGNER_INTAKE_KEY \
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
  echo "the seller's open filled at the venue: $(grep -cE 'filled .* on sma\b' $S/okx.log) times; its own cancels: $(psql $PG/itemsim -tAc "SELECT count(*) FROM items WHERE strategy = 'SmaStrike-001' AND body->'action'->>'kind' = 'cancel'")"
  echo "the seller stopped once taken off: $(docker logs sim-sup 2>&1 | grep -c "stopped SmaStrike-001") times"
  echo "key requests left in the item store: $(psql $PG/itemsim -tAc 'SELECT count(*) FROM key_requests')"
  echo "strategy_secrets (strategy | kind | shown | sealed, first 16 chars):"
  psql $PG/mainsim -tAc "SELECT strategy, kind, left(public_info,16), left(sealed,16) FROM strategy_secrets ORDER BY kind" | sed 's/^/  /'
  echo "signer rows holding a plaintext secret: $(psql $PG/signersim -tAc "SELECT count(*) FROM vault_keys v WHERE v::text LIKE '%sim-trade-secret%'")"
  echo "trade keys in the signer's database (subaccount | fingerprint): $(psql $PG/signersim -tAc "SELECT string_agg(subaccount || ' ' || fingerprint, ', ') FROM vault_keys")"
  echo "item store role reading the signer's database: $(psql "$(url item_signer | sed "s#/itemsim#/signersim#")" -tAc 'SELECT count(*) FROM vault_keys' 2>&1 | head -1)"
  echo "rows holding a plaintext secret: $(psql $PG/mainsim -tAc "SELECT count(*) FROM strategy_secrets WHERE sealed LIKE '%sim-%'") (main), $(psql $PG/itemsim -tAc "SELECT count(*) FROM receipts WHERE body::text LIKE '%sim-%secret%'") (item store)"
  echo "engine role reading key requests: $(psql "$(url item_engine)" -tAc 'SELECT count(*) FROM key_requests' 2>&1 | head -1)"
  echo "supervisor role reading fills: $(psql "$(url arb_supervisor)" -tAc 'SELECT count(*) FROM fills' 2>&1 | head -1)"
  echo "strategy processes' role (wardens, remote hosts) reading sealed keys: $(psql "$(url arb_strategy)" -tAc 'SELECT count(*) FROM strategy_secrets' 2>&1 | head -1)"
  echo "fills recorded (strategy | side | contracts | fee): $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || side || ' ' || contracts || ' ' || coalesce(fee::text, 'none'), '; ') FROM fills")"
  suffixed=$(psql $PG/itemsim -tAc "SELECT body->'action'->'order'->>'instrument' FROM items WHERE strategy = 'Agent-Remote-001' ORDER BY pos LIMIT 1").OKX
  echo "the venue, for an order on $suffixed: $(curl -s --noproxy '*' -X POST http://localhost:4200/api/v5/trade/order -H 'ok-access-key: sim-trade-agentremote' -H 'ok-access-sign: x' -H 'ok-access-timestamp: x' -H 'ok-access-passphrase: x' -H 'x-simulated-trading: 1' -d "{\"instId\":\"$suffixed\",\"clOrdId\":\"suffixcheck\",\"side\":\"sell\",\"sz\":\"1\",\"px\":\"0.015\",\"ordType\":\"limit\",\"tdMode\":\"isolated\"}")"
  echo "outside agent, over MCP:"
  sed 's/^/  /' $S/agent.log
  echo "  hosted code that ran: $(docker logs sim-sup 2>&1 | grep -o "Agent-Hosted-001: code [0-9a-f]* laid out" | sort -u | tr '\n' ' ')"
  echo "  unapproved code version $(head -c 12 $S/agent-unapproved-code.txt 2>/dev/null) laid out: $(docker logs sim-sup 2>&1 | grep -c "code $(head -c 12 $S/agent-unapproved-code.txt 2>/dev/null) laid out") times"
  echo "  the seller's decision, kept by its warden (main database): $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || key || '=' || value, ', ') FROM strategy_state")"
  echo "  hosted orders (item store: strategy | kind | instrument | side | size | price): $(psql $PG/itemsim -tAc "SELECT string_agg(strategy || ' ' || (body->'action'->>'kind') || ' ' || (body->'action'->'order'->>'instrument') || ' ' || (body->'action'->'order'->>'side') || ' ' || (body->'action'->'order'->>'size') || ' ' || (body->'action'->'order'->>'price'), '; ' ORDER BY pos) FROM items WHERE strategy IN ('SmaStrike-001', 'Agent-Hosted-001')")"
  # A warden publishes its account every sample_interval_secs (60): wait for the one after
  # every fill rather than read an older one.
  for i in $(seq 90); do
    [ "$(psql $PG/mainsim -tAc "SELECT count(*) FROM strategy_accounts WHERE positions <> '[]'")" = 3 ] && break; sleep 1
  done
  echo "  accounts published by the wardens: $(psql $PG/mainsim -tAc "SELECT string_agg(strategy || ' ' || equity || ' ' || positions::text, '; ') FROM strategy_accounts")"
  echo "  strategies held back by an unexplained subaccount: $(docker logs sim-sup 2>&1 | grep -c "does not start: its subaccount") lines"
  echo "  remote host: $(docker logs sim-sup 2>&1 | grep -m1 -o "remote hosts[^\"]*")"
  echo "the console and the engine hand over through the databases only:"
  (cd $R/apps/engine && uv run -q python $HERE/handover.py "$PG" "$H" sim-sup "$(url arb_console)" "$(url item_console)" $S/console.vars 2>&1 | grep -v UV_NATIVE) | sed 's/^/  /'
  echo "hosted code confinement (in the engine image, hostile strategies):"
  docker run --rm $CONFINE --cap-add SYS_ADMIN --cap-add NET_ADMIN sunshine-engine-v2 python -m arb.hosted.selftest 2>&1 | grep "^PASS\|^FAIL\|passed," | sed 's/^/  /'
  echo "  without CAP_SYS_ADMIN: $(docker run --rm $CONFINE sunshine-engine-v2 python -m arb.hosted.selftest --expect-refusal 2>&1 | grep "^PASS\|^FAIL")"
  echo "  supervisor: $(docker logs sim-sup 2>&1 | grep -m1 "hosted mode")"
  sleep 3
  # The local server trusts local connections without a password, so whether a password
  # changed is read from the server's own record, as a digest, never printed.
  roles="'arb_supervisor','arb_strategy','arb_console','item_supervisor','item_engine','item_signer','item_console','signer_state'"
  NOT_CHECKED="not checked (needs a superuser)"
  passwords() { [ "$SUPER" = t ] || { echo "$NOT_CHECKED"; return; }; psql $PG/$ADMIN_DB -tAc "SELECT string_agg(rolname || ':' || coalesce(rolpassword, ''), ',' ORDER BY rolname) FROM pg_authid WHERE rolname IN ($roles)" | sha256sum; }
  before=$(passwords)
  again=$(env $OWNERS bash $R/ops/db/migrate.sh $S/db-urls-again.txt 2>&1 | grep "^roles given a login")
  same=$([ "$(passwords)" = "$before" ] && echo unchanged || echo CHANGED)
  [ "$SUPER" = t ] || same=$NOT_CHECKED
  echo "migrations run again (#50): $again; component passwords: $same; console schema owner can log in: $(psql $PG/mainsim -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'console_owner'")"
  echo "resume with a passkey (#48 A4): $(grep -o "Agent-Hosted-001 after the passkey resume: [A-Z]*" $S/human.log | tail -1); supervisor: $(docker logs sim-sup 2>&1 | grep -c "Agent-Hosted-001 ACTIVE") resumes"
  echo "  strategies in the list (id | kind | enabled | approved): $(psql $PG/mainsim -tAc "SELECT string_agg(id || ' | ' || kind || ' | ' || enabled || ' | ' || (approved_hash IS NOT NULL), '; ' ORDER BY id) FROM strategies")"
  echo "  version 1 registrations and items: $(psql $PG/itemsim -tAc "SELECT (SELECT count(*) FROM registrations WHERE (body->>'version')::int = 1) || ' registrations, ' || (SELECT count(*) FROM items WHERE (body->>'version')::int = 1) || ' items'")"
  # Last, because it takes logins away: the console's staging succeeded, the signer's failed.
  psql -q $PG/$ADMIN_DB -c "ALTER ROLE arb_console NOLOGIN PASSWORD NULL" -c "ALTER ROLE item_signer NOLOGIN PASSWORD NULL"
  rm -f $S/db-urls-partial.txt; roles grant $S/db-urls-partial.txt >/dev/null
  kept=$([ "$SUPER" = t ] && psql $PG/$ADMIN_DB -tAc "SELECT rolpassword FROM pg_authid WHERE rolname = 'arb_console'" | sha256sum)
  roles take-back $S/db-urls-partial.txt sunshine-console >/dev/null
  echo "take-back after a partial staging (#50): staged arb_console can log in: $(psql $PG/$ADMIN_DB -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'arb_console'"), its password kept: $([ "$SUPER" != t ] && echo "$NOT_CHECKED" || { [ "$(psql $PG/$ADMIN_DB -tAc "SELECT rolpassword FROM pg_authid WHERE rolname = 'arb_console'" | sha256sum)" = "$kept" ] && echo yes || echo no; }); unstaged item_signer can log in: $(psql $PG/$ADMIN_DB -tAc "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'item_signer'")"
  if [ "$SUPER" = t ]; then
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
  else echo "server log (#50): $NOT_CHECKED"; fi
} > $S/checks.tmp && mv $S/checks.tmp $S/checks.txt
wait $HUMAN
touch $S/cpu.stop; for i in $(seq 30); do [ -f $S/cpu.json ] && break; sleep 1; done
kill $LOGS 2>/dev/null
for f in okx human agent signer supervisor; do echo "== $f"; grep -v "UV_NATIVE\|GET /\|POST /" $S/$f.log | cut -c1-220; done
echo "== checks"; cat $S/checks.txt
if [ -n "${REHEARSAL_VIDEO:-}" ]; then
  webm=$(ls -t $REHEARSAL_VIDEO/*.webm | head -1)
  ffmpeg -loglevel error -y -i "$webm" -c:v libx264 -pix_fmt yuv420p -crf 23 -movflags +faststart "$REHEARSAL_VIDEO/rehearsal.mp4"
  echo "video: $REHEARSAL_VIDEO/rehearsal.mp4"
fi
pkill -f "fake-okx.mjs"; pkill -f "wrangler.* dev .*--port 3211"; pkill -f "rehearsal/cpu.mjs"; docker rm -f sim-sup sim-signer >/dev/null 2>&1
[ "$SUPER" = t ] && psql -q $PG/$ADMIN_DB -c "ALTER SYSTEM RESET log_statement" -c "SELECT pg_reload_conf()" >/dev/null
# REHEARSAL_STRICT=1 (CI) fails the run on anything the report shows as wrong.
if [ -n "${REHEARSAL_STRICT:-}" ]; then bash "$HERE/verdict.sh" "$S"; fi
