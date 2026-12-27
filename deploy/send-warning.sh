#!/bin/sh
# Emails that a service has failed, with the last lines of its log. blood-chat-warning@.service runs it.
# It goes out the way the emails of Blood chat do, through stunnel. README.md, "Backups", says how to set it up.
set -eu
. "${SETTINGS:-/etc/blood-chat/warning}"
unit=$1

# The password goes in through a file of its own, to stay out of the list of processes.
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
printf 'user = "%s:%s"\n' "$SMTP_USER" "$(cat "$SMTP_PASSWORD_FILE")" > "$folder/login"
{
  printf 'From: Blood chat server <%s>\nTo: <%s>\nSubject: %s failed on %s\n' "$MAIL_FROM" "$WARN" "$unit" "$(uname -n)"
  printf 'Date: %s\nContent-Type: text/plain; charset=utf-8\n\n' "$(date -uR)"
  printf '%s failed. The last lines of its log:\n\n' "$unit"
  journalctl -u "$unit" -n 15 --no-pager -o short-iso
} | sed 's/\r*$/\r/' > "$folder/mail"
curl -K "$folder/login" -sS --max-time 60 --retry 3 --url "smtp://127.0.0.1:$SMTP_PORT" \
  --mail-from "$MAIL_FROM" --mail-rcpt "$WARN" -T "$folder/mail"
echo "told $WARN that $unit failed"
