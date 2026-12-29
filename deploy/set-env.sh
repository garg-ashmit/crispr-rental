#!/usr/bin/env bash
# Write ONE setting into deploy/.env (mode 600). The value never appears on the screen, in the shell history or in a chat.
#   ./set-env.sh LEDGER_CLIENT_SECRET              asks on a hidden prompt
#   ./set-env.sh LEDGER_CLIENT_SECRET < file       takes the first line of a file or pipe
#   ./set-env.sh --broker <file with the password of the broker user "rental-service">      writes AMQP_URL
# Afterwards run up.sh (it checks the settings and restarts the app).
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo ".env not found: run ./up.sh prod first" >&2; exit 2; }
key="${1:?usage: set-env.sh NAME}"
if [ "$key" = --broker ]; then
  pw="$(head -1 "${2:?which file?}")"; [[ "$pw" =~ ^[A-Za-z0-9]{16,}$ ]] || { echo "that file does not hold a broker password" >&2; exit 2; }
  key=AMQP_URL; val="amqp://rental-service:${pw}@${BROKER_HOST:-crisper-broker}:5672/"; unset pw
else
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "give only the name of the setting, never the value" >&2; exit 2; }
  if [ -t 0 ]; then read -r -s -p "Value for $key (typing is hidden): " val; echo; else IFS= read -r val || true; fi
fi
[ -n "$val" ] || { echo "empty value: nothing changed" >&2; exit 1; }
if [[ "$val" == *\'* || "$val" =~ [[:cntrl:]] ]]; then echo "the value may not contain a quote or a control character: nothing changed" >&2; exit 2; fi
[[ "$val" =~ ^[A-Za-z0-9._:/@?=%+-]+$ ]] || val="'$val'"
umask 077
tmp="$(mktemp ./.env.XXXXXX)"
{ grep -v "^${key}=" .env || true; printf '%s=%s\n' "$key" "$val"; } > "$tmp"
mv "$tmp" .env
echo "$key saved"
