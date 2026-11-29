// Which model each subagent runs on: they inherit the parent's model otherwise, and share its quota.
import { test } from "node:test"
import assert from "node:assert/strict"
import { assignAgents, agentId, isSubagent, hasModel, roleOf, agentOptions, spreadSibling } from "../src/agents.mts"
import type { AgentLike } from "../src/agents.mts"
import { DEFAULT_CONFIG, mergeConfig } from "../src/lib.mts"

const agent = (id: unknown, mode: unknown, model?: unknown): AgentLike => ({
  id,
  ...(mode === undefined ? {} : { mode }),
  ...(model === undefined ? {} : { model }),
})

// A branded id, as opencode's own agent ids are.
const branded = (id: string) => ({ toString: () => id } as unknown)

test("an agent's id is read as text whatever shape opencode gave it", () => {
  assert.equal(agentId(agent("general", "subagent")), "general")
  assert.equal(agentId(agent(branded("reviewer"), "subagent")), "reviewer")
})

test("only subagents without a model of their own are given one", () => {
  const mine = { providerID: "anthropic", id: "sonnet" }
  const agents = [
    agent("general", "subagent"),
    agent("explore", "subagent"),
    agent("reviewer", "subagent", mine),
    agent("build", "primary"),
    agent("both", "all"),
    agent("hidden", undefined),
  ]
  assert.equal(isSubagent(agents[1] as AgentLike), true)
  assert.equal(isSubagent(agents[3] as AgentLike), false)
  assert.equal(isSubagent(agents[4] as AgentLike), false, "an agent that can also be primary is left alone")
  assert.equal(hasModel(agents[2] as AgentLike), true)
  assert.equal(hasModel(agents[0] as AgentLike), false)
  assert.equal(hasModel(agent("broken", "subagent", "anthropic/x")), false, "a model that is not an object is no model")

  const out = assignAgents(["p/a", "p/b", "p/c"], agents)
  assert.deepEqual([...out], [["general", "p/a"], ["explore", "p/b"]], "the two without a model get the two best candidates")
  assert.ok(!out.has("reviewer"), "a model of its own is never replaced")
  assert.ok(!out.has("build") && !out.has("both"), "primary and all-mode agents keep the session's routing")
})

test("providers are spread while there are candidates", () => {
  const agents = [agent("a", "subagent"), agent("b", "subagent"), agent("c", "subagent"), agent("d", "subagent")]
  const spread = ["one/x", "two/x", "one/y", "two/y", "one/z"]
  assert.deepEqual([...assignAgents(spread, agents)], [["a", "one/x"], ["b", "two/x"], ["c", "one/y"], ["d", "two/y"]])
  // A provider may carry more than one role when that is configured.
  assert.deepEqual([...assignAgents(spread, agents, { spreadProviders: true, maxPerProvider: 2 })], [["a", "one/x"], ["b", "two/x"], ["c", "one/y"], ["d", "two/y"]])
  assert.deepEqual([...assignAgents(spread, agents, { spreadProviders: false, maxPerProvider: 1 })], [["a", "one/x"], ["b", "two/x"], ["c", "one/y"], ["d", "two/y"]])

  // Fewer candidates than roles: the rest keep inheriting the parent's model.
  assert.deepEqual([...assignAgents(["one/x", "two/x"], agents)], [["a", "one/x"], ["b", "two/x"]])
  assert.deepEqual(assignAgents([], agents).size, 0, "nothing to give is nothing given")
})

test("the config's agent section decides how the roles are spread", () => {
  const cfg = mergeConfig({ agents: { enabled: false, spreadProviders: false, maxPerProvider: 4, refreshMinutes: 0, roles: { mine: "review" } } })
  assert.deepEqual(agentOptions(cfg), { spreadProviders: false, maxPerProvider: 4 })
  assert.equal(cfg.agents.enabled, false)
  assert.equal(cfg.agents.refreshMinutes, 0)
  assert.deepEqual(cfg.agents.roles, { ...DEFAULT_CONFIG.agents.roles, mine: "review" })
  assert.equal(roleOf(cfg.agents.roles, "general"), "research")
  assert.equal(roleOf(cfg.agents.roles, "mine"), "review")
  assert.equal(roleOf(cfg.agents.roles, "nobody"), undefined)
})
// The spread, per conversation: the children running now are the ones that matter, not the roles.
test("a child gets a model its parent and its running siblings are not on", () => {
  const candidates = ["opencode/a-free", "groq/b-free", "cerebras/c-free", "nvidia/d-free"]
  // The parent is on opencode/a-free: the child gets the best model whose provider is another one.
  assert.equal(spreadSibling(candidates, { parent: "opencode/a-free" }), "groq/b-free",
    "another provider, still the best of what is left")
  // Two children already took groq/b-free and cerebras/c-free: the next one takes the fresh one.
  assert.equal(spreadSibling(candidates, { parent: "opencode/a-free", siblings: ["groq/b-free", "cerebras/c-free"] }), "nvidia/d-free")
  // The parent's model is never handed to the child, even when it is the only one.
  assert.equal(spreadSibling(["opencode/a-free", "opencode/b-free"], { parent: "opencode/a-free" }), "opencode/b-free")
})

test("when the spread is impossible the child still gets a model of its own", () => {
  // One provider only: the child takes the best candidate anyway rather than sharing the parent's.
  assert.equal(spreadSibling(["opencode/a-free", "opencode/b-free"], { parent: "opencode/z-other" }), "opencode/a-free",
    "its own, not its parent's, even when every candidate shares one provider")
  // And the parent's is still never chosen.
  assert.equal(spreadSibling(["opencode/a-free"], { parent: "opencode/a-free" }), undefined,
    "nothing left to give it, so it inherits as before")
})

test("an excluded candidate is not used, whatever the spread says", () => {
  const candidates = ["opencode/a-free", "opencode/b-free"]
  assert.equal(spreadSibling(candidates, { parent: "opencode/c-parent", exclude: ["opencode/a-free"] }), "opencode/b-free")
  assert.equal(spreadSibling(candidates, { exclude: ["opencode/a-free", "opencode/b-free"] }), undefined,
    "everything excluded: the child keeps what it has")
  assert.equal(spreadSibling([], { parent: "opencode/x" }), undefined, "no candidates at all")
})
