// Token accounting: how big a session is, which models can hold it, what providers have said.
import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  estimateTokens,
  partText,
  messageTokens,
  contextSize,
  windowOf,
  fits,
  loadLearned,
  saveLearned,
  allowsModel,
  effectiveWindow,
  canTake,
  largestWindow,
  localTitle,
  localSummary,
} from "../src/tokens.mts"
import {
  mergeConfig,
  parseTokenLimit,
  projectConfig,
  projectPolicies,
  isFree,
  isEligible,
} from "../src/lib.mts"
import type { ModelInfo } from "../src/lib.mts"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "free-router-tokens-"))
process.env.FREE_ROUTER_DIR = dir

const model = (id: string, limit: { context?: number; input?: number; output?: number }): ModelInfo => ({
  id,
  providerID: id.slice(0, id.indexOf("/")),
  name: id,
  status: "active",
  cost: { input: 0, output: 0 },
  ...(limit.context === undefined ? {} : { limit: { context: limit.context, ...(limit.input === undefined ? {} : { input: limit.input }), ...(limit.output === undefined ? {} : { output: limit.output }) } }),
  capabilities: { toolcall: true },
})

test("estimates are conservative and only ever as large as the text", () => {
  assert.equal(estimateTokens(""), 0)
  assert.equal(estimateTokens("abcd"), 2, "one token per four characters, rounded up and padded")
  assert.equal(estimateTokens("a".repeat(4000)), 1150)
  assert.ok(estimateTokens("hi ".repeat(100)) > 0)
})

test("every part of a message is counted, media as a flat allowance", () => {
  assert.equal(partText({ type: "text", text: "hello" }), "hello")
  assert.equal(partText({ type: "reasoning", text: "why" }), "why")
  assert.match(partText({ type: "tool-call", input: { path: "a.ts" } }), /a\.ts/)
  assert.equal(partText({ type: "media", media: { type: "bytes" } }), " ".repeat(4000))
  assert.equal(partText({ type: "whatever" }), "")
  assert.equal(partText("not an object"), "")
})

test("reported tokens are preferred over an estimate", () => {
  assert.equal(messageTokens({ tokens: { input: 100, output: 20, cache: { read: 500, write: 50 } } }), 670, "what the model generated stays in the conversation")
  assert.equal(messageTokens({ tokens: { input: 100 } }), 100)
  assert.equal(messageTokens({ tokens: { output: 100 } }), undefined, "no input count is no usage")
  assert.equal(messageTokens({}), undefined)

  const reported = contextSize([
    { role: "user", content: [{ type: "text", text: "a".repeat(400) }] },
    { role: "assistant", tokens: { input: 9000, output: 200, cache: { read: 1000, write: 0 } } },
  ])
  assert.deepEqual(reported, { tokens: 10200, source: "reported", messages: 2 }, "the last request is what the next one starts from")

  const estimated = contextSize([
    { role: "system", content: [{ type: "text", text: "a".repeat(400) }] },
    { role: "user", content: [{ type: "text", text: "b".repeat(800) }] },
  ])
  assert.equal(estimated.source, "estimated")
  assert.equal(estimated.tokens, 361, "(115 + 8) + (230 + 8)")
  assert.deepEqual(contextSize([]), { tokens: 0, source: "estimated", messages: 0 })
})

test("the window is the input limit, capped at the context limit", () => {
  assert.equal(windowOf(model("a/x", { context: 131072 })), 131072, "one limit is the window")
  assert.equal(windowOf(model("a/x", { context: 1000000, input: 200000 })), 200000, "the smaller input limit wins")
  assert.equal(windowOf(model("a/x", { context: 1000000, input: 3000000 })), 1000000, "a context smaller than the input limit wins")
  assert.equal(windowOf(model("a/x", {})), Number.POSITIVE_INFINITY, "no limit is no limit")
  assert.equal(windowOf(undefined), Number.POSITIVE_INFINITY)

  assert.equal(fits(100000, 85000, 0.85), true)
  assert.equal(fits(100000, 85001, 0.85), false, "85% of a 100k window is 85k")
  assert.equal(fits(Number.POSITIVE_INFINITY, 10_000_000, 0.85), true)
  assert.equal(fits(100000, 0, 0.85), true, "an empty session fits anywhere")
})

