// install.sh and uninstall.sh run for real against a temporary --dir and HOME, with an `opencode` on
// PATH that only reports a version.
import { test } from "node:test"
import type { TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { tempWithOpencode } from "./fixtures/fake-opencode.ts"

const SCRIPTS = fileURLToPath(new URL("../scripts/", import.meta.url))
const TEMPLATE = fs.readFileSync(new URL("../templates/free.jsonc", import.meta.url), "utf8")

function setup(t: TestContext, version = "opencode v2.0.32") {
  const root = tempWithOpencode(t, "free-router-scripts-", `#!/bin/sh\necho "${version}"\n`)
  fs.mkdirSync(path.join(root, "home"))
  return { root, dir: path.join(root, "install") }
}

// node is found next to this process's binary; opencode is the fake.
function script(name: string, root: string, args: string[]) {
  const path_ = [path.join(root, "bin"), path.dirname(process.execPath), "/usr/bin", "/bin"].join(":")
  return spawnSync("sh", [path.join(SCRIPTS, name), ...args], { encoding: "utf8", env: { PATH: path_, HOME: path.join(root, "home") } })
}
const install = (root: string, dir: string, ...extra: string[]) => script("install.sh", root, ["--dir", dir, "--no-rank", ...extra])
const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), "utf8")

test("install refuses opencode 1.x and a version it cannot read", (t) => {
  for (const version of ["1.19.3", "not a version"]) {
    const { root, dir } = setup(t, version)
    const r = install(root, dir)
    assert.equal(r.status, 1, version)
    assert.match(r.stderr, new RegExp(`${path.join(root, "bin", "opencode")} is opencode (${version}|of unknown version): opencode 2 or newer is required`))
    assert.equal(fs.existsSync(dir), false, "nothing is installed")
  }
})

