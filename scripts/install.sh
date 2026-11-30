#!/bin/sh
# Install or upgrade FreeCode R.H. (the install directory remains free-router for upgrades).
#   ./scripts/install.sh [--bb] [--dir PATH] [--no-rank] [--agent-guidance]
#     --bb              also register a "Free (auto)" ACP agent in bb (provider acp-free)
#     --dir             install directory (default: $XDG_CONFIG_HOME/opencode/free-router or ~/.config/opencode/free-router)
#     --no-rank         skip the first ranking run
#     --agent-guidance  also install the agent's guidance file (background work, no polling) and
#                       register it in free.jsonc's "instructions", so every session reads it
# Re-running upgrades the code in place; your free.jsonc, config.json, pins.json, key files
# and state are never overwritten.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/free-router"
bb=0
rank=1
guidance=0

while [ $# -gt 0 ]; do
  case "$1" in
    --bb) bb=1 ;;
    --no-rank) rank=0 ;;
    --agent-guidance) guidance=1 ;;
    --dir)
      [ $# -ge 2 ] || { echo "--dir needs a path" >&2; exit 2; }
      dir="$2"
      shift
      ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing prerequisite: $1" >&2; exit 1; }; }
need opencode
# The plugin uses opencode 2's plugin API; 1.x loads nothing of it.
oc_version=$(opencode --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
case "${oc_version:-}" in
  [2-9].* | [1-9][0-9].*) ;;
  *)
    echo "$(command -v opencode) is opencode ${oc_version:-of unknown version}: opencode 2 or newer is required (put it first on PATH)" >&2
    exit 1
    ;;
esac
# rank.mts is TypeScript: node runs it as is from 22.18 on. The plugin starts it with the first
# node on PATH, so an older node there is an error even when bun is installed too.
if command -v node >/dev/null 2>&1; then
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' || {
    echo "node $(node --version) is too old: 22.18 or newer runs rank.mts (or remove it from PATH and use bun)" >&2
    exit 1
  }
  js=node
elif command -v bun >/dev/null 2>&1; then js=bun; else
  echo "missing prerequisite: node 22.18+ (or bun)" >&2
  exit 1
fi

mkdir -p "$dir"
dir=$(cd "$dir" && pwd)

# Code: always replaced. opencode 2 loads the plugin from a directory. Older installs have the plugin
# as plugin.ts (or plain JavaScript under other names) next to the other files.
# Every module the plugin imports is copied: the router, its token accounting, its task
# classification and its metrics live beside it, since opencode loads them by relative path.
mkdir -p "$dir/plugin"
cp "$repo/src/plugin/index.ts" "$dir/plugin/index.ts"
cp "$repo/src/lib.mts" "$repo/src/rank.mts" "$repo/src/tokens.mts" "$repo/src/agents.mts" \
   "$repo/src/adaptive.mts" "$repo/src/scoring.mts" "$repo/src/performance.mts" "$repo/src/autonomy.mts" "$repo/src/loops.mts" "$repo/src/generation-loops.mts" "$repo/src/quota.mts" "$repo/src/specialty.mts" "$dir/"
rm -f "$dir/plugin.ts" "$dir/plugin.js" "$dir/lib.mjs" "$dir/rank.mjs"
sed "s|@FREE_ROUTER_DIR@|$dir|" "$repo/bin/opencode-free" >"$dir/opencode-free"
chmod 755 "$dir/opencode-free"

# User files: created once, never overwritten.
copy_once() {
  if [ -e "$2" ]; then
    echo "kept     $2"
  else
    cp "$1" "$2"
    echo "created  $2"
  fi
}
copy_once "$repo/templates/free.jsonc" "$dir/free.jsonc"
copy_once "$repo/data/nixbench-ranking.json" "$dir/nixbench-ranking.json"
# The one edit ever made to an existing free.jsonc: its plugin entry follows the move to opencode 2's
# "plugins" directory entry. Written back in place, so a free.jsonc symlinked from elsewhere stays a
# symlink. Comment lines are neither rewritten nor counted.
old_entry='"plugin"[[:space:]]*:[[:space:]]*\[[[:space:]]*"\./plugin\.[tj]s"[[:space:]]*\]'
active() { grep -v '^[[:space:]]*//' "$dir/free.jsonc" || true; }
if active | grep -Eq "$old_entry"; then
  sed "/^[[:space:]]*\/\//!s|$old_entry|\"plugins\": [\"./plugin\"]|" "$dir/free.jsonc" >"$dir/free.jsonc.tmp"
  cat "$dir/free.jsonc.tmp" >"$dir/free.jsonc"
  rm -f "$dir/free.jsonc.tmp"
  echo "updated  $dir/free.jsonc (plugin -> plugins)"
fi
if active | grep -Eq '"plugin"[[:space:]]*:' || ! active | grep -Eq '"plugins"[[:space:]]*:[^]]*"\./plugin"'; then
  echo "installed the code, but $dir/free.jsonc does not load it: replace its \"plugin\" entry with \"plugins\": [\"./plugin\"] (on one line, and move any other entries of the old array into it), then run install.sh again" >&2
  exit 1
