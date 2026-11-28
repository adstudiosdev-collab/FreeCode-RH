// Which model each subagent runs on. OpenCode runs subagents in child sessions that inherit the
// parent's model when none is configured, so a parent on a small model drags its children along and
// they all share one provider's quota. This gives every subagent without a model of its own one of
// the router's free models, spread over the providers so parallel children do not compete for the
// same quota.
import { split } from "./lib.mts"
import type { AgentConfig } from "./lib.mts"

// The part of an agent the router reads. OpenCode's own ids are branded strings, so they are kept
// as unknown here and turned into text where they are used.
export interface AgentLike {
  id: unknown
  mode?: unknown
  model?: unknown
}

// An agent's id as text.
export const agentId = (agent: AgentLike) => String(agent.id)

// Agents the router may give a model to: subagents only. An agent that can also run as a primary
// agent ("all") is left alone: giving it a model would take the session's own routing away, and a
// primary agent's model is the router's business.
export const isSubagent = (agent: AgentLike) => agent.mode === "subagent"

// True when the agent already has a model of its own, which the router never replaces.
export const hasModel = (agent: AgentLike) => {
  const m = agent.model
  return typeof m === "object" && m !== null && typeof (m as { providerID?: unknown }).providerID === "string"
}

export interface AssignmentOptions {
  spreadProviders: boolean
  maxPerProvider: number
}

// The model of every subagent that has none: candidates in ranking order, and a provider carries
// no more roles than it may, so parallel children come from different providers when there are
// enough candidates. Whatever the spread leaves out gets the next candidate anyway: a model of a
// subagent's own is still better than its parent's, even when every candidate shares one provider.
export function assignAgents(candidates: readonly string[], agents: readonly AgentLike[], opts: AssignmentOptions = { spreadProviders: true, maxPerProvider: 1 }) {
  const out = new Map<string, string>()
  const rest = [...candidates]
  const perProvider = new Map<string, number>()
  const room = (provider: string) => (perProvider.get(provider) ?? 0) < Math.max(1, opts.maxPerProvider)

  const take = (respectLimits: boolean) => {
    for (let i = 0; i < rest.length; i++) {
      const next = rest[i]
      if (next === undefined) continue
      const provider = split(next).providerID
      if (respectLimits && opts.spreadProviders && !room(provider)) continue
      rest.splice(i, 1)
      perProvider.set(provider, (perProvider.get(provider) ?? 0) + 1)
      return next
    }
    return undefined
  }

  for (const agent of agents) {
    if (!isSubagent(agent) || hasModel(agent)) continue
    const model = take(true)
    if (model === undefined) break
    out.set(agentId(agent), model)
  }
  for (const agent of agents) {
    if (!isSubagent(agent) || hasModel(agent) || out.has(agentId(agent))) continue
    const model = take(false)
    if (model === undefined) break
    out.set(agentId(agent), model)
  }
  return out
}

// The specialty a role is booked as, when the config names it. It labels the assignment and the
// router's log; there is no per-specialty benchmark for free models, so it does not reorder them.
export function roleOf(roles: Record<string, string>, id: string) {
  return roles[id]
}

export function agentOptions(cfg: { agents: AgentConfig }): AssignmentOptions {
  return { spreadProviders: cfg.agents.spreadProviders, maxPerProvider: cfg.agents.maxPerProvider }
}