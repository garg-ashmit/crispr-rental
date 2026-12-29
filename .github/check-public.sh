#!/usr/bin/env bash
# This repository is public. Fails when something appears that belongs to a real installation: an address, a host, an e-mail address, a path of somebody's computer, a file of notes.
# It lists what is ALLOWED, so that it does not itself tell what is private. Looks at the newest state and at every commit text and author.
set -euo pipefail
cd "$(dirname "$0")/.."
bad=0; found() { [ -z "$2" ] || { printf 'NOT FOR A PUBLIC REPOSITORY: %s\n%s\n' "$1" "$2"; bad=1; }; }
files() { git ls-files -co --exclude-standard | grep -vE '(^|/)package-lock\.json$|\.(png|woff2)$|-OFL\.txt$|^\.github/check-public\.sh$'; }
text() { files | tr '\n' '\0' | xargs -0 grep -nHoE "$@" || true; }

found 'a text file that is not on the list (notes?)' "$(git ls-files -co --exclude-standard | grep -iE '\.(txt|md|pdf|docx?|odt|csv)$' | grep -vE '^(README|SECURITY|CONTRIBUTING|LICENSE)\.md$|(^|/)RUNBOOK\.txt$|(^|/)README\.md$|-OFL\.txt$' || true)"
found 'a file with secrets or data' "$(git ls-files -co --exclude-standard | grep -iE '(^|/)(notes/|\.env|id_[a-z0-9]+$|.*\.(pem|key|amqp|dump|tar|zip)$)' || true)"
# examples (RFC 5737), this machine, private ranges used here as examples or defaults
found 'an IP address' "$(text '\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b' | grep -vE ':(127\.0\.0\.1|0\.0\.0\.0|192\.0\.2\.[0-9]+|198\.51\.100\.[0-9]+|203\.0\.113\.[0-9]+|10\.0\.0\.[0-9]+|10\.90\.[0-9]+\.[0-9]+|10\.9\.9\.9|10\.1\.2\.3)$' || true)"
found 'a host' "$(text 'https?://[A-Za-z0-9.-]+' | grep -viE '://(localhost|127\.0\.0\.1|10\.0\.0\.[0-9]+|([a-z0-9-]+\.)*(localhost|example|example\.(org|com|test))|[a-z]+\.example|[a-z0-9.]+\.test|json-schema\.org|s3\.amazonaws\.com|github\.com|name|user|game-lobbies|hosting|ledger|idp|id|s3|h|i|l|x)\.?$' || true)"
found 'an e-mail address' "$(text '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z.]{2,}' | grep -vE '@(([a-z]+\.)?example\.(org|com|test|invalid)|x\.test|openssh\.com|users\.noreply\.github\.com)$' || true)"
found 'a path of a computer' "$(text '/(home|Users)/[A-Za-z0-9._-]+' || true)"
if git rev-parse -q --verify HEAD >/dev/null; then
  found 'an author' "$(git log --all --format='%ae%n%ce' | sort -u | grep -vE '@users\.noreply\.github\.com$|^noreply@github\.com$' || true)"
fi
[ "$bad" = 0 ] && echo "ok: nothing private found" || exit 1
