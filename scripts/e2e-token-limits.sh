#!/bin/sh
# End-to-end check of the router's token-limit handling against a simulated provider: no provider
# keys, no AI requests and no network. The catalog comes from the installed opencode and the ranking
# is a fixed local file, so no ranking refresh can race or overwrite this check.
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
started_at=$(date +%s)
stage_at=$started_at
stage_name="setup"
stage() {
  now=$(date +%s)
  printf '%s stage=%s elapsed=%ss total=%ss\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$stage_name" "$((now - stage_at))" "$((now - started_at))" | tee -a "$work/stages.log"
  stage_name=$1
  stage_at=$now
}
cleanup() {
  status=$?
  trap - EXIT INT TERM
  set +e
  now=$(date +%s)
  printf '%s stage=%s exit=%s elapsed=%ss total=%ss\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$stage_name" "$status" "$((now - stage_at))" "$((now - started_at))" >>"$work/stages.log"
  for p in $pids; do kill "$p" 2>/dev/null || true; done
  for p in $pids; do wait "$p" 2>/dev/null || true; done
  if [ -n "${KEEP:-}" ]; then
    printf 'diagnostics kept at %s\n' "$work"
  else
    rm -rf "$work"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if command -v timeout >/dev/null 2>&1; then tmo=timeout
elif command -v gtimeout >/dev/null 2>&1; then tmo=gtimeout
else
  echo "missing prerequisite: timeout or gtimeout (macOS: brew install coreutils)" >&2
  exit 1
fi

mkdir -p "$work/plugin" "$work/probe"
cp "$repo/src/plugin/index.ts" "$work/plugin/"
cp "$repo/src/lib.mts" "$repo/src/rank.mts" "$repo/src/tokens.mts" "$repo/src/agents.mts" \
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$repo/src/autonomy.mts" "$repo/src/loops.mts" "$repo/src/generation-loops.mts" "$repo/src/quota.mts" "$repo/src/specialty.mts" "$work/"
# Only the built-in opencode provider counts as free here: the rest of the live catalog belongs to
# whoever runs the check, and no request of theirs may be spent on it.
printf '{"allowProviders":["opencode"],"freeTier":{"opencode":["*"]},"minContext":8000,"maxSwitchesPerTurn":6}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"
stage "fake provider startup"

# The fake endpoint. It listens on a port the operating system picks and writes it to a file, so no
# two runs ever fight over a fixed one.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs"), http = require("http")
  const limit = Number(process.argv[2])
  const smallFile = process.argv[3]
  const requestsFile = process.argv[4]
  const small = () => { try { return require("fs").readFileSync(smallFile, "utf8").trim() } catch { return "" } }
  let sequence = 0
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
      const received = Date.now()
      const seq = ++sequence
      const record = (status) => fs.appendFileSync(requestsFile, JSON.stringify({ seq, at: received, ended: Date.now(), elapsedMs: Date.now() - received, status, path: req.url, model: parsed.model, tokens, messages: parsed.messages?.length ?? 0, roles: (parsed.messages ?? []).map((m) => m.role), tools: parsed.tools?.length ?? 0 }) + "\n")
      if (refuse && parsed.model === refuse && tokens > limit) {
        record(429)
        res.writeHead(429, { "content-type": "application/json", "retry-after": "600" })
        res.end(JSON.stringify({ error: { message: `Request too large for model \`${refuse}\` in organization \`org\` on tokens per minute (TPM): Limit ${limit}, Requested ${tokens}. Visit https://example.invalid/billing to learn more.`, code: 429 } }))
        return
      }
      record(200)
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(`data: ${chunk({ role: "assistant", content: "" })}\n\ndata: ${chunk({ content: asked.slice(0, 200) })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
    })
  })
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[1], String(server.address().port)))
' "$work/fake.port" "$small_limit" "$work/small.txt" "$work/requests.jsonl" &
pids="$pids $!"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$work/fake.port" ] && break
  sleep 0.5
done
[ -s "$work/fake.port" ] || { echo "FAIL: the fake endpoint did not start" >&2; exit 1; }
fake_port=$(cat "$work/fake.port")
stage "local catalog probe"

# The two models the check uses: free, able to call tools, and answered through the same
# OpenAI-compatible package the fake endpoint speaks. They come from the catalog opencode itself
# reported for this run.
pick_models() {
  # shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
  node -e '
    const document = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const rows = document.data ?? document
    const ok = rows.filter((m) => m.providerID === "opencode"
      && (m.cost ?? []).every((t) => t.input === 0 && t.output === 0)
      && m.capabilities?.tools
      && String(m.package ?? "").includes("openai-compatible"))
    const out = ok.slice(0, 2).map((m) => `${m.providerID}/${m.id}`)
    console.log(process.argv[2] === "ids" ? out.join(" ") : out[Number(process.argv[2]) - 1] ?? "")
  ' "$1" ${2:+"$2"}
}

# List the installed opencode's catalog through its plugin API. The prompt itself uses free/auto,
# whose endpoint is the local fake, so this probe cannot spend a real provider request either.
cat >"$work/probe/index.ts" <<'EOF'
import fs from "node:fs"
import type { Plugin } from "@opencode/plugin"
const plugin: Plugin = {
  id: "catalog-probe",
  async setup(ctx) {
    fs.writeFileSync(process.env.PROBE_OUT ?? "/dev/null", JSON.stringify(await ctx.model.list()))
  },
}
export default plugin
EOF
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./probe"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:$fake_port/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$fake_port/v1", "apiKey": "e2e" } }
  }
}
EOF
probe_status=0
(cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" PROBE_OUT="$work/models.json" "$tmo" -k 5 "$limit" \
  opencode run --standalone --format json "catalog probe" >"$work/probe.json" 2>&1) || probe_status=$?
printf 'stage=local-catalog status=%s at=%s\n' "$probe_status" "$(date +%s)" >>"$work/turns.log"
if [ "$probe_status" -ne 0 ]; then
  tail -80 "$work/probe.json"
  echo "FAIL: the local catalog probe exited $probe_status" >&2
  exit 1
fi
[ -s "$work/models.json" ] || { echo "FAIL: no model list from the local opencode catalog" >&2; exit 1; }

# Two free models from that local catalog, in a fixed order for every turn of this check.
small=$(pick_models "$work/models.json" 1)
big=$(pick_models "$work/models.json" 2)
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

oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" FREE_ROUTER_RANKING=1 "$tmo" -k 5 "$limit" opencode "$@"); }
stage "turn 1"

fail() {
  echo "FAIL: $1" >&2
  tail -80 "${2:-$work/one.json}" 2>/dev/null || true
  tail -80 "$work/router.log" 2>/dev/null || true
  tail -40 "$work/requests.jsonl" 2>/dev/null || true
  exit 1
}
check_turn() {
  label=$1
  status=$2
  artifact=$3
  [ "$status" -eq 0 ] && return 0
  case "$status" in
    124 | 137 | 143) fail "$label exceeded ${limit}s (exit $status); see stages.log, turns.log and requests.jsonl" "$artifact" ;;
    *) fail "$label exited $status before completing (not a timeout); see turns.log and requests.jsonl" "$artifact" ;;
  esac
}
pick_of() { node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(s.sessions[process.argv[2]]?.model ?? "")' "$work/state.json" "$1"; }
said() {
  # shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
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
status=0
oc run --standalone --format json "$prompt" >"$work/one.json" 2>&1 || status=$?
printf 'stage=turn-1 status=%s at=%s\n' "$status" "$(date +%s)" >>"$work/turns.log"
check_turn "turn 1" "$status" "$work/one.json"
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

# A rate-window refusal is not a provider outage: the router remembers the ceiling the provider
# declared instead of suspending the model. That distinction is what lets a later small request use
# it again while an equally large one goes straight to a model with room.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const f = process.argv[1], id = process.argv[2], accepted = Number(process.argv[3])
  const learned = JSON.parse(require("fs").readFileSync(f, "utf8")).models?.[id]
  if (learned?.accepted !== accepted || !(learned?.rejected > accepted)) {
    console.error(`unexpected learned limit: ${JSON.stringify(learned)}`)
    process.exit(1)
  }
' "$work/cache/token-limits.json" "$small" "$small_limit" || fail "the provider's token ceiling was not learned"
grep -q "$small" "$work/router.log" || fail "the refused model is not in the log"
grep -Eq 'too large|failover' "$work/router.log" || fail "the refusal was not recorded as a failover"
grep -Eq 'lorem ipsum|e2e-one' "$work/state.json" && fail "the prompt reached the state file"
echo "ok  refused: $small learned its $small_limit-token ceiling and the session moved on"

stage "turn 2"
# Clear any cooldowns: the first model ranks first again, but the session stays where it is.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const f = process.argv[1], s = JSON.parse(require("fs").readFileSync(f, "utf8"))
  s.cooldowns = {}
  require("fs").writeFileSync(f, JSON.stringify(s))
' "$work/state.json"
status=0
oc run --standalone --format json --session "$sid" "Reply with exactly: e2e-two" >"$work/two.json" 2>&1 || status=$?
printf 'stage=turn-2 status=%s at=%s\n' "$status" "$(date +%s)" >>"$work/turns.log"
check_turn "turn 2" "$status" "$work/two.json"
said "$work/two.json" e2e-two || fail "no reply to the second turn"
second=$(pick_of "$sid")
[ "$second" = "$first" ] || fail "the second turn moved from $first to $second"
echo "ok  sticky: the second turn stayed on $second"

stage "no eligible model"
# No eligible model: free/auto stays in place and the run fails at once, not after a retry wait.
printf '{"allowProviders":["opencode"],"freeTier":{"opencode":["*"]},"minContext":99999999}\n' >"$work/config.json"
rm -f "$work/state.json"
status=0
oc run --standalone "Reply with exactly: e2e-three" >"$work/three.txt" 2>&1 || status=$?
printf 'stage=no-eligible-model status=%s at=%s\n' "$status" "$(date +%s)" >>"$work/turns.log"
[ "$status" -ne 0 ] || fail "run succeeded with no eligible model"
[ "$status" -ne 124 ] || fail "run did not fail fast with no eligible model"
grep -Eqi '127\.0\.0\.1:9|ConnectionRefused|ECONNREFUSED' "$work/three.txt" || { cat "$work/three.txt"; fail "no connection error to the dead free/auto address"; }
echo "ok  fail fast: exit $status with no eligible model"
stage "done"
echo "PASS"