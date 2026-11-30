// plugin/index.ts runs inside opencode; these tests load it in-process against a fake plugin context
// (hooks captured, switches and metadata updates recorded, events pushed by hand) and an isolated
// FREE_ROUTER_DIR.
import { test, beforeEach, after, mock } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { SessionPrompt, SessionRetry } from "@opencode/plugin/promise/session"
import type { RouterContext, SessionCompactionHook, SessionLike, SessionTitleHook } from "../src/plugin/index.ts"
// agents.mts is imported for its types only: it must not load lib.mts before FREE_ROUTER_DIR is set.
import type { AgentLike } from "../src/agents.mts"

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "free-router-plugin-")))
process.env.FREE_ROUTER_DIR = DIR
for (const k of ["FREE_ROUTER_RANKING", "BB_THREAD_ID", "BB_CLI"]) delete process.env[k]
// lib.mts reads FREE_ROUTER_DIR when it loads, so import it and the plugin only after setting it.
const { decodeState, readJSON, asObject } = await import("../src/lib.mts")
const { default: plugin } = await import("../src/plugin/index.ts")

type Ref = { providerID: string; id: string }
const ref = (id: string): Ref => ({ providerID: id.slice(0, id.indexOf("/")), id: id.slice(id.indexOf("/") + 1) })
const FREE_AUTO = "free/auto"

// A model.list entry as opencode 2 reports it.
const listed = (id: string, extra: Record<string, unknown> = {}) => ({
  ...ref(id),
  name: id,
  status: "active",
  enabled: true,
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context: 200000, output: 4096 },
  capabilities: { tools: true },
  time: { released: 0 },
  ...extra,
})
const PAID = [{ input: 1, output: 1, cache: { read: 0, write: 0 } }]
const MODELS = [listed("opencode/a-free"), listed("opencode/b-free"), listed("opencode/c-free"), listed("openai/gpt", { cost: PAID })]

const file = (name: string) => path.join(DIR, name)
const writeJSON = (name: string, data: unknown) => fs.writeFileSync(file(name), JSON.stringify(data))
const readState = () => decodeState(readJSON(file("state.json")))
const logText = () => (fs.existsSync(file("router.log")) ? fs.readFileSync(file("router.log"), "utf8") : "")
const count = (text: string, needle: string) => text.split(needle).length - 1

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
}

// Real time passes for child processes, so poll on setImmediate.
async function until(cond: () => boolean, what: string) {
  const deadline = Date.now() + 10_000
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setImmediate(r))
  }
}

// An event stream the test feeds by hand; end() closes it like a dropped connection.
function createFeed() {
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let ended = false
  let aborted = false
  async function* subscribe({ signal }: { signal: AbortSignal }) {
    signal.addEventListener("abort", () => {
      aborted = true
      wake?.()
    })
    for (;;) {
      if (queue.length) yield queue.shift() as { type: string; data?: unknown }
      else if (ended || aborted) return
      else await new Promise<void>((r) => (wake = r))
    }
  }
  return {
    subscribe,
    push: (ev: unknown) => {
      queue.push(ev)
      wake?.()
    },
    end: () => {
      ended = true
      wake?.()
    },
    get aborted() {
      return aborted
    },
  }
}

interface FakeOptions {
  models?: unknown[] | Error
  sessions?: Record<string, SessionLike>
  defaultModel?: Ref | null
  switchModel?: (input: { sessionID: string; model: Ref }) => Promise<void>
  update?: (input: { sessionID: string; metadata: unknown }) => Promise<void>
  // Sessions opencode no longer has: asking for one fails.
  deleted?: string[]
  subscribe?: RouterContext["event"]["subscribe"]
  // The messages of a session: what opencode would send for it.
  context?: (sessionID: string) => unknown[]
  compact?: (sessionID: string) => Promise<void>
  // A message of the router's own, delivered to the session as opencode would deliver it.
  synthetic?: (input: { sessionID: string; text: string }) => Promise<unknown>
  // The agents of this install, and the models the router gives them.
  agents?: unknown[] | Error
  // A gate for the optional agent API: setup must not wait for it before routing sessions.
  agentWait?: Promise<void>
  // Where this router runs, and which project that is.
  location?: RouterContext["location"]
}

// The agent editor the router writes through: it reads every agent and updates the ones it is
// given a model for.
function agentDomain(agents: unknown[] | Error, applied: Array<{ id: string; model: unknown }>, wait?: Promise<void>) {
  const all: AgentLike[] = agents instanceof Error ? [] : (agents as AgentLike[])
  const list = () => all.map((a) => structuredClone(a))
  return {
    list: async (): Promise<{ data?: readonly AgentLike[] }> => {
      await wait
      if (agents instanceof Error) throw agents
      return { data: all }
    },
    transform: async (callback: (editor: {
      list(): readonly AgentLike[]
      update(id: unknown, update: (agent: AgentLike) => void): void
    }) => void) => {
      const editor = {
        list,
        update: (id: unknown, update: (agent: AgentLike) => void) => {
          const found = all.find((a) => String(a.id) === String(id))
          const draft: AgentLike = structuredClone(found ?? { id })
          update(draft)
          applied.push({ id: String(id), model: draft.model })
        },
      }
      callback(editor)
      return { dispose: async () => {} }
    },
    reload: async () => {},
  }
}

function fakeContext({ models = MODELS, sessions = {}, defaultModel = ref(FREE_AUTO), switchModel, update, deleted = [], subscribe, context, compact, synthetic, agents, agentWait, location }: FakeOptions = {}) {
  const state = new Map(Object.entries(sessions).map(([sid, s]) => [sid, structuredClone(s)]))
  const calls = { list: 0, switches: new Array<{ sessionID: string; model: Ref }>(), updates: new Array<{ sessionID: string; metadata: unknown }>(), compactions: new Array<string>(), agents: new Array<{ id: string; model: unknown }>(), synthetic: new Array<{ sessionID: string; text: string }>() }
  const hooks: {
  prompt?: (e: SessionPrompt) => Promise<void> | void
  retry?: (e: SessionRetry) => Promise<void> | void
  context?: (e: unknown) => Promise<void> | void
  "http.request"?: (e: { sessionID?: string; kind?: string; request: Request }) => Promise<void> | void
  "http.response"?: (e: { sessionID?: string; kind?: string; model?: { providerID?: string }; request: Request; response: Response }) => Promise<void> | void
  title?: (e: SessionTitleHook) => Promise<void> | void
  compaction?: (e: SessionCompactionHook) => Promise<void> | void
} = {}
  const disposed = new Array<string>()
  const feed = createFeed()
  const ctx: RouterContext = {
    model: {
      list: async () => {
        calls.list++
        if (models instanceof Error) throw models
        return { data: models }
      },
      default: async () => ({ data: defaultModel }),
    },
    session: {
      get: async ({ sessionID }) => {
        if (deleted.includes(sessionID)) throw new Error(`no session ${sessionID}`)
        return structuredClone(state.get(sessionID) ?? {})
      },
      switchModel: async (input) => {
        await switchModel?.(input)
        calls.switches.push(input)
        state.set(input.sessionID, { ...state.get(input.sessionID), model: input.model })
      },
      // Like opencode's, this replaces the whole metadata object.
      update: async ({ sessionID, metadata }) => {
        await update?.({ sessionID, metadata })
        calls.updates.push({ sessionID, metadata })
        state.set(sessionID, { ...state.get(sessionID), metadata })
      },
      context: async ({ sessionID }) => {
        if (deleted.includes(sessionID)) throw new Error(`no session ${sessionID}`)
        return context?.(sessionID) ?? []
      },
      compact: async ({ sessionID }) => {
        await compact?.(sessionID)
        calls.compactions.push(sessionID)
      },
      ...(synthetic === undefined ? {} : { synthetic: async (input: { sessionID: string; text: string }) => {
        await synthetic(input)
        calls.synthetic.push(input)
      } }),
      hook: ((name: "prompt" | "retry" | "context", callback: never) => {
        hooks[name] = callback
        return Promise.resolve({ dispose: async () => void disposed.push(name) })
      }) as RouterContext["session"]["hook"],
    },
    event: { subscribe: subscribe ?? feed.subscribe },
    ...(agents === undefined ? {} : { agent: agentDomain(agents, calls.agents, agentWait) }),
    ...(location === undefined ? {} : { location }),
  }
  return { ctx, calls, hooks, state, disposed, feed }
}

async function start(opts: FakeOptions = {}) {
  const fake = fakeContext(opts)
  const cleanup = await plugin.setup(fake.ctx)
  const { hooks } = fake
  assert.ok(hooks.prompt && hooks.retry && typeof cleanup === "function")
  const prompt = (sid: string) => hooks.prompt?.({ sessionID: sid, messageID: "msg", prompt: { text: "hi" }, delivery: "steer" } as unknown as SessionPrompt)
  // The hook sees opencode's own decision (a 429 waits 15 minutes) and may replace it.
  const retry = async (sid: string, f: { model?: string; type?: string; message?: string; status?: number; body?: string; attempt?: number; delay?: number | undefined; retry?: boolean } = {}) => {
    const e = {
      sessionID: sid,
      agent: "build",
      model: ref(f.model ?? "opencode/a-free"),
      error: { type: f.type ?? "provider.rate-limit", message: f.message ?? "Rate limit exceeded", status: f.status ?? 429, ...(f.body ? { response: { body: f.body } } : {}) },
      attempt: f.attempt ?? 2,
      decision: f.retry === false ? { retry: false } : { retry: true, delay: f.delay ?? 900_000 },
    }
    await hooks.retry?.(e as unknown as SessionRetry)
    return e.decision
  }
  const emit = async (type: string, sid: string) => {
    fake.feed.push({ type, data: { sessionID: sid } })
    await settle()
  }
  return { ...fake, cleanup, prompt, retry, emit }
}

const pickOf = (p: Awaited<ReturnType<typeof start>>, sid: string) => p.state.get(sid)?.model
const IMMEDIATELY = { retry: true, delay: 0 }
const quota = { type: "provider.quota", message: "Free usage exceeded, subscribe to Go", status: 429 }

beforeEach(() => {
  for (const f of fs.readdirSync(DIR)) fs.rmSync(file(f), { recursive: true, force: true })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }, { id: "opencode/c-free" }] })
})

after(() => fs.rmSync(DIR, { recursive: true, force: true }))

test("free/auto gets the best free model, which then sticks to the session and is kept in its metadata", async () => {
  const p = await start({ sessions: { s1: {}, s2: {}, s4: { model: ref("openai/gpt") } } })
  await p.prompt("s1")
  assert.deepEqual(p.calls.switches, [{ sessionID: "s1", model: ref("opencode/a-free") }], "no variant: the placeholder's means nothing to a real model")
  assert.equal(readState().sessions.s1?.model, "opencode/a-free")
  assert.deepEqual(p.state.get("s1")?.metadata, { freeRouter: { pick: "opencode/a-free" } })
  assert.match(logText(), /pick s1 -> opencode\/a-free\n/)

  // A newer ranking does not move a session that already has a healthy model, and does not touch it again.
  writeJSON("ranking.json", { models: [{ id: "opencode/b-free" }, { id: "opencode/a-free" }] })
  fs.utimesSync(file("ranking.json"), new Date(), new Date(Date.now() + 5000))
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 1)
  assert.equal(p.calls.updates.length, 1)
  assert.equal(count(logText(), "pick "), 1)
  await p.prompt("s2")
  assert.equal(pickOf(p, "s2")?.id, "b-free", "new sessions follow the new ranking")
  assert.equal(p.calls.list, 1, "the model list is cached")

  // Anything else is left alone, including its errors.
  await p.prompt("s4")
  assert.equal(p.calls.switches.length, 2)
  assert.deepEqual(await p.retry("s4", { model: "openai/gpt", status: 401, type: "provider.auth", message: "Unauthorized", retry: false }), { retry: false })
  assert.equal(readState().sessions.s4, undefined)
  assert.deepEqual(readState().cooldowns, {})
})

test("existing metadata is kept when the pick is recorded", async () => {
  const p = await start({ sessions: { s1: { metadata: { mine: { n: 1 } } } } })
  await p.prompt("s1")
  assert.deepEqual(p.state.get("s1")?.metadata, { mine: { n: 1 }, freeRouter: { pick: "opencode/a-free" } })
})

