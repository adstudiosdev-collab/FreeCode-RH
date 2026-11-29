// Token accounting for the free router: how big a session is, which models can hold it,
// and what each provider has said about its own limits. Nothing here calls a provider:
// the numbers come from opencode's own model list, from the messages opencode stores,
// and from the errors opencode's retry hook reports.
import fs from "node:fs"
import path from "node:path"
import { DIR, asObject, asArray, optNumber, optString, readJSON, writeJSONAtomic } from "./lib.mts"
import type { ModelInfo } from "./lib.mts"

// ---------- estimation ----------

// A conservative estimate: 4 characters per token is the usual rule of thumb, and the router
// rounds up and adds a margin, so a session is never believed to be smaller than it is.
export const CHARS_PER_TOKEN = 4
export const ESTIMATE_MARGIN = 1.15
// Per-message overhead (role, framing, tool-call plumbing) the character count does not cover.
export const PER_MESSAGE_OVERHEAD = 8

export function estimateTokens(text: string) {
  if (!text) return 0
  return Math.ceil((text.length / CHARS_PER_TOKEN) * ESTIMATE_MARGIN)
}

// The text of one message part, whatever shape it arrived in. Media is counted as a flat
// allowance: an image is not text, and the router must not pretend to know its size.
const MEDIA_TOKENS = 1000

export function partText(part: unknown): string {
  const p = asObject(part)
  switch (optString(p.type)) {
    case "text":
    case "reasoning":
      return optString(p.text) ?? ""
    case "tool-call":
    case "tool":
      return JSON.stringify(asObject(p.input ?? p.args ?? p.output ?? p.result ?? p.content)) ?? ""
    case "media":
      return " ".repeat(MEDIA_TOKENS * CHARS_PER_TOKEN)
    default:
      return optString(p.text) ?? optString(p.content) ?? ""
  }
}

// Every part of one message, concatenated.
export function messageText(message: unknown): string {
  const m = asObject(message)
  const parts = asArray(m.content ?? m.parts)
  const text = parts.map(partText).join("\n")
  // A message without parts can still carry its text directly.
  return text || (optString(m.text) ?? "")
}

// A message's reported token usage, or undefined when opencode kept none. What the next request
// starts from: the prompt the provider saw (input + cache reads + cache writes) plus what the
// model generated, which stays in the conversation.
export function messageTokens(message: unknown) {
  const t = asObject(asObject(message).tokens)
  const input = optNumber(t.input)
  if (input === undefined) return undefined
  const cache = asObject(t.cache)
  const read = optNumber(cache.read) ?? 0
  const write = optNumber(cache.write) ?? 0
  const output = optNumber(t.output) ?? 0
  return input + read + write + output
}

export type TokenSource = "reported" | "estimated"

export interface ContextSize {
  tokens: number
  source: TokenSource
  messages: number
}

// How big a conversation is. The last assistant message reports what its request actually
// cost, which is the context the *next* request starts from; when there is none (a session
// that has not answered yet) every message is estimated instead.
export function contextSize(messages: readonly unknown[]): ContextSize {
  let reported = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messageTokens(messages[i])
    if (t !== undefined) {
      reported = t
      break
    }
  }
  if (reported) return { tokens: reported, source: "reported", messages: messages.length }
  let tokens = 0
  for (const m of messages) tokens += estimateTokens(messageText(m)) + PER_MESSAGE_OVERHEAD
  return { tokens, source: "estimated", messages: messages.length }
}

