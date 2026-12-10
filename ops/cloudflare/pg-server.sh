# Sourced by the CF CPU test. A hosted server hands out a URL with a database and options
# (Neon: postgresql://u:p@host/neondb?sslmode=require&channel_binding=require); the rehearsal
# wants the server alone and appends its own database and options. Splits CPU_TEST_DATABASE_URL
# into REHEARSAL_PG (scheme, login, host) and, unless set, REHEARSAL_PG_DB (its database).
# The URL's own options are dropped: REHEARSAL_PG_QUERY and PGSSLMODE give TLS.
url=${CPU_TEST_DATABASE_URL:?CPU_TEST_DATABASE_URL is not set}
rest=${url#*://}
server=${rest%%/*}
server=${server%%\?*}
# Neon's pooled endpoint (host label ending in -pooler) refuses startup options, and the
# rehearsal sets createrole_self_grant through PGOPTIONS; the same host without -pooler is
# Neon's direct endpoint.
case $server in *-pooler.*) server=${server/-pooler./.} ;; esac
path=
case $rest in */*) path=${rest#*/} ;; esac
db=${path%%\?*}
export REHEARSAL_PG="postgresql://$server"
export REHEARSAL_PG_DB="${REHEARSAL_PG_DB:-${db:-postgres}}"
unset url rest server path db
