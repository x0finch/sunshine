#!/usr/bin/env bash
# Applies every schema migration to the three databases and gives each component role that
# cannot log in yet a login and a fresh password (#50). A human only creates the databases.
#
#   MAIN_DB_ADMIN_URL=... HANDOFF_DB_ADMIN_URL=... SIGNER_DB_ADMIN_URL=... \
#     bash ops/db/migrate.sh <urls-file>
#
# The owner URLs are the databases' highest-privilege addresses, direct (not pooled), and
# only ever travel in the environment. For each role given a login here, one line
# "<fly app> <secret name> <role> <url>" is appended to <urls-file>, mode 600; nothing
# secret is printed. A role that can already log in is never touched, so a second run
# changes no password and breaks no running app. `roles.py take-back` undoes the logins of
# apps that did not receive their URLs.
set -euo pipefail

: "${MAIN_DB_ADMIN_URL:?}" "${HANDOFF_DB_ADMIN_URL:?}" "${SIGNER_DB_ADMIN_URL:?}"
OUT=${1:?usage: migrate.sh <urls-file>}
R=$(cd "$(dirname "$0")/../.." && pwd)
umask 077
roles() { (cd "$R/apps/engine" && uv run -q python "$R/ops/db/roles.py" "$@"); }
# An owner that is not a superuser (Neon's) gets the privileges of each role it creates, as a
# superuser has them, so a later migration can alter or drop that role. A pooled address
# refuses this option: the owner URLs are direct.
export PGOPTIONS="-c createrole_self_grant=set,inherit"

(cd "$R/apps/signer" && pnpm -s db:migrate)
(cd "$R/apps/signer" && pnpm -s db:migrate:signer)
(cd "$R/apps/engine" && DATABASE_URL=$MAIN_DB_ADMIN_URL uv run -q python -m arb.cli migrate)
roles console-owner -- pnpm -s --dir "$R/apps/web" db:migrate
roles grant "$OUT"