test("a session is routed while on its pick, even after the sticky record expired, until the user picks another model", async () => {
  // The sticky record is gone, but the metadata remembers the pick: still ours, so it is picked again.
  const p = await start({ sessions: { s1: { model: ref("opencode/b-free"), metadata: { freeRouter: { pick: "opencode/b-free" } } } } })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "a-free")
  assert.equal(p.calls.switches.length, 1)

  // /model to another model: it is neither free/auto nor the pick, so routing ends there.
  const q = await start({ sessions: { s2: { model: ref("opencode/c-free"), metadata: { freeRouter: { pick: "opencode/b-free" } } } } })
  await q.prompt("s2")
  assert.equal(q.calls.switches.length, 0)
  assert.deepEqual(await q.retry("s2", { model: "opencode/c-free" }), { retry: true, delay: 900_000 }, "its failures are opencode's business")
  assert.equal(readState().sessions.s2, undefined)
  assert.deepEqual(readState().cooldowns, {})

  // /model free/auto rejoins.
  q.state.set("s2", { ...q.state.get("s2"), model: ref(FREE_AUTO) })
  await q.prompt("s2")
  assert.equal(pickOf(q, "s2")?.id, "a-free")
})

test("children and forks follow the pick of the session they came from", async () => {
  writeJSON("state.json", { cooldowns: {}, sessions: { parent: { model: "opencode/b-free", at: Date.now() } } })
  const p = await start({
    sessions: {
      parent: { model: ref("opencode/b-free") },
      child: { parentID: "parent", model: ref("opencode/b-free") },
      other: { parentID: "parent", model: ref("opencode/c-free") },
      fork: { fork: { sessionID: "parent" }, model: ref("opencode/b-free") },
      free: { parentID: "parent", model: ref(FREE_AUTO) },
    },
  })
  await p.prompt("child")
  assert.equal(pickOf(p, "child")?.id, "a-free", "managed: it runs on its parent's pick, so it gets a pick of its own")
  await p.prompt("fork")
  assert.equal(pickOf(p, "fork")?.id, "a-free")
  await p.prompt("other")
  assert.equal(pickOf(p, "other")?.id, "c-free", "a model of its own choosing stays")
  await p.prompt("free")
  assert.equal(pickOf(p, "free")?.id, "a-free", "free/auto is always ours")

  // A child that never saw the prompt hook (its first action was a command) still fails over.
  const q = await start({ sessions: { parent: { model: ref("opencode/a-free") }, kid: { parentID: "parent", model: ref("opencode/a-free") } } })
  writeJSON("state.json", { cooldowns: {}, sessions: { parent: { model: "opencode/a-free", at: Date.now() } } })
  assert.deepEqual(await q.retry("kid"), IMMEDIATELY)
  assert.equal(pickOf(q, "kid")?.id, "b-free")
  assert.equal(readState().cooldowns["opencode/a-free"]?.klass, "rate")
})

test("a message that arrives while a turn runs changes nothing", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.emit("session.execution.started", "s1")
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 0, "a steer or queued message: the session is on its pick already")
  await p.emit("session.execution.succeeded", "s1")
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 1)

  for (const end of ["session.execution.failed", "session.execution.interrupted", "session.idle"]) {
    await p.emit("session.execution.started", "s1")
    await p.emit(end, "s1")
    p.state.set("s1", { model: ref(FREE_AUTO) })
    await p.prompt("s1")
    assert.equal(pickOf(p, "s1")?.id, "a-free", end)
  }
  await p.emit("server.connected", "s1")
  await p.emit("session.text.started", "nobody")
})

test("no free model leaves free/auto in place and fails fast", async () => {
  const none = await start({ models: [], sessions: { s1: {} } })
  await none.prompt("s1")
  await none.prompt("s1")
  assert.equal(none.calls.list, 2, "an empty model list is not cached")
  assert.equal(none.calls.switches.length, 0)
  assert.deepEqual(await none.retry("s1", { model: FREE_AUTO, type: "provider.transport", status: undefined as never }), { retry: false })
  assert.equal(fs.existsSync(file("state.json")), false)

  const broken = await start({ models: new Error("server down"), sessions: { s1: {} } })
  await broken.prompt("s1")
  const log = logText()
  assert.match(log, /prompt hook failed s1: server down\n/)
  assert.equal(count(log, "ERROR no free model available for s1; free/auto left in place"), 3)
})

test("free/auto reaching the retry hook (a command the prompt hook never routed) is picked there", async () => {
  const p = await start({ sessions: { s1: {} } })
  const decision = await p.retry("s1", { model: FREE_AUTO, type: "provider.transport", message: "ConnectionRefused", status: undefined as never })
  assert.deepEqual(decision, IMMEDIATELY)
  assert.deepEqual(p.calls.switches, [{ sessionID: "s1", model: ref("opencode/a-free") }])
  assert.equal(readState().sessions.s1?.model, "opencode/a-free")
  assert.deepEqual(readState().cooldowns, {}, "the placeholder is not a failed model")
})

test("a failure that exhausts the model switches in place and retries at once", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")

  // A short rate limit: opencode's own retry is left alone.
  const wait = await p.retry("s1", { delay: 3000 })
  assert.deepEqual(wait, { retry: true, delay: 3000 })
  assert.match(logText(), /retry s1 attempt 2: Rate limit exceeded \(letting opencode retry\)\n/)

  const decision = await p.retry("s1", { ...quota, body: '{"error":{"message":"secret-body"}}' })
  assert.deepEqual(decision, IMMEDIATELY)
  const state = readState()
  assert.equal(state.cooldowns["opencode/a-free"]?.klass, "quota")
  assert.equal(state.cooldowns["opencode/a-free"]?.reason, "Free usage exceeded, subscribe to Go")
  assert.equal(state.sessions.s1?.model, "opencode/b-free")
  assert.deepEqual(p.calls.switches.at(-1), { sessionID: "s1", model: ref("opencode/b-free") })
  assert.deepEqual(p.state.get("s1")?.metadata, { freeRouter: { pick: "opencode/b-free" } })
  assert.match(logText(), /failover s1: opencode\/a-free -> opencode\/b-free \(quota: Free usage exceeded, subscribe to Go\)\n/)
  assert.ok(!logText().includes("secret-body") && !fs.readFileSync(file("state.json"), "utf8").includes("secret-body"), "the response body is only read, never kept")
})

test("long messages are cut before they are kept", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.retry("s1", { ...quota, message: `Free usage exceeded ${"x".repeat(500)}` })
  assert.equal(readState().cooldowns["opencode/a-free"]?.reason?.length, 200)
  assert.ok(logText().split("\n").every((l) => l.length < 260))
})

test("auth failures cool the whole provider", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  assert.deepEqual(await p.retry("s1", { type: "provider.auth", message: "Unauthorized", status: 401, retry: false }), { retry: false })
  const state = readState()
  assert.equal(state.cooldowns["opencode/*"]?.klass, "auth")
  assert.equal(state.cooldowns["opencode/*"]?.reason, "Unauthorized")
  assert.equal(state.sessions.s1?.model, "opencode/a-free")
  assert.match(logText(), /WARN all eligible free models are cooling down; stopping selection\n/)
})

test("failures are counted from the last switch", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  // opencode's first failure is attempt 2; one 429 there is a transient one.
  assert.deepEqual(await p.retry("s1", { attempt: 2, delay: 3000 }), { retry: true, delay: 3000 })
  assert.equal(p.calls.switches.length, 1)
  assert.equal((await p.retry("s1", { attempt: 3, delay: 3000 })).delay, 0, "the second one in a row is not")
  assert.equal(pickOf(p, "s1")?.id, "b-free")

  // The counter does not restart on the new model: attempt 4 is its first failure, and a transient one.
  assert.deepEqual(await p.retry("s1", { model: "opencode/b-free", attempt: 4, delay: 3000 }), { retry: true, delay: 3000 })
  assert.equal(pickOf(p, "s1")?.id, "b-free")
  // A counter behind the switch (clamped to 1) does not fail over either.
  assert.deepEqual(await p.retry("s1", { model: "opencode/b-free", attempt: 1, delay: 3000 }), { retry: true, delay: 3000 })
  assert.deepEqual(await p.retry("s1", { model: "opencode/b-free", attempt: 5, delay: 3000 }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "c-free")
})

test("two failures of the same model switch once, the late one is retried on the new model", async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const p = await start({ sessions: { s1: {} }, switchModel: async ({ model }) => (model.id === "b-free" ? gate : undefined) })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const first = p.retry("s1", quota)
  const second = p.retry("s1", { ...quota, message: "Free usage exceeded again" })
  await settle()
  release()
  assert.deepEqual(await first, IMMEDIATELY)
  assert.deepEqual(await second, IMMEDIATELY, "the first late one is retried; the session is on the new pick")
  assert.equal(count(logText(), "failover "), 1)
  assert.equal(p.calls.switches.filter((s) => s.model.id === "b-free").length, 1)
  assert.equal(readState().cooldowns["opencode/a-free"]?.reason, "Free usage exceeded, subscribe to Go", "the late one adds no cooldown")
})

test("a request left on a model the session switched away from is retried once, then let fail", async () => {
  // The primary request's failure switches first; an auxiliary request (a compaction keeps the model
  // it started with) fails on the old model afterwards.
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", quota), IMMEDIATELY)
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 3 }), IMMEDIATELY, "the first one may be the primary request that lost the race")
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 4 }), { retry: false }, "the next ones only hit the provider that just failed")
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 5 }), { retry: false })
  assert.equal(count(logText(), "failover "), 1, "one switch, no more")
  assert.equal(p.calls.switches.filter((s) => s.model.id === "b-free").length, 1)
  assert.equal(Object.keys(readState().cooldowns).length, 1, "no cooldown for the late ones")

  // A new execution starts over.
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/b-free" }), IMMEDIATELY)
  assert.equal(count(logText(), "failover "), 2)
})

test("a session that comes back to a model it left fails over from it again", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 3 })
  const p = await start({ models: [listed("opencode/a-free"), listed("opencode/b-free")], sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", quota), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free")
  // Simulate the previous cooldown expiring.
  writeJSON("state.json", { ...readState(), cooldowns: {} })
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/b-free", attempt: 3 }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "a-free", "back on A")
  writeJSON("state.json", { ...readState(), cooldowns: {} })
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 4 }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free", "A is a pick again, not a model the session left: it fails over")
  assert.equal(count(logText(), "failover "), 3)
})

test("an auxiliary failure that switches first leaves the primary's failure on the old model one retry", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", quota), IMMEDIATELY, "the auxiliary request: switches")
  assert.equal(pickOf(p, "s1")?.id, "b-free")
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 2 }), IMMEDIATELY, "the primary request: retried, and runs on the new pick")
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 3 }), { retry: false }, "a third failure on the old model")
  assert.equal(count(logText(), "failover "), 1)
  assert.equal(p.calls.switches.filter((s) => s.model.id === "b-free").length, 1)
})

test("free/auto reaching the retry hook twice in one execution is retried once", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.emit("session.execution.started", "s1")
  const dead = { model: FREE_AUTO, type: "provider.transport", message: "ConnectionRefused", status: undefined as never }
  assert.deepEqual(await p.retry("s1", dead), IMMEDIATELY)
  assert.deepEqual(await p.retry("s1", { ...dead, attempt: 3 }), { retry: false }, "still on free/auto: the pick did not take")
  assert.equal(p.calls.switches.length, 1)
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", { ...dead, attempt: 2 }), IMMEDIATELY, "a new execution may pick again")
})

test("a failover that stops half-way leaves the error to surface, not opencode's wait, and still spends the budget", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 1 })
  const p = await start({
    sessions: { s1: {} },
    update: async () => {
      if (p.calls.switches.length > 1) throw new Error("metadata down")
    },
  })
  await p.prompt("s1")
  const decision = await p.retry("s1", quota)
  assert.deepEqual(decision, { retry: false }, "not the 15 minutes opencode would wait on a 429")
  assert.equal(readState().cooldowns["opencode/a-free"]?.klass, "quota", "the model stays cooled")
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the switch itself went through")
  assert.match(logText(), /retry hook failed s1: metadata down\n/)
  assert.doesNotMatch(logText(), /failover s1/)

  // The switch counted: the model it left is marked left, and the budget is spent.
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 3 }), IMMEDIATELY, "a late request on the old model is retried once")
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/b-free" }), { retry: false })
  assert.match(logText(), /give up s1: already switched 1 times this turn; leaving opencode\/b-free/)
})

