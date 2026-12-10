#!/usr/bin/env bash
# Applies every schema migration to the three databases and gives each component role that
# cannot log in yet a login and a fresh password (#50). A human only creates the databases.
#
#   MAIN_OWNER_URL=... ITEM_STORE_OWNER_URL=... SIGNER_DB_OWNER_URL=... \
#     bash ops/db/migrate.sh <urls-file>
#
# The owner URLs are the databases' highest-privilege addresses, direct (not pooled). For
# each role given a login here, one line "<fly app> <secret name> <role> <url>" is appended
# to <urls-file>, created mode 600; nothing secret is printed. A role that can already log in
# is never touched, so a second run changes no password and breaks no running app.
set -euo pipefail

: "${MAIN_OWNER_URL:?}" "${ITEM_STORE_OWNER_URL:?}" "${SIGNER_DB_OWNER_URL:?}"
OUT=${1:?usage: migrate.sh <urls-file>}
R=$(cd "$(dirname "$0")/../.." && pwd)
umask 077
touch "$OUT"

# The owner URL with another user and password; host, database and options stay.
as_role() {
  python3 -c '
import sys, urllib.parse as u
p = u.urlsplit(sys.argv[1])
host = p.hostname if ":" not in (p.hostname or "") else f"[{p.hostname}]"
netloc = f"{sys.argv[2]}:{sys.argv[3]}@{host}" + (f":{p.port}" if p.port else "")
print(u.urlunsplit((p.scheme, netloc, p.path, p.query, p.fragment)))' "$1" "$2" "$3"
}

sql() { psql -X -q -v ON_ERROR_STOP=1 "$1" -tAc "$2"; }

(cd "$R/apps/signer" && ITEM_STORE_OWNER_URL=$ITEM_STORE_OWNER_URL pnpm -s db:migrate)
(cd "$R/apps/signer" && SIGNER_DB_OWNER_URL=$SIGNER_DB_OWNER_URL pnpm -s db:migrate:signer)
(cd "$R/apps/engine" && DATABASE_URL=$MAIN_OWNER_URL uv run -q python -m arb.cli migrate)

# The console's schema belongs to a role of its own (docs/v2-setup.md). It can log in only
# while its migrations run, with a password that lives no longer than this script.
owner_pw=$(openssl rand -hex 24)
sql "$MAIN_OWNER_URL" "DO \$\$ BEGIN CREATE ROLE console_owner; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;"
sql "$MAIN_OWNER_URL" "ALTER ROLE console_owner LOGIN PASSWORD '$owner_pw'"
sql "$MAIN_OWNER_URL" "DO \$\$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO console_owner', current_database()); END \$\$;"
trap 'sql "$MAIN_OWNER_URL" "ALTER ROLE console_owner NOLOGIN PASSWORD NULL" || true' EXIT
(cd "$R/apps/web" && CONSOLE_SCHEMA_OWNER_URL=$(as_role "$MAIN_OWNER_URL" console_owner "$owner_pw") pnpm -s db:migrate)

new=()
login() {
  local owner=$1 role=$2 app=$3 secret=$4
  local can
  can=$(sql "$owner" "SELECT rolcanlogin FROM pg_roles WHERE rolname = '$role'")
  if [ -z "$can" ]; then
    echo "role $role does not exist: its migrations did not run" >&2
    exit 1
  fi
  [ "$can" = f ] || return 0
  local pw
  pw=$(openssl rand -hex 24)
  sql "$owner" "ALTER ROLE $role LOGIN PASSWORD '$pw'"
  echo "$app $secret $role $(as_role "$owner" "$role" "$pw")" >> "$OUT"
  new+=("$role")
}
login "$MAIN_OWNER_URL" arb_supervisor sunshine-engine SUPERVISOR_DATABASE_URL
login "$MAIN_OWNER_URL" arb_strategy sunshine-engine DATABASE_URL
login "$ITEM_STORE_OWNER_URL" item_supervisor sunshine-engine ITEM_STORE_SUPERVISOR_URL
login "$ITEM_STORE_OWNER_URL" item_engine sunshine-engine ITEM_STORE_ENGINE_URL
login "$ITEM_STORE_OWNER_URL" item_signer sunshine-signer ITEM_STORE_URL
login "$SIGNER_DB_OWNER_URL" signer_state sunshine-signer SIGNER_DB_URL
login "$MAIN_OWNER_URL" arb_console sunshine-console MAIN_DATABASE_URL
login "$ITEM_STORE_OWNER_URL" item_console sunshine-console ITEM_STORE_URL
echo "roles given a login: ${#new[@]}${new[*]:+ (${new[*]})}"
