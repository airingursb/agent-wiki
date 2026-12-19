#!/usr/bin/env bash
# Smoke-tests the server image (#46). Usage: scripts/docker-smoke.sh <image> [postgres-url]
# Two origins on two ports, data kept across a restart, one-port mode routed by
# Host, and (with a postgres URL reachable from the host network) Postgres.
set -euo pipefail
IMAGE=${1:?usage: docker-smoke.sh <image> [postgres-url]}
PG_URL=${2:-}
names=()
cleanup() { for n in "${names[@]}"; do docker rm -f "$n" >/dev/null 2>&1 || true; done; }
trap cleanup EXIT

wait_ready() { # <url> [host header]
  for _ in $(seq 1 60); do
    if curl -fsS ${2:+-H "Host: $2"} "$1/api/v1/ready" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo "not ready: $1" >&2
  return 1
}
# The admin is created once both ports listen, so its line can follow /ready.
wait_log() { # <container> <pattern>
  for _ in $(seq 1 30); do
    if docker logs "$1" 2>&1 | grep -q "$2"; then return 0; fi
    sleep 1
  done
  return 1
}
fail() { echo "FAIL: $*" >&2; for n in "${names[@]}"; do docker logs "$n" >&2 || true; done; exit 1; }

echo "== two ports, bootstrap admin"
names+=(awiki-smoke)
docker run -d --name awiki-smoke -p 7420:7420 -p 7421:7421 -v awiki-smoke-data:/data \
  -e AWIKI_BOOTSTRAP_ADMIN=alice "$IMAGE" >/dev/null
wait_ready http://127.0.0.1:7420 || fail "app origin"
wait_log awiki-smoke 'One-time password' || fail "no one-time password printed"
pw=$(docker logs awiki-smoke 2>&1 | sed -n 's/.*One-time password (shown once): //p' | head -1)
[ -n "$pw" ] || fail "no one-time password printed"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H 'origin: http://localhost:7420' \
  -d "{\"handle\":\"alice\",\"password\":\"$pw\"}" http://127.0.0.1:7420/api/v1/auth/login)
[ "$code" = 200 ] || fail "login returned $code"
curl -fsS http://127.0.0.1:7421/bridge.js >/dev/null || fail "content origin"
[ "$(docker exec awiki-smoke id -un)" = node ] || fail "not running as node"

echo "== restart keeps data"
docker restart awiki-smoke >/dev/null
wait_ready http://127.0.0.1:7420 || fail "after restart"
[ "$(docker logs awiki-smoke 2>&1 | grep -c 'One-time password')" = 1 ] || fail "admin created twice"
docker rm -f awiki-smoke >/dev/null

echo "== one port, routed by Host"
names+=(awiki-smoke-1p)
docker run -d --name awiki-smoke-1p -p 8080:8080 --health-interval=2s --health-start-period=2s \
  -e AWIKI_PORT=8080 -e AWIKI_CONTENT_PORT=8080 \
  -e AWIKI_PUBLIC_URL=https://wiki.example.com -e AWIKI_CONTENT_URL=https://content.example.net \
  -e AWIKI_TRUST_PROXY=1 "$IMAGE" >/dev/null
wait_ready http://127.0.0.1:8080 wiki.example.com || fail "one-port app"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: content.example.net' http://127.0.0.1:8080/api/v1/ready)
[ "$code" = 404 ] || fail "content host served the API ($code)"
curl -fsS -H 'Host: content.example.net' http://127.0.0.1:8080/bridge.js >/dev/null || fail "one-port content"
# The healthcheck finds the real port (8080, not 7420) through AWIKI_ADDRESS_FILE.
for _ in $(seq 1 30); do
  health=$(docker inspect --format '{{.State.Health.Status}}' awiki-smoke-1p)
  [ "$health" = healthy ] && break
  sleep 1
done
[ "$health" = healthy ] || fail "healthcheck says $health"

if [ -n "$PG_URL" ]; then
  echo "== Postgres"
  names+=(awiki-smoke-pg)
  docker run -d --name awiki-smoke-pg --network host -e AWIKI_PORT=7520 -e AWIKI_CONTENT_PORT=7521 \
    -e AWIKI_DATABASE_URL="$PG_URL" -e AWIKI_BOOTSTRAP_ADMIN=alice "$IMAGE" >/dev/null
  wait_ready http://127.0.0.1:7520 || fail "postgres"
  wait_log awiki-smoke-pg 'One-time password' || fail "no admin on postgres"
fi
echo "OK"