test("a half-done switch back to a model the session left does not leave that model marked left", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 3 })
  let fail = false
  const p = await start({
    models: [listed("opencode/a-free"), listed("opencode/b-free")],
    sessions: { s1: {} },
    switchModel: async () => {
      if (fail) throw new Error("switch down")
    },
    update: async () => {
      if (fail) throw new Error("metadata down")
    },
  })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", quota), IMMEDIATELY)
  writeJSON("state.json", { ...readState(), cooldowns: {} })
  fail = true
  // Back to A, and the metadata write stops it half-way (the switch itself went through only if it ran).
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/b-free", attempt: 3 }), { retry: false })
  fail = false
  p.state.set("s1", { ...p.state.get("s1"), model: ref("opencode/a-free") })
  writeJSON("state.json", { cooldowns: {}, sessions: { s1: { model: "opencode/a-free", at: Date.now() } } })
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 4 }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free", "A is a pick, not a model the session left: it fails over")
})

test("a switch that is refused leaves the session where it was, spends the budget and marks the model left", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 1 })
  let fail = false
  const p = await start({
    sessions: { s1: {} },
    switchModel: async () => {
      if (fail) throw new Error("switch down")
    },
  })
  await p.prompt("s1")
  fail = true
  assert.deepEqual(await p.retry("s1", quota), { retry: false })
  assert.equal(pickOf(p, "s1")?.id, "a-free", "still on the model it was on")
  assert.match(logText(), /retry hook failed s1: switch down\n/)
  assert.doesNotMatch(logText(), /failover s1/)

  // Marked left: its next failure is retried once, then let fail.
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 3 }), IMMEDIATELY)
  assert.deepEqual(await p.retry("s1", { ...quota, attempt: 4 }), { retry: false })

  // Spent: a failure on another pick of the session gives up without trying to switch.
  writeJSON("state.json", { cooldowns: {}, sessions: { s1: { model: "opencode/c-free", at: Date.now() } } })
  fail = false
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/c-free", attempt: 5 }), { retry: false })
  assert.match(logText(), /give up s1: already switched 1 times this turn; leaving opencode\/c-free/)
})

test("a deleted parent or fork source is nobody's pick", async () => {
  const p = await start({
    deleted: ["gone"],
    sessions: { child: { parentID: "gone", model: ref("opencode/b-free") }, fork: { fork: { sessionID: "gone" }, model: ref("opencode/b-free") }, free: { parentID: "gone", model: ref(FREE_AUTO) } },
  })
  await p.prompt("child")
  await p.prompt("fork")
  assert.equal(p.calls.switches.length, 0, "nothing is re-picked for it: the pick it came from is gone")
  // A child session running one of the router's free models is still kept working: the subagent
  // that created it was given that model by the router, so its failures are the router's business.
  // (A model the user chose in a session of their own, with no parent, is not: see the test above.)
  assert.deepEqual(await p.retry("child", { model: "opencode/b-free" }), IMMEDIATELY)
  assert.equal(p.state.get("child")?.model?.id, "a-free", "it moved to the next free model")
  assert.match(logText(), /failover child: opencode\/b-free -> opencode\/a-free/)
  await p.prompt("free")
  assert.equal(pickOf(p, "free")?.id, "a-free", "free/auto is ours whatever its parent")
  assert.doesNotMatch(logText(), /hook failed/)
  assert.match(logText(), /session gone lookup failed: no session gone\n/, "the lookup that failed is logged")
})

// Subagent children, spread per conversation: the siblings that matter are the ones running now.

// A child that inherits its parent's model is given one of the router's free models, from a
// provider its parent is not on.
test("a subagent child that inherited its parent's model gets one of its own", async () => {
  const p = await start({
    models: [listed("opencode/a-free"), listed("opencode/b-free"), listed("groq/c-free")],
    sessions: { parent: {}, child: { parentID: "parent" } },
  })
  await p.prompt("parent")
  await p.emit("session.execution.started", "parent")
  await p.emit("session.execution.started", "child")
  await until(() => p.state.get("child")?.model !== undefined, "the child to be given a model")
  // The parent is on the best opencode model: the child gets the best of another provider.
  assert.equal(pickOf(p, "child")?.id, "c-free", "another provider, not the parent's")
  assert.equal(pickOf(p, "child")?.providerID, "groq", "the model is groq's")
  assert.match(logText(), /subagent child: spread to groq\/c-free/)
})

// A conversation's second child takes a provider the first one is not on either.
test("the children of one conversation do not share a provider", async () => {
  const p = await start({
    models: [listed("opencode/a-free"), listed("opencode/b-free"), listed("groq/c-free"), listed("cerebras/d-free")],
    sessions: { parent: {}, child1: { parentID: "parent" }, child2: { parentID: "parent" } },
  })
  await p.prompt("parent")
  await p.emit("session.execution.started", "parent")
  await p.emit("session.execution.started", "child1")
  await until(() => p.state.get("child1")?.model !== undefined, "the first child")
  await p.emit("session.execution.started", "child2")
  await until(() => p.state.get("child2")?.model !== undefined, "the second child")
  const first = pickOf(p, "child1")
  const second = pickOf(p, "child2")
  assert.ok(first && second && first.providerID !== second.providerID, "two children, two providers")
  assert.ok(first.providerID !== "opencode" && second.providerID !== "opencode", "and neither the parent's provider")
})

// A child that already runs one of the router's free models is left alone: it was given one, so
// there is nothing to spread.
test("a child that already has a free model of its own is left as it is", async () => {
  const p = await start({
    models: [listed("opencode/a-free"), listed("opencode/b-free"), listed("groq/c-free")],
    sessions: { parent: {}, child: { parentID: "parent", model: ref("opencode/b-free") } },
  })
  await p.prompt("parent")
  await p.emit("session.execution.started", "parent")
  await p.emit("session.execution.started", "child")
  await settle()
  assert.deepEqual(p.calls.switches.map((s) => `${s.sessionID}:${s.model.providerID}/${s.model.id}`), ["parent:opencode/a-free"]
    , "only the parent was picked: the child keeps the model it already has")
  assert.doesNotMatch(logText(), /subagent child: spread/)
})

test("a retry waits for the one before it on the session, but not for longer than 30 seconds", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  t.after(() => mock.timers.reset())
  let first = true
  const p = await start({
    sessions: { s1: {} },
    // The first switch never comes back.
    switchModel: async ({ model }) => {
      if (model.id === "b-free" && first) {
        first = false
        await new Promise(() => {})
      }
    },
  })
  await p.prompt("s1")
  void p.retry("s1", quota)
  await settle()
  let second: unknown
  void p.retry("s1", { ...quota, message: "Free usage exceeded again" }).then((d) => (second = d))
  await settle()
  assert.equal(second, undefined, "queued behind the hung one")
  mock.timers.tick(29_000)
  await settle()
  assert.equal(second, undefined)
  mock.timers.tick(1_000)
  await settle()
  assert.deepEqual(second, IMMEDIATELY, "ran anyway")
})

test("a deleted session is forgotten", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.emit("session.execution.started", "s1")
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 0, "busy")
  await p.emit("session.deleted", "s1")
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 1, "its turn record is gone, so it is not busy")
})

test("hook failures are logged cut to 200 characters with a few stack frames", async () => {
  const p = await start({
    sessions: { s1: {} },
    switchModel: async () => {
      throw new Error(`server said ${"x".repeat(500)}`)
    },
  })
  await p.prompt("s1")
  const lines = logText().split("\n").filter(Boolean)
  assert.ok(lines.every((l) => l.length < 400))
  assert.match(lines[0] ?? "", /prompt hook failed s1: server said x{188}$/)
  assert.ok(lines.length >= 2 && lines.length <= 4, "the failure and at least one, at most three, frames")
  assert.ok(lines.slice(1).every((l) => /^ {4}at /.test(l)))
})

test("failovers stop at maxSwitchesPerTurn and when nothing else is left; a new execution gets a new budget", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 1 })
  const gone = { type: "provider.invalid-request", message: "model not found", status: 404, retry: false }
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", gone), IMMEDIATELY)
  assert.equal(readState().cooldowns["opencode/a-free"]?.reason, "model not found")

  // Spent: the error surfaces now instead of sleeping, and the model is still cooled.
  assert.deepEqual(await p.retry("s1", { ...gone, model: "opencode/b-free", attempt: 3 }), { retry: false })
  assert.match(logText(), /give up s1: already switched 1 times this turn; leaving opencode\/b-free \(unavailable\)\n/)
  assert.ok(readState().cooldowns["opencode/b-free"])
  assert.equal(readState().sessions.s1?.model, "opencode/b-free")

  // A queued message starts a new execution, and with it a new budget.
  await p.emit("session.execution.succeeded", "s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", { ...gone, model: "opencode/b-free", attempt: 2 }), IMMEDIATELY)
  assert.equal(readState().sessions.s1?.model, "opencode/c-free")

  writeJSON("state.json", { ...readState(), cooldowns: {} })
  const lone = await start({ models: [listed("opencode/a-free")], sessions: { s2: {} } })
  await lone.prompt("s2")
  assert.deepEqual(await lone.retry("s2", gone), { retry: false })
  assert.match(logText(), /no alternative for s2; staying on opencode\/a-free \(unavailable\)\n/)
})

test("when the event stream ends the next prompt starts a fresh turn", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 1 })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1", quota), IMMEDIATELY)
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/b-free", attempt: 3 }), { retry: false }, "budget spent")

  // The stream dies while the session looks busy; its next message must still be routed and failed over.
  p.feed.end()
  await settle()
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "c-free", "b-free is cooling, so the new turn starts on the next one")
  writeJSON("state.json", { ...readState(), cooldowns: {} })
  assert.deepEqual(await p.retry("s1", { ...quota, model: "opencode/c-free", attempt: 2 }), IMMEDIATELY)
  assert.equal(count(logText(), "failover "), 2, "the earlier switch did not use up the new turn's budget")
  await p.cleanup?.()
})

test("a command-first session (no prompt hook) with only its metadata pick still fails over", async () => {
  const p = await start({ sessions: { s1: { model: ref("opencode/a-free"), metadata: { freeRouter: { pick: "opencode/a-free" } } } } })
  assert.equal(readState().sessions.s1, undefined, "the sticky record is gone")
  assert.deepEqual(await p.retry("s1"), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free")
})

test("autoContinue off switches the model but leaves the next message to the user", async () => {
  writeJSON("config.json", { autoContinue: false })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  assert.deepEqual(await p.retry("s1"), { retry: false })
  assert.match(logText(), /switched s1 to opencode\/b-free; autoContinue off, next message will use it\n/)
  assert.deepEqual(await p.retry("s1", { attempt: 3 }), { retry: false }, "nothing retries on the old model mid-turn either")
  assert.equal(readState().sessions.s1?.model, "opencode/b-free")
})

test("what is not the model's fault is left to opencode", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  const overflow = { type: "provider.invalid-request", message: "context_length_exceeded", status: 400 }
  assert.deepEqual(await p.retry("s1", overflow), { retry: true, delay: 900_000 })
  assert.deepEqual(await p.retry("s1", { ...overflow, retry: false }), { retry: false })
  assert.deepEqual(readState().cooldowns, {})
  assert.equal(p.calls.switches.length, 1)
})

test("model list, switch and metadata failures are logged, never thrown", async () => {
  const p = await start({
    sessions: { s1: {}, s2: {} },
    switchModel: async ({ sessionID }) => {
      if (sessionID === "s2") throw new Error("switch down")
    },
  })
  await p.prompt("s2")
  assert.match(logText(), /prompt hook failed s2: switch down\n {4}at /)
  await p.prompt("s1")
  assert.equal(await p.retry("s2", { model: FREE_AUTO }).then(() => "returned"), "returned")
  assert.match(logText(), /retry hook failed s2: switch down\n/)

  const q = await start({ models: new Error("list down"), sessions: { s3: { model: ref("opencode/a-free"), metadata: { freeRouter: { pick: "opencode/a-free" } } } } })
  assert.equal(await q.retry("s3").then(() => "returned"), "returned")
  assert.match(logText(), /retry hook failed s3: list down\n/)
})

