// Pure helpers shared by rank.mts (node) and plugin/index.ts (opencode/bun). No dependencies
// beyond node's own, and the one internal module the config defaults come from.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_LOOPS } from "./loops.mts"
import type { LoopConfig } from "./loops.mts"
export type { LoopConfig } from "./loops.mts"
import { DEFAULT_GENERATION_LOOPS } from "./generation-loops.mts"
import type { GenerationLoopsConfig } from "./generation-loops.mts"
export type { GenerationLoopsConfig } from "./generation-loops.mts"

// The install directory is wherever these files live (install.sh copies them there);
// FREE_ROUTER_DIR overrides it, e.g. for an isolated test copy.
export const DIR = process.env.FREE_ROUTER_DIR || path.dirname(fileURLToPath(import.meta.url))

export interface ModelRef {
  providerID: string
  modelID: string
}

export const VIRTUAL: ModelRef = { providerID: "free", modelID: "auto" }
export const isNixVirtual = (m: ModelRef) => m.providerID === "free" && m.modelID === "nix"
export const isVirtual = (m: ModelRef) =>
  m.providerID === "free" &&
  ["auto", "nix", "quality", "efficient", "adaptive"].includes(m.modelID)

// The window a model offers: the context it can hold and, when the catalog knows it, the
// smaller input limit and the output limit. opencode plans its compaction against
// `min(input, context)`, so the router plans against the same number.
export interface ModelLimit {
  context: number
  input?: number | undefined
  output?: number | undefined
}

// A model as decodeModel reads it from opencode's model list; only what the router needs.
export interface ModelInfo {
  id: string
  providerID: string
  name?: string | undefined
  status?: string | undefined
  enabled?: boolean | undefined
  release_date?: string | undefined
  cost?: { input: number; output: number } | undefined
  limit?: ModelLimit | undefined
  capabilities?: { toolcall: boolean } | undefined
}

// ---------- JSON ----------

// Files and API responses are parsed as unknown and narrowed field by field, so a hand-edited or
// truncated file degrades to defaults instead of reaching the code in the wrong shape.
export type JsonObject = Record<string, unknown>
export const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)
export const isArray = (v: unknown): v is unknown[] => Array.isArray(v)
export const asObject = (v: unknown): JsonObject => (isObject(v) ? v : {})
export const asArray = (v: unknown): unknown[] => (isArray(v) ? v : [])
export const optString = (v: unknown) => (typeof v === "string" ? v : undefined)
export const optNumber = (v: unknown) => (typeof v === "number" ? v : undefined)
export const optBoolean = (v: unknown) => (typeof v === "boolean" ? v : undefined)
export const stringList = (v: unknown) => asArray(v).filter((x) => typeof x === "string")

// The items of a JSON array that decode; the others are dropped.
export function list<T>(v: unknown, decode: (x: unknown) => T | undefined): T[] {
  const out: T[] = []
  for (const x of asArray(v)) {
    const d = decode(x)
    if (d !== undefined) out.push(d)
  }
  return out
}

// The entries of a JSON object whose values decode; the others are dropped.
export function entries<T>(v: unknown, decode: (x: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [k, x] of Object.entries(asObject(v))) {
    const d = decode(x)
    if (d !== undefined) out[k] = d
  }
  return out
}

// A model has one price per context tier. It counts as free only when every tier is zero, cache
// prices included: the highest-priced tier is reported, so a paid long-context tier is never mistaken
// for free. No tiers, or one that does not decode, leaves the cost unknown (not free). `cost` is only
// read by the free check, so the cache prices are folded into `input` rather than carried on.
function decodeCost(v: unknown) {
  const tiers = asArray(v).map((x) => {
    const c = asObject(x)
    // An absent cache is 0 prices; one that is present but no object makes the tier unknown.
    const cache = c.cache === undefined ? {} : isObject(c.cache) ? c.cache : undefined
    const input = optNumber(c.input)
    const output = optNumber(c.output)
    // Likewise an absent cache price is 0 and a present one that is not a number makes the tier unknown.
    const read = cache?.read === undefined ? 0 : optNumber(cache.read)
    const write = cache?.write === undefined ? 0 : optNumber(cache.write)
    return cache === undefined || input === undefined || output === undefined || read === undefined || write === undefined ? undefined : { input: input + read + write, output }
  })
  const priced = tiers.filter((t) => t !== undefined)
  if (!priced.length || priced.length < tiers.length) return undefined
  return priced.reduce((a, b) => (b.input + b.output > a.input + a.output ? b : a))
}

// opencode reports the release time in milliseconds.
function decodeReleased(v: unknown) {
  const released = optNumber(v)
  const date = released ? new Date(released) : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined
}

