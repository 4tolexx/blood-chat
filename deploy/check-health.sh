#!/bin/sh
# Tells a service elsewhere that all is well here, or what isn't. When it hears nothing any more, that service sends
# the warning, which this machine couldn't. blood-chat-health.timer runs it. README.md, "When it is down", says how to
# set it up.
set -eu
. "${SETTINGS:-/etc/blood-chat/health}"
wrong=

# Through the proxy, as people come in. It tries for a minute, because an update restarts the server.
curl -fsS -o /dev/null --max-time 10 --retry 6 --retry-delay 10 --retry-max-time 60 --retry-all-errors "$SITE/ways" ||
  wrong="$SITE doesn't answer.
"
size=$(($(stat -c %s "$DATABASE") / 1000000)) most=${MAX_DATABASE_MB:-10000}
[ "$size" -lt $((most * 8 / 10)) ] || wrong="${wrong}The database has $size MB of the $most it may have.
"
# The nightly copies are on it as well.
used=$(df --output=pcent "$DATABASE" | tr -dc 0-9)
[ "$used" -lt 80 ] || wrong="${wrong}The disk is $used % full.
"

if [ "$wrong" ]; then
  printf '%s' "$wrong" >&2
  PING_URL=$PING_URL/fail
fi
printf '%s' "${wrong:-All is well.}" |
  curl -fsS -o /dev/null --max-time 10 --retry 5 --data-binary @- "$PING_URL"
