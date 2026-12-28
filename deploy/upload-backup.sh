#!/bin/sh
# Encrypts the newest nightly copy of the database and puts it in a bucket of Cloudflare R2, or of another
# service that speaks S3. blood-chat-upload.service runs it. README.md, "Backups", says how to set it up.
# Only the key that locks is on this machine, so what is uploaded can't be read from here.
set -eu
. "${SETTINGS:-/etc/blood-chat/upload}"
from=${FROM:-/var/backups/blood-chat}

newest=
for file in "$from"/chat-????-??-??.db; do [ -f "$file" ] && newest=$file; done
[ -n "$newest" ] || { echo "no copy in $from" >&2; exit 1; }

folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
locked=$folder/locked
age -r "$RECIPIENT" -o "$locked" "$newest"

# The time is in the name because a bucket with a lock refuses to write over anything. The service
# compares what arrives with the checksum, and the keys go in through a pipe to stay out of the list of processes.
name=chat-$(date -u +%FT%H%M%SZ).db.age
sum=$(sha256sum "$locked" | cut -d' ' -f1)
printf 'user = "%s:%s"\n' "$ACCESS_KEY_ID" "$SECRET_ACCESS_KEY" |
  curl -K - -sS --fail-with-body --connect-timeout 20 --retry 3 --aws-sigv4 "aws:amz:auto:s3" \
    -H "x-amz-content-sha256: $sum" -T "$locked" "$BUCKET_URL/$name"
echo "uploaded $(basename "$newest") as $name"