// A session's title, from its own first message. Nothing is written anywhere: it is built here, in
// memory, from text the session already carries, and handed to opencode as the title.
export function localTitle(messages: readonly unknown[], maxLength = 60): string | undefined {
  for (const m of messages) {
    const role = optString(asObject(m).role)
    if (role !== "user" && role !== "system") continue
    const text = messageText(m).replace(/\s+/g, " ").trim()
    if (!text) continue
    return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1).trimEnd()}…`
  }
  return undefined
}

// A summary of a conversation built without asking any model: the user's own words and the last
// answer, shortened. It is used only when a project's policy forbids the provider that opencode
// would use for a compaction. Nothing leaves the machine: the text comes from messages the session
// already carries and is handed back to opencode in memory.
export function localSummary(messages: readonly unknown[], maxLength = 2000): string {
  const lines = new Array<string>()
  for (const m of messages) {
    if (optString(asObject(m).role) !== "user") continue
    const text = messageText(m).replace(/\s+/g, " ").trim()
    if (text) lines.push(`user: ${text}`)
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (optString(asObject(messages[i]).role) !== "assistant") continue
    const text = messageText(messages[i]).replace(/\s+/g, " ").trim()
    if (text) lines.push(`assistant: ${text}`)
    break
  }
  const joined = lines.join("\n")
  if (!joined) return "Conversation compacted locally; earlier content omitted."
  return joined.length <= maxLength ? joined : `${joined.slice(0, maxLength - 1).trimEnd()}…`
}

// ---------- a model's window ----------

// The input window opencode itself uses: the input limit when the catalog has one, capped at
// the context limit. Unknown in both places is no limit at all.
export function windowOf(model: Pick<ModelInfo, "limit"> | undefined): number {
  const limit = asObject(model?.limit)
  const context = optNumber(limit.context)
  const input = optNumber(limit.input)
  const usable = Math.min(
    input === undefined ? Number.POSITIVE_INFINITY : input,
    context === undefined ? Number.POSITIVE_INFINITY : context,
  )
  return Number.isFinite(usable) ? usable : Number.POSITIVE_INFINITY
}

// Whether a session of this size can be sent to this model, with room to spare for the
// answer. `headroom` is the share of the window a request may fill.
export function fits(window: number, tokens: number, headroom: number) {
  if (!Number.isFinite(window)) return true
  if (tokens <= 0) return true
  return tokens <= window * headroom
}

// ---------- what providers have said ----------

export type TokenLimitKind = "context" | "rate-window" | "request" | "output"

export interface TokenLimit {
  kind: TokenLimitKind
  // Tokens the provider accepts per request, when it said so.
  accepted?: number | undefined
  // Tokens the provider refused, when it said so.
  requested?: number | undefined
}

export { parseTokenLimit as tokenLimit } from "./lib.mts"

// ---------- learned limits ----------

export interface LearnedLimit {
  // The largest request this model is known to have taken.
  accepted: number
  // The smallest request this model is known to have refused, when a count was reported.
  rejected: number
  at: number
}

export type Learned = Record<string, LearnedLimit>

const FILE = "cache/token-limits.json"
// One entry per model, kept for a week: a limit a provider published once is still true later,
// and a very old one may have been raised.
export const LEARNED_TTL = 7 * 864e5
export const LEARNED_MAX = 200

export const loadLearned = (dir = DIR): Learned => {
  const out: Learned = {}
  const doc = asObject(readJSON(path.join(dir, FILE)))
  const now = Date.now()
  for (const [id, v] of Object.entries(asObject(doc.models))) {
    const l = asObject(v)
    const accepted = optNumber(l.accepted)
    const at = optNumber(l.at) ?? 0
    if (accepted === undefined || now - at > LEARNED_TTL) continue
    out[id] = { accepted, rejected: optNumber(l.rejected) ?? 0, at }
  }
  return out
}

export function saveLearned(learned: Learned, dir = DIR) {
  const entries = Object.entries(learned).sort((a, b) => b[1].at - a[1].at).slice(0, LEARNED_MAX)
  try {
    fs.mkdirSync(path.join(dir, "cache"), { recursive: true })
    writeJSONAtomic(path.join(dir, FILE), { models: Object.fromEntries(entries) })
  } catch {
    // A learned limit is an optimization, never worth failing a session over.
  }
}

// A model may take a request of this size when what we have learned still allows it.
export function allowsModel(learned: Learned, id: string, tokens: number) {
  if (tokens <= 0) return true
  const l = learned[id]
  if (!l) return true
  return tokens <= l.accepted
}

// The window the router plans against: the catalog's, tightened by what the provider said. A
// limit nobody reported (0) is no limit at all.
export function effectiveWindow(model: ModelInfo | undefined, learned: Learned, id: string) {
  const own = model ? windowOf(model) : Number.POSITIVE_INFINITY
  const l = learned[id]
  return l && l.accepted > 0 && l.accepted < own ? l.accepted : own
}

export interface TokenVerdict {
  ok: boolean
  window: number
  reason?: string
}

// Whether a session of `tokens` can go to `id` right now: the catalog window, the learned
// limit and the model itself all have to agree.
export function canTake(model: ModelInfo | undefined, learned: Learned, id: string, tokens: number, headroom: number): TokenVerdict {
  const window = effectiveWindow(model, learned, id)
  if (fits(window, tokens, headroom)) return { ok: true, window }
  return { ok: false, window, reason: `${id} takes at most ${window} tokens, the session needs ${tokens}` }
}

// The largest window among candidates, for the "nothing fits" case. No candidates at all is
// no window: there is nothing to wait for.
export function largestWindow(ids: readonly string[], models: Map<string, ModelInfo>, learned: Learned) {
  let best = 0
  for (const id of ids) best = Math.max(best, effectiveWindow(models.get(id), learned, id))
  return best > 0 ? best : Number.POSITIVE_INFINITY
}