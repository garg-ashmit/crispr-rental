# shellcheck shell=bash disable=SC2034
# Shared by the scripts in this folder. Sourced, not run.
P="${COMPOSE_PROJECT:-rental-service}"
COMPOSE="${COMPOSE:-docker compose}"                                    # laptop: COMPOSE="uvx podman-compose"
ENGINE=docker; case "$COMPOSE" in *podman*) ENGINE=podman;; esac
# shellcheck disable=SC2086  # COMPOSE may be two words
C() { $COMPOSE -p "$P" -f docker-compose.yml "$@"; }
val() { sed -n "s/^$1=//p" .env | tail -1 | sed "s/^'\(.*\)'\$/\1/"; }  # one named, non-secret setting
url() { local a; a="$(val BIND_ADDR)"; echo "http://${a:-127.0.0.1}:18400$1"; }
PSQL() { C exec -T db psql -v ON_ERROR_STOP=1 -U postgres "$@"; }
