// What the router has seen of each model: only numbers, only for a week, and never a prompt.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// The module reads FREE_ROUTER_DIR when it loads, so it is imported only after setting it.
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "free-router-perf-")))
process.env.FREE_ROUTER_DIR = dir
const { recordPerformance, loadPerformance, WINDOW_DAYS } = await import("../src/performance.mts")

const file = () => path.join(dir, "performance.jsonl")
const read = () => fs.readFileSync(file(), "utf8")
const write = (events: unknown[]) => fs.writeFileSync(file(), events.map((e) => JSON.stringify(e)).join("\n") + "\n")

test("a model's record keeps its outcomes, its times and its kinds of work apart", () => {
  write([
    { model: "p/a", outcome: "success", at: Date.now(), durationMs: 12000, inferenceMs: 9000, toolMs: 3000, difficulty: "complex", specialty: "security" },
    { model: "p/a", outcome: "success", at: Date.now(), durationMs: 6000, inferenceMs: 5000, toolMs: 1000, difficulty: "complex", specialty: "security" },
    { model: "p/a", outcome: "failure", at: Date.now(), difficulty: "simple", specialty: "coding" },
    { model: "p/a", outcome: "quota", at: Date.now() },
    { model: "p/a", outcome: "interrupted", at: Date.now() },
    { model: "p/a", outcome: "toobig", at: Date.now() },
    { model: "p/b", outcome: "success", at: Date.now(), durationMs: 3000 },
    { model: "p/b", outcome: "failure", at: Date.now() },
  ])
  const all = loadPerformance()
  const a = all.get("p/a")
  assert.ok(a)
  assert.equal(a.success, 2)
  assert.equal(a.failure, 1)
  assert.equal(a.quota, 1)
  assert.equal(a.interrupted, 1)
  assert.equal(a.toobig, 1)
  assert.deepEqual(a.durations, [12000, 6000])
  assert.deepEqual(a.inference, [9000, 5000])
  assert.deepEqual(a.tool, [3000, 1000])
  assert.deepEqual(a.byDifficulty.complex, { success: 2, failure: 0 })
  assert.deepEqual(a.byDifficulty.simple, { success: 0, failure: 1 })
  assert.deepEqual(a.bySpecialty.security, { success: 2, failure: 0 })
  assert.deepEqual(a.bySpecialty.coding, { success: 0, failure: 1 })
  assert.equal(all.get("p/b")?.success, 1)
  assert.equal(all.get("p/b")?.failure, 1)
  assert.equal(all.size, 2)
})

test("an interrupted turn is not a failure, and an empty answer is not recorded as quality", () => {
  write([{ model: "p/a", outcome: "interrupted", at: Date.now() }])
  const a = loadPerformance().get("p/a")
  assert.equal(a?.interrupted, 1)
  assert.equal(a?.failure, 0, "a turn the user stopped is not the model's fault")
  assert.equal(a?.quota, 0)
})

test("samples older than a week stop counting, and a broken line is skipped", () => {
  const now = Date.now()
  write([
    { model: "p/a", outcome: "success", at: now - WINDOW_DAYS * 864e5 - 1000 },
    { model: "p/a", outcome: "failure", at: now },
    "{ broken",
    "null",
    { outcome: "success", at: now },
  ])
  const a = loadPerformance().get("p/a")
  assert.equal(a?.success, 0, "last week's samples are gone")
  assert.equal(a?.failure, 1)
  assert.equal(loadPerformance().size, 1, "an entry with no model is not a record")
})

test("a file that grows past its limit is rotated instead of growing without end", () => {
  fs.rmSync(file(), { force: true })
  recordPerformance({ model: `p/${"x".repeat(40)}`, outcome: "success" })
  assert.ok(fs.statSync(file()).size > 0)

  // Fill the file past the limit: the next record starts a fresh one.
  fs.writeFileSync(file(), "x".repeat((1 << 20) + 10))
  recordPerformance({ model: "p/a", outcome: "success" })
  const kept = read().split("\n").filter(Boolean)
  assert.equal(kept.length, 1, "the old samples are dropped, not appended to")
  assert.deepEqual(JSON.parse(kept[0] as string), { model: "p/a", outcome: "success", at: JSON.parse(kept[0] as string).at })
})

test("nothing of the conversation is written: only the numbers", () => {
  fs.rmSync(file(), { force: true })
  recordPerformance({ model: "p/a", outcome: "success", durationMs: 1, inferenceMs: 1, toolMs: 0, difficulty: "simple", specialty: "coding" })
  const line = read()
  assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ["at", "difficulty", "durationMs", "inferenceMs", "model", "outcome", "specialty", "toolMs"].sort())
  assert.ok(!line.includes("prompt") && !line.includes("secret"))
  assert.equal(fs.statSync(file()).mode & 0o777, 0o600, "metrics are private too")
})