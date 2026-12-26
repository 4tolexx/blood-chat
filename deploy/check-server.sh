#!/bin/sh
# Can this machine run Blood chat? Run it on a new server before installing anything. It changes nothing.
#   ssh root@ADDRESS sh -s < deploy/check-server.sh
failed=0
good() { echo "ok    $1"; }
bad() { echo "FAIL  $1"; failed=1; }

# Blood makes programs for x86-64-v3, and they die with "Illegal instruction" on anything older.
# lzcnt is called abm here.
missing=
for flag in avx avx2 bmi1 bmi2 f16c fma abm movbe xsave; do
  grep -m1 '^flags' /proc/cpuinfo | grep -qw "$flag" || missing="$missing $flag"
done
name=$(sed -n 's/^model name[^:]*: //p' /proc/cpuinfo | head -n 1)
if [ -z "$missing" ]; then good "processor: ${name:-unknown}"; else bad "processor: ${name:-unknown} lacks$missing"; fi

# The program is built on Ubuntu 26.04 and takes its C library from the machine it runs on.
# `objdump -T blood_chat | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -n 1` says what it needs.
needs=2.42
has=$(getconf GNU_LIBC_VERSION 2>/dev/null | cut -d' ' -f2)
if [ -n "$has" ] && [ "$(printf '%s\n' "$needs" "$has" | sort -V | head -n 1)" = "$needs" ]; then
  good "C library: glibc $has"
else
  bad "C library: glibc ${has:-not found}, and the program needs $needs. Ubuntu 26.04 has it"
fi

# Port 465 is the way to the email service. Many hosts close it. Port 443 tells a closed port from a
# machine without any connection.
reach() {
  timeout 15 openssl s_client -4 -connect "$1:$2" -servername "$1" -verify_hostname "$1" -verify_return_error </dev/null >/dev/null 2>&1
}
if ! command -v openssl >/dev/null; then bad "port 465: can't tell without openssl"
elif reach smtp.gmail.com 465; then good "port 465: Gmail answers, with a good certificate"
elif reach www.google.com 443; then bad "port 465: closed, though port 443 is open. Ask the host to open it"
else bad "port 465: can't tell, because port 443 doesn't work either"
fi

exit "$failed"
