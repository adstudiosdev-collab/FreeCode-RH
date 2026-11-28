#!/bin/sh
# End-to-end check of the router's token-limit handling against simulated providers (no real AI
# requests, no provider keys). Needs opencode 2, node 22.18+ and timeout or gtimeout.
#   ./scripts/e2e-token-limits.sh
# Two fake OpenAI-compatible providers: one that only accepts small requests and answers 429
# "tokens per minute" above them, and one with a large window that answers. The check verifies that
#   1. a request the small model refuses moves to the model with room, inside the same run,
#   2. what the provider said it takes is remembered, so the next turn is not offered it again,
#   3. the session stays on the model that answered (sticky) for the next turn,
#   4. with no eligible model the run fails at once, without waiting out a retry.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
small_port="${SMALL_PORT:-18911}"
big_port="${BIG_PORT:-18912}"
# Above this many tokens (as the provider counts them) the small model refuses the request.
small_window="${SMALL_WINDOW:-3000}"
limit=120
work=$(mktemp -d "${TMPDIR:-/tmp}/free-router-e2e-tokens.XXXXXX")
pids=""
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null || true; done
  [ -n "${KEEP:-}" ] || rm -rf "$work"
}
trap cleanup EXIT INT TERM

if command -v timeout >/dev/null 2>&1; then tmo=timeout
elif command -v gtimeout >/dev/null 2>&1; then tmo=gtimeout
else
  echo "missing prerequisite: timeout or gtimeout (macOS: brew install coreutils)" >&2
  exit 1
fi

mkdir -p "$work/plugin"
cp "$repo/src/plugin/index.ts" "$work/plugin/"
cp "$repo/src/lib.mts" "$repo/src/rank.mts" "$repo/src/tokens.mts" \
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$work/"
# Both fake providers count as free; a small minContext lets the small model through.
printf '{"freeTier":{"smallfree":["*"],"bigfree":["*"]},"minContext":8000,"maxSwitchesPerTurn":6}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"

cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "x" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "smallfree": { "name": "Small", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:$small_port/v1", "apiKey": "x" },
      "models": { "small": { "name": "Small Free", "capabilities": { "tools": true }, "limit": { "context": 32000, "output": 4096 } } } },
    "bigfree": { "name": "Big", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:$big_port/v1", "apiKey": "x" },
      "models": { "big": { "name": "Big Free", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } }
  }
}
EOF

# opencode talks to its own private server (--standalone), which reads this config and directory.
oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" FREE_ROUTER_RANKING=1 "$tmo" "$limit" opencode "$@"); }

# The small model first, then the big one: the router starts on the small one.
cat >"$work/ranking.json" <<EOF
{ "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "models": [
  { "id": "smallfree/small", "score": 9, "reason": "e2e", "sources": {} },
  { "id": "bigfree/big", "score": 8, "reason": "e2e", "sources": {} }
] }
EOF

# The two fake providers. Each answers OpenAI-compatible SSE chunks; the small one refuses anything
# above `small_window` tokens, counted from the request body it is sent.
# shellcheck disable=SC2016 # ${...} is a JS template literal
node -e '
  const http = require("http")
  const port = Number(process.argv[1])
  const window = Number(process.argv[2])
  const text = process.argv[3]
  const size = (body) => {
    let chars = 0
    for (const m of body.messages ?? []) {
      const c = m.content
      chars += typeof c === "string" ? c.length : JSON.stringify(c ?? "").length
      for (const t of m.tool_calls ?? []) chars += JSON.stringify(t).length
    }
    return Math.ceil(chars / 4)
  }
  const chunk = (delta, finish) => JSON.stringify({
    id: "e2e", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })
  http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}")
      if (size(parsed) > window) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "600" })
        res.end(JSON.stringify({ error: { message: `Request too large for model \`small\` in organization \`org\` on tokens per minute (TPM): Limit ${window}, Requested ${size(parsed)}. Visit https://example.invalid/billing to learn more.`, code: 429 } }))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(`data: ${chunk({ role: "assistant", content: "" })}\n\ndata: ${chunk({ content: text })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
    })
  }).listen(port, "127.0.0.1")
' "$small_port" "$small_window" "small" &
pids="$pids $!"

node -e '
  const http = require("http")
  // The big provider answers with what it was asked: the check then sees the request body that
  // actually reached it after the failover.
  const chunk = (delta, finish) => JSON.stringify({
    id: "e2e", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })
  http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const asked = (JSON.parse(body || "{}").messages ?? []).filter((m) => m.role === "user").pop()
      const text = String(asked?.content ?? "").slice(0, 200)
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(`data: ${chunk({ role: "assistant", content: "" })}\n\ndata: ${chunk({ content: text })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
    })
  }).listen(Number(process.argv[1]), "127.0.0.1")
