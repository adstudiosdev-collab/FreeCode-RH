// Which model each subagent runs on: they inherit the parent's model otherwise, and share its quota.
import { test } from "node:test"
import assert from "node:assert/strict"
import { assignAgents, agentId, isSubagent, hasModel, roleOf, agentOptions } from "../src/agents.mts"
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