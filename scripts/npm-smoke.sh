#!/usr/bin/env bash
# Smoke-tests the packed `awiki` tarball (#85). Usage: scripts/npm-smoke.sh <awiki-x.y.z.tgz>
# Installs it globally into a temp prefix the way a user would, then checks that
# the bundled server finds its migrations and the reader build, and that npm
# never asked the registry for an @awiki/* package.
set -euo pipefail
TGZ=$(cd "$(dirname "${1:?usage: npm-smoke.sh <tarball>}")" && pwd)/$(basename "$1")
tmp=$(mktemp -d)
pid=
cleanup() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; rm -rf "$tmp"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; [ -f "$tmp/server.log" ] && cat "$tmp/server.log" >&2; exit 1; }

echo "== install"
npm install -g --prefix "$tmp/prefix" --loglevel http --no-fund --no-audit "$TGZ" >"$tmp/install.log" 2>&1 \
  || { cat "$tmp/install.log" >&2; fail "npm install"; }
if grep -E 'GET [0-9]+ .*/@awiki' "$tmp/install.log"; then fail "npm asked the registry for an @awiki package"; fi
awiki="$tmp/prefix/bin/awiki"

echo "== version"
want=$(tar -xzOf "$TGZ" package/package.json | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).version))')
got=$("$awiki" --version --json | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).version))')
[ "$got" = "$want" ] || fail "awiki --version says $got, package is $want"
"$awiki" --help | grep -q "awiki $want" || fail "help header"

echo "== server"
port=$((20000 + RANDOM % 20000))
(cd "$tmp" && "$awiki" server --data "$tmp/data" --port "$port" --bootstrap-admin alice --json >"$tmp/server.log" 2>&1) &
pid=$!
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$port/api/v1/ready" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$port/api/v1/ready" >/dev/null || fail "not ready"
for _ in $(seq 1 20); do grep -q '"password"' "$tmp/server.log" && break; sleep 0.5; done
pw=$(node -e 'for (const l of require("fs").readFileSync(process.argv[1],"utf8").split("\n")) { try { const j = JSON.parse(l); if (j.bootstrap_admin) { console.log(j.bootstrap_admin.password); break; } } catch {} }' "$tmp/server.log")
[ -n "$pw" ] || fail "no bootstrap password"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H "origin: http://127.0.0.1:$port" \
  -d "{\"handle\":\"alice\",\"password\":\"$pw\"}" "http://127.0.0.1:$port/api/v1/auth/login")
[ "$code" = 200 ] || fail "login returned $code (migrations?)"

echo "== reader assets"
# Signed in, home is the reader's Preact app, built by Vite into lib/reader.
jar="$tmp/cookies"
curl -fsS -o /dev/null -c "$jar" -H 'content-type: application/json' -H "origin: http://127.0.0.1:$port" \
  -d "{\"handle\":\"alice\",\"password\":\"$pw\"}" "http://127.0.0.1:$port/api/v1/auth/login"
page=$(curl -fsS -b "$jar" "http://127.0.0.1:$port/") || fail "home page"
asset=$(printf '%s' "$page" | grep -oE '/_shell/assets/[^"]+\.js' | head -1 || true)
[ -n "$asset" ] || fail "home page has no reader script (reader build not found)"
curl -fsS -o /dev/null "http://127.0.0.1:$port$asset" || fail "reader asset $asset"
curl -fsS -o /dev/null "http://127.0.0.1:$((port + 1))/bridge.js" || fail "content origin bridge"

echo "== local review"
# The background process and @awiki/server/review, from the packed files.
export XDG_STATE_HOME="$tmp/state" XDG_CONFIG_HOME="$tmp/config"
printf '<h1>Draft</h1>' >"$tmp/draft.html"
review=$(cd "$tmp" && "$awiki" review draft.html --no-open --json) || fail "awiki review"
url=$(printf '%s' "$review" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).url))')
curl -fsSL -b "$tmp/review-cookies" -c "$tmp/review-cookies" "$url" | grep -q 'id="awiki-shell"' || fail "review page"
"$awiki" review stop --json >/dev/null || fail "awiki review stop"

echo "== skills"
HOME="$tmp" "$awiki" setup skills --agent claude --json >/dev/null || fail "awiki setup skills"
[ -s "$tmp/.claude/skills/awiki-review/references/conflicts.md" ] || fail "guides not installed"

echo "ok: awiki $want"
