#!/usr/bin/env bash
# Bring up (or update) the compose project "rental-service" on THIS machine from the files in this folder. Safe to run again.
#   laptop:   COMPOSE="uvx podman-compose" ./deploy/up.sh
#   server:   ./deploy/up.sh prod      once: makes .env with new secrets and lists what is still missing; fill it with set-env.sh, then
#             ./deploy/up.sh           (setup stage only; later releases come through release.sh)
# Touches nothing outside the project. Checks the settings before it changes anything, and stops the project if the app never becomes healthy.
set -euo pipefail
cd "$(dirname "$0")"
. ./lib.sh
$ENGINE network inspect crisper-shared >/dev/null 2>&1 || { echo "$P: network crisper-shared missing; start the message broker first, or: $ENGINE network create crisper-shared" >&2; exit 1; }

# Secrets: generated once on THIS machine into .env (mode 600), never printed, never committed.
umask 077
touch .env
add() { grep -q "^$1=" .env || echo "$1=$2" >> .env; }
add ENV_NAME "${1:-dev}"
[ -z "${1:-}" ] || [ "$(val ENV_NAME)" = "$1" ] || { echo "$P: .env belongs to '$(val ENV_NAME)', not to '$1'" >&2; exit 1; }
for k in POSTGRES_PASSWORD RENTAL_MIGRATE_PASSWORD RENTAL_APP_PASSWORD RENTAL_RO_PASSWORD; do add $k "$(openssl rand -hex 24)"; done
if [ "$(val ENV_NAME)" = dev ]; then
  # A stand-in login in that network, for example navikt/mock-oauth2-server. For a first look "npm run demo" is easier.
  add OIDC_ISSUER http://oidc.localhost:8181/crisper
  add AMQP_DECLARE true
fi
chmod 600 .env
# The platforms' certificates (public). An empty file is fine while none is connected. db-init.sh is read by the database's own user.
mkdir -p certs && touch certs/backends-ca.pem && chmod 755 certs && chmod 644 certs/backends-ca.pem && chmod 755 db-init.sh

BUILD=(nice -n 19); command -v ionice >/dev/null && BUILD+=(ionice -c3)
# shellcheck disable=SC2086  # COMPOSE may be two words
"${BUILD[@]}" $COMPOSE -p "$P" -f docker-compose.yml build migrate
C run --rm --no-deps -T app node dist/check-config.js || { echo "$P: nothing was changed. Set what is missing with ./deploy/set-env.sh NAME and run this again" >&2; exit 1; }

# podman-compose keeps existing containers although the image is new. The app first: podman does not remove a container that another one depends on.
# docker compose replaces the app by itself, but can keep the finished migrate container of the last run; "rm" only takes away what is not running.
if [ "$ENGINE" = podman ]; then for c in app migrate db; do podman rm -f --ignore "${P}_${c}_1" >/dev/null; done; else C rm -f migrate >/dev/null; fi
C up -d db migrate app

# New code must never run on an old schema: both containers have to use the image that was just built. If not, a person has to look; the app is
# left as it is, because stopping one that works would only make it worse.
repo=$(val IMAGE_REPO); tag=$(val IMAGE_TAG)
want=$($ENGINE image inspect -f '{{.Id}}' "${repo:-localhost/rental-service}:${tag:-local}")
for c in migrate app; do
  id=$($ENGINE ps -aq --filter "name=${P}[-_]$c" | head -1)
  have=$($ENGINE inspect -f '{{.Image}}' "$id")
  [ "${have#sha256:}" = "${want#sha256:}" ] || { echo "$P: the $c container does not use the new image. Nothing was stopped. Look at: $COMPOSE -p $P ps -a" >&2; exit 1; }
done
fail() { echo "$P: $1; stopping the project. Logs: $COMPOSE -p $P logs app" >&2; C stop >/dev/null 2>&1 || true; exit 1; }
for i in $(seq 1 45); do
  if curl -fsS "$(url /healthz)" >/dev/null 2>&1; then break; fi
  [ "$i" = 45 ] && fail "app did not become healthy"
  sleep 2
done
# Crash-loop guard: the app must not be restarting.
sleep 5
restarts=$($ENGINE inspect -f '{{.RestartCount}}' "$($ENGINE ps -q --filter "name=${P}[-_]app" | head -1)" 2>/dev/null || echo 0)
[ "${restarts:-0}" -gt 1 ] && fail "app restarted $restarts times"
curl -fsS "$(url /readyz)" && echo
# Not a reason to stop (events wait in the database), but nobody should have to find it in the log.
if grep -q '^AMQP_URL=' .env; then
  for i in 1 2 3 4 5; do grep -q '^event_broker_connected{.*} 1' <<<"$(curl -fsS "$(url /metrics)")" && break; [ "$i" = 5 ] && echo "$P: WARNING: no connection to the message broker. The reason: $COMPOSE -p $P logs app" >&2; sleep 2; done
fi
C ps
