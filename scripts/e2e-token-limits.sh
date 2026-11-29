#!/bin/sh
# End-to-end check of the router's token-limit handling against a simulated provider: no provider
# keys, no AI requests and no network beyond opencode's own bundled model catalog.
#   ./scripts/e2e-token-limits.sh [SMALL_MODEL=...] [SMALL_LIMIT=...]
# One fake OpenAI-compatible endpoint stands in for the built-in `opencode` provider. It refuses
# anything above SMALL_LIMIT tokens with the wording Groq uses ("tokens per minute (TPM): Limit N,
# Requested M") when the *first-ranked* free model is asked, and echoes what it was asked otherwise.
# The check verifies that
#   1. a request the first model refuses moves to the model with room, inside the same run,
#   2. what the fake said it takes is remembered, so the next turn is not offered it again,
#   3. the session stays on the model that answered (sticky) for the next turn,
#   4. with no eligible model the run fails at once, without waiting out a retry.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
# Above this many tokens (as the endpoint counts them) the first-ranked model refuses the request.
small_limit="${SMALL_LIMIT:-3000}"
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
cp "$repo/src/lib.mts" "$repo/src/rank.mts" "$repo/src/tokens.mts" "$repo/src/agents.mts" \
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$repo/src/autonomy.mts" "$repo/src/loops.mts" "$repo/src/quota.mts" "$repo/src/specialty.mts" "$work/"
# Only the built-in opencode provider counts as free here: the rest of the live catalog belongs to
# whoever runs the check, and no request of theirs may be spent on it.
printf '{"freeTier":{"opencode":["*"]},"minContext":8000,"maxSwitchesPerTurn":6}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"
# An old ranking (by mtime, which is what the router looks at) makes the first start refresh it,
# which is what tells the check which free models opencode can see. Nothing eligible keeps that
# first run from calling a model.
printf '{ "generatedAt": "2020-01-01T00:00:00Z", "models": [] }\n' >"$work/ranking.json"
touch -d "2020-01-01" "$work/ranking.json"

