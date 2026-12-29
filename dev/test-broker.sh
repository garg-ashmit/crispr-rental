#!/usr/bin/env bash
# Throwaway RabbitMQ, for test/broker.int.test.ts: 127.0.0.1:55674, removed when stopped.
#   dev/test-broker.sh        start        dev/test-broker.sh stop
set -euo pipefail
E=${CONTAINER_ENGINE:-$(command -v podman >/dev/null && echo podman || echo docker)}
if [ "${1:-start}" = stop ]; then "$E" stop -t 2 rental-test-mq >/dev/null; exit; fi
"$E" container inspect rental-test-mq >/dev/null 2>&1 || "$E" run -d --rm --name rental-test-mq --memory 640m \
  -e RABBITMQ_DEFAULT_USER=operator -e RABBITMQ_DEFAULT_PASS=test -p 127.0.0.1:55674:5672 \
  docker.io/library/rabbitmq:4.4.2-alpine@sha256:8080b109cf21c965a4bc0015e93b1b64c07f435b1586a959990f7de742934b43 >/dev/null
# Not with "exec" before it runs: that would make the Erlang cookie as root, and the server then stops.
for i in $(seq 1 60); do [[ "$("$E" logs rental-test-mq 2>&1)" == *"Server startup complete"* ]] && break; [ "$i" = 60 ] && { echo "RabbitMQ did not start" >&2; exit 1; }; sleep 1; done
echo "ready: TEST_BROKER=1 npx vitest run test/broker.int.test.ts"