test("a throwing event handler is logged by type and message only", async () => {
  const p = await start({ sessions: {} })
  const secret = "PROMPT-TEXT-THE-USER-TYPED"
  p.feed.push({
    type: "session.execution.started",
    get data(): never {
      throw new Error(`boom ${"x".repeat(400)}`)
    },
    payload: secret,
  })
  await settle()
  const log = logText()
  assert.match(log, /event session\.execution\.started failed: boom x+\n/)
  assert.ok(!log.includes(secret))
  assert.ok(log.split("\n").every((l) => l.length < 300))
  // The loop survives it.
  await p.emit("session.execution.started", "s1")
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 0)
})

test("a failing event stream is logged and leaves every session not busy", async () => {
  const p = await start({
    sessions: { s1: {} },
    subscribe: async function* () {
      yield { type: "session.execution.started", data: { sessionID: "s1" } }
      throw new Error(`stream down ${"x".repeat(400)}`)
    },
  })
  await settle()
  assert.match(logText(), /event stream failed: stream down x+\n/)
  assert.ok(logText().split("\n").every((l) => l.length < 300))
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 1, "routed although the stream said the turn was running")
  await p.cleanup?.()
})

test("event stream reconnection uses capped exponential backoff and cleanup cancels the wait", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  let subscriptions = 0
  let active = 0
  let maxActive = 0
  const p = await start({
    subscribe: async function* () {
      subscriptions++
      active++
      maxActive = Math.max(maxActive, active)
      try {
        throw new Error(`stream down ${subscriptions}`)
      } finally {
        active--
      }
    },
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await p.cleanup?.()
  }
  try {
    for (const [index, delay] of [250, 500, 1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
      await settle()
      assert.equal(subscriptions, index + 1)
      assert.match(logText(), new RegExp(`event stream reconnecting in ${delay}ms\\n`))
      if (index === 8) break
      mock.timers.tick(delay - 1)
      await settle()
      assert.equal(subscriptions, index + 1, "nothing reconnects before the whole delay")
      mock.timers.tick(1)
    }
    assert.equal(maxActive, 1, "a new subscription starts only after the old one is gone")

    await stop()
    const stoppedAt = subscriptions
    mock.timers.tick(60_000)
    await settle()
    assert.equal(subscriptions, stoppedAt, "cleanup cancels the pending reconnect")
  } finally {
    await stop()
    mock.timers.reset()
  }
})

test("an ended event stream reconnects once and events after it are processed", async () => {
  mock.timers.enable({ apis: ["setTimeout"] })
  let subscriptions = 0
  let active = 0
  let maxActive = 0
  const p = await start({
    sessions: { s1: {}, s2: {} },
    subscribe: async function* ({ signal }) {
      const own = ++subscriptions
      active++
      maxActive = Math.max(maxActive, active)
      try {
        if (own === 1) {
          yield { type: "session.execution.started", data: { sessionID: "s1" } }
          return
        }
        yield { type: "session.execution.started", data: { sessionID: "s2" } }
        yield { type: "session.execution.succeeded", data: { sessionID: "s2" } }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener("abort", () => resolve(), { once: true })
        })
      } finally {
        active--
      }
    },
  })
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await p.cleanup?.()
  }
  try {
    await settle()
    assert.equal(subscriptions, 1)
    assert.match(logText(), /event stream ended; reconnecting in 250ms\n/)
    await p.prompt("s1")
    assert.equal(p.calls.switches.length, 1, "an ended stream leaves the old session routable")

    mock.timers.tick(249)
    await settle()
    assert.equal(subscriptions, 1)
    mock.timers.tick(1)
    await settle()
    assert.equal(subscriptions, 2)
    await p.prompt("s2")
    assert.equal(p.calls.switches.length, 2, "the completion received after reconnecting was handled")
    assert.equal(maxActive, 1, "the subscriptions never overlap")

    await stop()
    assert.equal(active, 0)
    mock.timers.tick(60_000)
    await settle()
    assert.equal(subscriptions, 2, "cleanup does not allow another subscription")
  } finally {
    await stop()
    mock.timers.reset()
  }
})

test("cleanup stops the event stream and disposes every hook", async () => {
  const p = await start()
  await p.cleanup?.()
  assert.deepEqual(p.disposed.sort(), ["compaction", "context", "http.request", "http.response", "prompt", "retry", "title"])
  assert.equal(p.feed.aborted, true)
})

test("a stale ranking is refreshed in the background, one run at a time", async (t) => {
  const bin = file("bin")
  fs.mkdirSync(bin)
  const runtime = (name: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" > "$FREE_ROUTER_DIR/spawned"\n`, { mode: 0o755 })
  const savedPath = process.env.PATH
  process.env.PATH = `${path.join(DIR, "nowhere")}${path.delimiter}${bin}`
  t.after(() => {
    process.env.PATH = savedPath
    delete process.env.FREE_ROUTER_RANKING
  })
  const lock = file("rank.lock")
  const refreshes = () => count(logText(), "refreshing ranking in the background")
  // The shell creates the file before it writes the line, so wait for the whole line.
  const spawned = () => (fs.existsSync(file("spawned")) ? fs.readFileSync(file("spawned"), "utf8") : "")

  // Fresh ranking: nothing to do.
  runtime("node")
  await start()
  assert.equal(fs.existsSync(lock), false)

  // rank.mts's own opencode must not start another ranking.
  fs.utimesSync(file("ranking.json"), new Date(0), new Date(0))
  process.env.FREE_ROUTER_RANKING = "1"
  await start()
  assert.equal(fs.existsSync(lock), false)
  delete process.env.FREE_ROUTER_RANKING

  await start()
  assert.equal(refreshes(), 1)
  assert.equal(fs.statSync(file("router.log")).mode & 0o777, 0o600, "a log the refresh created is private")
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid))
  await until(() => spawned().endsWith("\n"), "rank.mts spawn")
  assert.equal(spawned(), `node ${file("rank.mts")} --quiet --catalog-stdin --lock ${lock}\n`)

  await start()
  assert.equal(refreshes(), 1, "a live lock blocks a second run")

  fs.rmSync(file("spawned"))
  fs.rmSync(path.join(bin, "node"))
  runtime("bun")
  const old = new Date(Date.now() - 11 * 60e3)
  fs.utimesSync(lock, old, old)
  fs.rmSync(file("ranking.json"))
  await start()
  assert.equal(refreshes(), 2, "an abandoned lock is taken over")
  await until(() => spawned().endsWith("\n"), "bun spawn")
  assert.match(spawned(), /^bun /)

  fs.rmSync(path.join(bin, "bun"))
  fs.rmSync(lock)
  await start()
  assert.equal(fs.existsSync(lock), false, "lock released when there is nothing to run rank.mts with")
  assert.match(logText(), /WARN ranking is stale but neither node nor bun is on PATH; run rank\.mts manually\n/)

  fs.mkdirSync(lock)
  fs.utimesSync(lock, old, old)
  await start()
  assert.match(logText(), /refresh check failed: EISDIR/)
})

test("a log from an older install is made private, at startup and when it rotates", async () => {
  fs.writeFileSync(file("router.log"), "old\n")
  fs.chmodSync(file("router.log"), 0o644)
  await start()
  assert.equal(fs.statSync(file("router.log")).mode & 0o777, 0o600)

  fs.writeFileSync(file("router.log"), "x".repeat((1 << 20) + 1))
  fs.chmodSync(file("router.log"), 0o644)
  const p = await start({ models: [], sessions: { s1: {} } })
  fs.chmodSync(file("router.log"), 0o644)
  await p.prompt("s1")
  assert.equal(fs.statSync(file("router.log.1")).mode & 0o777, 0o600, "the rotated copy")
  assert.equal(fs.statSync(file("router.log")).mode & 0o777, 0o600)
})

test("the log rotates past 1 MiB and a broken log never breaks the plugin", async () => {
  fs.writeFileSync(file("router.log"), "x".repeat((1 << 20) + 1))
  const p = await start({ models: [], sessions: { s1: {} } })
  await p.prompt("s1")
  assert.equal(fs.statSync(file("router.log.1")).size, (1 << 20) + 1)
  assert.match(logText(), /^\S+ ERROR no free model available for s1/)

  fs.rmSync(file("router.log"))
  fs.mkdirSync(file("router.log"))
  await p.prompt("s1")
})

// ---------- token limits and compaction ----------

// A session that carries this many tokens: the assistant message reports what its last request
// cost, which is what the next one starts from. The marker text must never reach a file.
const SECRET = "SESSION-SECRET-TEXT"
const carrying = (tokens: number) => [
  { role: "user", content: [{ type: "text", text: SECRET }] },
  { role: "assistant", tokens: { input: tokens - 200, output: 200, cache: { read: 0, write: 0 } } },
]

test("a session too big for a model goes to one with room for it", async () => {
  writeJSON("config.json", { minContext: 8000 })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }, { id: "opencode/c-free" }] })
  // A and C only hold 8k; B holds 128k.
  const models = [listed("opencode/a-free", { limit: { context: 8000 } }), listed("opencode/b-free"), listed("opencode/c-free", { limit: { context: 8000 } })]
  const p = await start({ models, sessions: { s1: {} }, context: () => carrying(46886) })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the session does not fit the first-ranked ones")
  assert.equal(p.calls.compactions.length, 0, "nothing to compact: a model has room")

  // A session that fits everywhere is not treated as too big at all.
  const q = await start({ models, sessions: { s2: {} }, context: () => carrying(5000) })
  await q.prompt("s2")
  assert.equal(pickOf(q, "s2")?.id, "a-free")
})

test("a session no free model can hold is compacted before it is sent", async () => {
  writeJSON("config.json", { minContext: 8000 })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }] })
  const small = [listed("opencode/a-free", { limit: { context: 8000 } }), listed("opencode/b-free", { limit: { context: 32000 } })]
  const p = await start({ models: small, sessions: { s1: {} }, context: () => carrying(46886) })
  await p.prompt("s1")
  assert.deepEqual(p.calls.compactions, ["s1"], "opencode's own compaction is asked for")
  assert.equal(p.calls.switches.length, 0, "no model is chosen: none of them can hold it")
  assert.match(logText(), /compact s1: session weighs 46886 tokens, the largest free window is 32000\n/)
  assert.match(logText(), /ERROR no free model can hold 46886 tokens for s1; the request will fail/)
  // Nothing the session said is kept anywhere: the router only ever holds its size.
  for (const f of fs.readdirSync(DIR)) {
    assert.ok(!fs.existsSync(file(f)) || !fs.readFileSync(file(f), "utf8").includes(SECRET), `${f} holds the session's text`)
  }
})

test("compaction is asked for once, and never when nothing fits after it", async () => {
  writeJSON("config.json", { minContext: 8000 })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }] })
  const p = await start({ models: [listed("opencode/a-free", { limit: { context: 8000 } })], sessions: { s1: {} }, context: () => carrying(46886) })
  await p.prompt("s1")
  await p.prompt("s1")
  assert.deepEqual(p.calls.compactions, ["s1"], "a compacted session is not compacted again")

  // With compaction off, the request fails fast instead of being repeated.
  writeJSON("config.json", { minContext: 8000, compact: { enabled: false } })
  const q = await start({ models: [listed("opencode/a-free", { limit: { context: 8000 } })], sessions: { s1: {} }, context: () => carrying(46886) })
  await q.prompt("s1")
  assert.deepEqual(q.calls.compactions, [])
  assert.match(logText(), /ERROR no free model can hold 46886 tokens for s1/)
})

test("what a provider says it cannot take is remembered", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 6, minContext: 131072 })
  // groq-like: a 131k window, and a 7000 tokens-per-minute allowance the provider reports in
  // its own error message.
  const models = [listed("groq/gpt-oss", { limit: { context: 131072 } }), listed("opencode/a-free")]
  writeJSON("ranking.json", { models: [{ id: "groq/gpt-oss" }, { id: "opencode/a-free" }] })
  const p = await start({ models, sessions: { s1: {} }, context: () => carrying(2000) })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "gpt-oss", "a small session goes to the best model")
  await p.emit("session.execution.started", "s1")

  const tooLarge = {
    type: "provider.rate-limit",
    message: "Request too large for model `gpt-oss` in organization `org` on tokens per minute (TPM): Limit 7000, Requested 46886. Visit https://console.groq.com/settings/billing to learn more.",
    status: 429,
  }
  assert.deepEqual(await p.retry("s1", { ...tooLarge, model: "groq/gpt-oss" }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "a-free", "the request moves to a model with room")
  assert.match(logText(), /too large s1: groq\/gpt-oss -> opencode\/a-free \(46886 tokens, rate-window\)/)

  const learned = readJSON(file("cache/token-limits.json"))
  const limits = asObject(asObject(learned).models)["groq/gpt-oss"]
  assert.deepEqual(limits, { accepted: 7000, rejected: 46886, at: asObject(limits).at })

  // The learned limit outlives the turn: a big session is not sent back to the same model.
  const q = await start({ models, sessions: { s2: {} }, context: () => carrying(46886) })
  await q.prompt("s2")
  assert.equal(pickOf(q, "s2")?.id, "a-free", "46886 tokens are not offered again")
  assert.equal(q.calls.compactions.length, 0, "the other model has room, so no compaction")
})