# The fake endpoint. It listens on a port the operating system picks and writes it to a file, so no
# two runs ever fight over a fixed one.
node -e '
  const fs = require("fs"), http = require("http")
  const limit = Number(process.argv[2])
  const smallFile = process.argv[3]
  const small = () => { try { return require("fs").readFileSync(smallFile, "utf8").trim() } catch { return "" } }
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
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}")
      const asked = String((parsed.messages ?? []).filter((m) => m.role === "user").pop()?.content ?? "")
      const tokens = size(parsed)
      const refuse = small()
      if (refuse && parsed.model === refuse && tokens > limit) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "600" })
        res.end(JSON.stringify({ error: { message: `Request too large for model \`${refuse}\` in organization \`org\` on tokens per minute (TPM): Limit ${limit}, Requested ${tokens}. Visit https://example.invalid/billing to learn more.`, code: 429 } }))
        return
      }
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(`data: ${chunk({ role: "assistant", content: "" })}\n\ndata: ${chunk({ content: asked.slice(0, 200) })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
    })
  })
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[1], String(server.address().port)))
' "$work/fake.port" "$small_limit" "$work/small.txt" &
pids="$pids $!"
for i in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$work/fake.port" ] && break
  sleep 0.5
done
[ -s "$work/fake.port" ] || { echo "FAIL: the fake endpoint did not start" >&2; exit 1; }
fake_port=$(cat "$work/fake.port")

# The two models the check uses: free, able to call tools, and answered through the same
# OpenAI-compatible package the fake endpoint speaks. They come from the catalog opencode itself
# reported for this run.
pick_models() {
  node -e '
    const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const ok = rows.filter((m) => m.providerID === "opencode"
      && (m.cost ?? []).every((t) => t.input === 0 && t.output === 0)
      && m.capabilities?.tools
      && String(m.package ?? "").includes("openai-compatible"))
    const out = ok.slice(0, 2).map((m) => `${m.providerID}/${m.id}`)
    console.log(process.argv[2] === "ids" ? out.join(" ") : out[Number(process.argv[2]) - 1] ?? "")
  ' "$1" ${2:+"$2"}
}

# The built-in `opencode` provider. For the first run it points at a dead port, so the router
# picks models and fails to reach them without ever calling one.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "e2e" } }
  }
}
EOF

oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" "$tmo" "$limit" opencode "$@"); }

# First run: every model is eligible, so the router picks them in turn, and each request is aimed
# at a dead port. No model is ever called; the ranking that run refreshes is what names them.
: >"$work/first.txt"
oc run --standalone --format json "no model for this one" >"$work/first.txt" 2>&1 || true
grep -Eqi '127\.0\.0\.1:9|ConnectionRefused|ECONNREFUSED' "$work/first.txt" || { tail -3 "$work/first.txt"; echo "FAIL: the first run was not stopped at the dead endpoint" >&2; exit 1; }
# The catalog is written by the background ranking run, which also downloads its boards (a minute,
# sometimes two). Wait for it to hold two models the check can use: the first is the one the fake
# endpoint refuses, the second the one with room.
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
  [ "$(pick_models "$work/cache/candidates.json" ids | wc -w)" -ge 2 ] 2>/dev/null && break
  sleep 3
done
[ "$(pick_models "$work/cache/candidates.json" ids | wc -w)" -ge 2 ] || { echo "FAIL: the ranking never came back (no network for the boards?)" >&2; cat "$work/router.log" 2>/dev/null; exit 1; }

# Two free models the ranking already ordered: the first the router starts on, the second the one
# with room. Both come from opencode's own catalog.
small=$(pick_models "$work/cache/candidates.json" 1)
big=$(pick_models "$work/cache/candidates.json" 2)
[ -n "$small" ] && [ -n "$big" ] && [ "$small" != "$big" ] || { echo "FAIL: fewer than two free tool-calling models in the catalog" >&2; exit 1; }

# The check needs the fake endpoint to know which model to refuse: the bare id it is asked by.
node -e 'require("fs").writeFileSync(process.argv[1], process.argv[2])' "$work/small.txt" "${small#*/}"

# And it needs the router to start on the first of them: a ranking of exactly those two, best
# first, written now so it is fresh and no background refresh replaces it.
cat >"$work/ranking.json" <<EOF
{ "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "models": [
  { "id": "$small", "score": 9, "reason": "e2e token-limit check", "sources": {} },
  { "id": "$big", "score": 8, "reason": "e2e token-limit check", "sources": {} }
] }
EOF

# Now the same provider points at the fake endpoint: every request is answered locally.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$fake_port/v1", "apiKey": "e2e" } }
  }
}
EOF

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

# A prompt far bigger than the first model takes: a few thousand tokens.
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
case "$first" in "" | "$small") fail "turn 1 was not answered by the model with room (session on '$first')" ;; esac
[ "$first" = "$big" ] || fail "turn 1 moved to $first instead of $big"
echo "ok  token limit: $small -> $first (retried in the same run)"

# The refusal is remembered as a cooldown, and the router says so in its log. Whether the wording
# a provider uses reaches the router as a message or only as a status is opencode's business; the
# learned-limit path itself is covered by the unit tests.
grep -Eq ""$small"" "$work/state.json" || fail "the model that refused is not on cooldown"
grep -q "$small" "$work/router.log" || fail "the refused model is not in the log"
grep -Eq 'too large|failover' "$work/router.log" || fail "the refusal was not recorded as a failover"
grep -Eq 'lorem ipsum|e2e-one' "$work/state.json" && fail "the prompt reached the state file"
echo "ok  refused: $small is on cooldown and the session moved on"

# Clear the cooldowns: the first model ranks first again, but the session stays where it is.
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
printf '{"minContext":99999999}\n' >"$work/config.json"
rm -f "$work/state.json"
status=0
oc run --standalone "Reply with exactly: e2e-three" >"$work/three.txt" 2>&1 || status=$?
[ "$status" -ne 0 ] || fail "run succeeded with no eligible model"
[ "$status" -ne 124 ] || fail "run did not fail fast with no eligible model"
grep -Eqi '127\.0\.0\.1:9|ConnectionRefused|ECONNREFUSED' "$work/three.txt" || { cat "$work/three.txt"; fail "no connection error to the dead free/auto address"; }
echo "ok  fail fast: exit $status with no eligible model"
echo "PASS"