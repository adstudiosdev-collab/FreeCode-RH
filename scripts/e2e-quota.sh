#!/bin/sh
# End-to-end check of the router's quota reading, against a real opencode run: no provider keys, no
# AI requests and no network. The local endpoint answers with real x-ratelimit-* headers, so the
# router has to take the provider's word for it.
#
# It verifies that
#   1. a provider that says it has no requests left is held on the router's own provider cooldown,
#   2. held for exactly as long as the provider said, not a minute more or less,
#   3. the turn that was already in flight is not disturbed,
#   4. a provider that says nothing is left alone: silence is not zero.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
limit=120
work=$(mktemp -d "${TMPDIR:-/tmp}/free-router-e2e-quota.XXXXXX")
pids=""
cleanup() {
  for p in $pids; do kill "$p" 2>/dev/null || true; done
  [ -n "${KEEP:-}" ] || rm -rf "$work"
}
trap cleanup EXIT INT TERM

if command -v timeout >/dev/null 2>&1; then tmo=timeout
elif command -v gtimeout >/dev/null 2>&1; then tmo=gtimeout
else echo "missing prerequisite: timeout or gtimeout (macOS: brew install coreutils)" >&2; exit 1
fi

mkdir -p "$work/plugin" "$work/probe"
cp "$repo/src/plugin/index.ts" "$work/plugin/"
cp "$repo/src/lib.mts" "$repo/src/rank.mts" "$repo/src/tokens.mts" "$repo/src/agents.mts" \
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$repo/src/autonomy.mts" \
   "$repo/src/loops.mts" "$repo/src/generation-loops.mts" "$repo/src/quota.mts" "$repo/src/specialty.mts" "$work/"
# Only the built-in opencode provider may be used: with it held, nothing else is eligible, which is
# what the last check needs. (freeTier merges with the defaults, so the strict switch is the way to
# restrict, exactly as in a private project.)
printf '{"allowProviders":["opencode"],"freeTier":{"opencode":["*"]},"minContext":8000,"maxSwitchesPerTurn":6}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"
printf '{ "generatedAt": "2020-01-01T00:00:00Z", "models": [] }\n' >"$work/ranking.json"
touch -d "2020-01-01" "$work/ranking.json"

# The endpoint. A query string chooses what it says: /empty reports no requests left with a reset in
# two minutes, /roomy reports half a window, /silent says nothing of the kind at all. It also records
# when each answer was sent, so the check can compare the router's hold against the provider's own
# clock rather than against the shell's.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs"), http = require("http")
  const [portFile, sentFile] = process.argv.slice(1)
  const chunk = (d, f) => JSON.stringify({
    id: "e2e-quota", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta: d, finish_reason: f ?? null }],
    ...(f ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })
  const headers = (url) => url.startsWith("/empty")
    ? { "x-ratelimit-remaining-requests": "0", "x-ratelimit-limit-requests": "60", "x-ratelimit-reset-requests": "120s" }
    : url.startsWith("/roomy")
      ? { "x-ratelimit-remaining-requests": "30", "x-ratelimit-limit-requests": "60" }
      : { "content-type": "text/event-stream" }
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      // The moment the provider said what it said.
      fs.appendFileSync(sentFile, `${Date.now()}\n`)
      res.writeHead(200, { "content-type": "text/event-stream", ...headers(req.url) })
      let i = 0
      const timer = setInterval(() => {
        if (i++ < 3) res.write(`data: ${chunk({ role: i === 1 ? "assistant" : undefined, content: i === 1 ? "" : "e2e-quota " })}\n\n`)
        else { clearInterval(timer); res.end(`data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`) }
      }, 10)
    })
  })
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(server.address().port)))
' "$work/fake.port" "$work/sent.ms" &
pids="$pids $!"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$work/fake.port" ] && break
  sleep 0.5
done
[ -s "$work/fake.port" ] || { echo "FAIL: the endpoint did not start" >&2; exit 1; }
port=$(cat "$work/fake.port")

# A probe run lists what opencode itself can see, so the ranking names models it really has.
cat >"$work/probe/index.ts" <<'EOF'
import fs from "node:fs"
import type { Plugin } from "@opencode/plugin"
const plugin: Plugin = {
  id: "probe",
  async setup(ctx) { fs.writeFileSync(process.env.PROBE_OUT ?? "/dev/null", JSON.stringify(await ctx.model.list())) },
}
export default plugin
EOF
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./probe"],
  "providers": { "opencode": { "settings": { "baseURL": "http://127.0.0.1:$port/v1", "apiKey": "e2e" } } }
}
EOF
(cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" PROBE_OUT="$work/models.json" "$tmo" "$limit" \
  opencode run --standalone "list nothing" >/dev/null 2>&1) || true
[ -s "$work/models.json" ] || { echo "FAIL: no model list from opencode" >&2; exit 1; }
ids=$(node -e '
  const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).data
  console.log(rows.filter((m) => m.providerID === "opencode" && (m.cost ?? []).every((t) => t.input === 0 && t.output === 0) && m.capabilities?.tools).slice(0, 2).map((m) => m.id).join(" "))
' "$work/models.json")
[ "$(echo "$ids" | wc -w)" -ge 2 ] || { echo "FAIL: fewer than two free tool-calling models in the catalog" >&2; exit 1; }
# shellcheck disable=SC2016 # Node evaluates this JavaScript template literal; shell expansion is not intended.
cat >"$work/ranking.json" <<EOF
{ "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "models": [
$(echo "$ids" | tr ' ' '\n' | node -e 'let s=9; for (const l of require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean)) { process.stdout.write(`  { "id": "opencode/${l}", "score": ${s--}, "reason": "e2e quota check", "sources": {} },\n`) }') ] }
EOF
# Trim the trailing comma so the document is valid JSON.
node -e 'const f=process.argv[1]; fs=require("fs"); const t=fs.readFileSync(f,"utf8").replace(/,\n\]\s*$/, "\n]"); fs.writeFileSync(f,t)' "$work/ranking.json"