test("an interrupted token-limit failover cannot resurrect the provider's long retry", async () => {
  const p = await start({
    sessions: { s1: {} },
    update: async ({ metadata }) => {
      if (asObject(asObject(metadata).freeRouter).pick === "opencode/b-free") throw new Error("metadata is read-only")
    },
  })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const refusal = {
    type: "provider.invalid-request",
    message: "Request too large for model `a-free` in organization `org` on tokens per minute (TPM): Limit 3000, Requested 6450.",
    status: 429,
    delay: 600_000,
  }
  assert.deepEqual(await p.retry("s1", refusal), { retry: false }, "a partial switch fails now, never ten minutes later")
  assert.match(logText(), /retry hook failed s1: metadata is read-only/)
})

test("a limit the model itself has is learned from the provider's own wording", async () => {
  // The catalog says a million tokens; the provider says what it really takes.
  const models = [listed("opencode/a-free", { limit: { context: 1048576 } }), listed("opencode/b-free", { limit: { context: 200000 } })]
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }] })
  const p = await start({ models, sessions: { s1: {} }, context: () => carrying(150000) })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "a-free", "the best-ranked model that has room")
  await p.emit("session.execution.started", "s1")
  const overflow = {
    type: "provider.invalid-request",
    message: "This model's maximum context length is 131072 tokens. However, you requested about 150000 tokens.",
    status: 400,
  }
  assert.deepEqual(await p.retry("s1", overflow), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the model with room takes the request")
  assert.equal(asObject(asObject(asObject(readJSON(file("cache/token-limits.json"))).models)["opencode/a-free"]).accepted, 131072, "the provider's own number is remembered")

  // And the session is not offered that model again while it is this size.
  const q = await start({ models, sessions: { s2: {} }, context: () => carrying(150000) })
  await q.prompt("s2")
  assert.equal(pickOf(q, "s2")?.id, "b-free")
})

test("a session whose size cannot be read is routed as before", async () => {
  const p = await start({ sessions: { s1: {} }, context: () => { throw new Error("context down") } })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "a-free")
  assert.match(logText(), /WARN size of session s1 unknown: context down/)
  await p.emit("session.execution.started", "s1")
  // A window that is too small is opencode's own recovery: it compacts and retries once, so the
  // router leaves the decision alone and asks for no compaction of its own.
  const overflow = { type: "provider.invalid-request", message: "prompt is too long: 200000 tokens > 131072 maximum", status: 400 }
  assert.deepEqual(await p.retry("s1", overflow), { retry: true, delay: 900_000 }, "opencode's own decision stands")
  assert.equal(p.calls.compactions.length, 0, "and no second compaction of the router's own")
  assert.match(logText(), /too large s1: no free model takes 200000 tokens; opencode compacts and retries/)
})

test("a token allowance no free model can take is compacted for the next turn", async () => {
  writeJSON("config.json", { minContext: 8000, maxSwitchesPerTurn: 6 })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }] })
  const small = [listed("opencode/a-free", { limit: { context: 16000 } }), listed("opencode/b-free", { limit: { context: 8000 } })]
  const p = await start({ models: small, sessions: { s1: {} }, context: () => { throw new Error("context down") } })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "a-free")
  await p.emit("session.execution.started", "s1")
  const allowance = {
    type: "provider.rate-limit",
    message: "Request too large for model `a-free` in organization `org` on tokens per minute (TPM): Limit 7000, Requested 46886.",
    status: 429,
  }
  assert.deepEqual(await p.retry("s1", allowance), { retry: false }, "no model can take it, and a retry would only repeat it")
  assert.deepEqual(p.calls.compactions, ["s1"], "the conversation is compacted for the next turn")
  assert.equal(p.calls.switches.length, 1, "nothing is switched to: no model has room")
  assert.match(logText(), /too large s1: no free model takes 46886 tokens; compaction requested, the next turn will be smaller/)
})

test("the request a session is about to make is measured, even when its history cannot be read", async () => {
  const models = [listed("opencode/a-free", { limit: { context: 131072 } }), listed("opencode/b-free", { limit: { context: 1048576 } })]
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }] })
  const p = await start({
    models,
    sessions: { s1: { model: ref("opencode/a-free"), metadata: { freeRouter: { pick: "opencode/a-free" } } } },
    context: () => { throw new Error("context down") },
  })
  // The agent loop reports the request it is about to send: about 200k tokens on a 131k window.
  await p.hooks.context?.({ sessionID: "s1", agent: "build", model: ref("opencode/a-free"), messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(700000) }] }] })
  assert.deepEqual(await p.retry("s1", { type: "provider.invalid-request", message: "maximum context length is 131072 tokens", status: 400 }), IMMEDIATELY)
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the measured request moves to the model with room")
  assert.doesNotMatch(logText(), /WARN size of session s1 unknown/, "the measured request is trusted, so the history is not read again")
})

// ---------- subagents ----------

const AGENTS = [
  { id: "general", mode: "subagent", description: "research and multi-step work" },
  { id: "explore", mode: "subagent", description: "read-only search" },
  { id: "reviewer", mode: "subagent", model: { providerID: "anthropic", id: "sonnet" } },
  { id: "build", mode: "primary" },
]

test("subagents without a model get a free model of their own, spread over the providers", async () => {
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "opencode/b-free" }, { id: "openrouter/c-free" }] })
  const p = await start({ models: [...MODELS, listed("openrouter/c-free")], sessions: {}, agents: AGENTS })
  await settle()
  assert.deepEqual(
    p.calls.agents.map((a) => [a.id, `${asObject(a.model).providerID}/${asObject(a.model).id}`]),
    [["general", "opencode/a-free"], ["explore", "openrouter/c-free"]],
    "the best candidate first, then the next one from another provider",
  )
  assert.match(logText(), /subagents: general=opencode\/a-free \(research\), explore=openrouter\/c-free \(research\) \[setup\]/)
  assert.ok(!p.calls.agents.some((a) => a.id === "reviewer"), "a model of its own is never replaced")
  assert.ok(!p.calls.agents.some((a) => a.id === "build"), "a primary agent keeps the session's routing")
  assert.ok(!p.calls.agents.some((a) => asObject(a.model).providerID === "openai"), "a paid model is never assigned")

  // With nothing left to give, nothing is written.
  const none = await start({ models: [], sessions: {}, agents: AGENTS })
  await settle()
  assert.deepEqual(none.calls.agents, [])
  assert.doesNotMatch(logText(), /WARN subagent models/)
})

test("a private project's subagents never get a model its policy forbids", async () => {
  writeJSON("config.json", { projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } } })
  writeJSON("ranking.json", { models: [{ id: "opencode/a-free" }, { id: "nvidia/b-free" }] })
  const p = await start({
    models: [listed("opencode/a-free"), listed("nvidia/b-free")],
    sessions: {},
    agents: AGENTS,
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  await settle()
  assert.ok(p.calls.agents.length > 0, "the subagents were given a model")
  for (const a of p.calls.agents) assert.equal(asObject(a.model).providerID, "nvidia", `${a.id} stays inside the policy`)
})

test("an optional subagent assignment never holds the session hooks hostage", async () => {
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const p = fakeContext({ sessions: { s1: {} }, agents: AGENTS, agentWait: gate })
  const setting = plugin.setup(p.ctx)
  try {
    await settle()
    assert.ok(p.hooks.prompt && p.hooks.retry, "the essential hooks are registered while the optional API is pending")
    await p.hooks.prompt?.({ sessionID: "s1", messageID: "m", prompt: { text: "hi" }, delivery: "steer" } as unknown as SessionPrompt)
    assert.equal(p.state.get("s1")?.model?.id, "a-free")
  } finally {
    release?.()
  }
  const cleanup = await setting
  await settle()
  assert.ok(p.calls.agents.length > 0, "the assignment finishes when the optional API answers")
  await cleanup?.()
})

test("a subagent assignment that fails is only logged", async () => {
  const p = await start({ models: MODELS, sessions: {}, agents: new Error("agents down") })
  await settle()
  assert.deepEqual(p.calls.agents, [])
  assert.match(logText(), /WARN subagent models not read: agents down/)
})

test("the assignment is off when the config says so", async () => {
  writeJSON("config.json", { agents: { enabled: false } })
  const p = await start({ models: MODELS, sessions: {}, agents: AGENTS })
  await settle()
  assert.deepEqual(p.calls.agents, [], "no agent is touched")
  assert.doesNotMatch(logText(), /subagents:/)
})

// The loop detector reads the tool events and keeps hashes only. Nothing is ever said unless the
// config turns it on, and it never touches a permission or re-runs anything itself.

// One tool call, as opencode reports it on the event stream.
const toolCalled = (p: Awaited<ReturnType<typeof start>>, sid: string, id: string, input: unknown) =>
  p.feed.push({ type: "session.tool.called", data: { sessionID: sid, id, input } })
const toolDone = (p: Awaited<ReturnType<typeof start>>, sid: string, id: string, content: unknown) =>
  p.feed.push({ type: "session.tool.success", data: { sessionID: sid, id, content } })

test("repetition is nobody's business unless the config asks for it", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  for (let i = 0; i < 8; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "nothing to commit\n" }])
    await settle()
  }
  assert.doesNotMatch(logText(), /loop s1/, "the default watches nothing")
  assert.deepEqual(p.calls.switches.length, 1, "and moves nothing")
})

test("the same call answered the same way is logged with counts and no content", async () => {
  writeJSON("config.json", { loops: { enabled: true, action: "log", minRepeats: 5 } })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  for (let i = 0; i < 6; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "grep -c PROBE out.txt" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "0\n" }])
    await settle()
  }
  assert.match(logText(), /loop s1: 5 identical calls in 0s \(args [0-9a-f]+\); action log, intervention 1\//,
    "it speaks at the configured count, not one call later")
  // No content of the call or its answer is ever written down.
  assert.doesNotMatch(logText(), /PROBE|out\.txt/, "not the arguments")
  assert.doesNotMatch(logText(), /"0\\n"/, "not the answer")
  // "log" means log: no model is moved on a repetition alone.
  assert.equal(p.calls.switches.length, 1, "the only switch is the pick itself")
})

test("an answer that keeps changing is a session working, not a loop", async () => {
  writeJSON("config.json", { loops: { enabled: true, action: "log", minRepeats: 5 } })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  for (let i = 0; i < 6; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: `change ${i}\n` }])
    await settle()
  }
  assert.doesNotMatch(logText(), /loop s1/, "each answer differed, so there was no rut")
})

test("the model can be told, once per cooldown, and never re-runs anything itself", async () => {
  const sent = new Array<{ sessionID: string; text: string }>()
  // A minute of quiet after a notice: five repetitions in a row must not produce five notices.
  writeJSON("config.json", { loops: { enabled: true, action: "warn", minRepeats: 3, cooldownMs: 60_000 } })
  const p = await start({
    sessions: { s1: {} },
    // The notice goes through opencode's own synthetic message.
    synthetic: async (input: { sessionID: string; text: string }) => { sent.push(input) },
  })
  await p.prompt("s1")
  for (let i = 0; i < 4; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "cat NOTAS.md; git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "## notes\n" }])
    await settle()
  }
  assert.equal(sent.length, 1, "one notice, not one per repetition")
  assert.match(sent[0]?.text ?? "", /the same tool call has run 3 times/, "the count it spoke at")
  assert.match(sent[0]?.text ?? "", /Do not run it again/)
  assert.ok(!(sent[0]?.text ?? "").includes("NOTAS"), "the notice carries no content of the work")
  // A turn in flight is not interrupted, and nothing is re-run: the pick stays where it was.
  assert.equal(p.calls.switches.length, 1, "no extra model switch")
})

