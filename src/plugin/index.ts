// Routes every opencode session onto the best free model it can reach, and moves it on when that one runs out.
import fs from "node:fs"
import { classifyTask } from "../adaptive.mts"
import type { Difficulty } from "../adaptive.mts"
import { dynamicScore } from "../scoring.mts"
import { recordPerformance, loadPerformance } from "../performance.mts"
import {
  contextSize,
  canTake,
  loadLearned,
  saveLearned,
  largestWindow,
} from "../tokens.mts"
import type { Learned } from "../tokens.mts"
import { assignAgents, agentOptions, agentId, isSubagent, hasModel, roleOf, spreadSibling } from "../agents.mts"
import type { AgentLike } from "../agents.mts"
import { mayStart, pruneInflight } from "../autonomy.mts"
import { localSummary, localTitle } from "../tokens.mts"
import { specialtyScore, useSpecialty, weightsFor } from "../specialty.mts"
import type { Inflight } from "../autonomy.mts"
import { digest, findLoop, loopNotice, loopsFor, mayIntervene, observe, withResult } from "../loops.mts"
import type { LoopCall, LoopFinding } from "../loops.mts"
import { GenerationLoopManager } from "../generation-loops.mts"
import { observe as observeQuota, verdict as quotaVerdict, holdUntil as quotaHold, describe as describeQuota, prune as pruneQuota } from "../quota.mts"
import type { QuotaRecord } from "../quota.mts"
import type { Headers as HeaderReader } from "../quota.mts"

type RouteMode = "general" | "nixbench" | "quality" | "efficient" | "adaptive"

function virtualMode(id: string): RouteMode {
  switch (id) {
    case "free/nix": return "nixbench"
    case "free/quality": return "quality"
    case "free/efficient": return "efficient"
    case "free/adaptive": return "adaptive"
    default: return "general"
  }
}
import path from "node:path"
import { spawn } from "node:child_process"
import type { Plugin } from "@opencode/plugin"
import type { SessionPrompt, SessionRetry } from "@opencode/plugin/promise/session"
import {
  DIR,
  isVirtual,
  readJSON,
  writeJSONAtomic,
  loadConfig,
  loadPins,
  decodeModel,
  decodeState,
  mergeState,
  projectConfig,
  rankedIds,
  orderCandidates,
  pick,
  classifyFailure,
  coolingUntil,
  split,
  list,
  asObject,
  optString,
  optNumber,
  errorText,
} from "../lib.mts"
import type { Config, Failover, ModelInfo, State, TooLarge } from "../lib.mts"

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }

// What the router reads of a session.
export interface SessionLike {
  model?: { providerID: string; id: string } | undefined
  parentID?: string | undefined
  fork?: { sessionID: string } | undefined
  metadata?: { [key: string]: Json } | undefined
}

interface Registration {
  dispose(): Promise<void>
}

// The part of opencode's plugin context the router uses. Tests pass a fake; opencode's own context
// has to fit it too, which `satisfies Plugin.Plugin` at the end of this file checks.
export interface RouterContext {
  model: {
    list(): Promise<{ data: unknown[] }>
    default(): Promise<{ data: { providerID: string; id: string } | null }>
  }
  session: {
    get(input: { sessionID: string }): Promise<SessionLike>
    switchModel(input: { sessionID: string; model: { providerID: string; id: string } }): Promise<void>
    update(input: { sessionID: string; metadata: { [key: string]: Json } }): Promise<void>
    // The messages of a session, with the token counts opencode recorded for them.
    context(input: { sessionID: string }): Promise<readonly unknown[]>
    // OpenCode's own compaction: the session is summarized at the next step boundary.
    compact(input: { sessionID: string }): Promise<unknown>
    // A message of the router's own, which opencode delivers to the session as it would a user's.
    synthetic?(input: { sessionID: string; text: string }): Promise<unknown>
    // Real usage per model over a time range, when opencode keeps it.
    stats?(input: { from?: { from?: number; to?: number } | undefined }): Promise<{ models?: readonly unknown[] }>
    hook: {
      (name: "prompt", callback: (e: SessionPrompt) => Promise<void> | void): Promise<Registration>
      (name: "retry", callback: (e: SessionRetry) => Promise<void> | void): Promise<Registration>
      (name: "context", callback: (e: SessionContextHook) => Promise<void> | void): Promise<Registration>
      // The session's title, which opencode asks a model for after a turn. Setting `result` hands
      // it a title and skips the request (verified against opencode 2.4.2), which is how a private
      // project keeps its conversation off a provider its policy does not allow.
      (name: "title", callback: (e: SessionTitleHook) => Promise<void> | void): Promise<Registration>
      // The session's compaction, which carries the whole conversation to a model. Setting `result`
      // hands opencode a summary and skips the request, which is how a private project keeps its
      // conversation off a provider its policy does not allow.
      (name: "compaction", callback: (e: SessionCompactionHook) => Promise<void> | void): Promise<Registration>
      // Every provider request and its answer: the only honest measure of a model's own time.
      (name: "http.request", callback: (e: SessionHttpRequest) => Promise<void> | void): Promise<Registration>
      (name: "http.response", callback: (e: SessionHttpResponse) => Promise<void> | void): Promise<Registration>
    }
  }
  // Where the router runs, and which project that is.
  location?: {
    directory?: string | undefined
    project?: { id?: string | undefined; directory?: string | undefined } | undefined
  } | undefined
  // The agents of this install, when opencode exposes them. The router gives subagents without a
  // model of their own one of its free models; it never touches an agent that has one, and never a
  // primary agent. OpenCode types its own editor; the router declares the small part it reads, so
  // its transform stays generic and the two types never have to be spelled against each other.
  agent?: {
    // opencode answers with its own agent list; `data` holds them.
    list(): Promise<{ data?: readonly AgentLike[] }>
    transform(callback: (editor: {
      list(): readonly AgentLike[]
      update(id: unknown, update: (agent: AgentLike) => void): void
    }) => void): Promise<Registration>
    reload(): Promise<void>
  } | undefined
  event: {
    subscribe(options: { signal: AbortSignal }): AsyncIterable<{ type: string; data?: unknown }>
  }
}

// The assembled request opencode is about to send: what the session carries right now.
export interface SessionContextHook {
  sessionID?: string
  agent?: string
  model?: { providerID: string; id: string }
  system?: readonly unknown[]
  messages?: readonly unknown[]
}

// The session's title, which opencode asks a model for once a turn is over. Setting `result` hands
// it a title and skips the request.
export interface SessionTitleHook {
  sessionID?: string
  agent?: string
  model?: { providerID?: string } | undefined
  system?: readonly unknown[]
  messages?: readonly unknown[]
  result?: string
}

// A compaction of the session, which sends the whole conversation to a model. Setting `result`
// replaces it with a summary built here and skips the request.
export interface SessionCompactionHook {
  sessionID?: string
  agent?: string
  model?: { providerID?: string } | undefined
  system?: readonly unknown[]
  messages?: readonly unknown[]
  result?: { summary: string } | undefined
}

// A provider request on its way out, and its answer on the way back. The router reads nothing of
// either: only the time between the two — and the quota headers the provider volunteers, which are
// numbers about its own window and nothing about the request.
export interface SessionHttpRequest {
  sessionID?: string | undefined
  kind?: string | undefined
  request: Request
}

export interface SessionHttpResponse {
  sessionID?: string | undefined
  kind?: string | undefined
  // The model the answer came from, so the provider whose window it describes is known.
  model?: { providerID?: string | undefined } | undefined
  request: Request
  response: Response
}

// Per-session bookkeeping for the execution that is running. `attemptAtSwitch`: opencode's attempt
// counter never restarts within an execution (its first failure is attempt 2), so failures are
// counted from the attempt of the last switch. `left`: models this execution already switched away
// from (or free/auto, once picked for), with how many retries a request still on one has been given.
// `chain`: retry handling runs one at a time per session.
interface Turn {
  // The route mode of the last prompt: what the loop protection reads before it hashes anything.
  mode?: RouteMode | undefined
  difficulty?: Difficulty | undefined
  // How hard the work was classified as, turn after turn: a session's work never gets easier.
  previous?: Difficulty | undefined
  specialty?: string | undefined
  // How sure that classification is: a guess does not re-order the candidates.
  specialtyConfidence?: number | undefined
  // When this turn started, for measuring what it waited on.
  at?: number | undefined
  // How often a model failed on this execution.
  failures: number
  activeModel?: string | undefined
  modelStartedAt?: number | undefined
  busy: boolean
  switches: number
  attemptAtSwitch: number
  left: Map<string, number>
  chain: Promise<void>
}

interface TurnBook {
  of(sid: string): Turn
  begin(sid: string): void
  drop(sid: string): void
  idleAll(): void
}

interface Chooser {
  choose(sid: string, ask?: Ask): Promise<Choice>
  setSticky(sid: string, id: string): void
}