fi
copy_once "$repo/templates/config.example.json" "$dir/config.json"
copy_once "$repo/templates/pins.example.json" "$dir/pins.json"

# The agent's guidance: how to put long work in the background and never poll it. Only installed
# when asked for, and registered in free.jsonc's "instructions" so every session reads it.
if [ "$guidance" = 1 ]; then
  guide="$dir/agent-guidance.md"
  copy_once "$repo/templates/agent-guidance.md" "$guide"
  # One line added to the existing free.jsonc, in place, only if the entry is not there yet.
  if active | grep -Fq "$guide"; then
    echo "kept     $dir/free.jsonc (instructions)"
  elif active | grep -Eq '"instructions"[[:space:]]*:[[:space:]]*\['; then
    sed "/^[[:space:]]*\/\//!s|\"instructions\"[[:space:]]*:[[:space:]]*\[|\"instructions\": [\x22$guide\x22,|" "$dir/free.jsonc" >"$dir/free.jsonc.tmp"
    cat "$dir/free.jsonc.tmp" >"$dir/free.jsonc"
    rm -f "$dir/free.jsonc.tmp"
    echo "updated  $dir/free.jsonc (instructions)"
  else
    # No instructions array yet: add one, written just after the plugins entry.
    sed "/^[[:space:]]*\/\//!s|\"plugins\"[[:space:]]*:[[:space:]]*\[\"\./plugin\"\]|\"plugins\": [\"./plugin\"],\n  \x22instructions\x22: [\x22$guide\x22]|" "$dir/free.jsonc" >"$dir/free.jsonc.tmp"
    cat "$dir/free.jsonc.tmp" >"$dir/free.jsonc"
    rm -f "$dir/free.jsonc.tmp"
    echo "updated  $dir/free.jsonc (instructions)"
  fi
fi
(
  umask 077
  copy_once "$repo/templates/providers.env.example" "$dir/providers.env"
  copy_once "$repo/templates/ranker.env.example" "$dir/ranker.env"
)
chmod 600 "$dir/providers.env" "$dir/ranker.env"

# Put the wrapper on PATH when ~/.local/bin is already there.
case ":$PATH:" in
  *":$HOME/.local/bin:"*)
    mkdir -p "$HOME/.local/bin"
    ln -sf "$dir/opencode-free" "$HOME/.local/bin/opencode-free"
    launcher="opencode-free"
    ;;
  *) launcher="$dir/opencode-free" ;;
esac

if [ "$bb" = 1 ]; then
  need bb
  # Read-modify-write the agent list in one node process; other agents' env may hold tokens,
  # so nothing but agent ids is printed and the value never passes through a shell.
  FREE_ROUTER_LAUNCHER="$dir/opencode-free" "$js" --input-type=module -e '
    import { execFileSync } from "node:child_process"
    const bb = process.env.BB_CLI || "bb"
    const cfg = JSON.parse(execFileSync(bb, ["plugin", "config", "provider-acp", "--json"], { encoding: "utf8" }))
    const all = JSON.parse(cfg.values?.customAgents || "[]")
    const agents = all.filter((a) => a.id !== "free")
    // Keep fields set by hand (e.g. icon). modelCli lists free/auto via the launcher, which answers
    // without starting opencode; an ACP probe or "opencode models" sometimes failed (e.g. database
    // is locked), and bb then showed only "Agent default".
    agents.push({ ...all.find((a) => a.id === "free"), id: "free", displayName: "Free (auto)", command: process.env.FREE_ROUTER_LAUNCHER, args: ["acp"], dialect: "opencode", modelCli: { listArgs: ["--list-models"], primaryModels: ["free/auto"] }, supportsManualCompaction: true })
    try {
      execFileSync(bb, ["plugin", "config", "provider-acp", "set", "customAgents", JSON.stringify(agents)], { stdio: ["ignore", "ignore", "inherit"] })
    } catch {
      // The error message would echo the full argv, env tokens included; bb already printed why.
      console.error("bb agent registration failed")
      process.exit(1)
    }
    console.log("bb agents: " + agents.map((a) => a.id).join(", "))
  '
fi

if [ "$rank" = 1 ]; then
  echo "ranking free models (first run downloads leaderboards)..."
  "$js" "$dir/rank.mts" || echo "ranking failed; the plugin retries on next start, or run: $js $dir/rank.mts" >&2
  "$js" "$dir/rank.mts" --status | head -12
fi

cat <<EOF

Installed to $dir
  start:   $launcher                (or: $launcher run "...")
  model:   free/auto
  keys:    $dir/providers.env  (optional provider keys, free plans only)
           $dir/ranker.env     (optional Artificial Analysis key)
  status:  $js $dir/rank.mts --status
EOF
[ "$bb" = 1 ] && echo "  bb:      pick \"Free (auto)\" (provider acp-free)"
exit 0