test("the recovery stops when the session has spent its budget", async () => {
  const sent = new Array<string>()
  writeJSON("config.json", { loops: { enabled: true, action: "warn", minRepeats: 3, cooldownMs: 0, maxPerSession: 2 } })
  const p = await start({ sessions: { s1: {} }, synthetic: async (input: { sessionID: string; text: string }) => { sent.push(input.text) } })
  await p.prompt("s1")
  // Two rounds of five identical calls: the budget is two notices for the session, whatever happens.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 5; i++) {
      toolCalled(p, "s1", `r${round}c${i}`, { command: "git status" })
      await settle()
      toolDone(p, "s1", `r${round}c${i}`, [{ type: "text", text: "clean\n" }])
      await settle()
    }
  }
  assert.equal(sent.length, 2, `the session was told twice, then left alone (was ${sent.length})`)
  assert.match(logText(), /intervention 2\/2/)
})

// What a provider says about its own window, in its own headers. A provider that says it has run
// out is left alone until it says the window refills, through the router's own provider cooldown.
// Nothing here reads a response body or a request: only the header numbers.
const answeredWith = (p: Awaited<ReturnType<typeof start>>, sid: string, providerID: string, headers: Record<string, string>) => {
  const request = new Request("http://127.0.0.1:9/v1/x", { method: "POST" })
  return p.hooks["http.response"]?.({
    sessionID: sid,
    kind: "primary",
    model: { providerID },
    request,
    response: new Response(null, { status: 200, headers }),
  })
}

test("a provider that says it has run out is held until it says it refills", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await answeredWith(p, "s1", "groq", {
    "x-ratelimit-remaining-requests": "0",
    "x-ratelimit-limit-requests": "60",
    "x-ratelimit-reset-requests": "120s",
  })

  const state = readState()
  const cool = state.cooldowns["groq/*"]
  assert.ok(cool, "the provider is on the router's own provider-wide cooldown")
  assert.equal(cool.klass, "quota")
  assert.ok(cool.until > Date.now() + 100_000 && cool.until <= Date.now() + 121_000, "held for the two minutes it said")
  assert.match(logText(), /quota groq: no requests left, held until .* \(0\/60 left, resets in 120s\)/)
})

test("a provider with room to spare is not touched", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await answeredWith(p, "s1", "groq", {
    "x-ratelimit-remaining-requests": "42",
    "x-ratelimit-limit-requests": "60",
    "x-ratelimit-reset-requests": "120s",
  })
  assert.deepEqual(readState().cooldowns, {}, "nothing is held")
  assert.doesNotMatch(logText(), /quota groq: no requests left/)
})

test("the last request of a window is said out loud, before it is spent", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await answeredWith(p, "s1", "groq", { "x-ratelimit-remaining-requests": "1", "x-ratelimit-limit-requests": "60" })
  assert.deepEqual(readState().cooldowns, {}, "one left is not a reason to hold the provider yet")
  assert.match(logText(), /quota groq: 1\/60 left/, "but it is worth knowing")
})

test("a provider that says nothing is left exactly as it was", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await answeredWith(p, "s1", "groq", { "content-type": "text/event-stream" })
  await answeredWith(p, "s1", "cerebras", { "x-ratelimit-remaining-requests": "5" })
  assert.deepEqual(readState().cooldowns, {}, "silence is not a number: nothing is held")
})

test("a deleted session's record of itself goes with it", async () => {
  writeJSON("config.json", { loops: { enabled: true, action: "log", minRepeats: 5 } })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  for (let i = 0; i < 5; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "clean\n" }])
    await settle()
  }
  assert.equal(count(logText(), "loop s1"), 1, "the repetition was noticed")
  // The session is gone: nothing of it outlives it, so a fresh one starts from zero and the same
  // two calls that would have been six are only two.
  await p.emit("session.deleted", "s1")
  for (let i = 0; i < 2; i++) {
    toolCalled(p, "s1", `d${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `d${i}`, [{ type: "text", text: "clean\n" }])
    await settle()
  }
  assert.equal(count(logText(), "loop s1"), 1, "the record was forgotten with the session")
})

test("a loop on a session the router cannot move leaves it alone", async () => {
  writeJSON("config.json", { loops: { enabled: true, action: "model", minRepeats: 3, cooldownMs: 0 } })
  // A session on a model of the user's own: not the router's to move.
  const p = await start({ sessions: { s1: { model: ref("openai/gpt") } } })
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 0, "the user's model was left alone from the start")
  for (let i = 0; i < 5; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "clean\n" }])
    await settle()
  }
  // What it saw is logged, but the session is not taken over.
  assert.match(logText(), /loop s1: 3 identical calls/)
  assert.match(logText(), /openai\/gpt is not the router's to move/)
  assert.equal(p.calls.switches.length, 0, "no switch: a repetition is not a reason to take a session over")
  assert.equal(p.calls.synthetic.length, 0, "and the notice is not sent either: there is nothing to recover to")
})

test("a loop on a session the router owns can move it to a fresh model", async () => {
  // One move per minute: five repetitions must not churn the session's model five times.
  writeJSON("config.json", { loops: { enabled: true, action: "model", minRepeats: 3, cooldownMs: 60_000 } })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  assert.equal(p.calls.switches.length, 1, "the pick itself")
  for (let i = 0; i < 5; i++) {
    toolCalled(p, "s1", `c${i}`, { command: "git status" })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: "clean\n" }])
    await settle()
  }
  // The recovery happens once and through the router's own switch path.
  assert.equal(p.calls.switches.length, 2, "one extra switch, for a fresh look at the same context")
  assert.match(logText(), /loop s1: 3 identical calls/)
  assert.match(logText(), /model changed to opencode\/[abc]-free/)
  assert.match(logText(), /intervention 1\/3/, "the budget it spent")
})

// The default is the one mode that can recover by changing models. It is a default, not a rule:
// `false` is an explicit opt-out and `true` keeps the old global behaviour.
test("loop protection is on by default in Adaptive, nowhere else, and never against an opt-out", async () => {
  const sent = new Array<{ sessionID: string; text: string }>()
  const repeat = async (p: Awaited<ReturnType<typeof start>>, sid: string, n: number) => {
    for (let i = 0; i < n; i++) {
      toolCalled(p, sid, `c${i}`, { command: "git status" })
      await settle()
      toolDone(p, sid, `c${i}`, [{ type: "text", text: "clean\n" }])
      await settle()
    }
  }

  const adaptive = await start({ sessions: { s1: { model: ref("free/adaptive") } }, synthetic: async (input) => { sent.push(input) } })
  await adaptive.prompt("s1")
  await repeat(adaptive, "s1", 6)
  assert.match(logText(), /loop s1: 5 identical calls/, "the default covers Adaptive")
  assert.equal(sent.length, 1, "one notice, then the cooldown")
  assert.equal(adaptive.calls.switches.length, 2, "one recovery switch on top of the pick")

  const general = await start({ sessions: { s2: {} } })
  await general.prompt("s2")
  await repeat(general, "s2", 6)
  assert.doesNotMatch(logText(), /loop s2/, "the default does not police the other modes")
  assert.equal(general.calls.switches.length, 1)

  writeJSON("config.json", { loops: { enabled: false } })
  const off = await start({ sessions: { s3: { model: ref("free/adaptive") } }, synthetic: async (input) => { sent.push(input) } })
  await off.prompt("s3")
  await repeat(off, "s3", 6)
  assert.doesNotMatch(logText(), /loop s3/, "an explicit false is respected even in Adaptive")
  assert.equal(off.calls.switches.length, 1)

  writeJSON("config.json", { loops: { enabled: true, action: "log", minRepeats: 3 } })
  const everywhere = await start({ sessions: { s4: {} } })
  await everywhere.prompt("s4")
  await repeat(everywhere, "s4", 4)
  assert.match(logText(), /loop s4: 3 identical calls/, "true keeps the old global behaviour")
})

// ---------- what the router records ----------

// An http request pair: the request opencode sends, and the answer it reads back.
const exchange = (sid: string, kind = "primary") => ({ sessionID: sid, kind, request: new Request("http://127.0.0.1:9/v1/chat/completions", { method: "POST" }), response: new Response("{}") })

// A streamed answer: opencode hands the response over while its body is still arriving, which is
// what a provider streaming an answer does. The router must NOT read it (that locks the stream
// opencode still needs, verified experimentally), so the test asserts it is left intact: a body
// that is still locked is proof it was never touched.
function streamingExchange(sid: string, kind = "primary") {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: {}\n\n"))
      controller.close()
    },
  }))
  return { sessionID: sid, kind, request: new Request("http://127.0.0.1:9/v1/chat/completions", { method: "POST" }), response }
}

const perfEvents = () => {
  const f = file("performance.jsonl")
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
}

test("a model's own time is kept apart from the time its tools take", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  // Two generations of 60 ms each with one tool in between them: the model's own time is the two
  // generations, and the tool's is the time in between and after them.
  const gen = 60
  const tool = 150
  const first = exchange("s1")
  await p.hooks["http.request"]?.(first)
  await new Promise((r) => setTimeout(r, gen))
  await p.hooks["http.response"]?.(first)
  await p.emit("session.step.streamed", "s1")
  // The tool runs here, after the step said its generation was over.
  await new Promise((r) => setTimeout(r, tool))
  const second = exchange("s1")
  await p.hooks["http.request"]?.(second)
  await new Promise((r) => setTimeout(r, gen))
  await p.hooks["http.response"]?.(second)
  await p.emit("session.step.streamed", "s1")
  await p.emit("session.execution.succeeded", "s1")

  const events = perfEvents().filter((e) => e.model === "opencode/a-free")
  assert.equal(events.length, 1)
  const [event] = events as [Record<string, number>]
  const turn = (event?.durationMs ?? 0), inference = (event?.inferenceMs ?? 0), tools = (event?.toolMs ?? 0)
  assert.ok(turn >= 2 * gen + tool, `the whole turn (was ${turn})`)
  assert.ok(inference >= 2 * gen && inference < 2 * gen + 100, `the two generations, and nothing else (was ${inference})`)
  assert.ok(tools >= tool && tools < tool + 100, `the tool's time, which is the time in between (was ${tools})`)
  assert.ok(turn >= inference + tools, "the turn is the sum of its parts")
})

test("a summary or title request is not counted as the session's model time", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const compaction = exchange("s1", "compaction")
  await p.hooks["http.request"]?.(compaction)
  await new Promise((r) => setTimeout(r, 50))
  await p.hooks["http.response"]?.(compaction)
  await new Promise((r) => setTimeout(r, 50))
  const primary = exchange("s1")
  await p.hooks["http.request"]?.(primary)
  await new Promise((r) => setTimeout(r, 50))
  await p.hooks["http.response"]?.(primary)
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event)
  assert.ok((event.inferenceMs ?? 0) < 100, "the compaction request is not the session's work")
  assert.ok((event.toolMs ?? 0) > 0, "the rest of the turn is")
})

// The measurement this stage exists for: `http.response` fires when the headers arrive, so the
// model's own time cannot stop there. The router waits for opencode's own "the step is done
// streaming" and counts the whole generation; a body that is still arriving is left untouched.
test("the model's own time runs until the answer is complete, not until its headers", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const streamed = streamingExchange("s1")
  await p.hooks["http.request"]?.(streamed)
  await new Promise((r) => setTimeout(r, 200))
  // The headers arrive early: that alone must not count as the answer.
  await p.hooks["http.response"]?.(streamed)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(streamed.response.body?.locked, false, "the body is left for opencode to read")
  assert.ok(!perfEvents().length, "nothing is recorded while the answer is still generating")
  // Generation goes on, and opencode says so when it is over.
  await new Promise((r) => setTimeout(r, 200))
  await p.emit("session.step.streamed", "s1")
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event, "the turn was recorded")
  assert.ok((event.inferenceMs ?? 0) >= 400, `the whole generation counts as model time (was ${event.inferenceMs})`)
  assert.ok((event.inferenceMs ?? 0) < 1200, "and nothing beyond it")
})

