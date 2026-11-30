#!/bin/sh
# End-to-end check of the loop protection against a simulated provider: no provider keys, no AI
# requests and no network. The catalog comes from the installed opencode and the ranking is a fixed
# local file, so no ranking refresh can race or overwrite this check.
#   ./scripts/e2e-loops.sh
# Two fake models stand in for the built-in `opencode` provider. The first answers every primary
# request with the same shell call, so the same (arguments, result) pair repeats. The second answers
# the notice-bearing request with a different call and then finishes. The check verifies that
#   1. the same call and the same answer are detected without any `loops.enabled` in the config
#      (the default is Adaptive only),
#   2. the notice is in the body of the next primary request,
#   3. that request goes to the other model, not to the one that is stuck,
#   4. the alternative is executed and the run finishes, with no further request to the stuck model.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
limit=120
work=$(mktemp -d "${TMPDIR:-/tmp}/free-router-e2e-loops.XXXXXX")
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
# Only the built-in opencode provider counts as free here. `loops.enabled` is deliberately absent:
# the default (Adaptive only) is part of what this check verifies.
printf '{"allowProviders":["opencode"],"freeTier":{"opencode":["*"]},"minContext":8000,"maxSwitchesPerTurn":6,"agents":{"enabled":false},"loops":{"minRepeats":3,"cooldownMs":600000}}\n' >"$work/config.json"
cp "$repo/templates/pins.example.json" "$work/pins.json"
stage "fake provider startup"

# The fake endpoint. It listens on a port the operating system picks and writes it to a file, so no
# two runs ever fight over a fixed one. A primary request is one that carries tools: auxiliary
# requests (title, compaction) are answered with plain text.
# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs"), http = require("http")
  const requestsFile = process.argv[1]
  const aFile = process.argv[2]
  const bFile = process.argv[3]
  const read = (f) => { try { return fs.readFileSync(f, "utf8").trim() } catch { return "" } }
  let sequence = 0
  let aPrimary = 0
  let totalPrimary = 0
  const chunk = (delta, finish) => JSON.stringify({
    id: "e2e-loops", object: "chat.completion.chunk", created: 1, model: "m",
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
  })
  const text = (res, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end(`data: ${chunk({ role: "assistant", content: "" })}\n\ndata: ${chunk({ content: body })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`)
  }
  const tool = (res, name, args) => {
    const id = `call_${++sequence}`
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end([
      `data: ${chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] })}\n\n`,
      `data: ${chunk({}, "tool_calls")}\n\n`,
      "data: [DONE]\n\n",
    ].join(""))
  }
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      let parsed = {}
      try { parsed = JSON.parse(body || "{}") } catch {}
      const names = (parsed.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean)
      const primary = names.length > 0
      const notice = body.includes("SYSTEM NOTICE (router)")
      const alternative = body.includes("ALTERNATIVE")
      const model = String(parsed.model ?? "")
      const a = read(aFile)
      const b = read(bFile)
      const seq = ++sequence
      const toolName = names.find((n) => /^shell$/i.test(n)) ?? names.find((n) => /^(bash|exec|run)$/i.test(n)) ?? names[0]
      if (primary) { totalPrimary++; if (model === a) aPrimary++ }
      fs.appendFileSync(requestsFile, JSON.stringify({
        seq, at: Date.now(), path: req.url, model, primary, tools: names.length, toolName,
        notice, alternative, messages: parsed.messages?.length ?? 0,
        roles: (parsed.messages ?? []).map((m) => m.role),
      }) + "\n")
      // A runaway is ended, never left to hang the check.
      if (totalPrimary > 20 || aPrimary > 8) { text(res, "STOPPED"); return }
      if (!primary) { text(res, "e2e auxiliary"); return }
      if (model === a) {
        if (!toolName) { text(res, "NO-SHELL-TOOL"); return }
        tool(res, toolName, { command: "printf SAME" })
        return
      }
      if (model === b) {
        if (notice && !alternative) {
          if (!toolName) { text(res, "NO-SHELL-TOOL"); return }
          tool(res, toolName, { command: "printf ALTERNATIVE" })
          return
        }
        text(res, "RECOVERED")
        return
      }
      text(res, "UNKNOWN-MODEL")
    })
  })
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[4], String(server.address().port)))
' "$work/requests.jsonl" "$work/loop-a.txt" "$work/loop-b.txt" "$work/fake.port" &
pids="$pids $!"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$work/fake.port" ] && break
  sleep 0.5