test("the agent's guidance is installed and registered only when asked for", (t) => {
  // Without the flag, nothing of it is written and free.jsonc is left exactly as it was.
  const plain = setup(t)
  assert.equal(install(plain.root, plain.dir).status, 0)
  assert.equal(fs.existsSync(path.join(plain.dir, "agent-guidance.md")), false, "no guidance file")
  assert.doesNotMatch(read(plain.dir, "free.jsonc"), /instructions/, "no instructions entry")

  const { root, dir } = setup(t)
  const r = install(root, dir, "--agent-guidance")
  assert.equal(r.status, 0, r.stderr)
  const guide = path.join(dir, "agent-guidance.md")
  assert.ok(fs.existsSync(guide), "the guidance file is installed")
  const text = fs.readFileSync(guide, "utf8")
  // What it says must be what opencode 2.4.2 actually does, and it must not promise anything else.
  assert.match(text, /background: true/, "the tool's own parameter")
  assert.match(text, /120 000 ms by default/, "the real foreground timeout")
  assert.match(text, /Never poll/, "the one thing opencode asks outright")
  assert.match(text, /Never approve one on their behalf/, "permissions stay the user's")
  // And it is registered, so every session reads it.
  assert.match(read(dir, "free.jsonc"), new RegExp(`"instructions": \\["${guide.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\]`))

  // Re-running keeps the file and the entry: no duplicate line is ever written.
  assert.equal(install(root, dir, "--agent-guidance").status, 0)
  assert.equal(read(dir, "free.jsonc").match(/instructions/g)?.length, 1, "one entry, not one per install")
  assert.equal(read(dir, "free.jsonc").match(new RegExp(guide.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length, 1, "registered once")
})

test("a fresh install copies the plugin as a directory and every module it loads", (t) => {
  const { root, dir } = setup(t)
  const r = install(root, dir)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(read(dir, "plugin/index.ts"), fs.readFileSync(new URL("../src/plugin/index.ts", import.meta.url), "utf8"))
  for (const f of ["lib.mts", "rank.mts", "tokens.mts", "adaptive.mts", "scoring.mts", "performance.mts", "autonomy.mts", "generation-loops.mts", "opencode-free", "free.jsonc", "config.json", "pins.json"]) assert.ok(fs.existsSync(path.join(dir, f)), f)
  assert.equal(read(dir, "free.jsonc"), TEMPLATE)
  assert.match(read(dir, "free.jsonc"), /^ {2}"plugins": \["\.\/plugin"\],$/m)
  assert.match(read(dir, "opencode-free"), /dir="\$\{FREE_ROUTER_DIR:-[^@]*\}"/, "install directory filled in")
})

test("an upgrade moves the old plugin entry, leaves comments and the rest alone, and removes the old code", (t) => {
  const { root, dir } = setup(t)
  fs.mkdirSync(dir)
  for (const f of ["plugin.ts", "plugin.js", "lib.mjs", "rank.mjs"]) fs.writeFileSync(path.join(dir, f), "old")
  const old = `{
  // "plugin": ["./plugin.ts"] was the entry before opencode 2
    // "plugin": ["./plugin.js"],
  "plugin": ["./plugin.js"],
  "model": "free/auto",
  "provider": { "free": {} }
}
`
  fs.writeFileSync(path.join(dir, "free.jsonc"), old)
  const r = install(root, dir)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /updated {2}.*free\.jsonc \(plugin -> plugins\)/)
  assert.equal(
    read(dir, "free.jsonc"),
    old.replace('  "plugin": ["./plugin.js"],', '  "plugins": ["./plugin"],'),
    "only the active entry changed",
  )
  for (const f of ["plugin.ts", "plugin.js", "lib.mjs", "rank.mjs"]) assert.equal(fs.existsSync(path.join(dir, f)), false, f)

  // Run again: nothing left to change.
  const again = install(root, dir)
  assert.equal(again.status, 0, again.stderr)
  assert.doesNotMatch(again.stdout, /updated {2}.*free\.jsonc/)
})

test("a free.jsonc that does not load the plugin directory fails the install with the edit to make", (t) => {
  const cases: Record<string, [config: string, ok: boolean]> = {
    "an active plugins entry beside an indented commented old line": ['{\n    // "plugin": ["./plugin.ts"],\n  "plugins": ["./plugin"]\n}\n', true],
    "other plugins next to it": ['{ "plugins": ["other", "./plugin"] }\n', true],
    "only an indented commented old line": ['{\n    // "plugin": ["./plugin.ts"],\n  "model": "free/auto"\n}\n', false],
    "a multi-line plugin array": ['{\n  "plugin": [\n    "./plugin.ts"\n  ]\n}\n', false],
    "an old entry next to the new one": ['{ "plugin": ["./other"], "plugins": ["./plugin"] }\n', false],
  }
  for (const [what, [config, ok]] of Object.entries(cases)) {
    const { root, dir } = setup(t)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, "free.jsonc"), config)
    const r = install(root, dir)
    if (ok) assert.equal(r.status, 0, `${what}: ${r.stderr}`)
    else {
      assert.equal(r.status, 1, what)
      assert.match(r.stderr, /does not load it: replace its "plugin" entry with "plugins": \["\.\/plugin"\] \(on one line, and move any other entries of the old array into it\), then run install\.sh again/, what)
    }
    assert.equal(read(dir, "free.jsonc"), config, `${what}: left as it was`)
  }
})

test("every module the plugin imports is installed, uninstalled and e2e-copied", () => {
  // A module any of the router's files loads but the installer did not copy breaks a fresh
  // install: opencode reports "Cannot find module" and the plugin never runs. lib.mts imports one
  // of its own, so the whole graph is walked, not just what plugin/index.ts names.
  const files = [
    ...fs.readdirSync(new URL("../src", import.meta.url)).filter((f) => f.endsWith(".mts")).map((f) => `../src/${f}`),
    ...fs.readdirSync(new URL("../src/plugin", import.meta.url)).filter((f) => f.endsWith(".ts")).map((f) => `../src/plugin/${f}`),
  ]
  // Both spellings occur: plugin/index.ts reaches its modules with "../", lib.mts with "./".
  const imported = [...new Set(files.flatMap((f) => {
    const text = fs.readFileSync(new URL(f, import.meta.url), "utf8")
    return [...text.matchAll(/from "\.{1,2}\/([a-z-]+\.mts)"/g)].map((m) => m[1] as string)
  }))]
  assert.ok(imported.includes("agents.mts") && imported.includes("tokens.mts") && imported.includes("adaptive.mts"), "the router's modules")
  assert.ok(imported.includes("loops.mts"), "the loop detector lib.mts needs")
  assert.ok(imported.length >= 6, "the router loads its modules by relative path")

  const read = (name: string) => fs.readFileSync(new URL(`../scripts/${name}`, import.meta.url), "utf8")
  for (const m of imported) {
    for (const [script, needle] of [["install.sh", `$repo/src/${m}`], ["e2e-failover.sh", `$repo/src/${m}`], ["e2e-token-limits.sh", `$repo/src/${m}`], ["e2e-timing.sh", `$repo/src/${m}`], ["e2e-loops.sh", `$repo/src/${m}`]] as const) {
      assert.ok(read(script).includes(needle), `${script} does not copy ${m}`)
    }
    assert.ok(read("uninstall.sh").includes(`$dir/${m}`), `uninstall.sh does not remove ${m}`)
  }
})