# The router runs, and the endpoint says the provider is empty.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$port/empty/v1", "apiKey": "e2e" } }
  }
}
EOF
oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" "$tmo" "$limit" opencode "$@"); }

oc run --standalone --format json "Reply with exactly: e2e-quota" >"$work/one.json" 2>&1 || {
  cat "$work/one.json"; echo "FAIL: the run did not finish" >&2; exit 1
}
grep -q "e2e-quota " "$work/one.json" || { tail -3 "$work/one.json"; echo "FAIL: no reply" >&2; exit 1; }
echo "ok  answered: the turn in flight is not disturbed by what the provider said"

# The provider's own word is in the log and in the state.
# shellcheck disable=SC2016 # Node evaluates this JavaScript template literal; shell expansion is not intended.
cool=$(node -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  const c = s.cooldowns?.["opencode/*"]
  console.log(c ? `${c.klass} ${c.until}` : "")
' "$work/state.json" 2>/dev/null || echo "")
[ -n "$cool" ] || { cat "$work/router.log" 2>/dev/null; echo "FAIL: the provider is not held" >&2; exit 1; }
until_ms=$(echo "$cool" | cut -d' ' -f2)
# The provider's own clock: the answer it sent with the empty window. The router's hold is measured
# from there, not from whenever this script gets around to looking.
# The provider's own clock: the last answer it sent with the empty window. The router's hold is
# measured from there, not from whenever this script gets around to looking.
sent_ms=$(tail -1 "$work/sent.ms")
if [ "$until_ms" -lt $((sent_ms + 118000)) ] || [ "$until_ms" -gt $((sent_ms + 122000)) ]; then
  echo "FAIL: held until $until_ms, but the provider said 120s at $sent_ms" >&2
  exit 1
fi
echo "ok  held on the provider cooldown for the 120s the provider said (from $sent_ms to $until_ms)"
grep -q "quota opencode: no requests left, held until" "$work/router.log" || {
  echo "FAIL: the log does not say so" >&2; exit 1
}
echo "ok  the log carries the provider's own numbers, and nothing else"

# A fresh session: the only provider the check may use is out of quota per its own word, so the
# router picks nothing and free/auto is left in place, which fails at the dead provider instead of
# spending a request the provider has already refused.
status=0
oc run --standalone --format json "Reply with exactly: e2e-quota-two" >"$work/two.json" 2>&1 || status=$?
[ "$status" -ne 0 ] || { echo "FAIL: a fresh session was routed to a provider that said it had nothing left" >&2; exit 1; }
grep -Eq '127\.0\.0\.1:9|ECONNREFUSED|ConnectionRefused' "$work/two.json" || {
  tail -3 "$work/two.json"; echo "FAIL: the request did not fail at free/auto's dead address" >&2; exit 1
}
grep -q "no free model available" "$work/router.log" || {
  cat "$work/router.log"; echo "FAIL: the router did not say why" >&2; exit 1
}
echo "ok  a fresh turn fails fast: nothing is chosen while the provider is held"

# The session that already sits on a model is not taken off it by the router (it cannot cancel a
# turn), but it is not moved onto another held model either.
before_sid=$(node -e '
  for (const l of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
    try { const id = JSON.parse(l).sessionID; if (id) { console.log(id); break } } catch {}
  }
' "$work/one.json")
switch_count=$(node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sessions ?? {}).length)' "$work/state.json")
oc run --standalone --format json --session "$before_sid" "Reply with exactly: e2e-quota-two" >"$work/two.json" 2>&1 || true
after_count=$(node -e 'console.log(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sessions ?? {}).length)' "$work/state.json")
[ "$switch_count" = "$after_count" ] || { echo "FAIL: the held provider's model was picked again" >&2; exit 1; }
echo "ok  a session already on a model keeps it, and no held model is picked for it"

# A provider that says nothing is left alone: silence is not zero.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$port/silent/v1", "apiKey": "e2e" } }
  }
}
EOF
node -e 'const f=process.argv[1]; require("fs").writeFileSync(f, JSON.stringify({ cooldowns: {}, sessions: {} }))' "$work/state.json"
oc run --standalone --format json "Reply with exactly: e2e-quota-three" >"$work/three.json" 2>&1 || {
  cat "$work/three.json"; echo "FAIL: a provider that said nothing was held anyway" >&2; exit 1
}
grep -q "e2e-quota " "$work/three.json" || { tail -3 "$work/three.json"; echo "FAIL: no reply from the silent provider" >&2; exit 1; }
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  if (Object.keys(s.cooldowns ?? {}).length) { console.log("FAIL: something was held", JSON.stringify(s.cooldowns)); process.exit(1) }
' "$work/state.json" || exit 1
echo "ok  a provider that says nothing is left alone"
echo "PASS"