done
[ -s "$work/fake.port" ] || { echo "FAIL: the fake endpoint did not start" >&2; exit 1; }
fake_port=$(cat "$work/fake.port")
stage "local catalog probe"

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
# The probe talked to the same fake endpoint. Only what the loop run itself asks for counts.
: >"$work/requests.jsonl"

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
first=$(pick_models "$work/models.json" 1)
second=$(pick_models "$work/models.json" 2)
[ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ] || { echo "FAIL: fewer than two free tool-calling models in the catalog" >&2; exit 1; }
node -e 'require("fs").writeFileSync(process.argv[1], process.argv[2].split("/").slice(1).join("/"))' "$work/loop-a.txt" "$first"
node -e 'require("fs").writeFileSync(process.argv[1], process.argv[2].split("/").slice(1).join("/"))' "$work/loop-b.txt" "$second"
stage "fixed ranking"

cat >"$work/ranking.json" <<EOF
{ "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)", "models": [
  { "id": "$first", "score": 9, "reason": "e2e loops check", "sources": {} },
  { "id": "$second", "score": 8, "reason": "e2e loops check", "sources": {} }
] }
EOF

# The router runs against the same fake endpoint. The `free` provider declares the virtual models
# the router serves; none of them is ever called, so its baseURL is a dead port. The model is
# free/adaptive: the default loop protection covers it.
cat >"$work/free.jsonc" <<EOF
{
  "plugins": ["./plugin"],
  "model": "free/adaptive",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": {
        "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "nix": { "name": "nix", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "quality": { "name": "quality", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "efficient": { "name": "efficient", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } },
        "adaptive": { "name": "adaptive", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } }
      } },
    "opencode": { "settings": { "baseURL": "http://127.0.0.1:$fake_port/v1", "apiKey": "e2e" } }
  }
}
EOF
oc() { (cd "$work" && OPENCODE_CONFIG="$work/free.jsonc" FREE_ROUTER_DIR="$work" FREE_ROUTER_RANKING=1 "$tmo" -k 5 "$limit" opencode "$@"); }

stage "one run through the loop"
status=0
oc run --standalone --format json --auto "Keep working until the router tells you what to do." >"$work/one.json" 2>&1 || status=$?
printf 'stage=loop-run status=%s at=%s\n' "$status" "$(date +%s)" >>"$work/turns.log"
if [ "$status" -ne 0 ]; then
  tail -80 "$work/one.json"
  echo "FAIL: the loop run exited $status" >&2
  exit 1
fi
grep -q "RECOVERED" "$work/one.json" || { tail -80 "$work/one.json"; echo "FAIL: the run did not recover" >&2; exit 1; }
echo "ok  the run recovered"

# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs")
  const [file, a, b, repeats] = process.argv.slice(1)
  const rows = fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.primary)
  if (!rows.length) throw new Error("no primary request reached the fake provider")
  const noticeAt = rows.findIndex((r) => r.notice)
  if (noticeAt < 0) throw new Error("the loop notice never reached a request body")
  const before = rows.slice(0, noticeAt)
  const after = rows.slice(noticeAt)
  if (before.length < Number(repeats)) throw new Error(`only ${before.length} requests before the notice; expected ${repeats}`)
  if (before.some((r) => r.model !== a)) throw new Error("a model other than the stuck one was asked before the notice")
  if (rows[noticeAt].model !== b) throw new Error(`the notice-bearing request went to ${rows[noticeAt].model}, not ${b}`)
  if (after.some((r) => r.model !== b)) throw new Error("a request after the notice went back to the stuck model")
  if (!after[0].roles.includes("tool")) throw new Error("the notice-bearing request did not carry the tool result")
  const stuck = rows.filter((r) => r.model === a).length
  console.log(`ok  ${stuck} identical calls, then ${after.length} request(s) to the alternative with the notice in the body`)
' "$work/requests.jsonl" "${first#*/}" "${second#*/}" 3

# shellcheck disable=SC2016 # Node evaluates this JavaScript; shell expansion is not intended.
node -e '
  const fs = require("fs")
  const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  const sid = Object.keys(state.sessions ?? {})[0]
  if (!sid) throw new Error("no session was recorded")
  const picked = state.sessions[sid].model
  if (picked !== process.argv[2]) throw new Error(`the session stayed on ${picked}, not the alternative`)
  console.log(`ok  the session is on ${picked}`)
' "$work/state.json" "$second"

echo "PASS"