const STATE = path.join(DIR, "state.json")
const RANKING = path.join(DIR, "ranking.json")
const NIXBENCH_RANKING = path.join(DIR, "nixbench-ranking.json")
const NIXBENCH_URL = process.env.FREE_ROUTER_NIXBENCH_URL || "https://raw.githubusercontent.com/adstudiosdev-collab/FreeCode-RH/main/data/nixbench-ranking.json"
const LOG = path.join(DIR, "router.log")
const LIVE_TTL = 5 * 60e3
const NIXBENCH_TTL = 6 * 3600e3

// The log is created 0600, but one from an older install or a rotation keeps the mode it had.
function secureLog() {
  for (const f of [LOG, `${LOG}.1`]) {
    try {
      fs.chmodSync(f, 0o600)
    } catch {
      // not there, or not ours to change
    }
  }
}

function log(msg: string) {
  try {
    const st = fs.statSync(LOG, { throwIfNoEntry: false })
    if (st && st.size > 1 << 20) {
      fs.renameSync(LOG, `${LOG}.1`)
      secureLog()
    }
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`, { mode: 0o600 })
  } catch {
    // a log that cannot be written is not worth crashing over
  }
}

const readState = () => decodeState(readJSON(STATE))

// Merge-on-write: other opencode processes share state.json.
function update(fn: (mine: State) => void) {
  const mine: State = { cooldowns: {}, sessions: {} }
  fn(mine)
  writeJSONAtomic(STATE, mergeState(readState(), mine))
}

function which(bin: string) {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, bin)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {
      // not this directory
    }
  }
  return undefined
}

// Re-rank in the background when ranking.json is missing or stale. process.execPath is the
// opencode binary here, so run rank.mts with node (or bun) from PATH. One run at a time via a
// lock file; a lock older than 10 minutes is treated as abandoned.
async function maybeRefresh(cfg: Config, ctx: RouterContext) {
  if (process.env.FREE_ROUTER_RANKING) return
  const st = fs.statSync(RANKING, { throwIfNoEntry: false })
  if (st && Date.now() - st.mtimeMs < cfg.refreshHours * 3600e3) return
  const catalog = await ctx.model.list()
  if (!catalog.data.length) return
  const lock = path.join(DIR, "rank.lock")
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx" })
  } catch {
    const l = fs.statSync(lock, { throwIfNoEntry: false })
    if (l && Date.now() - l.mtimeMs < 10 * 60e3) return
    fs.writeFileSync(lock, String(process.pid))
  }
  const runtime = which("node") ?? which("bun")
  if (!runtime) {
    fs.rmSync(lock, { force: true })
    log("WARN ranking is stale but neither node nor bun is on PATH; run rank.mts manually")
    return
  }
  const out = fs.openSync(LOG, "a", 0o600)
  const child = spawn(runtime, [path.join(DIR, "rank.mts"), "--quiet", "--catalog-stdin", "--lock", lock], {
    detached: true,
    stdio: ["pipe", out, out],
    env: { ...process.env, FREE_ROUTER_DIR: DIR },
  })
  child.stdin?.on("error", () => {})
  child.stdin?.end(JSON.stringify({ data: catalog.data }))
  child.unref()
  fs.closeSync(out)
  log(`refreshing ranking in the background (pid ${child.pid})`)
}

// The ids that are live, free right now and eligible, best first, with the models behind them.
// Both inputs are cached: the ranking file until its mtime moves, opencode's model list for
// LIVE_TTL. The runtime free check guards a ranking that has gone stale.
interface Candidates {
  ids: string[]
  models: Map<string, ModelInfo>
}

function createCandidates(ctx: RouterContext, cfg: Config) {
  let ranking = { mtime: 0, ids: new Array<string>() }
  let live = { at: 0, models: new Array<ModelInfo>() }

  function getRanking() {
    const st = fs.statSync(RANKING, { throwIfNoEntry: false })
    if (st && st.mtimeMs !== ranking.mtime) ranking = { mtime: st.mtimeMs, ids: rankedIds(readJSON(RANKING)) }
    return ranking.ids
  }

  async function getLive() {
    if (Date.now() - live.at < LIVE_TTL && live.models.length) return live.models
    live = { at: Date.now(), models: list((await ctx.model.list()).data, decodeModel) }
    return live.models
  }

  async function getNixbenchRanking() {
    const st = fs.statSync(NIXBENCH_RANKING, { throwIfNoEntry: false })
    const cached = asObject(readJSON(NIXBENCH_RANKING))
    const hasCatalog = typeof asObject(cached.catalog).retrievedAt === "string"
    if (!st || !hasCatalog || Date.now() - st.mtimeMs >= NIXBENCH_TTL) {
      try {
        const response = await fetch(NIXBENCH_URL, { signal: AbortSignal.timeout(15_000) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data: unknown = await response.json()
        const document = asObject(data)
        if (document.schemaVersion !== 1 || typeof asObject(document.catalog).retrievedAt !== "string") {
          throw new Error("invalid NixBench ranking document")
        }
        writeJSONAtomic(NIXBENCH_RANKING, data)
      } catch (e) {
        log(`WARN NixBench ranking refresh failed: ${errorText(e).slice(0, 180)}`)
      }
    }
    return rankedIds(readJSON(NIXBENCH_RANKING))
  }

  return async (mode: RouteMode = "general"): Promise<Candidates> => {
    const ranked = mode === "nixbench" ? await getNixbenchRanking() : getRanking()
    const models = await getLive()
    const ordered = orderCandidates(ranked, models, cfg, loadPins())
    const ids = mode === "nixbench" ? ordered.filter((id) => ranked.includes(id)) : ordered
    const byId = new Map<string, ModelInfo>()
    for (const m of models) byId.set(`${m.providerID}/${m.id}`, m)
    return { ids, models: byId }
  }
}

// The answer of a choice: the model, or why there is none.
interface Choice {
  id?: string | undefined
  reason?: "none" | "cooling" | "tooLarge" | undefined
  // The largest window among the candidates, when none of them fits the session.
  window?: number | undefined
}

// A model that is only a little better does not replace the one a session already runs on.
const HYSTERESIS = 0.04

// The model a session sticks to, and the one to move it to.
// What a choice is being made for.
interface Ask {
  // Models this choice may not be.
  exclude?: string[] | undefined
  mode?: RouteMode | undefined
  difficulty?: Difficulty | undefined
  // How big the session is, so a model that cannot hold it is not a candidate.
  need?: number | undefined
  // What kind of work it is, when the router knows: the boards it is measured on are weighted for it.
  specialty?: string | undefined
  // How sure that classification is. A guess does not re-order anything.
  confidence?: number | undefined
}

function createChooser(candidates: (mode?: RouteMode) => Promise<Candidates>, cfg: Config, learned: () => Learned) {
  async function choose(sid: string, ask: Ask = {}): Promise<Choice> {
    const { exclude = [], mode = "general", difficulty = "medium", need = 0, specialty, confidence } = ask
    const state = readState()
    const { ids: ordered, models } = await candidates(mode)
    const sticky = state.sessions[sid]?.model
    const limits = learned()

    // A session that no model can hold is not sent to any of them.
    const fitting = need > 0
      ? ordered.filter((id) => canTake(models.get(id), limits, id, need, cfg.contextHeadroom).ok)
      : ordered
    if (!fitting.length && ordered.length) {
      return { reason: "tooLarge", window: largestWindow(ordered, models, limits) }
    }

    // The boards a speciality cares about re-weight the order, in every mode that re-orders at
      // all. With no confident speciality the order is left exactly as the ranking had it.
      const bySpecialty = useSpecialty(specialty, confidence)
        ? weightsFor(specialty ?? "general", cfg.specialties)
        : undefined
      if (bySpecialty || mode === "adaptive" || mode === "quality" || mode === "efficient") {
      const metrics = loadPerformance()
      const ranking = asObject(readJSON(RANKING))
      const scores = new Map<string, number>()
      // The same boards again, weighted for the work at hand. A model with none of them keeps its
      // general score: a missing board is not a zero.
      const boards = new Map<string, Record<string, { pct: number }>>()

      for (const item of list(ranking.models, x => asObject(x))) {
        if (typeof item.id !== "string" || typeof item.score !== "number") continue
        scores.set(item.id, item.score)
        if (bySpecialty) boards.set(item.id, item.sources as Record<string, { pct: number }>)
      }

      const quality = (id: string) => {
        if (!bySpecialty) return scores.get(id) ?? 0.25
        return specialtyScore(boards.get(id), bySpecialty) ?? scores.get(id) ?? 0.25
      }
      const value = (id: string) =>
        dynamicScore(quality(id), metrics.get(id), mode, difficulty, id === sticky)
      fitting.sort((a, b) => value(b) - value(a))
      // A session keeps its model unless another one is clearly better.
      const best = fitting[0]
      if (sticky && best && best !== sticky && fitting.includes(sticky) && value(best) - value(sticky) < HYSTERESIS) {
        fitting.splice(fitting.indexOf(best), 1)
        fitting.unshift(sticky)
      }
    }

    if ((mode === "general" || mode === "nixbench") && !exclude.length && sticky && fitting.includes(sticky) && !coolingUntil(state, sticky)) {
      return { id: sticky }
    }
    const p = pick(fitting, state, exclude)
    if (p?.allCooling) {
      log("WARN all eligible free models are cooling down; stopping selection")
      if (cfg.allCooling === "wait") return { id: p.id, reason: "cooling" }
      return { reason: "cooling" }
    }
    return { id: p?.id }
  }

  const setSticky = (sid: string, id: string) =>
    update((s) => {
      s.sessions[sid] = { model: id, at: Date.now() }
    })

  return { choose, setSticky }
}

function createTurnBook(): TurnBook {
  const turns = new Map<string, Turn>()
  const fresh = (): Turn => ({ failures: 0, busy: false, switches: 0, attemptAtSwitch: 1, left: new Map(), chain: Promise.resolve() })
  const of = (sid: string) => {
    let t = turns.get(sid)
    if (!t) turns.set(sid, (t = fresh()))
    return t
  }
  return {
    of,
    // Each execution, a queued one included, gets a fresh switch budget.
    begin: (sid) => {
      const t = of(sid)
      Object.assign(t, { busy: true, switches: 0, attemptAtSwitch: 1, at: Date.now() })
      t.left.clear()
    },
    drop: (sid) => void turns.delete(sid),
    idleAll: () => {
      for (const t of turns.values()) t.busy = false
    },
  }
}

const idOf = (m: { providerID: string; id: string }) => `${m.providerID}/${m.id}`
const toRef = (id: string) => {
  const { providerID, modelID } = split(id)
  return { providerID, id: modelID }
}
const isFreeAuto = (id: string) => isVirtual(split(id))

// The pick kept in the session's own metadata, which outlives the sticky record in state.json.
const metaPick = (info: SessionLike) => optString(asObject(asObject(info.metadata).freeRouter).pick)

// Which model a session is on and which it is routed to; the two places the pick is kept.
function createSessions(ctx: RouterContext, chooser: Chooser, candidates: (mode?: RouteMode) => Promise<Candidates>) {
  const stickyOf = (sid: string) => readState().sessions[sid]?.model
  const info = (sid: string) => ctx.session.get({ sessionID: sid })
  const routeMode = (value: SessionLike): RouteMode => ((): RouteMode => {
    const mode = asObject(asObject(value.metadata).freeRouter).mode
    if (mode === "nixbench" || mode === "quality" ||
        mode === "efficient" || mode === "adaptive") return mode
    return "general"
  })()

  // The model a session runs on: its own, else opencode's default.
  async function effectiveModel(info: SessionLike) {
    if (info.model) return idOf(info.model)
    const d = (await ctx.model.default()).data
    return d ? idOf(d) : undefined
  }

  // A deleted parent or fork source is nobody's pick.
  async function originOnPick(origin: string, model: string) {
    if (stickyOf(origin) === model) return true
    try {
      return metaPick(await info(origin)) === model
    } catch (e) {
      log(`session ${origin} lookup failed: ${errorText(e).slice(0, 200)}`)
      return false
    }
  }

  // Whether `model` is the pick of this session's router: its sticky record, else the pick kept in
  // its metadata, else (a child or fork) the pick of the session it came from. A model the user chose
  // with /model differs from the pick, so routing ends there.
  async function onPick(sid: string, model: string, known?: SessionLike) {
    if (stickyOf(sid) === model) return true
    const own = known ?? (await info(sid))
    if (metaPick(own) === model) return true
    for (const origin of [own.parentID, own.fork?.sessionID]) {
      if (origin && (await originOnPick(origin, model))) return true
    }
    return false
  }

  // A child session running one of the router's free models is ours to keep working: the subagent
  // that created it was given that model by the router, or inherited one from its parent. A model
  // the user chose with /model in a session of their own still ends routing, because a session
  // with no parent is never one of these.
  async function childOnPool(sid: string, model: string) {
    let own: SessionLike | undefined
    try {
      own = await info(sid)
    } catch {
      return false
    }
    if (!own.parentID) return false
    const { ids } = await candidates("general")
    return ids.includes(model)
  }

  // Move the session to `id` and remember it in both places the pick is kept. A session already on
  // `id` is not switched again: every switch is a line in its history.
  async function switchTo(sid: string, id: string, known?: SessionLike, mode: RouteMode = "general") {
    const current = known ?? (await info(sid))
    if (!current.model || idOf(current.model) !== id) await ctx.session.switchModel({ sessionID: sid, model: toRef(id) })
    chooser.setSticky(sid, id)
    const freeRouter = mode !== "general" ? { pick: id, mode } : { pick: id }
    if (metaPick(current) !== id || routeMode(current) !== mode) await ctx.session.update({ sessionID: sid, metadata: { ...current.metadata, freeRouter } })
  }

  // A notice to the session itself: opencode's own synthetic message. Optional in the context, so
  // an install without it simply cannot be told anything.
  async function synthetic(sid: string, text: string) {
    if (!ctx.session.synthetic) return false
    await ctx.session.synthetic({ sessionID: sid, text })
    return true
  }

  return { stickyOf, info, effectiveModel, onPick, childOnPool, switchTo, routeMode, synthetic }
}

type Sessions = ReturnType<typeof createSessions>

// How big each session is, and when it was last compacted.
function createSizes(ctx: RouterContext, cfg: Config, onCompact?: (sid: string, ms: number) => void) {
  const sizes = new Map<string, { tokens: number; messages: number; at: number }>()
  const compactedAt = new Map<string, number>()

  // How big a session is: what opencode recorded for its last request, or an estimate of the
  // messages it would send. `tokens` is the size, `messages` how many there are.
  async function of(sid: string, force = false): Promise<{ tokens: number; messages: number }> {
    const cached = sizes.get(sid)
    if (!force && cached && Date.now() - cached.at < SIZE_TTL) return { tokens: cached.tokens, messages: cached.messages }
    try {
      const size = contextSize((await ctx.session.context({ sessionID: sid })) ?? [])
      sizes.set(sid, { tokens: size.tokens, messages: size.messages, at: Date.now() })
      return { tokens: size.tokens, messages: size.messages }
    } catch (e) {
      log(`WARN size of session ${sid} unknown: ${errorText(e).slice(0, 120)}`)
      return { tokens: cached?.tokens ?? 0, messages: cached?.messages ?? 0 }
    }
  }

  const remember = (sid: string, tokens: number) => sizes.set(sid, { tokens, messages: 0, at: Date.now() })
  const forget = (sid: string) => sizes.delete(sid)

  // Ask opencode for its own compaction of the session. It summarizes at the next step
  // boundary, so it costs one request and frees the room the next turn needs. A compaction sends
  // the conversation to a model, so a project whose policy forbids that model's provider does not
  // ask for one: the request fails fast instead of leaving the machine.
  async function compact(sid: string, why: string, model?: string) {
    if (!cfg.compact.enabled) return false
    if (model && auxForbidden(split(model).providerID, cfg)) {
      log(`WARN compaction of ${sid} skipped: ${split(model).providerID} is not allowed for this project`)
      return false
    }
    const last = compactedAt.get(sid) ?? 0
    if (Date.now() - last < cfg.compact.cooldownMinutes * 60e3) return false
    compactedAt.set(sid, Date.now())
    const asked = Date.now()
    try {
      await ctx.session.compact({ sessionID: sid })
      // The router asked, so the request it costs is the router's own overhead: the model's time
      // is measured on the session's own requests, and this one is not the session's work.
      onCompact?.(sid, Date.now() - asked)
      log(`compact ${sid}: ${why}`)
      return true
    } catch (e) {
      compactedAt.delete(sid)
      log(`WARN compaction of ${sid} failed: ${errorText(e).slice(0, 160)}`)
      return false
    }
  }

  return { of, remember, forget, compact }
}

type Sizes = ReturnType<typeof createSizes>

// How long a session's size is trusted before it is read again.
const SIZE_TTL = 5000

// Subagents run in child sessions and inherit the parent's model when none is configured, so they
// all share the parent's provider and its quota. The router gives every subagent without a model
// one of its own free models, spread over the providers, and refreshes the assignment when the
// ranking moves or the cooldowns change.
function createSubagents(ctx: RouterContext, cfg: Config, candidates: (mode?: RouteMode) => Promise<Candidates>) {
  const domain = ctx.agent
  if (!cfg.agents.enabled || !domain) return undefined
  const api: NonNullable<RouterContext["agent"]> = domain
  let applied = new Map<string, string>()
  let at = 0

  // Ids that are neither cooling down nor too small to be worth a subagent's work.
  async function pool() {
    const { ids } = await candidates("general")
    const state = readState()
    return ids.filter((id) => !coolingUntil(state, id))
  }

  async function refresh(reason: string) {
    const agents = (await api.list()).data ?? []
    const next = assignAgents(await pool(), agents, agentOptions(cfg))
    if (!next.size) return
    const moved = [...next].some(([id, model]) => applied.get(id) !== model)
    if (!moved && Date.now() - at < cfg.agents.refreshMinutes * 60e3) return
    applied = next
    at = Date.now()
    try {
      const registration = await api.transform((editor) => {
        for (const agent of editor.list()) {
          const model = next.get(agentId(agent))
          if (model === undefined || !isSubagent(agent) || hasModel(agent)) continue
          editor.update(agentId(agent), (draft) => {
            draft.model = toRef(model)
          })
        }
      })
      await api.reload()
      const roles = [...next].map(([id, model]) => `${id}=${model}${roleOf(cfg.agents.roles, id) ? ` (${roleOf(cfg.agents.roles, id)})` : ""}`)
      log(`subagents: ${roles.join(", ")} [${reason}]`)
      return registration
    } catch (e) {
      log(`WARN subagent models not updated: ${errorText(e).slice(0, 160)}`)
      return undefined
    }
  }

  return { refresh }
}

// opencode's own retry keeps the model for the whole execution, so a failover switches the session's
// model and tells opencode to retry right away on the new one.
function createFailover(cfg: Config, chooser: Chooser, sessions: Sessions) {
  return async function failover(e: SessionRetry, t: Turn, from: string, c: Failover, message: string) {
    const sid = e.sessionID
    t.failures++
    recordPerformance({
      model: from,
      outcome: c.klass === "quota" ? "quota" : "failure",
      difficulty: t.difficulty,
      specialty: t.specialty,
    })

    const coolKey = c.scope === "provider" ? `${from.split("/")[0]}/*` : from
    update((s) => {
      s.cooldowns[coolKey] = { until: Date.now() + c.cooldownMs, klass: c.klass, reason: message.slice(0, 200) }
    })
    // Whatever stops the switch from here on, the error surfaces now instead of opencode's own wait.
    e.decision = { retry: false }
    if (t.switches >= cfg.maxSwitchesPerTurn) {
      log(`give up ${sid}: already switched ${t.switches} times this turn; leaving ${from} (${c.klass})`)
      return
    }
    const info = await sessions.info(sid)
    const mode = sessions.routeMode(info)
    t.mode = mode
    const to = await chooser.choose(sid, { exclude: [from], mode, difficulty: t.difficulty, specialty: t.specialty, confidence: t.specialtyConfidence })
    if (!to.id) {
      log(`no alternative for ${sid}; staying on ${from} (${c.klass})`)
      return
    }
    // The budget is spent and `from` marked left before the switch, so one that stops half-way counts.
    // With autoContinue off nothing may retry on the old model mid-turn: the next message uses the new one.
    t.switches++
    t.attemptAtSwitch = e.attempt
    t.left.set(from, cfg.autoContinue ? 0 : 1)
    // A model the session comes back to is a pick again, not one it has left.
    t.left.delete(to.id)
    await sessions.switchTo(sid, to.id, info, mode)

    t.activeModel = to.id
    t.modelStartedAt = Date.now()
    log(`failover ${sid}: ${from} -> ${to.id} (${c.klass}: ${message.slice(0, 160)})`)
    if (cfg.autoContinue) e.decision = { retry: true, delay: 0 }
    else log(`switched ${sid} to ${to.id}; autoContinue off, next message will use it`)
  }
}

// A model's own time, kept apart from the time its tools take. A provider request is in flight
// from the moment opencode sends it to the moment its answer is complete, and nothing a tool does
// happens in between; whatever is left of a turn was the tools.
//
// "Complete" is not "headers": opencode's `http.response` hook fires when the response *headers*
// arrive, which for a streamed answer is most of the way through the model's own time. Verified
// against a slow local stream: the hook fired ~60 ms after the request went out while the body
// kept arriving for another second. Stopping the clock there would call a slow model fast and
// misroute every later choice.
//
// The body itself is NOT read. Reading `e.response.body` consumes the stream opencode still needs:
// verified experimentally — a plugin that read it locked the stream, opencode reported
// `ERR_INVALID_STATE: ReadableStream is locked`, retried the request repeatedly and never produced
// an answer. So the clock is stopped from the outside instead: opencode announces the end of a
// step's generation (`session.step.streamed`) with the turn's own events, and a request still open
// when its turn ends is settled then with what it had cost.
function createTiming() {
  const inflight = new Map<Request, InflightRequest>()
  const total = new Map<string, number>()
  // The turn's phases that are not the model and not the tools. Kept per session and settled when
  // the turn ends, exactly like the model's own time.
  //
  // `waiting`  — the session sat idle while the router waited for something it does not measure
  //              elsewhere: an auxiliary call, a background job, a lock. The time between a
  //              request going out and the answer coming back is already counted above, so this
  //              is only what happens in between requests.
  // `retries`  — the delay opencode would have imposed before retrying, spent while the router
  //              was deciding. A provider that answers after its own wait is slow, not the model.
  // `compacting` — the compaction the router asked for: it costs one model request on the next
  //              step boundary, and that request is not this session's work.
  // `children` — the part of a subagent child session's run that fell inside this (parent)
  //              session's own turn: the turn waited on the child, its model did not run.
  const waiting = new Map<string, number>()
  const retries = new Map<string, number>()
  const compacting = new Map<string, number>()
  const children = new Map<string, number>()

  // Add time to a phase, creating it if this is the first contribution.
  const add = (map: Map<string, number>, sid: string, ms: number) => {
    if (!sid || !Number.isFinite(ms) || ms <= 0) return
    map.set(sid, (map.get(sid) ?? 0) + ms)
  }

  // An answer that has not been counted yet. It is counted at most once: when the step says its
  // generation is over, or when its turn ends if that never comes.
  interface Count { sid: string; at: number; counted: boolean }

  // A request in flight, and where it came from. It is a `Count` not yet counted: it moves whole
  // from "sent" to "waiting for the step to say it is done", so the two maps share one shape.
  interface InflightRequest extends Count { kind?: string | undefined }

  // The answers whose generation was still running. They are counted the moment opencode says the
  // step is done streaming; one whose turn ends first is counted then, with what it had cost by
  // then. Both paths mark the record, so an answer is never counted twice.
  const streaming = new Map<string, Count[]>()

  const count = (rec: Count, now = Date.now()) => {
    if (rec.counted) return
    rec.counted = true
    // A measured answer is at least a millisecond deep: dropping the fastest one as if it had
    // never been measured would lose exactly the sample a fast model is made of.
    const took = Math.max(1, now - rec.at)
    total.set(rec.sid, (total.get(rec.sid) ?? 0) + took)
  }

  // The model's own time, since it started on this session. Titles, summaries and other auxiliary
  // requests are left out: they are not the session's work. Only the start of a request is
  // recorded here; the clock is stopped by `streamed` below, when the answer is complete.
  const started = (e: SessionHttpRequest) => {
    if (!e.sessionID) return
    if (e.kind !== undefined && e.kind !== "primary") return
    // A request that goes out after a retry waited for whatever opencode was waiting for: that
    // wait is measured as the time it actually took, so a turn stays the sum of its parts. A
    // declared delay is not elapsed time and can be longer than the whole turn.
    const waited = retryWait.get(e.sessionID)
    if (waited !== undefined) {
      retryWait.delete(e.sessionID)
      add(retries, e.sessionID, Date.now() - waited)
    }
    inflight.set(e.request, { sid: e.sessionID, at: Date.now(), kind: e.kind, counted: false })
  }

  // opencode is about to retry this session: the wait starts here, and ends when a request of that
  // session actually goes out again.
  const retryWait = new Map<string, number>()

  // The answer's headers arrived. That is NOT the end of it: the body is still being generated, and
  // reading it would break opencode, so the record simply moves to "waiting for the step to say
  // it is done". A response with no body at all (204/205/304, or a provider that answers whole)
  // is complete right here.
  const answered = (e: SessionHttpResponse) => {
    const began = inflight.get(e.request)
    inflight.delete(e.request)
    if (!began) return
    if (!e.response?.body) {
      count(began)
      return
    }
    streaming.set(began.sid, [...(streaming.get(began.sid) ?? []), began])
  }

  // Everything a session had in flight is complete at `now`: the requests whose headers never came,
  // and the ones whose generation never announced itself. Both maps are cleared for the session, so
  // nothing can be counted twice and nothing can leak into the next turn.
  const settleAll = (sid: string, now = Date.now()) => {
    for (const [req, rec] of [...inflight]) {
      if (rec.sid !== sid) continue
      count(rec, now)
      inflight.delete(req)
    }
    const open = streaming.get(sid)
    if (open) {
      for (const rec of open) count(rec, now)
      streaming.delete(sid)
    }
  }

  // The step's generation is over: everything it had in flight is complete now. This is the signal
  // that replaces reading the body, and it arrives before any tool runs, so tool time is never
  // counted as the model's.
  const streamed = (sid: string, now = Date.now()) => settleAll(sid, now)

  // A session whose generation never said it was done (a stream that broke, a step that failed): the
  // turn is over, so what the answer had cost by now is the model's own time it gets.
  const settleOpen = (sid: string, now = Date.now()) => settleAll(sid, now)

  // The model's time so far, and the time its tools took, for the turn that is ending.
  //
  // A turn is not only model and tools. Between the two sits the router's own work: the retries it
  // waited out, the compaction it asked for, the time a subagent child session ran while the
  // parent was idle. Those are kept apart so a turn is never blamed on a slow model for time the
  // model was not even running.
  const split = (sid: string, startedAt: number | undefined, now = Date.now()) => {
    // An answer still streaming when its turn ends counts what its body had cost by now.
    settleOpen(sid, now)
    const inference = total.get(sid) ?? 0
    total.delete(sid)
    const turn = startedAt === undefined ? undefined : now - startedAt
    // Everything that is neither the model nor the router's own overhead is the tools'.
    const overhead = (waiting.get(sid) ?? 0) + (retries.get(sid) ?? 0) + (compacting.get(sid) ?? 0) + (children.get(sid) ?? 0)
    waiting.delete(sid)
    retries.delete(sid)
    compacting.delete(sid)
    children.delete(sid)
    const tool = turn === undefined || inference <= 0 ? undefined : Math.max(0, turn - inference - overhead)
    return { turn, inference, tool, overhead }
  }

  const forget = (sid: string) => {
    // A forgotten turn's unfinished answers go with it: nobody will ask for their time, and a
    // generation that never announced itself must not add time to a session that has been let go.
    for (const [req, rec] of [...inflight]) if (rec.sid === sid) inflight.delete(req)
    const open = streaming.get(sid)
    if (open) {
      for (const rec of open) rec.counted = true
      streaming.delete(sid)
    }
    // A wait that never got its request goes with it too: the next turn starts its own clock.
    retryWait.delete(sid)
    for (const m of [waiting, retries, compacting, children]) m.delete(sid)
    total.delete(sid)
  }

  return {
    started,
    answered,
    split,
    forget,
    // The step said its generation is over: what the session had in flight is complete.
    streamed,
    // A turn that ended without the step saying so: settle what was in flight anyway.
    settleOpen,
    // Time the session spent waiting on something that is neither the model nor the tools.
    waited: (sid: string, ms: number) => add(waiting, sid, ms),
    // A retry opencode is waiting out on this session: measured when the request actually goes.
    retryWait: (sid: string) => {
      if (sid) retryWait.set(sid, Date.now())
    },
    // The compaction the router asked for: one model request on the next step boundary.
    compacted: (sid: string, ms: number) => add(compacting, sid, ms),
    // The time a subagent child session ran while this (parent) session was idle.
    childRan: (sid: string, ms: number) => add(children, sid, ms),
  }
}

// Loop detection, wired to opencode's own tool events. It keeps, per session, hashes of the
// arguments of each tool call and of the answer it got — never the arguments or the answer — and
// speaks up when the same pair repeats without the answer ever changing.
//
// What it does about it is deliberately small: it logs what it saw, it may tell the model once per
// cooldown, and it may change the model once per cooldown, so a session stuck in a rut gets a fresh
// look at the same context instead of the same answer again. It never re-runs anything itself and
// never touches a permission; after a session has spent its budget it stays quiet for good, so the
// recovery cannot become a loop of its own.
function createLoopWatch(cfg: Config, turns: TurnBook, sessions: Sessions, chooser: Chooser) {
  // The finished calls of each session, bounded by the window.
  const calls = new Map<string, LoopCall[]>()
  // When this session was last intervened on, and how many times.
  const lastAt = new Map<string, number>()
  const used = new Map<string, number>()
  // The tool a call belongs to, from the event that announces it. Names are not content.
  const names = new Map<string, string>()
  // One intervention at a time per session: two tool results cannot both spend the same budget.
  const acting = new Set<string>()

  // The rules for this session's mode. Read before anything is hashed: a session the default does
  // not cover (anything but Adaptive) costs nothing and keeps nothing.
  const rulesFor = (sid: string) => loopsFor(cfg.loops, turns.of(sid).mode ?? "general")

  const named = (sid: string, callID: string, name: string) => {
    if (!sid || !callID || !name) return
    if (!rulesFor(sid).enabled) return
    names.set(callID, name)
  }

  // A tool call was made: remember what was asked, and by which tool.
  const called = (sid: string, callID: string, input: unknown) => {
    if (!sid || !callID) return
    if (!rulesFor(sid).enabled) return
    const name = names.get(callID)
    names.delete(callID)
    const args = name === undefined ? digest(input) : digest(`${name}\n${JSON.stringify(input ?? null)}`)
    const list = calls.get(sid) ?? []
    calls.set(sid, observe(list, { sessionID: sid, callID, args, at: Date.now() }, Date.now(), cfg.loops.windowMs))
  }

  // It answered: remember what came back, then see whether this session is repeating itself.
  const answered = (sid: string, callID: string, result: unknown) => {
    if (!sid || !callID) return
    if (!rulesFor(sid).enabled) return
    calls.set(sid, withResult(calls.get(sid) ?? [], callID, digest(result)))
    check(sid)
  }

  const forget = (sid: string) => {
    calls.delete(sid)
    lastAt.delete(sid)
    used.delete(sid)
    acting.delete(sid)
  }

  // Only the cheap, local work happens here; anything that talks to opencode waits for the turn to
  // settle, so an event handler never blocks on the model.
  function check(sid: string) {
    const rules = rulesFor(sid)
    const finding = findLoop(calls.get(sid) ?? [], rules, sid)
    if (!finding) return
    if (acting.has(sid)) return
    if (!mayIntervene(finding, lastAt.get(sid) ?? 0, used.get(sid) ?? 0, rules)) return
    acting.add(sid)
    void act(sid, finding).catch((e) => log(`WARN loop intervention failed for ${sid}: ${errorText(e).slice(0, 160)}`)).finally(() => acting.delete(sid))
  }

  async function act(sid: string, finding: LoopFinding) {
    const t = turns.of(sid)
    const rules = rulesFor(sid)
    if (!rules.enabled) return
    // A fresh model on the same context often breaks the rut — but only on a session the router is
    // allowed to move. The same guard the prompt hook uses: a session on a model of the user's own
    // is not the router's, and a repetition is never a reason to take it over. Checked before the
    // notice too: a session the router cannot move is not told anything either.
    let info: SessionLike | undefined
    let current: string | undefined
    let mode: RouteMode = t.mode ?? "general"
    if (rules.action === "model") {
      info = await sessions.info(sid).catch(() => undefined)
      if (!info) return
      current = await sessions.effectiveModel(info)
      if (!current) return
      if (!isFreeAuto(current) && !(await sessions.onPick(sid, current, info))) {
        const seconds = Math.round((finding.lastAt - finding.firstAt) / 1000)
        log(`loop ${sid}: ${finding.repeats} identical calls in ${seconds}s (args ${finding.args}); action ${rules.action}, not the router's session`)
        log(`loop ${sid}: ${current} is not the router's to move`)
        return
      }
      mode = isFreeAuto(current) ? virtualMode(current) : sessions.routeMode(info)
    }
    // The budget and the cooldown are checked again here: the checks above are asynchronous, and a
    // second result may have arrived while this one was reading the session.
    const spent = used.get(sid) ?? 0
    if (!mayIntervene(finding, lastAt.get(sid) ?? 0, spent, rules)) return
    used.set(sid, spent + 1)
    lastAt.set(sid, Date.now())
    const seconds = Math.round((finding.lastAt - finding.firstAt) / 1000)
    log(`loop ${sid}: ${finding.repeats} identical calls in ${seconds}s (args ${finding.args}); action ${rules.action}, intervention ${spent + 1}/${rules.maxPerSession}`)
    if (rules.action === "log") return
    // Tell the model, once per cooldown: what it is doing is not working.
    try {
      await sessions.synthetic(sid, loopNotice(finding))
    } catch (e) {
      log(`WARN the loop notice could not be sent to ${sid}: ${errorText(e).slice(0, 160)}`)
    }
    if (rules.action !== "model" || !current || !info) return
    // The current model is excluded: the point of the move is a different one, and the router's
    // own stickiness would otherwise hand back the model that is stuck. The turn's own difficulty
    // and speciality are kept, so the alternative is the one this work would have been routed to.
    const choice = await chooser.choose(sid, {
      exclude: [current],
      mode,
      difficulty: t.difficulty ?? "medium",
      specialty: t.specialty,
      confidence: t.specialtyConfidence,
    })
    if (!choice.id || choice.id === current) return
    // A turn in flight is not interrupted: the switch happens where the router already switches
    // models, and the next step picks it up. The turn's own book is updated too, so the work the
    // new model does is credited to it.
    await sessions.switchTo(sid, choice.id, info, mode)
    t.activeModel = choice.id
    t.modelStartedAt = Date.now()
    log(`loop ${sid}: model changed to ${choice.id} for a fresh look at the same context`)
  }

  return { called, named, answered, forget }
}

// Quota the providers report themselves. A provider that says it has no requests left, and says
// when the window refills, is left alone until then — through the same provider-wide cooldown the
// router already uses for an authentication failure, so no new path into the chooser exists.
function createQuota() {
  // The last thing each provider said, kept in memory; the log and the state carry the counts.
  const seen = new Map<string, QuotaRecord>()

  const saw = (providerID: string, headers: Headers | undefined) => {
    if (!providerID || !headers) return
    // A header that cannot be read is not a header: the request is not the router's to judge.
    const read: HeaderReader = (name) => {
      try {
        return typeof headers.get === "function" ? headers.get(name) : undefined
      } catch {
        return undefined
      }
    }
    const rec = observeQuota(Object.fromEntries(seen), providerID, read)[providerID]
    if (!rec) return
    const was = seen.get(providerID)
    const before = quotaVerdict(was)
    seen.set(providerID, rec)
    const now = quotaVerdict(rec)
    // A provider that has run out is put on hold for exactly as long as it said: not a minute more.
    if (now === "out" && before !== "out") {
      const key = `${providerID}/*`
      const until = quotaHold(rec)
      update((s) => {
        const cur = s.cooldowns[key]
        if (!cur || cur.until < until) s.cooldowns[key] = { until, klass: "quota", reason: `no requests left (${describeQuota(rec)})` }
      })
      log(`quota ${providerID}: no requests left, held until ${new Date(until).toISOString()} (${describeQuota(rec)})`)
      return
    }
    // One request left is worth knowing about before it is spent, not after.
    if (now === "low" && before !== "low") log(`quota ${providerID}: ${describeQuota(rec)}`)
  }

  // Drop the windows that have had time to refill, so the record cannot grow with a long session.
  const prune = () => {
    const kept = pruneQuota(Object.fromEntries(seen))
    for (const id of [...seen.keys()]) if (kept[id] === undefined) seen.delete(id)
  }

  const forget = (providerID: string) => void seen.delete(providerID)

  return { saw, forget, prune }
}

// Whether this project's policy forbids a provider for the router's own auxiliary requests (the
// title, and anything else opencode asks a model for on the session's behalf). The policy is the
// project's own: a strict allowlist, or an explicit exclusion. `cfg` is already the policy applied
// to this project, so there is nothing to look up per request.
function auxForbidden(provider: string, cfg: Config) {
  if (cfg.allowProviders.length) return !cfg.allowProviders.includes(provider)
  return cfg.excludeProviders.includes(provider)
}

function createRouter(cfg: Config, turns: TurnBook, chooser: Chooser, sessions: Sessions, sizes: Sizes, record: (id: string, accepted?: number, rejected?: number) => void) {
  const failover = createFailover(cfg, chooser, sessions)

  async function onPrompt(e: SessionPrompt) {
    const sid = e.sessionID
    const t = turns.of(sid)
    // A steer or queued message while a turn runs: the session is on its pick already.
    if (t.busy) return
    const info = await sessions.info(sid)
    const model = await sessions.effectiveModel(info)
    if (!model || !(isFreeAuto(model) || (await sessions.onPick(sid, model, info)))) return
    const mode = isFreeAuto(model) ? virtualMode(model) : sessions.routeMode(info)
    // The mode the loop protection reads, kept even after the session is switched to a real model.
    t.mode = mode
    // How big the session is: a model that cannot hold it is not a candidate, and the size is
    // one of the signals the work is classified from.
    const size = await sizes.of(sid, true)
    // What the work is, in every mode: the speciality's boards re-weight the order wherever the
    // router re-orders, and the difficulty is one of the signals the classification reads anyway.
    // The message is read here and nowhere else.
    t.difficulty = "medium"
    const prompt = optString(asObject(e.prompt).text)
    if (prompt !== undefined) {
      // The message plus what the session already carries: its size, how long it has been
      // running and what it has already failed at.
      const task = classifyTask({
        prompt,
        tokens: size.tokens,
        messages: size.messages,
        failures: t.failures,
        previous: t.previous,
      })
      t.previous = task.difficulty
      t.difficulty = task.difficulty
      t.specialty = task.specialty
      t.specialtyConfidence = task.confidence
      if (mode === "adaptive") {
        log(`adaptive ${sid}: difficulty=${task.difficulty} complexity=${task.complexity} specialty=${task.specialty} tools=${task.needsTools} confidence=${task.confidence}`)
      }
    } else if (mode === "adaptive") {
      log(`adaptive ${sid}: prompt text unavailable`)
    }

    // A fresh turn; also the backstop when the event stream that resets this has died.
    t.switches = 0
    t.attemptAtSwitch = 1
    t.left.clear()
    const sticky = sessions.stickyOf(sid)
    const need = size.tokens
    let choice = await chooser.choose(sid, { mode, difficulty: t.difficulty, need, specialty: t.specialty, confidence: t.specialtyConfidence })
    if (choice.reason === "tooLarge") {
      // Nothing fits. OpenCode's own compaction makes room; then the session is weighed again.
      const compacted = await sizes.compact(sid, `session weighs ${need} tokens, the largest free window is ${choice.window ?? "unknown"}`, model)
      if (compacted) choice = await chooser.choose(sid, { mode, difficulty: t.difficulty, need: cfg.compact.assumeTokens, specialty: t.specialty, confidence: t.specialtyConfidence })
    }
    const id = choice.id
    if (!id) {
      t.activeModel = undefined
      t.modelStartedAt = undefined

      if (!isFreeAuto(model)) {
        const fallback = mode === "general"
          ? "free/auto"
          : mode === "nixbench"
            ? "free/nix"
            : `free/${mode}`

        await sessions.switchTo(sid, fallback, info, mode)
        log(`ERROR no eligible model for ${sid}; returned to ${fallback}`)
      } else if (choice.reason === "tooLarge") {
        log(`ERROR no free model can hold ${need} tokens for ${sid}; the request will fail`)
      } else {
        log(`ERROR no free model available for ${sid}; free/auto left in place, the request will fail`)
      }

      return
    }
    // The whole model goes, not just its id: a variant picked for free/auto means nothing to a real one.
    await sessions.switchTo(sid, id, info, mode)

    t.activeModel = id
    t.modelStartedAt = Date.now()
    if (sticky !== id) log(`pick ${sid} -> ${id}${sticky ? ` (was ${sticky})` : ""}`)
  }

  // A request that was too big for the model (or for the provider's token allowance). The model
  // is not broken: what is needed is a model with room, or a smaller conversation.
  async function onTooLarge(e: SessionRetry, t: Turn, from: string, c: TooLarge) {
    const sid = e.sessionID
    // Never inherit a provider's long Retry-After if any part of our own recovery fails. A native
    // context-window recovery is the one exception: if no other model fits, its original decision
    // is restored explicitly below. Every other exit is fail-now unless an immediate retry is ready.
    const original = e.decision
    e.decision = { retry: false }
    const need = c.requested ?? (await sizes.of(sid)).tokens
    // What the provider said it takes is remembered, so it is not asked for this again.
    record(from, c.accepted, c.requested)
    t.failures++
    recordPerformance({ model: from, outcome: "toobig", difficulty: t.difficulty, specialty: t.specialty })

    const info = await sessions.info(sid)
    const mode = sessions.routeMode(info)
    t.mode = mode
    const choice = await chooser.choose(sid, { exclude: [from], mode, difficulty: t.difficulty, need })
    if (choice.id && t.switches < cfg.maxSwitchesPerTurn) {
      t.switches++
      t.attemptAtSwitch = e.attempt
      t.left.set(from, cfg.autoContinue ? 0 : 1)
      t.left.delete(choice.id)
      await sessions.switchTo(sid, choice.id, info, mode)
      t.activeModel = choice.id
      t.modelStartedAt = Date.now()
      log(`too large ${sid}: ${from} -> ${choice.id} (${need} tokens, ${c.kind})`)
      if (cfg.autoContinue) e.decision = { retry: true, delay: 0 }
      else log(`switched ${sid} to ${choice.id}; autoContinue off, next message will use it`)
      return
    }
    // No model can take it. A window that is too small is opencode's own business: it compacts
    // and retries the request once, and compacting here as well would only cost a second one.
    if (c.kind === "context") {
      e.decision = original
      log(`too large ${sid}: no free model takes ${need} tokens; opencode compacts and retries`)
      return
    }
    // A token allowance is not recovered from by any retry: the conversation is compacted for
    // the next turn and this request is not repeated.
    const compacted = await sizes.compact(sid, `a request of ${need} tokens does not fit any free model (${c.kind})`, from)
    log(`too large ${sid}: no free model takes ${need} tokens; ${compacted ? "compaction requested, the next turn will be smaller" : "the request is not repeated"}`)
    e.decision = { retry: false }
  }

  async function onRetry(e: SessionRetry) {
    const sid = e.sessionID
    const t = turns.of(sid)
    const from = idOf(e.model)
    // A request still on a model this execution already left (a compaction keeps the model it started
    // with) or on free/auto after its pick: the first one is retried, in case it is the primary request
    // that lost the race to the switch, the next ones are let fail, since retrying only hits the
    // provider that just failed.
    const used = t.left.get(from)
    if (used !== undefined) {
      if (used < 1) t.left.set(from, used + 1)
      e.decision = used < 1 ? { retry: true, delay: 0 } : { retry: false }
      return
    }
    // A request the prompt hook never routed (a command, say): pick now, or fail fast with no model.
    if (isFreeAuto(from)) {
      const mode = virtualMode(from)
      t.mode = mode
      const choice = await chooser.choose(sid, { mode, difficulty: t.difficulty, need: (await sizes.of(sid)).tokens, specialty: t.specialty, confidence: t.specialtyConfidence })
      if (!choice.id) {
        log(`ERROR no free model available for ${sid}; free/auto left in place, the request will fail`)
        e.decision = { retry: false }
        return
      }
      await sessions.switchTo(sid, choice.id, undefined, mode)

      t.activeModel = choice.id
      t.modelStartedAt = Date.now()
      t.left.set(from, 1)
      log(`pick ${sid} -> ${choice.id}`)
      e.decision = { retry: true, delay: 0 }
      return
    }
    // A session the router routed, or a child session running one of its free models.
    if (!(await sessions.onPick(sid, from)) && !(await sessions.childOnPool(sid, from))) return
    const { error } = e
    const c = classifyFailure(
      { type: error.type, message: error.message, status: error.status, body: error.response?.body, attempt: Math.max(1, e.attempt - t.attemptAtSwitch), delay: e.decision.retry ? e.decision.delay : 0 },
      cfg,
    )
    if (c.action === "failover") await failover(e, t, from, c, error.message)
    else if (c.action === "tooLarge") await onTooLarge(e, t, from, c)
    else if (c.action === "wait") log(`retry ${sid} attempt ${e.attempt}: ${error.message.slice(0, 120)} (letting opencode retry)`)
  }

  return { onPrompt, onRetry }
}

// Hooks run inside opencode: whatever they throw is logged, never passed on.
async function guarded(name: string, sid: string, fn: () => Promise<void>) {
  try {
    await fn()
  } catch (e) {
    // The message is cut like every logged provider error; the stack frames say where.
    const frames = e instanceof Error ? (e.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 3) : []
    log(`${name} hook failed ${sid}: ${errorText(e).slice(0, 200)}${frames.map((l) => `\n${l}`).join("")}`)
  }
}

// A retry waits for the one before it on the same session, but not forever. Once the wait is up it
// runs alongside a previous retry that is still hung: accepted, against waiting for it forever.
const RETRY_WAIT = 30e3
function after(previous: Promise<void>) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, RETRY_WAIT)
    timer.unref()
    void previous.then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const plugin = {
  id: "free-router",
  async setup(ctx: RouterContext) {
    const base = loadConfig()
    // The project this router runs for may allow fewer providers than the rest.
    const cfg = projectConfig(base, ctx.location?.project)
    secureLog()
    try {
      await maybeRefresh(cfg, ctx)
    } catch (e) {
      log(`refresh check failed: ${errorText(e)}`)
    }
    if (cfg !== base) log(`project policy: providers ${cfg.allowProviders.length ? cfg.allowProviders.join(",") : "any free"} minus ${cfg.excludeProviders.join(",")}`)

    // What each provider has said it can take, remembered between runs.
    let learned = loadLearned()
    const limits = () => learned
    const record = (id: string, accepted?: number, rejected?: number) => {
      if (!cfg.learnLimits) return
      const current = learned[id]
      learned[id] = {
        accepted: accepted ?? current?.accepted ?? 0,
        rejected: rejected ?? current?.rejected ?? 0,
        at: Date.now(),
      }
      saveLearned(learned)
    }

    // The clock is created before the sizes it is reported to: compaction asks it, and it asks
    // nothing of its own.
    const timing = createTiming()
    const sizes = createSizes(ctx, cfg, timing.compacted)
    const candidates = createCandidates(ctx, cfg)
    const chooser = createChooser(candidates, cfg, limits)
    const turns = createTurnBook()
    const sessions = createSessions(ctx, chooser, candidates)
    const { onPrompt, onRetry } = createRouter(cfg, turns, chooser, sessions, sizes, record)
    // Off unless config.loops.enabled; it reads the tool events and keeps hashes only.
    const loops = createLoopWatch(cfg, turns, sessions, chooser)
    // What the providers say about their own windows, read from their own headers.
    const quota = createQuota()
    // Generation streaming loop detection (text + reasoning).
    const generationLoops = new GenerationLoopManager(cfg.generationLoops, log)
    const subagents = createSubagents(ctx, cfg, candidates)
    const timers = new Array<ReturnType<typeof setInterval>>()

    timers.push(setInterval(() => {
      void maybeRefresh(cfg, ctx).catch(() => {})
      // A window that refilled says nothing about the next one: the record is dropped.
      quota.prune()
      // Prune stale generation-loop buffers.
      generationLoops.prune()
    }, 5 * 60e3))

    // The router's own background work never runs twice of the same kind: one refresh at a time,
    // and an entry that outlived its budget is dropped so the list cannot grow. A second parallel
    // run of the same work is the duplication this router exists to avoid.
    const jobs: Inflight[] = []
    const backgroundJob = (what: string, run: () => Promise<unknown>) => {
      const live = pruneInflight(jobs)
      jobs.length = 0
      jobs.push(...live)
      if (!mayStart(jobs, what)) return
      jobs.push({ what, since: Date.now() })
      void run().catch((e) => {
        log(`WARN ${what} failed: ${errorText(e).slice(0, 160)}`)
      }).finally(() => {
        const at = jobs.findIndex((f) => f.what === what)
        if (at >= 0) jobs.splice(at, 1)
      })
    }

    // Subagents get their own models, but this optional assignment is never allowed to hold up the
    // prompt/retry hooks. A slow or broken agent API must not turn into a provider retry wait.
    if (subagents) {
      backgroundJob("subagent assignment setup", async () => {
        try {
          await subagents.refresh("setup")
        } catch (e) {
          log(`WARN subagent models not read: ${errorText(e).slice(0, 160)}`)
        }
      })
      timers.push(setInterval(() => {
        backgroundJob("subagent assignment refresh", () => subagents.refresh("timer"))
      }, Math.max(1, cfg.agents.refreshMinutes) * 60e3))
    }
    for (const t of timers) t.unref()

    const registrations = [
      await ctx.session.hook("prompt", (e) => guarded("prompt", e.sessionID, () => onPrompt(e))),
      await ctx.session.hook("retry", async (e) => {
        // The wait opencode imposes before this retry is the provider's, not the model's and not a
        // tool's. It is measured as the time it actually takes — from here until the request goes
        // out again — so a provider that answers only after its own wait is not read as a slow
        // model, and a turn stays the sum of its parts.
        if (e.decision.retry) timing.retryWait(e.sessionID)
        const t = turns.of(e.sessionID)
        const run = after(t.chain).then(() => guarded("retry", e.sessionID, () => onRetry(e)))
        t.chain = run
        await run
      }),
      // The request opencode is about to send is the truest measure of the session's size.
      await ctx.session.hook("context", (e) => {
        if (!e.sessionID || !e.messages) return
        sizes.remember(e.sessionID, contextSize(e.messages).tokens)
      }),
      // The session's title. On a project that may not use this provider, the conversation is not
      // sent for a name: the title comes from the session's own first message, which costs no
      // request and leaves nothing behind. On any other project it is left to opencode.
      await ctx.session.hook("title", (e) => {
        const provider = e.model?.providerID
        if (!provider || !auxForbidden(provider, cfg)) return
        const title = localTitle(e.messages ?? [])
        if (title === undefined) return
        e.result = title
        log(`title ${e.sessionID ?? ""}: kept local, ${provider} is not allowed for this project`)
      }),
      // A compaction sends the whole conversation to the model opencode picked for it. On a project
      // that may not use that provider, the summary is built from the messages already in memory,
      // and the request is skipped. The router's own compaction is also refused at its source.
      await ctx.session.hook("compaction", (e) => {
        const provider = e.model?.providerID
        if (!provider || !auxForbidden(provider, cfg)) return
        e.result = { summary: localSummary(e.messages ?? []) }
        log(`compaction ${e.sessionID ?? ""}: kept local, ${provider} is not allowed for this project`)
      }),
      // A model's own time: from the request going out to its answer coming back. Nothing a
      // tool does happens in between, and nothing of the request itself is read.
      await ctx.session.hook("http.request", (e) => timing.started(e)),
      await ctx.session.hook("http.response", (e) => {
        timing.answered(e)
        // What the provider said about its own window, in its own headers. Numbers only.
        quota.saw(e.model?.providerID ?? "", e.response?.headers)
      }),
    ]

    // Whether a turn is running comes from events. If the stream ends, every session falls back to
    // "not busy" and the next prompt starts a fresh turn.
    // A subagent child session runs its own model. A parent whose turn waits for one is not running
    // its own model: that wait is neither the parent's model time nor its tools', it is the
    // router's overhead. Only the part of the child's run that falls inside the parent's own turn
    // is credited, so a minute the two spent apart is never counted twice.
    const childRuns = new Map<string, { parentID: string; at: number }>()
    // What each running child is on, so its siblings can be spread away from it.
    const childModels = new Map<string, string>()

    // What a child's run cost the parent: the overlap of the child's run with the parent's turn.
    // A child that ran outside any parent turn cost the parent nothing to wait for.
    const childWait = (run: { parentID: string; at: number }, endedAt: number) => {
      const parent = turns.of(run.parentID)
      if (!parent.busy || parent.at === undefined) return 0
      const from = Math.max(run.at, parent.at)
      return Math.max(0, Math.min(endedAt, Date.now()) - from)
    }

    // A child's run is over: what the parent waited is settled, once.
    const settleChild = (sid: string) => {
      const run = childRuns.get(sid)
      if (!run) return
      childRuns.delete(sid)
      childModels.delete(sid)
      timing.childRan(run.parentID, childWait(run, Date.now()))
    }

    // What this conversation's other children are running: the siblings that matter are the ones
    // whose turn is open now. A child that has finished no longer holds a provider.
    const siblingModels = (parentID: string, butNot: string) => {
      const out = new Array<string>()
      for (const [child, run] of childRuns) {
        if (child === butNot || run.parentID !== parentID) continue
        const model = childModels.get(child)
        if (model) out.push(model)
      }
      return out
    }

    // Give a child that inherited its parent's model one of its own, from a provider nothing else
    // in the conversation is on. Only a session the router already owns is touched: one on a model
    // of the user's own keeps it, exactly as a session of its own would.
    async function spreadChild(sid: string, own: SessionLike) {
      if (!cfg.agents.enabled) return
      const run = childRuns.get(sid)
      if (!run) return
      const current = own.model ? idOf(own.model) : undefined
      // Already one of the router's free models: it was given one, so there is nothing to spread.
      const { ids } = await candidates("general")
      if (current !== undefined && ids.includes(current)) {
        childModels.set(sid, current)
        return
      }
      // The parent's model, so the child does not simply keep sharing it. A model the user chose
      // is never taken over: the child keeps what it inherited rather than being moved onto a
      // different model of the user's choosing.
      const parent = await sessions.info(run.parentID).catch(() => undefined)
      const parentModel = parent?.model ? idOf(parent.model) : undefined
      const to = spreadSibling(ids, {
        parent: parentModel,
        siblings: siblingModels(run.parentID, sid),
        exclude: parentModel === undefined ? [] : [parentModel],
      })
      if (!to || to === current) return
      await sessions.switchTo(sid, to, own, "general")
      childModels.set(sid, to)
      log(`subagent ${sid}: spread to ${to}${current ? ` (was ${current})` : ""}`)
    }

    const events = new AbortController()
    // A dropped subscription is retried on its own, with exponential backoff capped at 30 seconds.
    const reconnectDelay = (attempt: number) => Math.min(30_000, 250 * 2 ** attempt)
    // Cleanup wakes this wait immediately. The timer is unref'd as well: even a caller that forgets
    // cleanup cannot be kept alive by a background reconnect.
    const waitToReconnect = (ms: number) => new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        events.signal.removeEventListener("abort", onAbort)
        resolve()
      }, ms)
      timer.unref()
      events.signal.addEventListener("abort", onAbort, { once: true })
    })
    void (async () => {
      let attempt = 0
      try {
        while (!events.signal.aborted) {
          let ended = false
          try {
            for await (const ev of ctx.event.subscribe({ signal: events.signal })) {
              attempt = 0 // reset on successful event receipt
            try {
              const sid = optString(asObject(ev.data).sessionID)
              if (sid === undefined) continue
              const mode = turns.of(sid).mode ?? "general"
              if (ev.type === "session.deleted") {
                turns.drop(sid)
                sizes.forget(sid)
                timing.forget(sid)
                loops.forget(sid)
                generationLoops.forgetSession(sid)
                childRuns.delete(sid)
                for (const [child, run] of [...childRuns]) if (run.parentID === sid) childRuns.delete(child)
              }
              else if (ev.type === "session.execution.started") {
                turns.begin(sid)
                if (!childRuns.has(sid)) {
                  const own = await sessions.info(sid).catch(() => undefined)
                  if (own?.parentID) {
                    childRuns.set(sid, { parentID: own.parentID, at: Date.now() })
                    await spreadChild(sid, own).catch((e) => log(`WARN subagent spread failed for ${sid}: ${errorText(e).slice(0, 160)}`))
                  }
                }
              }
              else if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(ev.type)) {
                const t = turns.of(sid)
                const outcome = ev.type.endsWith(".succeeded")
                  ? "success"
                  : ev.type.endsWith(".interrupted")
                    ? "interrupted"
                    : undefined

                if (t.activeModel && outcome) {
                  const { turn, inference, tool, overhead } = timing.split(sid, t.modelStartedAt)
                  recordPerformance({
                    model: t.activeModel,
                    outcome,
                    durationMs: turn,
                    inferenceMs: inference > 0 ? inference : undefined,
                    toolMs: tool,
                    overheadMs: overhead > 0 ? overhead : undefined,
                    difficulty: t.difficulty,
                    specialty: t.specialty,
                  })
                } else timing.forget(sid)

                t.activeModel = undefined
                t.modelStartedAt = undefined
                t.busy = false
                t.at = undefined
                settleChild(sid)
              }
              else if (ev.type === "session.idle") {
                turns.of(sid).busy = false
                settleChild(sid)
              }
              else if (ev.type === "session.step.streamed") timing.streamed(sid)
              else if (ev.type === "session.step.failed") timing.settleOpen(sid)
              else if (ev.type === "session.tool.input.started") {
                const d = asObject(ev.data)
                const callID = optString(d.id)
                const name = optString(d.name)
                if (callID !== undefined && name !== undefined) loops.named(sid, callID, name)
              }
              else if (ev.type === "session.tool.called") {
                const d = asObject(ev.data)
                const callID = optString(d.id)
                if (callID !== undefined) loops.called(sid, callID, d.input)
              }
              else if (ev.type === "session.tool.success") {
                const d = asObject(ev.data)
                const callID = optString(d.id)
                if (callID !== undefined) loops.answered(sid, callID, d.content)
              }
              else if (ev.type === "session.tool.failed") {
                const d = asObject(ev.data)
                const callID = optString(d.id)
                if (callID !== undefined) loops.answered(sid, callID, d.content ?? d.error ?? d.resultState ?? "failed")
              }
              // Generation streaming: text deltas and ended.
              else if (ev.type === "session.text.delta") {
                const d = asObject(ev.data)
                const aid = optString(d.assistantMessageID)
                const ordinal = optNumber(d.ordinal)
                const delta = optString(d.delta)
                if (aid !== undefined && ordinal !== undefined && delta !== undefined) {
                  await generationLoops.handleDelta({ sessionID: sid, assistantMessageID: aid, ordinal, delta, type: "text" }, mode)
                }
              }
              else if (ev.type === "session.text.ended") {
                const d = asObject(ev.data)
                const aid = optString(d.assistantMessageID)
                const ordinal = optNumber(d.ordinal)
                const text = optString(d.text)
                if (aid !== undefined && ordinal !== undefined && text !== undefined) {
                  await generationLoops.handleEnded({ sessionID: sid, assistantMessageID: aid, ordinal, text, type: "text" }, mode)
                }
              }
              // Generation streaming: reasoning deltas and ended.
              else if (ev.type === "session.reasoning.delta") {
                const d = asObject(ev.data)
                const aid = optString(d.assistantMessageID)
                const ordinal = optNumber(d.ordinal)
                const delta = optString(d.delta)
                if (aid !== undefined && ordinal !== undefined && delta !== undefined) {
                  await generationLoops.handleDelta({ sessionID: sid, assistantMessageID: aid, ordinal, delta, type: "reasoning" }, mode)
                }
              }
              else if (ev.type === "session.reasoning.ended") {
                const d = asObject(ev.data)
                const aid = optString(d.assistantMessageID)
                const ordinal = optNumber(d.ordinal)
                const text = optString(d.text)
                if (aid !== undefined && ordinal !== undefined && text !== undefined) {
                  await generationLoops.handleEnded({ sessionID: sid, assistantMessageID: aid, ordinal, text, type: "reasoning" }, mode)
                }
              }
            } catch (e) {
              log(`event ${ev.type} failed: ${errorText(e).slice(0, 200)}`)
            }
            }
            ended = true
          } catch (e) {
            if (events.signal.aborted) break
            // Never the stream itself: events can carry prompts and provider responses.
            log(`event stream failed: ${errorText(e).slice(0, 200)}`)
          }
          if (events.signal.aborted) break

          // Busy state belongs to a live stream. Clear it before waiting, not after the backoff.
          turns.idleAll()
          generationLoops.markDiscontinuous()
          const delay = reconnectDelay(attempt)
          attempt++
          if (ended) log(`event stream ended; reconnecting in ${delay}ms`)
          else log(`event stream reconnecting in ${delay}ms`)
          await waitToReconnect(delay)
        }
      } finally {
        turns.idleAll()
      }
    })()

    return async () => {
      for (const t of timers) clearInterval(t)
      events.abort()
      await Promise.all(registrations.map((r) => r.dispose()))
    }
  },
} satisfies Plugin.Plugin

export default plugin