test("a provider's token error is read as counts", () => {
  // The Groq message that started this work: 46886 tokens against a 7000 tokens-per-minute limit.
  const groq = parseTokenLimit("Request too large for model `qwen/qwen3.8-27b` in organization `org` on tokens per minute (TPM): Limit 7000, Requested 46886. Visit https://console.groq.com/settings/billing to learn more.")
  assert.deepEqual(groq, { kind: "rate-window", accepted: 7000, requested: 46886 })

  assert.deepEqual(
    parseTokenLimit("This model's maximum context length is 131072 tokens. However, you requested about 200000 tokens (2000 in the messages, 198000 in the completion)."),
    { kind: "context", accepted: 131072, requested: 200000 },
  )
  assert.deepEqual(parseTokenLimit("input length (200000) exceeds the context length (131072)"), { kind: "context", requested: 200000, accepted: 131072 })
  assert.deepEqual(parseTokenLimit("prompt is too long: 200000 tokens > 131072 maximum"), { kind: "context", requested: 200000, accepted: 131072 })
  assert.equal(parseTokenLimit("context_length_exceeded")?.kind, undefined, "a message with no count says nothing usable")
  assert.equal(parseTokenLimit("Rate limit exceeded"), undefined, "a plain rate limit is not a size")
  assert.equal(parseTokenLimit("expected output tokens exceed the agreed limit")?.kind, "output", "an output limit is not an input window")
  assert.equal(parseTokenLimit(undefined, undefined), undefined)
})

test("what a provider refuses to take is remembered and never offered again", () => {
  const now = Date.now()
  saveLearned({ "p/a": { accepted: 7000, rejected: 46886, at: now } }, dir)
  assert.deepEqual(loadLearned(dir), { "p/a": { accepted: 7000, rejected: 46886, at: now } })
  assert.equal(allowsModel({ "p/a": { accepted: 7000, rejected: 0, at: 0 } }, "p/a", 7000), true)
  assert.equal(allowsModel({ "p/a": { accepted: 7000, rejected: 0, at: 0 } }, "p/a", 46886), false, "a request this big was refused")
  assert.equal(allowsModel({}, "p/a", 46886), true, "an unknown limit is not a refusal")

  // The learned limit tightens the catalog window, never widens it.
  const small = model("p/small", { context: 131072 })
  const big = model("p/big", { context: 1000000 })
  const learned = { "p/small": { accepted: 7000, rejected: 46886, at: 0 }, "p/big": { accepted: 0, rejected: 0, at: 0 } }
  assert.equal(effectiveWindow(small, learned, "p/small"), 7000)
  assert.equal(effectiveWindow(big, learned, "p/big"), 1000000)

  assert.equal(canTake(small, learned, "p/small", 46886, 0.85).ok, false, "not this request again")
  assert.equal(canTake(small, learned, "p/small", 5000, 0.85).ok, true, "a smaller one may still fit")
  assert.equal(canTake(small, learned, "p/small", 6000, 0.85).ok, false, "the same margin applies to a limit the provider published")
  assert.equal(canTake(big, learned, "p/big", 46886, 0.85).ok, true)
  assert.deepEqual(largestWindow(["p/small", "p/big"], new Map([["p/small", small], ["p/big", big]]), learned), 1000000)
  assert.equal(largestWindow(["p/unknown"], new Map(), learned), Number.POSITIVE_INFINITY, "a model the router has not seen has no window")
  assert.equal(largestWindow([], new Map(), learned), Number.POSITIVE_INFINITY, "no candidates is no window")
  assert.equal(largestWindow(["p/small"], new Map(), learned), 7000, "a limit the provider published is the window of a model the router has not listed")
})

test("old learned limits are dropped", () => {
  const stale = dir + "-stale"
  fs.mkdirSync(path.join(stale, "cache"), { recursive: true })
  fs.writeFileSync(path.join(stale, "cache", "token-limits.json"), JSON.stringify({ models: { "p/a": { accepted: 5, at: Date.now() - 8 * 864e5 }, "p/b": { accepted: 9, at: Date.now() } } }))
  const fresh = Date.now()
  fs.writeFileSync(path.join(stale, "cache", "token-limits.json"), JSON.stringify({ models: { "p/a": { accepted: 5, at: fresh - 8 * 864e5 }, "p/b": { accepted: 9, at: fresh } } }))
  assert.deepEqual(loadLearned(stale), { "p/b": { accepted: 9, rejected: 0, at: fresh } })
  fs.rmSync(stale, { recursive: true, force: true })
})

// ---------- config, projects and privacy ----------

