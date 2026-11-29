#!/bin/sh
# A temporary install, a load check against a real opencode run, and a restore: all of it inside a
# throwaway directory, so no established installation is ever touched.
#
#   1. install the code into a temporary directory, with an `opencode` on PATH that only reports a
#      version (the installer's own prerequisite check);
#   2. verify every module the router loads was copied there, which is the check a fresh install
#      needs to make (a missing one means opencode loads nothing at all);
#   3. run opencode once with that plugin, to prove it loads;
#   4. uninstall it again and verify the user files survived;
#   5. verify the established installations' sources still have their earlier mtimes, i.e. that
#      nothing outside the temporary directory was written.
set -eu

repo=$(cd "$(dirname "$0")/.." && pwd)
limit=120
work=$(mktemp -d "${TMPDIR:-/tmp}/free-router-e2e-install.XXXXXX")
cleanup() { [ -n "${KEEP:-}" ] || rm -rf "$work"; }
trap cleanup EXIT INT TERM

if command -v timeout >/dev/null 2>&1; then tmo=timeout
elif command -v gtimeout >/dev/null 2>&1; then tmo=gtimeout
else echo "missing prerequisite: timeout or gtimeout (macOS: brew install coreutils)" >&2; exit 1
fi

# An `opencode` that only reports a version, so the installer's checks run and nothing else does.
# It is only on PATH for the install itself: the load check below needs the real one.
mkdir -p "$work/fakebin"
printf '#!/bin/sh\necho "opencode v2.4.2"\n' >"$work/fakebin/opencode"
chmod 755 "$work/fakebin/opencode"

dir="$work/install"
# The established installations, whose sources must keep their own mtimes (see step 5).
stable=/mnt/d/Proyectos/Programas/opencode-free-router-runtime
experimental=/mnt/d/Proyectos/Programas/opencode-free-router-experimental
before=""
snapshot() {
  for d in "$stable" "$experimental"; do
    [ -d "$d" ] || continue
    find "$d" -maxdepth 2 -name '*.mts' -o -maxdepth 2 -name 'index.ts' 2>/dev/null | sort | xargs stat -c '%n %Y' 2>/dev/null || true
  done
}

echo "== 1. the temporary install =="
PATH="$work/fakebin:$PATH" sh "$repo/scripts/install.sh" --dir "$dir" --no-rank >"$work/install.txt" 2>&1
tail -1 "$work/install.txt"
for m in lib.mts rank.mts tokens.mts agents.mts adaptive.mts scoring.mts performance.mts autonomy.mts loops.mts quota.mts specialty.mts; do
  [ -f "$dir/$m" ] || { echo "FAIL: $m was not installed" >&2; exit 1; }
done
[ -f "$dir/plugin/index.ts" ] || { echo "FAIL: the plugin directory was not installed" >&2; exit 1; }
echo "ok  every module and the plugin directory are there"

echo "== 2. every module the router loads was copied =="
node -e '
  const fs = require("fs"), path = require("path")
  const src = path.join(process.argv[1], "src")
  const files = [
    ...fs.readdirSync(src).filter((f) => f.endsWith(".mts")),
    ...fs.readdirSync(path.join(src, "plugin")).filter((f) => f.endsWith(".ts")).map((f) => `plugin/${f}`),
  ]
  const imported = new Set()
  for (const f of files) {
    const text = fs.readFileSync(path.join(src, f), "utf8")
    for (const m of text.matchAll(/from "\.{1,2}\/([a-z-]+\.mts)"/g)) imported.add(m[1])
  }
  const missing = [...imported].filter((m) => !fs.existsSync(path.join(process.argv[2], m)))
  if (missing.length) { console.log("FAIL: not installed:", missing.join(", ")); process.exit(1) }
  console.log(`ok  ${imported.size} modules, all copied`)
' "$repo" "$dir" || exit 1

echo "== 3. it loads in opencode =="
# The strict privacy switch does the work here: nothing but the dead `free` provider may be used,
# so the router has no eligible model at all, free/auto is left in place and the request fails at
# the dead address. No real model is ever called, and what is checked is that the plugin loads —
# which is what "Cannot find module" would break.
printf '{"allowProviders":["free"]}\n' >"$dir/config.json"
mkdir -p "$work/run"
cat >"$work/run/free.jsonc" <<EOF
{
  "plugins": ["$dir/plugin"],
  "model": "free/auto",
  "providers": {
    "free": { "name": "Free", "package": "@ai-sdk/openai-compatible", "settings": { "baseURL": "http://127.0.0.1:9/v1", "apiKey": "unused" },
      "models": { "auto": { "name": "auto", "capabilities": { "tools": true }, "limit": { "context": 200000, "output": 32000 } } } }
  }
}
EOF
(cd "$work/run" && OPENCODE_CONFIG="$work/run/free.jsonc" FREE_ROUTER_DIR="$dir" "$tmo" "$limit" \
  opencode run --standalone "no model for this one" >"$work/run/out.txt" 2>&1) || true
# The router of a shell that already runs one must not be inherited: everything this check does
# belongs to the temporary directory.
grep -q "Failed to load plugin\|Cannot find module" "$work/run/out.txt" && {
  grep -i "plugin" "$work/run/out.txt" | head -3; echo "FAIL: the plugin did not load" >&2; exit 1
}
grep -Eqi '127\.0\.0\.1:9|ECONNREFUSED|ConnectionRefused' "$work/run/out.txt" || {
  tail -3 "$work/run/out.txt"; echo "FAIL: free/auto was not routed to the dead provider" >&2; exit 1
}
echo "ok  the plugin loads and free/auto is routed"

echo "== 4. uninstall keeps the user's files =="
PATH="$work/fakebin:$PATH" sh "$repo/scripts/uninstall.sh" --dir "$dir" >"$work/uninstall.txt" 2>&1
for f in free.jsonc config.json pins.json providers.env ranker.env nixbench-ranking.json; do
  [ -f "$dir/$f" ] || { echo "FAIL: $f was removed" >&2; exit 1; }
done
for m in lib.mts rank.mts tokens.mts agents.mts adaptive.mts scoring.mts performance.mts autonomy.mts loops.mts quota.mts specialty.mts; do
  [ -f "$dir/$m" ] && { echo "FAIL: $m was left behind" >&2; exit 1; }
done
[ -f "$dir/opencode-free" ] && { echo "FAIL: the wrapper was left behind" >&2; exit 1; }
echo "ok  the code and the wrapper are gone, the user's files stay"

echo "== 5. nothing outside the temporary directory was written =="
snapshot >"$work/before.txt"
PATH="$work/fakebin:$PATH" sh "$repo/scripts/install.sh" --dir "$work/again" --no-rank >/dev/null 2>&1
snapshot >"$work/after.txt"
if diff -u "$work/before.txt" "$work/after.txt" >"$work/changed.txt" 2>&1; then
  echo "ok  the established installations' sources are untouched"
else
  echo "FAIL: an established installation changed:" >&2
  head -6 "$work/changed.txt" >&2
  exit 1
fi

echo "PASS"