// A generation that never says it is done (a broken stream, a step that failed) still cost the
// model its time: the turn settles it rather than losing the sample or leaking it into the next
// turn.
test("a generation that never completes still counts the time the model spent", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const open = exchange("s1")
  await p.hooks["http.request"]?.(open)
  await new Promise((r) => setTimeout(r, 150))
  await p.hooks["http.response"]?.(open)
  // No "the step is done streaming" ever comes: the turn ends with the request still open.
  await new Promise((r) => setTimeout(r, 30))
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event, "the turn was recorded even though the generation never finished")
  assert.ok((event.inferenceMs ?? 0) >= 170, `the time it had cost is kept (was ${event.inferenceMs})`)
  assert.ok((event.toolMs ?? 0) >= 0, "the rest of the turn is still the tools'")
})

// Two sessions in flight at once: a subagent child and its parent do not share one clock, and
// each one's generation is counted on its own session.
test("parallel sessions are measured on their own, never on each other", async () => {
  const p = await start({ sessions: { s1: {}, s2: {} } })
  await p.prompt("s1")
  await p.prompt("s2")
  await p.emit("session.execution.started", "s1")
  await p.emit("session.execution.started", "s2")
  const parent = exchange("s1")
  const child = exchange("s2")
  await p.hooks["http.request"]?.(parent)
  await p.hooks["http.request"]?.(child)
  await new Promise((r) => setTimeout(r, 120))
  await p.hooks["http.response"]?.(parent)
  await p.hooks["http.response"]?.(child)
  await p.emit("session.step.streamed", "s1")
  await new Promise((r) => setTimeout(r, 120))
  await p.emit("session.step.streamed", "s2")
  await p.emit("session.execution.succeeded", "s1")
  await p.emit("session.execution.succeeded", "s2")

  const events = perfEvents().filter((e) => e.model === "opencode/a-free")
  assert.equal(events.length, 2, "each turn was recorded")
  const first = events.find((e) => e.inferenceMs !== undefined)
  assert.ok(first, "the generation was measured")
  // The parent's generation ended before the child's: its time is the shorter one, and the
  // child's is not padded with the parent's wait or the other way round.
  assert.ok(events.every((e) => (e.inferenceMs ?? 0) < 800), "neither turn carries the other's wait")
})

// A step that never finished streaming is settled where it happens, not left to be counted against
// whatever the session does next. The turn it belongs to is recorded as a failure, which is what
// opencode means by a step that failed.
test("a failed step settles what it had in flight", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const broken = exchange("s1")
  await p.hooks["http.request"]?.(broken)
  await new Promise((r) => setTimeout(r, 150))
  await p.hooks["http.response"]?.(broken)
  await p.emit("session.step.failed", "s1")
  await p.emit("session.execution.interrupted", "s1")

  const events = perfEvents().filter((e) => e.model === "opencode/a-free")
  assert.equal(events.length, 1, "the turn was recorded")
  assert.ok((events[0]?.inferenceMs ?? 0) >= 140, `what it had cost is settled (was ${events[0]?.inferenceMs})`)
})

// A turn with no generation at all (the request failed before the model answered) records no model
// time rather than a zero that looks like a measurement.
test("a turn with no generation records no model time", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await p.emit("session.execution.interrupted", "s1")
  const events = perfEvents().filter((e) => e.model === "opencode/a-free")
  assert.equal(events.length, 1)
  assert.equal(events[0]?.inferenceMs, undefined, "no generation, no time")
})

// The router's own overhead is recorded apart from the tools: time spent waiting for something
// that is neither the model nor a tool must not make a fast model look slow.
test("overhead is recorded apart from the model's time and the tools'", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const primary = exchange("s1")
  await p.hooks["http.request"]?.(primary)
  await new Promise((r) => setTimeout(r, 50))
  await p.hooks["http.response"]?.(primary)
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event)
  // No overhead was added in this turn, so the field is absent rather than a zero that pretends
  // to be a measurement.
  assert.equal(event.overheadMs, undefined, "no overhead to record")
  assert.ok((event.inferenceMs ?? 0) > 0, "the model's own time is there")
  assert.ok((event.toolMs ?? 0) > 0, "and so is the tools'")
})

// The wait opencode imposes before a retry is the provider's, not the model's and not a tool's. It
// is measured as the time it actually takes — from the retry until the request goes out again — so
// a turn stays the sum of its parts, whatever number the provider declares.
test("a retry's wait is the router's overhead, not the model's time", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  // The provider refuses and opencode says it will wait. The declared delay is not what is
  // measured: the wait is, from here until the request actually goes out.
  await p.retry("s1", { delay: 400 })
  await new Promise((r) => setTimeout(r, 120))
  const primary = exchange("s1")
  await p.hooks["http.request"]?.(primary)
  await new Promise((r) => setTimeout(r, 40))
  await p.hooks["http.response"]?.(primary)
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event)
  assert.ok((event.overheadMs ?? 0) >= 100, `the wait is overhead (was ${event.overheadMs})`)
  assert.ok((event.overheadMs ?? 0) < 400, "and it is what the wait took, not what was declared")
  assert.ok((event.inferenceMs ?? 0) < 100, "the model's own time is the generation only")
  // The turn is the sum of its parts: a turn never owes more than its parts add up to.
  assert.ok((event.durationMs ?? 0) >= ((event.inferenceMs ?? 0) + (event.overheadMs ?? 0)), "the turn holds both")
})

// A turn that ends while a retry is still waiting records no wait for it: the next turn starts its
// own clock, so a pending retry never leaks into it.
test("a retry that never gets its request is not carried into the next turn", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await p.retry("s1", { delay: 900_000 })
  // The request never goes out again: the turn is over with the failure, and a turn with no
  // generation records no time at all rather than a zero that looks like a measurement.
  await p.emit("session.execution.succeeded", "s1")
  const [failure] = perfEvents()
  assert.ok(failure, "the failed turn was recorded")
  assert.equal(failure.outcome, "failure")
  assert.equal(failure.inferenceMs, undefined, "no generation, no model time")
  assert.equal(failure.overheadMs, undefined, "and no wait for a request that never came")

  // A fresh turn, minutes later: nothing of the old wait is in it.
  await p.emit("session.execution.started", "s1")
  const again = exchange("s1")
  await p.hooks["http.request"]?.(again)
  await p.hooks["http.response"]?.(again)
  await p.emit("session.execution.succeeded", "s1")
  const last = perfEvents().at(-1)
  assert.ok(last, "the new turn was recorded")
  assert.equal(last.overheadMs, undefined, "the new turn owes nothing to the old wait")
})

// A subagent child session runs its own model. What the parent waited for it inside its own turn
// is neither the parent's model time nor its tools': it is overhead, and only that overlap.
test("what a parent waits for a subagent child is the router's overhead", async () => {
  const p = await start({ sessions: { s1: {}, s2: { parentID: "s1" } } })
  await p.prompt("s1")
  await p.prompt("s2")
  await p.emit("session.execution.started", "s1")
  // The parent asks, and its answer starts streaming.
  const parent = exchange("s1")
  await p.hooks["http.request"]?.(parent)
  await p.emit("session.step.streamed", "s1")
  // The child runs for 120 ms while the parent's turn is still open.
  await p.emit("session.execution.started", "s2")
  const child = exchange("s2")
  await p.hooks["http.request"]?.(child)
  await p.hooks["http.response"]?.(child)
  await p.emit("session.step.streamed", "s2")
  await new Promise((r) => setTimeout(r, 120))
  await p.emit("session.execution.succeeded", "s2")
  await p.emit("session.execution.succeeded", "s1")

  const events = perfEvents()
  const parentEvent = events.find((e) => (e.overheadMs ?? 0) > 0)
  assert.ok(parentEvent, "the parent's turn was recorded with the wait")
  assert.ok((parentEvent.overheadMs ?? 0) >= 100, `the overlap is overhead (was ${parentEvent.overheadMs})`)
  assert.ok((parentEvent.inferenceMs ?? 0) < 100, "the parent's own model time is not the child's")
  // The child's own turn records its own model time and no wait for anything else: each session
  // keeps its own clock, and neither carries the other's.
  const childEvent = events.find((e) => e.overheadMs === undefined && (e.inferenceMs ?? 0) > 0)
  assert.ok(childEvent, "the child's turn has no wait of its own")
  assert.ok((childEvent.inferenceMs ?? 0) < 100, "and only its own generation")
})

// Nothing of the answer's content is ever written down: the body is never read at all, so a
// response carrying a secret leaves no trace anywhere the router writes.
test("the answer's body is never read, and nothing of it is recorded", async () => {
  const secret = "sk-live-should-never-be-written-anywhere"
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const response = new Response(`data: ${secret}\n\n`)
  const withBody = { sessionID: "s1", kind: "primary", request: new Request("http://127.0.0.1:9/v1/chat/completions", { method: "POST" }), response }
  await p.hooks["http.request"]?.(withBody)
  await p.hooks["http.response"]?.(withBody)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(response.body?.locked, false, "opencode's stream was not touched")
  await p.emit("session.execution.succeeded", "s1")

  const event = perfEvents().find((e) => e.model === "opencode/a-free")
  assert.ok(event, "the turn was recorded")
  assert.ok((event.inferenceMs ?? 0) > 0, "the time was measured")
  assert.ok(!fs.readFileSync(file("performance.jsonl"), "utf8").includes(secret), "none of the body is kept")
  assert.ok(!logText().includes(secret), "nor in the log")
})

// The statistics and the log are the router's only lasting record of a turn. They keep counts,
// model names and hashes: a prompt, a tool command and its output must not appear in any of them.
test("no file the router writes keeps a prompt, a tool command or its output", async () => {
  const secrets = ["PRIVATE-PROMPT-7f3a", "PRIVATE-COMMAND-91b2", "PRIVATE-OUTPUT-55c8"]
  writeJSON("config.json", { loops: { enabled: true, action: "log", minRepeats: 3 } })
  const p = await start({ sessions: { s1: {} } })
  await p.hooks.prompt?.({ sessionID: "s1", messageID: "m", prompt: { text: secrets[0] }, delivery: "steer" } as unknown as SessionPrompt)
  await p.emit("session.execution.started", "s1")
  for (let i = 0; i < 4; i++) {
    toolCalled(p, "s1", `c${i}`, { command: secrets[1] })
    await settle()
    toolDone(p, "s1", `c${i}`, [{ type: "text", text: secrets[2] }])
    await settle()
  }
  await p.emit("session.execution.succeeded", "s1")
  assert.match(logText(), /loop s1: 3 identical calls/, "the turn was watched and the loop was logged")
  assert.ok(fs.existsSync(file("performance.jsonl")), "and the turn's statistics were written")
  for (const name of fs.readdirSync(DIR)) {
    if (name === "config.json" || name === "ranking.json") continue // the fixtures this test wrote
    const text = fs.readFileSync(file(name), "utf8")
    for (const secret of secrets) assert.ok(!text.includes(secret), `${name} keeps ${secret}`)
  }
})

test("an interrupted turn is recorded as interrupted, not as a failure", async () => {
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  await p.emit("session.execution.interrupted", "s1")
  const events = perfEvents().filter((e) => e.model === "opencode/a-free")
  assert.deepEqual(events.map((e) => e.outcome), ["interrupted"])
})

test("a failed request is recorded with the kind of work it was", async () => {
  writeJSON("config.json", { maxSwitchesPerTurn: 6 })
  const p = await start({ models: [listed("opencode/a-free"), listed("opencode/b-free"), listed("opencode/c-free")], sessions: { s1: { model: ref("free/adaptive") } } })
  await p.prompt("s1")
  await p.emit("session.execution.started", "s1")
  const current = pickOf(p, "s1")
  const on = current ? `${current.providerID}/${current.id}` : "opencode/a-free"

  const adaptive = await p.retry("s1", { model: on, type: "provider.rate-limit", message: "Rate limit exceeded", status: 429 })
  assert.equal(adaptive.delay, 0, "a 15-minute wait is not waited out: the session moves on")
  const second = perfEvents().find((e) => e.outcome === "failure")
  assert.equal(second?.model, on)
  // The prompt was one word, so the work was classified as simple and general.
  assert.equal(second?.difficulty, "simple")
  assert.equal(second?.specialty, "general")
})

// ---------- stability and privacy ----------