test("a project can exclude providers and allow only some", () => {
  const base = mergeConfig({ projects: { "/srv/private": { excludeProviders: ["groq"], allowProviders: ["opencode", "nvidia"] }, "project:xyz": { minContext: 200000 } } })
  assert.deepEqual(projectPolicies(base, { directory: "/srv/private/api", id: "other" }).length, 1, "a parent directory covers the projects below it")
  assert.deepEqual(projectPolicies(base, { directory: "/srv/public", id: "xyz" }).length, 1, "an id matches its own policy")
  assert.deepEqual(projectPolicies(base, { directory: "/srv/public", id: "no" }).length, 0)
  assert.deepEqual(projectPolicies(base, {}).length, 0)

  const private_ = projectConfig(base, { directory: "/srv/private/api", id: "p1" })
  assert.ok(private_.excludeProviders.includes("groq"))
  assert.deepEqual(private_.allowProviders, ["opencode", "nvidia"])
  assert.ok(!isFree(model("groq/gpt-oss", { context: 131072 }), private_), "excluded by policy")
  assert.ok(!isFree(model("openrouter/x:free", { context: 131072 }), private_), "not on the allowlist")
  assert.ok(isFree(model("opencode/x-free", { context: 131072 }), private_), "on the allowlist")

  // A stricter minimum context from a project policy wins.
  const big = projectConfig(base, { directory: "/srv/public", id: "xyz" })
  assert.equal(big.minContext, 200000)
  assert.ok(!isEligible(model("opencode/x-free", { context: 131072 }), big), "too small for this project")
  assert.ok(isEligible(model("opencode/x-free", { context: 131072 }), base), "elsewhere it is fine")
  assert.equal(projectConfig(base, { directory: "/nowhere", id: "no" }), base, "no policy leaves the config alone")
})

test("the router config keeps its defaults when the file says nothing", () => {
  const c = mergeConfig(undefined)
  assert.equal(c.contextHeadroom, 0.85)
  assert.equal(c.learnLimits, true)
  assert.equal(c.compact.enabled, true)
  assert.equal(c.compact.keepTokens, 15000)
  assert.equal(c.agents.enabled, true)
  assert.deepEqual(c.agents.roles.reviewer, "review")
  assert.equal(c.allCooling, "fail")
  assert.equal(c.cooldownMinutes.context, 0)

  const t = mergeConfig({
    contextHeadroom: 0.9,
    learnLimits: false,
    allCooling: "wait",
    compact: { enabled: false, keepTokens: 8000 },
    agents: { enabled: false, roles: { reviewer: "security" } },
    projects: { "/x": { excludeProviders: ["groq"], minContext: 1, allowProviders: "nope" } },
  })
  assert.equal(t.contextHeadroom, 0.9)
  assert.equal(t.learnLimits, false)
  assert.equal(t.allCooling, "wait")
  assert.equal(t.compact.enabled, false)
  assert.equal(t.compact.keepTokens, 8000)
  assert.equal(t.compact.assumeTokens, c.compact.assumeTokens, "an untouched field keeps its default")
  assert.equal(t.agents.enabled, false)
  assert.deepEqual(t.agents.roles, { ...c.agents.roles, reviewer: "security" })
  assert.deepEqual(t.projects["/x"], { excludeProviders: ["groq"], minContext: 1 })
  assert.equal(mergeConfig({ compact: 5 }).compact.enabled, true, "a section of the wrong type keeps its defaults")
  assert.equal(mergeConfig({ allowProviders: ["opencode"] }).allowProviders[0], "opencode")
})
// A session's title from its own first message: what the title hook hands opencode so a private
// project's conversation never leaves for a name.
test("a session's own first words make a title, and nothing else is kept", () => {
  assert.equal(localTitle([{ role: "user", content: [{ type: "text", text: "How do I refactor the payment module?" }] }]), "How do I refactor the payment module?")
  // Long first messages are cut, not stored.
  const long = localTitle([{ role: "user", content: [{ type: "text", text: "x".repeat(200) }] }])
  assert.ok(long !== undefined && long.length <= 60 && long.endsWith("…"), `cut to ${long?.length}`)
  // Whitespace is collapsed: a title is one line.
  assert.equal(localTitle([{ role: "user", text: "  how\n  do\n  I   " }]), "how do I")
  // The assistant's words are not the session's title.
  assert.equal(localTitle([{ role: "assistant", content: [{ type: "text", text: "here is how" }] }]), undefined)
  // An empty session has no title, and opencode is left to ask.
  assert.equal(localTitle([]), undefined)
  assert.equal(localTitle([{ role: "user", content: [] }]), undefined, "a message with no text")
})

// A compaction summary built without a model: the user's words and the last answer, in memory.
test("a local compaction keeps the task and the last answer, and nothing else", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "  Fix the\n payment module. " }] },
    { role: "assistant", content: [{ type: "text", text: "the first attempt" }] },
    { role: "user", content: [{ type: "text", text: "it still fails" }] },
    { role: "assistant", content: [{ type: "text", text: "  the concurrency boundary  " }] },
  ]
  assert.equal(localSummary(messages), "user: Fix the payment module.\nuser: it still fails\nassistant: the concurrency boundary")
  const long = localSummary([{ role: "user", content: [{ type: "text", text: "x".repeat(5000) }] }])
  assert.ok(long.length <= 2000 && long.endsWith("…"), `cut to ${long.length}`)
  assert.equal(localSummary([]), "Conversation compacted locally; earlier content omitted.")
})
