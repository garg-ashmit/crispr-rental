#!/usr/bin/env bash
# Release script, by hand or for a deploy agent.  deploy/release.sh <new_tag> <previous_tag|none>
#   - idempotent: running it again for the tag that is already live and ready does nothing and exits 0
#   - pulls IMAGE_REPO:<new_tag> (deploy/.env), runs the migrate service, starts the app, and exits 0 ONLY when /readyz answers
#   - a rollback works by calling it again with the previous tag, so migrations must be backward compatible (add first, remove later)
# Touches only the compose project "rental-service". Never prints .env.
set -euo pipefail
NEW="${1:?usage: release.sh <new_tag> <previous_tag|none>}"
PREV="${2:-none}"
[[ "$NEW" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "release: invalid tag" >&2; exit 2; }
cd "$(dirname "$0")"
PROJECT="${COMPOSE_PROJECT:-rental-service}"
WAIT_SECONDS="${WAIT_SECONDS:-90}"
log() { echo "release[$NEW]: $*"; }
[ -f .env ] || { echo "release: deploy/.env is missing (run deploy/up.sh prod once)" >&2; exit 2; }
val() { sed -n "s/^$1=//p" .env | tail -1; }
BIND="$(val BIND_ADDR)"
READY_URL="${READY_URL:-http://${BIND:-127.0.0.1}:18400/readyz}"
IMAGE_REPO="$(val IMAGE_REPO)"
[ -n "$IMAGE_REPO" ] || { echo "release: IMAGE_REPO is not set in deploy/.env (e.g. ghcr.io/<name>/crispr-rental)" >&2; exit 2; }
ready() { curl -fsS -m 5 "$READY_URL" >/dev/null 2>&1; }
dc() { docker compose -p "$PROJECT" "$@" </dev/null; }

if [ "$(dc ps --format '{{.Image}}' app 2>/dev/null | head -1)" = "$IMAGE_REPO:$NEW" ] && ready; then log "already running and ready"; exit 0; fi

# The compose files of this release (tag = commit hash), when the app directory is a git clone.
if [ -d ../.git ] && [ "${RELEASE_REEXEC:-}" != "$NEW" ]; then
  { git -C .. fetch --quiet origin && git -C .. checkout --quiet --detach "$NEW"; } || { echo "release: cannot check out $NEW" >&2; exit 1; }
  RELEASE_REEXEC="$NEW" exec bash ./release.sh "$NEW" "$PREV"     # continue with the script that belongs to this release
fi

log "pulling $IMAGE_REPO:$NEW (previous: $PREV)"
docker pull "$IMAGE_REPO:$NEW" </dev/null          # a failed pull leaves everything as it was
mkdir -p certs && touch certs/backends-ca.pem && chmod 755 certs db-init.sh && chmod 644 certs/backends-ca.pem
log "checking the settings"                          # before the running copy is touched; versions before 0.3 have no such check
IMAGE_TAG="$NEW" dc run --rm --no-deps -T app sh -c '[ ! -f dist/check-config.js ] || node dist/check-config.js'
if grep -q '^IMAGE_TAG=' .env; then sed -i "s|^IMAGE_TAG=.*|IMAGE_TAG=$NEW|" .env; else echo "IMAGE_TAG=$NEW" >> .env; fi
log "migrating"
dc run --rm -T migrate
log "starting the app"
dc up -d --no-build app
for _ in $(seq 1 $((WAIT_SECONDS / 2))); do
  if ready; then log "ready"; exit 0; fi
  sleep 2
done
echo "release[$NEW]: not ready within ${WAIT_SECONDS}s" >&2
exit 1