test("when every free model is cooling down, none of them is used", async () => {
  const p = await start({ models: [listed("opencode/a-free")], sessions: { s1: {} } })
  await p.prompt("s1")
  // The only free model is spent: the error surfaces instead of going to a suspended model.
  assert.deepEqual(await p.retry("s1", { type: "provider.quota", message: "Free usage exceeded", status: 429 }), { retry: false })
  assert.match(logText(), /no alternative for s1; staying on opencode\/a-free/)

  const alone = await start({ models: [], sessions: { s2: {} } })
  await alone.prompt("s2")
  assert.equal(alone.calls.switches.length, 0)
  assert.match(logText(), /ERROR no free model available for s2/)

  // Waiting for the one that frees up first is a choice, not the default.
  writeJSON("config.json", { allCooling: "wait" })
  const waiting = await start({ models: [listed("opencode/a-free")], sessions: { s3: {} } })
  await waiting.prompt("s3")
  writeJSON("state.json", { cooldowns: { "opencode/a-free": { until: Date.now() + 60000, klass: "quota" } }, sessions: {} })
  await waiting.prompt("s3")
  assert.equal(pickOf(waiting, "s3")?.id, "a-free", "with nothing else left, the soonest one is chosen")
})

test("a paid model is never picked, whatever the ranking says", async () => {
  writeJSON("ranking.json", { models: [{ id: "openai/gpt" }, { id: "opencode/a-free" }] })
  const p = await start({ sessions: { s1: {} } })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "a-free", "the live free check drops the paid entry")
  assert.equal(p.calls.switches.filter((s) => s.model.providerID === "openai").length, 0)
})

test("a suspended or disabled model is never picked, even when the ranking names it", async () => {
  writeJSON("ranking.json", { models: [{ id: "opencode/suspended-free" }, { id: "opencode/off-free" }, { id: "opencode/b-free" }] })
  const p = await start({
    models: [
      listed("opencode/suspended-free", { status: "deprecated" }),
      listed("opencode/off-free", { enabled: false }),
      listed("opencode/b-free"),
    ],
    sessions: { s1: {} },
  })
  await p.prompt("s1")
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the suspended and disabled entries are not candidates")

  // With nothing else left, the error surfaces: a suspended model is not a fallback.
  writeJSON("state.json", { cooldowns: {}, sessions: {} })
  const alone = await start({
    models: [listed("opencode/suspended-free", { status: "deprecated" })],
    sessions: { s2: {} },
  })
  await alone.prompt("s2")
  assert.equal(alone.calls.switches.length, 0)
  assert.match(logText(), /ERROR no free model available for s2/)
})

// The boards a speciality cares about re-weight the order. A model is only ahead on the boards it is
// actually on, and a board it is missing from is not a zero.

// A ranking entry as the ranker writes it: a general score and what it did on each board.
const ranked = (id: string, score: number, sources: Record<string, number>) => ({
  id, score, reason: "test", sources: Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, { pct: v, value: v }])),
})

test("the work's speciality re-weights the boards the ranking already has", async () => {
  // Same general score, opposite strengths: one is better at the boards coding cares about.
  writeJSON("ranking.json", { models: [
    ranked("opencode/a-free", 0.5, { aa_coding: 0.9, arena_agent: 0.5 }),
    ranked("opencode/b-free", 0.5, { aa_coding: 0.1, arena_text: 0.99 }),
  ] })
  // A coding task, said with confidence: the model that codes well comes first.
  writeJSON("config.json", { maxSwitchesPerTurn: 6 })
  const coding = await start({ sessions: { s1: {} } })
  await coding.hooks.prompt?.({
    sessionID: "s1", messageID: "m", prompt: { text: "refactor this module's types and fix the failing unit test" }, delivery: "steer",
  } as unknown as SessionPrompt)
  assert.equal(pickOf(coding, "s1")?.id, "a-free", "the model that scores on the coding boards is picked for coding")

  // The same ranking, a research task: the other one comes first. The speciality is what changed.
  // A fresh session too: free/auto keeps the model a session already sits on, which is its own
  // documented behaviour, so the only thing that may differ here is the work.
  writeJSON("state.json", { cooldowns: {}, sessions: {} })
  const research = await start({ sessions: { s1: {} } })
  await research.hooks.prompt?.({
    sessionID: "s1", messageID: "m", prompt: { text: "research and compare these two approaches, analyse the state of the art and run a benchmark" }, delivery: "steer",
  } as unknown as SessionPrompt)
  assert.equal(pickOf(research, "s1")?.id, "b-free", "and the one that scores on the text boards is picked for writing")
})

test("a model with none of a speciality's boards keeps its general score", async () => {
  // Two models close overall: one is on none of the boards design weighs, the other is on the one
  // design weighs most. A board a model never sat is not a zero, so the first keeps its general
  // score rather than being punished for evidence it does not have.
  writeJSON("ranking.json", { models: [
    ranked("opencode/a-free", 0.9, { aa_intelligence: 0.99 }),
    ranked("opencode/b-free", 0.85, { arena_webdev: 0.95 }),
  ] })
  const p = await start({ sessions: { s1: {} } })
  await p.hooks.prompt?.({
    sessionID: "s1", messageID: "m", prompt: { text: "redesign the interface and layout of the panel, with careful typography and animation" }, delivery: "steer",
  } as unknown as SessionPrompt)
  assert.equal(pickOf(p, "s1")?.id, "b-free", "the model that is actually good at what the task is about")

  // The same ranking, no speciality worth acting on: the general score decides, and the order is
  // the ranking's own.
  writeJSON("state.json", { cooldowns: {}, sessions: {} })
  const plain = await start({ sessions: { s1: {} } })
  await plain.hooks.prompt?.({
    sessionID: "s1", messageID: "m", prompt: { text: "hello" }, delivery: "steer",
  } as unknown as SessionPrompt)
  assert.equal(pickOf(plain, "s1")?.id, "a-free", "the generally better model, when the work is nothing special")
})

test("a project may allow fewer providers than the rest", async () => {
  writeJSON("config.json", { projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } } })
  const private_ = await start({
    models: [listed("opencode/a-free"), listed("nvidia/b-free")],
    sessions: { s1: {} },
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  await private_.prompt("s1")
  assert.match(logText(), /project policy: providers nvidia minus opencode/)
  assert.equal(pickOf(private_, "s1")?.id, "b-free", "only the allowed provider is used here")

  // Elsewhere the base config stands.
  const p = await start({ models: [listed("opencode/a-free"), listed("nvidia/b-free")], sessions: { s2: {} } })
  await p.prompt("s2")
  assert.equal(pickOf(p, "s2")?.id, "a-free")
})

// The session's title is an auxiliary request: it carries the conversation to whatever model asks
// for it. On a project that may not use that provider, the title is built from the session's own
// first message instead, which costs no request at all. Verified against opencode 2.4.2: setting
// `result` on the title hook skips the model request.
test("a private project's title never goes to a provider its policy forbids", async () => {
  writeJSON("config.json", { projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } } })
  const p = await start({
    models: [listed("opencode/a-free"), listed("nvidia/b-free")],
    sessions: { s1: { model: ref("opencode/a-free") } },
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  const title = p.hooks.title
  assert.ok(title, "the title hook is registered")
  const e: SessionTitleHook = {
    sessionID: "s1",
    model: { providerID: "opencode" },
    messages: [{ role: "user", content: [{ type: "text", text: "How do I refactor the payment module's concurrency handling?" }] }],
  }
  await title?.(e)
  assert.equal(e.result, "How do I refactor the payment module's concurrency handling?", "the title comes from the session's own words")
  assert.match(logText(), /title s1: kept local, opencode is not allowed for this project/)

  // A provider the project may use is left to opencode, whatever its name.
  const allowed = p.hooks.title
  const other: SessionTitleHook = {
    sessionID: "s1",
    model: { providerID: "nvidia" },
    messages: [{ role: "user", content: [{ type: "text", text: "the same question" }] }],
  }
  await allowed?.(other)
  assert.equal(other.result, undefined, "nothing of the router's is set: opencode asks the model as usual")

  // Without a project policy, the same request is left alone.
  const plain = await start({ sessions: { s1: {} } })
  const free: SessionTitleHook = { sessionID: "s1", model: { providerID: "opencode" }, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
  await plain.hooks.title?.(free)
  assert.equal(free.result, undefined, "no policy, no interference")
})

// A compaction sends the whole conversation to a model. On a project that may not use that
// provider, the router builds a summary from the messages already in memory and skips the request.
test("a private project's compaction never goes to a provider its policy forbids", async () => {
  writeJSON("config.json", { projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } } })
  const p = await start({
    models: [listed("opencode/a-free"), listed("nvidia/b-free")],
    sessions: { s1: { model: ref("opencode/a-free") } },
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  const compaction = p.hooks.compaction
  assert.ok(compaction, "the compaction hook is registered")
  const e: SessionCompactionHook = {
    sessionID: "s1",
    model: { providerID: "opencode" },
    messages: [
      { role: "user", content: [{ type: "text", text: "How do I refactor the payment module?" }] },
      { role: "assistant", content: [{ type: "text", text: "Start with the concurrency boundary." }] },
    ],
  }
  await compaction?.(e)
  assert.equal(e.result?.summary, "user: How do I refactor the payment module?\nassistant: Start with the concurrency boundary.",
    "the summary comes from the conversation already in memory")
  assert.match(logText(), /compaction s1: kept local, opencode is not allowed for this project/)

  // A provider the project may use is left to opencode.
  const other: SessionCompactionHook = {
    sessionID: "s1",
    model: { providerID: "nvidia" },
    messages: [{ role: "user", content: [{ type: "text", text: "the same question" }] }],
  }
  await compaction?.(other)
  assert.equal(other.result, undefined, "nothing of the router's is set")

  // Without a project policy, the same request is left alone.
  const plain = await start({ sessions: { s1: {} } })
  const free: SessionCompactionHook = { sessionID: "s1", model: { providerID: "opencode" }, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] }
  await plain.hooks.compaction?.(free)
  assert.equal(free.result, undefined, "no policy, no interference")
})

test("a compaction the router asks for is refused before it leaves for a forbidden provider", async () => {
  writeJSON("config.json", {
    minContext: 1,
    projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } },
    compact: { enabled: true },
  })
  const small = { limit: { context: 1000, output: 100 } }
  const p = await start({
    models: [listed("opencode/a-free", small), listed("nvidia/b-free", small)],
    // The session is on the router's old pick, whose provider the project now forbids: still ours
    // to route, but not a model its conversation may be compacted on.
    sessions: { s1: { model: ref("opencode/a-free"), metadata: { freeRouter: { pick: "opencode/a-free" } } } },
    context: () => [{ role: "assistant", tokens: { input: 50_000 } }],
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  await p.prompt("s1")
  assert.deepEqual(p.calls.compactions, [], "no compaction was asked for on a forbidden provider")
  assert.match(logText(), /compaction of s1 skipped: opencode is not allowed for this project/)
})

test("a context error on a forbidden model is left to opencode, not compacted by the router", async () => {
  writeJSON("config.json", {
    minContext: 1,
    projects: { "/srv/private": { excludeProviders: ["opencode"], allowProviders: ["nvidia"] } },
    compact: { enabled: true },
  })
  const small = { limit: { context: 1000, output: 100 } }
  const p = await start({
    models: [listed("opencode/a-free", small), listed("nvidia/b-free", small)],
    sessions: { s1: { model: ref("opencode/a-free"), metadata: { freeRouter: { pick: "opencode/a-free" } } } },
    context: () => [{ role: "assistant", tokens: { input: 150_000 } }],
    location: { directory: "/srv/private/api", project: { id: "p1", directory: "/srv/private" } },
  })
  const overflow = {
    model: "opencode/a-free",
    type: "provider.invalid-request",
    status: 400,
    message: "This model's maximum context length is 131072 tokens. However, you requested about 150000 tokens.",
  }
  assert.deepEqual(await p.retry("s1", overflow), { retry: true, delay: 900_000 },
    "opencode's own compaction and retry are kept")
  assert.deepEqual(p.calls.compactions, [], "the router asks for no compaction of its own")
  assert.match(logText(), /no free model takes 150000 tokens; opencode compacts and retries/)
})

test("a session that cannot be read is not routed, and the failure is only logged", async () => {
  const p = await start({ deleted: ["gone"], sessions: { gone: { model: ref("opencode/a-free") } } })
  assert.deepEqual(await p.retry("gone", { model: "opencode/a-free" }), { retry: true, delay: 900_000 })
  assert.match(logText(), /retry hook failed gone: no session gone/)
  assert.equal(readState().sessions.gone, undefined, "and no pick is recorded for it")
})