export function decodeModel(v: unknown): ModelInfo | undefined {
  const m = asObject(v)
  const id = optString(m.id)
  const providerID = optString(m.providerID)
  if (id === undefined || providerID === undefined) return undefined
  const limit = asObject(m.limit)
  const context = optNumber(limit.context)
  const input = optNumber(limit.input)
  const output = optNumber(limit.output)
  const toolcall = optBoolean(asObject(m.capabilities).tools)
  return {
    id,
    providerID,
    name: optString(m.name),
    status: optString(m.status),
    enabled: optBoolean(m.enabled),
    release_date: decodeReleased(asObject(m.time).released),
    cost: decodeCost(m.cost),
    limit: context === undefined
      ? undefined
      : { context, ...(input === undefined ? {} : { input }), ...(output === undefined ? {} : { output }) },
    capabilities: toolcall === undefined ? undefined : { toolcall },
  }
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ---------- files ----------

// undefined when the file is missing or not JSON.
export function readJSON(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

export function writeJSONAtomic(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export type CooldownClass = "quota" | "rate" | "server" | "unavailable" | "context"

// What the router does with the conversation when it no longer fits a model.
export interface CompactConfig {
  // May the router ask opencode for a compaction of its own?
  enabled: boolean
  // Compact when no eligible model can hold the session.
  whenNoneFit: boolean
  // The recent conversation opencode keeps beside a summary (`compaction.keep.tokens`).
  keepTokens: number
  // What a compacted session is assumed to weigh: system prompt, tools, summary and the
  // work in flight. Used only to decide whether a compacted session could fit at all.
  assumeTokens: number
  // Two compactions of the same session are at least this far apart.
  cooldownMinutes: number
}

// How subagents get their models.
export interface AgentConfig {
  // Give subagents that have no model of their own one of the router's free models.
  enabled: boolean
  // Give two roles two providers, so parallel subagents do not share a quota.
  spreadProviders: boolean
  // How many roles may share one provider.
  maxPerProvider: number
  // How often the assignment is refreshed.
  refreshMinutes: number
  // Role name -> the specialty its model is picked for.
  roles: Record<string, string>
}

// The providers a project may use. `allowProviders` is the strict form: nothing else runs.
export interface ProjectPolicy {
  excludeProviders?: string[] | undefined
  allowProviders?: string[] | undefined
  minContext?: number | undefined
}

export interface Config {
  minContext: number
  freeTier: Record<string, string[]>
  excludeProviders: string[]
  // When set, only these providers are used at all (the strict privacy switch).
  allowProviders: string[]
  weights: Record<string, number>
  // How each speciality re-weights the boards the ranking already has. Speciality -> board -> weight.
  specialties: Record<string, Record<string, number>>
  stealthScore: number
  unscoredBase: number
  unscoredRecencyMax: number
  smallPenalty: number
  cooldownMinutes: Record<CooldownClass, number>
  maxSwitchesPerTurn: number
  autoContinue: boolean
  refreshHours: number
  // The share of a model's window a request may fill before the router looks for another.
  contextHeadroom: number
  // Remember what each provider says it can take, and do not offer it more than that.
  learnLimits: boolean
  compact: CompactConfig
  agents: AgentConfig
  // Per project: by directory (a parent directory covers its children) or "project:<id>".
  projects: Record<string, ProjectPolicy>
  // What to do when every eligible model is cooling down: fail, or wait for the first.
  allCooling: "fail" | "wait"
  // Noticing a session that keeps asking for the same thing and getting the same answer.
  loops: LoopConfig
  // Detecting repetition in streaming text/reasoning generation.
  generationLoops: GenerationLoopsConfig
}

// User config overrides defaults key by key; the nested maps merge one level deep. A value of the
// wrong type keeps the default.
export function mergeConfig(user: unknown): Config {
  const u = asObject(user)
  const d = DEFAULT_CONFIG
  return {
    minContext: optNumber(u.minContext) ?? d.minContext,
    freeTier: { ...d.freeTier, ...entries(u.freeTier, (x) => (isArray(x) ? stringList(x) : undefined)) },
    excludeProviders: isArray(u.excludeProviders) ? stringList(u.excludeProviders) : d.excludeProviders,
    allowProviders: isArray(u.allowProviders) ? stringList(u.allowProviders) : d.allowProviders,
    weights: { ...d.weights, ...entries(u.weights, optNumber) },
    specialties: entries(u.specialties, (x) => entries(asObject(x), optNumber)),
    stealthScore: optNumber(u.stealthScore) ?? d.stealthScore,
    unscoredBase: optNumber(u.unscoredBase) ?? d.unscoredBase,
    unscoredRecencyMax: optNumber(u.unscoredRecencyMax) ?? d.unscoredRecencyMax,
    smallPenalty: optNumber(u.smallPenalty) ?? d.smallPenalty,
    cooldownMinutes: { ...d.cooldownMinutes, ...entries(u.cooldownMinutes, optNumber) },
    maxSwitchesPerTurn: optNumber(u.maxSwitchesPerTurn) ?? d.maxSwitchesPerTurn,
    autoContinue: optBoolean(u.autoContinue) ?? d.autoContinue,
    refreshHours: optNumber(u.refreshHours) ?? d.refreshHours,
    contextHeadroom: optNumber(u.contextHeadroom) ?? d.contextHeadroom,
    learnLimits: optBoolean(u.learnLimits) ?? d.learnLimits,
    compact: mergeCompact(asObject(u.compact), d.compact),
    agents: mergeAgents(asObject(u.agents), d.agents),
    projects: entries(u.projects, (x) => mergeProject(asObject(x))),
    allCooling: u.allCooling === "wait" ? "wait" : u.allCooling === "fail" ? "fail" : d.allCooling,
    loops: mergeLoops(asObject(u.loops), d.loops),
    generationLoops: mergeGenerationLoops(asObject(u.generationLoops), d.generationLoops),
  }
}

const mergeCompact = (u: JsonObject, d: CompactConfig): CompactConfig => ({
  enabled: optBoolean(u.enabled) ?? d.enabled,
  whenNoneFit: optBoolean(u.whenNoneFit) ?? d.whenNoneFit,
  keepTokens: optNumber(u.keepTokens) ?? d.keepTokens,
  assumeTokens: optNumber(u.assumeTokens) ?? d.assumeTokens,
  cooldownMinutes: optNumber(u.cooldownMinutes) ?? d.cooldownMinutes,
})

const mergeAgents = (u: JsonObject, d: AgentConfig): AgentConfig => ({
  enabled: optBoolean(u.enabled) ?? d.enabled,
  spreadProviders: optBoolean(u.spreadProviders) ?? d.spreadProviders,
  maxPerProvider: optNumber(u.maxPerProvider) ?? d.maxPerProvider,
  refreshMinutes: optNumber(u.refreshMinutes) ?? d.refreshMinutes,
  roles: { ...d.roles, ...entries(u.roles, optString) },
})

const mergeProject = (u: JsonObject): ProjectPolicy => ({
  ...(isArray(u.excludeProviders) ? { excludeProviders: stringList(u.excludeProviders) } : {}),
  ...(isArray(u.allowProviders) ? { allowProviders: stringList(u.allowProviders) } : {}),
  ...(optNumber(u.minContext) === undefined ? {} : { minContext: optNumber(u.minContext) }),
})

// Loop detection merges key by key; a wrong value keeps the default.
const mergeLoops = (u: JsonObject, d: LoopConfig): LoopConfig => ({
  enabled: optBoolean(u.enabled) ?? (u.enabled === "adaptive" ? "adaptive" : d.enabled),
  minRepeats: optNumber(u.minRepeats) ?? d.minRepeats,
  windowMs: optNumber(u.windowMs) ?? d.windowMs,
  action: u.action === "log" || u.action === "warn" || u.action === "model" ? u.action : d.action,
  cooldownMs: optNumber(u.cooldownMs) ?? d.cooldownMs,
  maxPerSession: optNumber(u.maxPerSession) ?? d.maxPerSession,
})

// Generation loop detection merges key by key; a wrong value keeps the default.
const mergeGenerationLoops = (u: JsonObject, d: GenerationLoopsConfig): GenerationLoopsConfig => ({
  enabled: optBoolean(u.enabled) ?? (u.enabled === "adaptive" ? "adaptive" : d.enabled),
  maxBuffers: optNumber(u.maxBuffers) ?? d.maxBuffers,
  staleMs: optNumber(u.staleMs) ?? d.staleMs,
  text: { ...d.text, ...entries(u.text, optNumber) },
  reasoning: { ...d.reasoning, ...entries(u.reasoning, optNumber) },
})

export function loadConfig(dir = DIR) {
  return mergeConfig(readJSON(path.join(dir, "config.json")))
}

export interface Pins {
  pin: string[]
  ban: string[]
  alias: Record<string, string>
}

export function loadPins(dir = DIR): Pins {
  const p = asObject(readJSON(path.join(dir, "pins.json")))
  return { pin: stringList(p.pin), ban: stringList(p.ban), alias: entries(p.alias, optString) }
}

export const DEFAULT_CONFIG: Config = {
  minContext: 64000,
  // The only providers treated as free, with model-id globs. "$zero" = models priced 0 there.
  // A price of 0 alone is not trusted: coding/token plans, gateways and local servers report 0 too.
  freeTier: {
    // Priced 0 by the provider itself: Zen and OpenRouter ":free" slugs, NVIDIA's free
    // endpoints, Z.AI's free GLM Flash models and ModelScope's free inference.
    opencode: ["$zero"],
    openrouter: ["$zero"],
    nvidia: ["$zero"],
    zai: ["$zero"],
    zhipuai: ["$zero"],
    modelscope: ["$zero"],
    // Priced, but free on a free-plan account (models.dev lists paid prices). Only the models
    // the free tier actually covers: Mistral's Experiment plan (Devstral Small, Codestral,
    // Mistral Small), Groq and Cerebras everything, Google Flash and Gemma.
    mistral: ["$zero", "devstral-small*", "codestral*", "mistral-small*"],
    groq: ["*"],
    cerebras: ["*"],
    google: ["*flash*", "*gemma*"],
  },
  excludeProviders: [],
  // No strict allowlist by default: the free tier list already is one.
  allowProviders: [],
  weights: { arena_agent: 0.35, arena_webdev: 0.35, arena_text: 0.15, aa_coding: 0.25, aa_agentic: 0.25, aa_intelligence: 0.15 },
  // Empty: the defaults in specialty.mts stand. Add one to make a speciality weigh a board harder.
  specialties: {},
  stealthScore: 0.95,
  unscoredBase: 0.25,
  unscoredRecencyMax: 0.1,
  smallPenalty: 0.15,
  cooldownMinutes: { quota: 360, rate: 10, server: 5, unavailable: 1440, context: 0 },
  maxSwitchesPerTurn: 3,
  autoContinue: true,
  refreshHours: 6,
  // A request may fill 85% of a model's window; the rest is for the answer.
  contextHeadroom: 0.85,
  learnLimits: true,
  compact: { enabled: true, whenNoneFit: true, keepTokens: 15000, assumeTokens: 40000, cooldownMinutes: 5 },
  agents: {
    enabled: true,
    spreadProviders: true,
    maxPerProvider: 1,
    refreshMinutes: 15,
    roles: {
      general: "research",
      explore: "research",
      reviewer: "review",
      security: "security",
      designer: "design",
      algorithms: "algorithms",
    },
  },
  projects: {},
  // Every model cooling down means the request fails; it is never sent to a model that is
  // known to be out of quota.
  allCooling: "fail",
  // Off by default: nobody's session is watched for repetition unless they turn it on. See the
  // module: only hashes of a call's arguments and result are ever kept.
  loops: DEFAULT_LOOPS,
  // Generation streaming loop detection: disabled by default. Can be enabled globally or only
  // for the "adaptive" mode (which can recover by switching models).
  generationLoops: DEFAULT_GENERATION_LOOPS,
}

// ---------- merge-on-write state ----------

export interface Cooldown {
  until: number
  klass?: string | undefined
  reason?: string | undefined
}

export interface SessionPick {
  model: string
  at: number
}

export interface State {
  cooldowns: Record<string, Cooldown>
  sessions: Record<string, SessionPick>
}

export function decodeState(v: unknown): State {
  const s = asObject(v)
  return {
    cooldowns: entries(s.cooldowns, (x) => {
      const c = asObject(x)
      const until = optNumber(c.until)
      return until === undefined ? undefined : { until, klass: optString(c.klass), reason: optString(c.reason) }
    }),
    sessions: entries(s.sessions, (x) => {
      const p = asObject(x)
      const model = optString(p.model)
      return model === undefined ? undefined : { model, at: optNumber(p.at) ?? 0 }
    }),
  }
}

export function mergeState(disk: State, mine: State): State {
  const out: State = { cooldowns: { ...disk.cooldowns }, sessions: { ...disk.sessions } }
  for (const [k, v] of Object.entries(mine.cooldowns)) {
    const cur = out.cooldowns[k]
    if (!cur || cur.until < v.until) out.cooldowns[k] = v
  }
  for (const [k, v] of Object.entries(mine.sessions)) {
    const cur = out.sessions[k]
    if (!cur || cur.at <= v.at) out.sessions[k] = v
  }
  const now = Date.now()
  for (const [k, v] of Object.entries(out.cooldowns)) if (v.until < now) delete out.cooldowns[k]
  for (const [k, v] of Object.entries(out.sessions)) if (v.at < now - 30 * 864e5) delete out.sessions[k]
  return out
}

// ---------- eligibility ----------

function glob(pattern: string, s: string) {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i")
  return re.test(s)
}

export const key = (m: ModelInfo) => `${m.providerID}/${m.id}`

// Whether a model is one the router may use. `freeTier` says how each provider's free plans are
// recognised, and it MERGES with the defaults (a user adds a provider, they do not lose the rest);
// `allowProviders` is the strict form — only those providers may run at all.
export function isFree(model: ModelInfo, cfg: Config) {
  const provider = model.providerID
  if (cfg.excludeProviders.includes(provider)) return false
  // A strict allowlist overrides everything: only the providers named here may run.
  if (cfg.allowProviders.length && !cfg.allowProviders.includes(provider)) return false
  const c = model.cost
  const zero = !!c && c.input === 0 && c.output === 0
  return (cfg.freeTier[provider] ?? []).some((p) => (p === "$zero" ? zero : glob(p, model.id)))
}

// The project a session belongs to, as far as the router can tell.
export interface ProjectRef {
  directory?: string | undefined
  id?: string | undefined
}

// The policies that apply to a project: "project:<id>" for an id, a directory path for a
// directory (a parent directory covers the projects below it).
export function projectPolicies(cfg: Config, project?: ProjectRef) {
  const matches: ProjectPolicy[] = []
  const directory = project?.directory
  for (const [name, policy] of Object.entries(cfg.projects)) {
    if (name.startsWith("project:")) {
      if (project?.id !== undefined && name.slice("project:".length) === project.id) matches.push(policy)
      continue
    }
    if (!directory) continue
    const root = name.replace(/\/+$/, "")
    if (directory === root || directory.startsWith(`${root}/`)) matches.push(policy)
  }
  return matches
}

// The config a project runs under: the base one with the project's own rules applied.
export function projectConfig(cfg: Config, project?: ProjectRef): Config {
  const policies = projectPolicies(cfg, project)
  if (!policies.length) return cfg
  const exclude = new Set(cfg.excludeProviders)
  let allow = cfg.allowProviders
  let minContext = cfg.minContext
  for (const p of policies) {
    for (const provider of p.excludeProviders ?? []) exclude.add(provider)
    if (p.allowProviders) allow = p.allowProviders
    if (p.minContext !== undefined) minContext = Math.max(minContext, p.minContext)
  }
  return { ...cfg, excludeProviders: [...exclude], allowProviders: allow, minContext }
}

const NON_CHAT = /content-safety|guard|lyria|tts|whisper|embed|rerank|image|audio|music|transcri|-live\b/i

export function isEligible(model: ModelInfo, cfg: Config, pins: Pick<Pins, "ban"> = { ban: [] }) {
  const id = key(model)
  if (isVirtual({ providerID: model.providerID, modelID: model.id })) return false
  // OpenRouter's own routers (auto, free, fusion, ...) report cost 0 but pick per request, possibly paid models.
  if (model.providerID === "openrouter" && model.id.startsWith("openrouter/")) return false
  if (pins.ban.includes(id)) return false
  if (NON_CHAT.test(model.id)) return false
  if (model.status === "deprecated" || model.enabled === false) return false
  if (!model.capabilities?.toolcall) return false
  if ((model.limit?.context ?? 0) < cfg.minContext) return false
  return isFree(model, cfg)
}

// ---------- name matching ----------

const EFFORT = new Set(["max", "high", "medium", "low", "xhigh", "minimal", "thinking", "instant", "reasoning", "preview", "free", "exp", "latest", "nvfp4", "fp8", "fp4", "bf16", "it", "instruct", "chat", "harness", "codex"])
// Tokens that denote a different model variant: present on one side only means no match.
const QUALIFIERS = new Set(["small", "mini", "nano", "lite", "flash", "pro", "ultra", "super", "plus", "turbo", "air", "omni", "next", "code", "coder", "vl", "fin", "sante", "contributor", "lightning", "note", "xs", "s"])
const SIZE = /^\d+(\.\d+)?[bm]$/

export function tokens(name: string) {
  let s = name.toLowerCase()
  s = s.replace(/:free$/, "")
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1)
  s = s.replace(/\(([^)]*)\)/g, " $1 ")
  s = s.replace(/(\d)-(\d{1,2})(?![\d.a-z])/g, "$1.$2") // AA slugs: muse-spark-1-3 -> 1.3 (not gemma-4-26b)
  s = s.replace(/([a-z]{2,})(\d)/g, "$1 $2") // qwen3.8 -> qwen 3.8, but keep a55b / k2 style
  s = s.replace(/\bv(\d)/g, "$1")
  return s
    .split(/[\s_\-/]+/)
    .filter(Boolean)
    .map((t) => t.replace(/^(\d+)\.0$/, "$1"))
    .filter((t) => !EFFORT.has(t) && !/^\d{4}$|^\d{8}$/.test(t))
}

// Returns extra-token count when `cand` tokens fit inside `board` tokens, else -1.
export function fit(cand: string[], board: string[]) {
  if (cand.length === 0) return -1
  const b = new Set(board)
  const c = new Set(cand)
  for (const t of c) if (!b.has(t)) return -1
  for (const t of b) if (!c.has(t) && QUALIFIERS.has(t)) return -1
  const cs = cand.filter((t) => SIZE.test(t))
  const bs = board.filter((t) => SIZE.test(t))
  if (cs.length && bs.length && !cs.some((t) => bs.includes(t))) return -1
  return [...b].filter((t) => !c.has(t)).length
}

// A leaderboard entry. bestMatch caches tokens(name) in `tokens`.
export interface Row {
  name: string
  value: number | undefined
  tokens?: string[] | undefined
}

export interface RankedRow extends Row {
  pct: number | undefined
}

// names: candidate name variants. Picks fewest extra tokens, then highest value.
export function bestMatch<R extends Row>(names: string[], rows: R[]) {
  let best: { row: R; extra: number } | undefined
  for (const n of names) {
    const ct = tokens(n)
    for (const r of rows) {
      const extra = fit(ct, r.tokens ?? (r.tokens = tokens(r.name)))
      if (extra < 0) continue
      const higher = r.value !== undefined && best?.row.value !== undefined && r.value > best.row.value
      if (!best || extra < best.extra || (extra === best.extra && higher)) best = { row: r, extra }
    }
  }
  return best?.row
}

// Percentile of each row's value within its board (1 = best).
export function percentiles<R extends { value?: number | undefined }>(rows: R[]): (R & { pct: number | undefined })[] {
  const sorted = rows.map((r) => r.value).filter((v) => typeof v === "number")
  const n = sorted.length
  return rows.map((r) => {
    const value = r.value
    if (value === undefined || n < 2) return { ...r, pct: undefined }
    return { ...r, pct: sorted.filter((v) => v < value).length / (n - 1) }
  })
}

const SMALL = /\b(nano|mini|lite|small|xs|lightning|tiny)\b/i

export function looksSmall(name: string) {
  if (SMALL.test(name.replace(/[-_]/g, " "))) return true
  const m = name.toLowerCase().match(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/g)
  if (!m) return false
  const sizes = m.map((x) => parseFloat(x.replace(/[^0-9.]/g, "")))
  return Math.max(...sizes) < 40
}

// ---------- scoring ----------

export interface SourceHit {
  as: string
  value: number | undefined
  pct: number
}

export interface Scored {
  id: string
  score: number
  reason: string
  sources: Record<string, SourceHit>
  release_date: string | null
}

// boards: {arena_agent: rows, ...} with pct; stealth: names of stealth models; now: ms
export function score(cands: ModelInfo[], boards: Record<string, RankedRow[]>, stealth: string[], cfg: Config, pins: Pins, now = Date.now()) {
  const out: Scored[] = []
  for (const m of cands) {
    const id = key(m)
    const alias = pins.alias[id]
    const names = alias ? [alias] : [m.id, m.name ?? ""].filter((n) => n !== "")
    const sources: Record<string, SourceHit> = {}
    let num = 0
    let den = 0
    for (const [src, rows] of Object.entries(boards)) {
      const w = cfg.weights[src]
      if (!w || !rows.length) continue
      const hit = bestMatch(names, rows)
      if (!hit || hit.pct === undefined) continue
      sources[src] = { as: hit.name, value: hit.value, pct: +hit.pct.toFixed(3) }
      num += w * hit.pct
      den += w
    }
    let s: number
    let reason: string
    const own = [tokens(m.id), tokens(m.name ?? "")].filter((t) => t.length)
    const isStealth = !den && stealth.some((n) => own.some((t) => fit(t, tokens(n)) >= 0))
    if (den) {
      const availableWeight = Object.entries(boards)
        .reduce((sum, [src, rows]) =>
          sum + (rows.length ? (cfg.weights[src] ?? 0) : 0), 0)
      const coverage = Math.min(1, den / Math.max(den, availableWeight))
      s = (num / den) * (0.4 + 0.6 * coverage)
      reason = `benchmarks (${Object.keys(sources).join(", ")})`
    } else if (isStealth) {
      s = cfg.stealthScore
      reason = "stealth model (no benchmarks yet)"
    } else {
      const released = Date.parse(m.release_date ?? "") || 0
      const ageDays = released ? (now - released) / 864e5 : 365
      s = cfg.unscoredBase + cfg.unscoredRecencyMax * Math.max(0, 1 - ageDays / 90)
      reason = "unscored"
      if (looksSmall(`${m.id} ${m.name ?? ""}`)) {
        s -= cfg.smallPenalty
        reason += ", small-model penalty"
      }
    }
    if (pins.pin.includes(id)) {
      s = 2 - pins.pin.indexOf(id) * 0.01
      reason = "pinned"
    }
    out.push({ id, score: +s.toFixed(4), reason, sources, release_date: m.release_date ?? null })
  }
  return out.sort((a, b) => b.score - a.score)
}

// Same boards the free-model ranker trusts. Agent and webdev carry the most weight;
// Artificial Analysis counts only when its key is configured for the run.
export const SCREENING_WEIGHTS: Record<string, number> = {
  arena_agent: 0.35,
  arena_webdev: 0.35,
  arena_text: 0.15,
  aa_coding: 0.25,
  aa_agentic: 0.25,
  aa_intelligence: 0.15,
}

export function screeningScore(cands: ModelInfo[], boards: Record<string, RankedRow[]>, now = Date.now()) {
  // Models with no leaderboard match are screened first. The scored ones follow
  // in weight order, so a known board placement does not jump an unknown model.
  return score(cands, boards, [], { ...DEFAULT_CONFIG, weights: { ...SCREENING_WEIGHTS } }, { pin: [], ban: [], alias: {} }, now).sort((a, b) => {
    const aUnscored = Object.keys(a.sources).length === 0
    const bUnscored = Object.keys(b.sources).length === 0
    if (aUnscored !== bUnscored) return aUnscored ? -1 : 1
    return b.score - a.score
  })
}

// The model ids of a ranking.json, best first.
export const rankedIds = (ranking: unknown) => list(asObject(ranking).models, (m) => optString(asObject(m).id))

// ---------- token limits ----------

export type TokenLimitKind = "context" | "rate-window" | "request" | "output"

export interface TokenLimit {
  kind: TokenLimitKind
  // Tokens the provider accepts per request, when it said so.
  accepted?: number | undefined
  // Tokens the provider refused, when it said so.
  requested?: number | undefined
}

const tokenNumber = (s: string | undefined) => (s === undefined ? undefined : Number(s.replace(/[,_\s]/g, "")))

// Groq: "Request too large for model `x` in organization `o` on tokens per minute (TPM):
// Limit 7000, Requested 46886. Visit ... to learn more."
const RE_RATE_WINDOW = /tokens per (?:minute|hour|day|month)\s*\([A-Z]+\)[^0-9]*([\d,._]+)[^0-9]+([\d,._]+)/i
// OpenAI-compatible: "This model's maximum context length is 131072 tokens. However, you
// requested about 200000 tokens ..."
const RE_CONTEXT = /maximum context length is\s*([\d,._]+)\s*tokens/i
const RE_REQUESTED = /requested (?:about\s*)?([\d,._]+)\s*tokens/i
// "input length (200000) exceeds the context length (131072)"
const RE_EXCEEDS = /(?:input|prompt) (?:token count|length|size)\s*\(?([\d,._]+)\)?[^0-9]+(?:context|maximum|max)[^0-9]+\(?([\d,._]+)\)?/i
// Anthropic: "prompt is too long: 200000 tokens > 131072 maximum"
const RE_TOO_LONG = /prompt is too long:\s*([\d,._]+)\s*tokens\s*>\s*([\d,._]+)\s*maximum/i
const RE_OUTPUT = /output.{0,24}tokens.{0,24}(?:exceed|limit|maximum)|expected output tokens exceed|max_tokens/i

// What a provider error says about the request's size, or undefined when it says nothing.
// Only counts are read, never the conversation: the numbers are the whole result.
export function parseTokenLimit(...texts: (string | undefined)[]): TokenLimit | undefined {
  const text = texts.filter((t) => typeof t === "string").join(" ")
  if (!text) return undefined
  const rate = text.match(RE_RATE_WINDOW)
  if (rate) return { kind: "rate-window", accepted: tokenNumber(rate[1]), requested: tokenNumber(rate[2]) }
  const tooLong = text.match(RE_TOO_LONG)
  if (tooLong) return { kind: "context", requested: tokenNumber(tooLong[1]), accepted: tokenNumber(tooLong[2]) }
  const exceeds = text.match(RE_EXCEEDS)
  if (exceeds) return { kind: "context", requested: tokenNumber(exceeds[1]), accepted: tokenNumber(exceeds[2]) }
  const accepted = tokenNumber(text.match(RE_CONTEXT)?.[1])
  const requested = tokenNumber(text.match(RE_REQUESTED)?.[1])
  if (accepted !== undefined || requested !== undefined) return { kind: "context", accepted, requested }
  if (RE_OUTPUT.test(text)) return { kind: "output" }
  return undefined
}

// ---------- failure classification ----------

const RE_QUOTA = /free usage exceeded|usage limit|quota|exhausted|insufficient|credits|limit reached|daily limit|per[- ]day|freeusagelimit/i
const RE_RATE = /\b429\b|rate.?limit|too many requests|rate increased too quickly/i
const RE_SERVER = /\b5\d\d\b|overloaded|unavailable|internal|server.?error|provider returned error|terminated|fetch failed|econn|etimedout|socket/i
// A request the model is not at fault for: the conversation is too long, the output was cut or a filter refused it.
// A user abort never reaches the retry hook, and a transport error that says "aborted" is a provider fault.
const RE_IGNORE = /context.?overflow|context.?(length|window)|maximum context|prompt is too long|input is too long|output.?length|content.?(filter|policy)/i
const RE_GONE = /freetiererror|free tier can only|model.?not.?found|no such model|does not exist|unknown model|not supported|no endpoints found|decommissioned|deprecated|\b404\b/i

export type FailureClass = CooldownClass | "auth"

export interface Failover {
  action: "failover"
  klass: FailureClass
  cooldownMs: number
  // "provider": cool every model of the provider, not just this one.
  scope?: "provider"
}

// The request was too big for the model (or for the provider's token allowance). The router
// moves to a model with room for it; when there is none, opencode's own recovery compacts.
export interface TooLarge {
  action: "tooLarge"
  requested?: number | undefined
  accepted?: number | undefined
  kind: TokenLimitKind
}

export type FailureDecision = Failover | TooLarge | { action: "wait" } | { action: "ignore" }

// A failed model request as opencode's retry hook reports it. `attempt` counts from the last
// switch and `delay` is the wait opencode would impose before retrying (ms, 0 if it will not retry).
export interface FailureInfo {
  type: string
  message: string
  status?: number | undefined
  body?: string | undefined
  attempt: number
  delay: number
}

// What kind of fault a failure is, or undefined when nothing identifies it. `type` is only a hint:
// opencode 2.0 was seen reporting provider.auth, provider.rate-limit, provider.invalid-request,
// provider.internal and provider.transport. provider.quota, provider.timeout and provider.no-route
// are unverified, so the status and the message decide whenever the type is unknown.
function failureKind({ type, message, status, body = "" }: FailureInfo) {
  const text = `${message} ${body}`

  if (/authentication failed|invalid api key|invalid token/i.test(text))
    return "auth"

  if (/you need a subscription|subscription required/i.test(text))
    return "unavailable"

  if (/free usage limit reached/i.test(text))
    return "quota"

  if (/high demand|overloaded|temporarily unavailable|timed out waiting for response headers|timed out waiting for response chunk|timed out waiting for response data|stream ended without finish_reason/i.test(text))
    return "server"

  if (/request too large.*tokens|expected output tokens exceed/i.test(text))
    return "rate"
  if (status === 401 || status === 403 || type === "provider.auth") return "auth"
  // 402: a free-plan account asking for a model it cannot pay for. Model-scoped, like a removal.
  // A removal message only counts without a status or with a client error: a retried 5xx that mentions
  // a missing model is a transient provider fault.
  const clientError = status === undefined || (status >= 400 && status < 500 && status !== 429)
  if (status === 404 || status === 402 || /payment required/i.test(text) || (clientError && RE_GONE.test(text))) return "unavailable"
  if (RE_QUOTA.test(text) || type === "provider.quota") return "quota"
  if (status === 429 || type === "provider.rate-limit" || RE_RATE.test(text)) return "rate"
  if ((status !== undefined && status >= 500 && status < 600) || /^provider\.(internal|transport|timeout|no-route)$/.test(type) || RE_SERVER.test(text)) return "server"
  return undefined
}

// Decide whether the model is to blame (switch) or not (leave opencode's own retry alone).
export function classifyFailure(f: FailureInfo, cfg: Config): FailureDecision {
  // A request that was too big is not a broken model: the router looks for one with room.
  const limit = parseTokenLimit(f.message, f.body)
  if (limit && limit.kind !== "output") {
    return { action: "tooLarge", requested: limit.requested, accepted: limit.accepted, kind: limit.kind }
  }
  if (RE_IGNORE.test(`${f.type} ${f.message}`)) return { action: "ignore" }
  const wait = Math.max(0, f.delay) || 0
  const min = (k: CooldownClass) => cfg.cooldownMinutes[k] * 60e3
  const fail = (klass: CooldownClass): FailureDecision => ({ action: "failover", klass, cooldownMs: Math.max(wait, min(klass)) })
  switch (failureKind(f)) {
    case "auth":
      return { action: "failover", klass: "auth", scope: "provider", cooldownMs: min("unavailable") }
    case "unavailable":
      return { action: "failover", klass: "unavailable", cooldownMs: min("unavailable") }
    case "quota":
      if (/free usage limit reached/i.test(f.message))
        return {
          action: "failover",
          klass: "quota",
          scope: "provider",
          cooldownMs: min("quota")
        }
      return fail("quota")
    // A rate limit waits for opencode's retry unless the wait is long or it repeats.
    case "rate":
      if (/request too large.*tokens|expected output tokens exceed/i.test(
        `${f.message} ${f.body ?? ""}`
      )) return fail("rate")

      return wait > 60e3 || f.attempt >= 2
        ? fail("rate")
        : { action: "wait" }

    case "server":
      if (/high demand|overloaded|temporarily unavailable|timed out waiting for response headers|timed out waiting for response chunk|timed out waiting for response data|stream ended without finish_reason/i.test(
        `${f.message} ${f.body ?? ""}`
      )) return fail("server")

      return f.attempt >= 2
        ? fail("server")
        : { action: "wait" }
    // An error nobody recognises gives up eventually.
    default:
      return f.attempt >= 3 ? { action: "failover", klass: "server", cooldownMs: min("server") } : { action: "wait" }
  }
}

export function coolingUntil(state: Pick<State, "cooldowns">, id: string, now = Date.now()) {
  const provider = id.split("/")[0]
  const a = state.cooldowns[id]?.until ?? 0
  const b = state.cooldowns[`${provider}/*`]?.until ?? 0
  const u = Math.max(a, b)
  return u > now ? u : 0
}

// Ordered candidate ids: ranking order first, then live free models the ranking has not seen (newest first).
export function orderCandidates(ranked: readonly string[], live: ModelInfo[], cfg: Config, pins: Pins) {
  const liveEligible = new Map<string, ModelInfo>()
  for (const m of live) if (isEligible(m, cfg, pins)) liveEligible.set(key(m), m)
  const ordered = ranked.filter((id) => liveEligible.has(id))
  const rest = [...liveEligible.values()]
    .filter((m) => !ordered.includes(key(m)))
    .sort((a, b) => (b.release_date ?? "").localeCompare(a.release_date ?? ""))
    .map(key)
  return [...ordered, ...rest]
}

// Pick: first candidate not cooling; if all cooling, the one whose cooldown ends first.
export function pick(ordered: string[], state: Pick<State, "cooldowns">, exclude: string[] = [], now = Date.now()) {
  const pool = ordered.filter((id) => !exclude.includes(id))
  const free = pool.find((id) => !coolingUntil(state, id, now))
  if (free) return { id: free, allCooling: false }
  if (!pool.length) return undefined
  const soonest = pool.reduce((a, b) => (coolingUntil(state, b, now) < coolingUntil(state, a, now) ? b : a))
  return { id: soonest, allCooling: true }
}

export const split = (id: string): ModelRef => {
  const i = id.indexOf("/")
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) }
}
