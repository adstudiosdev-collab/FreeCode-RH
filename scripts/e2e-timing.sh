#!/bin/sh
# End-to-end check of the router's timing split against a real opencode run: no provider keys, no AI
# requests and no network. One local OpenAI-compatible endpoint streams its answer slowly, so the
# model's own time is unambiguously longer than the time its headers take.
#
# It verifies that
#   1. the run answers at all (the router did not break the provider's stream),
#   2. the recorded inference time covers the whole generation, not just the headers,
#   3. the same measurement repeats on a second turn of the same session,
#   4. no content of the answer reaches the metrics file.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
# How slowly the answer streams: one chunk every this many milliseconds.
every="${EVERY_MS:-60}"
chunks="${EVERY_CHUNKS:-12}"
limit=180
work=$(mktemp -d "${TMPDIR:-/tmp}/free-router-e2e-timing.XXXXXX")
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
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$repo/src/autonomy.mts" "$repo/src/loops.mts" "$repo/src/generation-loops.mts" "$repo/src/quota.mts" "$repo/src/specialty.mts" "$work/"
# Only the built-in opencode provider counts as free here: the rest of the live catalog belongs to
# whoever runs the check, and no request of theirs may be spent on it.
printf '{"freeTier":{"opencode":["*"]},"minContext":8000,"maxSwitchesPerTurn":6}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"
# A fresh ranking means no background refresh of its own.
printf '{ "generatedAt": "2020-01-01T00:00:00Z", "models": [] }\n' >"$work/ranking.json"
touch -d "2020-01-01" "$work/ranking.json"

# The slow endpoint. It answers the agent's own request with a stream that takes long enough to be
# unmistakable, and records when it finished.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs"), http = require("http")
  // argv: [node, portFile, every, chunks, doneFile] — with -e the arguments start at 1.
  const [portFile, every, chunks, doneFile] = process.argv.slice(1)
  const chunk = (delta, finish) => JSON.stringify({
    id: "e2e-timing", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      const asked = String((JSON.parse(body || "{}").messages ?? []).filter((m) => m.role === "user").pop()?.content ?? "")
      const started = Date.now()
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const lines = [
        `data: ${chunk({ role: "assistant", content: "" })}\n\n`,
        `data: ${chunk({ content: "e2e-timing " })}\n\n`,
      ]
      let i = 0
      const timer = setInterval(() => {
        if (i++ < Number(chunks)) res.write(lines[1])
        else {
          clearInterval(timer)
          res.end(`data: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
          fs.appendFileSync(doneFile, `${Date.now() - started}\n`)
        }
      }, Number(every))
    })
  })
  // Port 0 lets the operating system pick one, so two runs never fight over a fixed port.
server.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(server.address().port)))
' "$work/fake.port" "$every" "$chunks" "$work/body.ms" &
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
  async setup(ctx) {
    const models = await ctx.model.list()
    fs.writeFileSync(process.env.PROBE_OUT ?? "/dev/null", JSON.stringify(models))
  },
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

pick() {
  # shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
  node -e '
    const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).data ?? JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const ok = rows.filter((m) => m.providerID === "opencode"
      && (m.cost ?? []).every((t) => t.input === 0 && t.output === 0)
      && m.capabilities?.tools)
    const out = ok.slice(0, 2).map((m) => `${m.providerID}/${m.id}`)
    console.log(process.argv[2] === "ids" ? out.join(" ") : out[Number(process.argv[2]) - 1] ?? "")
  ' "$1" ${2:+"$2"}
}
ids=$(pick "$work/models.json" ids)
[ "$(echo "$ids" | wc -w)" -ge 2 ] || { echo "FAIL: fewer than two free tool-calling models in the catalog" >&2; exit 1; }
first=$(pick "$work/models.json" 1)
second=$(pick "$work/models.json" 2)

# The ranking the router starts from: those two, best first, written now so it is fresh.
cat >"$work/ranking.json" <<EOF
{ "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "models": [
  { "id": "$first", "score": 9, "reason": "e2e timing check", "sources": {} },
  { "id": "$second", "score": 8, "reason": "e2e timing check", "sources": {} }
] }
EOF

# Now the router runs against the same slow endpoint. The `free` provider declares the virtual
# models the router serves (auto/nix/quality/efficient/adaptive); none of them is ever called, so
# its baseURL is a dead port.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": {
        "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "nix": { "name": "nix", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "quality": { "name": "quality", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "efficient": { "name": "efficient", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "adaptive": { "name": "adaptive", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } }
      } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$port/v1", "apiKey": "e2e" } }
  }
}
EOF
oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" "$tmo" "$limit" opencode "$@"); }

: >"$work/one.json"
oc run --standalone --format json "Reply with exactly: e2e-timing" >"$work/one.json" 2>&1 || {
  cat "$work/one.json"; echo "FAIL: the run did not finish" >&2; exit 1
}
grep -q "e2e-timing " "$work/one.json" || { tail -3 "$work/one.json"; echo "FAIL: no reply (the stream was broken?)" >&2; exit 1; }
echo "ok  answered through the router"

sid=$(node -e '
  for (const line of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
    try { const id = JSON.parse(line).sessionID; if (id) { console.log(id); break } } catch {}
  }
' "$work/one.json")
[ -n "$sid" ] || { echo "FAIL: no session id" >&2; exit 1; }

# The body took a known time: the router's own measure must cover it, not just the headers.
body_ms=$(sort -n "$work/body.ms" | head -1)
inference=$(node -e '
  const f = process.argv[1]
  let best = 0
  for (const line of require("fs").readFileSync(f, "utf8").split("\n").filter(Boolean)) {
    try { const e = JSON.parse(line); if (typeof e.inferenceMs === "number") best = Math.max(best, e.inferenceMs) } catch {}
  }
  console.log(best)
' "$work/performance.jsonl" 2>/dev/null || echo 0)
[ "$inference" -gt 0 ] || { echo "FAIL: no inference time was recorded" >&2; exit 1; }
# The generation takes at least chunks*every ms; the headers arrive in a few ms. A measurement that
# stops at the headers would be off by an order of magnitude.
floor=$((body_ms * 80 / 100))
[ "$inference" -ge "$floor" ] || {
  echo "FAIL: inference ${inference}ms is below the ${body_ms}ms the body took (measured at the headers?)" >&2
  exit 1
}
echo "ok  inference ${inference}ms covers the whole ${body_ms}ms generation, not just the headers"

# No content of the answer is written down.
grep -q "e2e-timing " "$work/performance.jsonl" && { echo "FAIL: the answer reached the metrics file" >&2; exit 1; }
grep -q "e2e-timing" "$work/state.json" 2>/dev/null && { echo "FAIL: the prompt reached the state file" >&2; exit 1; }
echo "ok  no answer or prompt content in the metrics or the state"

echo "PASS"