test("an upgrade preserves every existing configuration and runtime data file byte for byte", (t) => {
  const { root, dir } = setup(t)
  assert.equal(install(root, dir).status, 0)
  const existing: Record<string, string> = {
    "free.jsonc": '{\n  // keep my providers and model\n  "plugins": ["./plugin"],\n  "model": "free/adaptive",\n  "providers": {"mine": {"settings": {"apiKey": "local-only"}}}\n}\n',
    "config.json": '{"allowProviders":["nvidia"],"loops":{"enabled":false},"myFutureSetting":42}\n',
    "pins.json": '{"pin":["nvidia/my-free"],"ban":[],"alias":{"mine":"nvidia/my-free"}}\n',
    "providers.env": 'MY_PROVIDER_KEY=do-not-copy-or-print\n',
    "ranker.env": 'ARTIFICIAL_ANALYSIS_API_KEY=do-not-copy-or-print\n',
    "ranking.json": '{"generatedAt":"local","models":[{"id":"nvidia/my-free"}]}\n',
    "state.json": '{"cooldowns":{},"sessions":{"mine":{"model":"nvidia/my-free","at":1}}}\n',
    "nixbench-ranking.json": '{"schemaVersion":1,"catalog":{"retrievedAt":"local"}}\n',
  }
  for (const [name, text] of Object.entries(existing)) fs.writeFileSync(path.join(dir, name), text)
  const upgraded = install(root, dir)
  assert.equal(upgraded.status, 0, upgraded.stderr)
  for (const [name, text] of Object.entries(existing)) assert.equal(read(dir, name), text, `${name} was preserved`)
  assert.ok(!upgraded.stdout.includes("do-not-copy-or-print"), "no credential reached the installer output")
})

test("uninstall removes the plugin file and only an empty plugin directory", (t) => {
  const { root, dir } = setup(t)
  assert.equal(install(root, dir).status, 0)
  const r = script("uninstall.sh", root, ["--dir", dir])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(fs.existsSync(path.join(dir, "plugin")), false)
  for (const f of ["lib.mts", "rank.mts", "tokens.mts", "adaptive.mts", "scoring.mts", "performance.mts", "autonomy.mts", "generation-loops.mts", "opencode-free"]) assert.equal(fs.existsSync(path.join(dir, f)), false, f)
  for (const f of ["free.jsonc", "config.json", "pins.json"]) assert.ok(fs.existsSync(path.join(dir, f)), `${f} is kept`)

  // A plugin directory the user put files in stays, and so do the files.
  assert.equal(install(root, dir).status, 0)
  fs.writeFileSync(path.join(dir, "plugin", "mine.ts"), "mine")
  const keep = script("uninstall.sh", root, ["--dir", dir])
  assert.equal(keep.status, 0, keep.stderr)
  assert.equal(fs.existsSync(path.join(dir, "plugin", "index.ts")), false)
  assert.equal(read(dir, "plugin/mine.ts"), "mine")

  // And with no plugin directory at all.
  fs.rmSync(path.join(dir, "plugin"), { recursive: true })
  assert.equal(script("uninstall.sh", root, ["--dir", dir]).status, 0)
})