' "$big_port" &
pids="$pids $!"
sleep 1

fail() {
  echo "FAIL: $1"
  cat "$work/router.log" 2>/dev/null || true
  [ -n "${KEEP:-}" ] || rm -rf "$work"
  exit 1
}
pick_of() { node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.sessions[process.argv[2]]?.model ?? "")' "$work/state.json" "$1"; }
said() {
  node -e '
    for (const line of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
      try {
        const e = JSON.parse(line)
        if (e.type === "text" && String(e.part?.text ?? "").includes(process.argv[2])) process.exit(0)
      } catch {}
    }
    process.exit(1)
  ' "$1" "$2"
}

# A prompt far bigger than the small model takes: about ${small_window} tokens vs a few thousand.
prompt="Reply with exactly: e2e-one. Ignore this padding: $(node -e 'process.stdout.write("lorem ipsum dolor sit amet ".repeat(400))')"
oc run --standalone --format json "$prompt" >"$work/one.json" || fail "turn 1 did not finish within ${limit}s"
sid=$(node -e '
  for (const line of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
    try {
      const id = JSON.parse(line).sessionID
      if (id) { console.log(id); break }
    } catch {}
  }
' "$work/one.json")
[ -n "$sid" ] || fail "no session id in the turn 1 output"
said "$work/one.json" e2e-one || fail "no reply after the token-limit failover"
first=$(pick_of "$sid")
case "$first" in "" | smallfree/*) fail "turn 1 was not answered by the model with room (session on '$first')" ;; esac
echo "ok  token limit: smallfree/small -> $first (retried in the same run)"

# What the small provider said it takes is remembered, and nothing private reaches the file.
[ -f "$work/cache/token-limits.json" ] || fail "no learned limits"
grep -Eq '"accepted":[[:space:]]*'"$small_window" "$work/cache/token-limits.json" || fail "the small model's limit was not remembered"
grep -Eq 'lorem ipsum|e2e-one' "$work"/cache/token-limits.json && fail "the prompt reached the learned limits file"
grep -q 'too large' "$work/router.log" || fail "the token-limit failover was not logged"
echo "ok  learned: smallfree/small takes at most $small_window tokens"

# Clear the cooldowns: the small model ranks first again, but the session stays where it is.
node -e '
  const f = process.argv[1], s = JSON.parse(require("fs").readFileSync(f, "utf8"))
  s.cooldowns = {}
  require("fs").writeFileSync(f, JSON.stringify(s))
' "$work/state.json"
oc run --standalone --format json --session "$sid" "Reply with exactly: e2e-two" >"$work/two.json" || fail "turn 2 did not finish within ${limit}s"
said "$work/two.json" e2e-two || fail "no reply to the second turn"
second=$(pick_of "$sid")
[ "$second" = "$first" ] || fail "the second turn moved from $first to $second"
echo "ok  sticky: the second turn stayed on $second"

# No eligible model: free/auto stays in place and the run fails at once, not after a retry wait.
printf '{"freeTier":{"smallfree":["*"],"bigfree":["*"]},"minContext":99999999}\n' >"$work/config.json"
rm -f "$work/state.json"
status=0
oc run --standalone "Reply with exactly: e2e-three" >"$work/three.txt" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "run succeeded with no eligible model"
[ "$status" -ne 124 ] || fail "run did not fail fast with no eligible model"
grep -Eqi '127\.0\.0\.1:9|ConnectionRefused|ECONNREFUSED' "$work/three.txt" || { cat "$work/three.txt"; fail "no connection error to the dead free/auto address"; }
echo "ok  fail fast: exit $status with no eligible model"
echo "PASS"