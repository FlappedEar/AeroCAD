#!/bin/bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Run on a Mac: lets its browsers trust the HTTPS page of AeroCAD. Asks before it changes anything.
#   trust-mac.sh <ssh host>            fetch the CA over SSH, check it, trust it for this user
#   trust-mac.sh --remove <ssh host>   take that back
# The CA can vouch for the one address of that server and for nothing else, and only for web pages.
set -euo pipefail
remove=''
if [ "${1:-}" = --remove ]; then remove=1; shift; fi
host=${1:?usage: trust-mac.sh [--remove] <ssh host>}
[ "$(uname)" = Darwin ] || { echo "This is for macOS" >&2; exit 1; }
keychain=$(security login-keychain | tr -d ' "')
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
file=$folder/aerocad.crt

ssh "$host" cat /srv/apps/aerocad-https/root.crt > "$file"
text=$(openssl x509 -in "$file" -noout -text)
print=$(openssl x509 -in "$file" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
name=$(openssl x509 -in "$file" -noout -subject | sed 's/.*CN *= *//')
address=$(echo "$text" | sed -n 's|.*IP:\([0-9.]*\)/255.255.255.255.*|\1|p' | head -1)
# Never trust a CA that could vouch for anything else: its whole list of names has to be this one.
limits=$(echo "$text" | sed 's/^ *//; s/ *$//' | awk '/^X509v3 Name Constraints:/ {on=1} on && /^(X509v3|Signature)/ && !/Name Constraints:/ {on=0} on')
only=$(printf 'X509v3 Name Constraints: critical\nPermitted:\nIP:%s/255.255.255.255\nDNS:none.invalid' "$address")
[ -n "$address" ] && [ "$limits" = "$only" ] \
  || { echo "This CA is not limited to one address. Nothing was changed" >&2; exit 1; }

echo "CA:       $name"
echo "Only for: https://$address"
echo "SHA-1:    $print"
if [ -n "$remove" ]; then
  security remove-trusted-cert "$file" 2> /dev/null || true
  security delete-certificate -Z "$print" "$keychain"
  echo "Removed. Restart the browser"
  exit
fi
read -r -p "Trust it on this Mac for web pages? [y/N] " answer
[ "$answer" = y ] || { echo "Nothing was changed"; exit 1; }
security add-trusted-cert -r trustRoot -p ssl -k "$keychain" "$file" # macOS asks for the password
echo "Done. Restart Chrome, then open the page over HTTPS"
