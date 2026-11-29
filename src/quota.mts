// Quota the providers themselves report. opencode hands the response to the plugin with the
// provider's own headers, and several of them state plainly how much is left:
// x-ratelimit-remaining-requests, x-ratelimit-remaining-tokens, and how long until the window
// refills. That is a real number, not an inference from failures, and it lets the router stop
// offering a provider that has just said it has nothing left — before the request that would
// discover it the hard way.
//
// Only numbers are kept: a header is parsed into a count and a timestamp. Nothing else about the
// response is looked at.

// What a provider last said about its own window.
export interface QuotaRecord {
  // Requests and tokens the provider says are still available.
  remainingRequests?: number | undefined
  remainingTokens?: number | undefined
  // The size of the window, when the provider states it.
  limitRequests?: number | undefined
  // When the window refills, epoch ms. Absent when the provider does not say.
  resetAt?: number | undefined
  // When this was learned, epoch ms.
  at: number
}

export type QuotaSnapshot = Record<string, QuotaRecord>

// A provider's own headers, read as text. The router passes a function so this stays pure.
export type Headers = (name: string) => string | null | undefined

// "12s", "700ms", "2m30s", "1h", "3" (plain seconds), or an HTTP date. Everything else is not a
// reset time: a router must not invent one.
export function parseReset(value: string | undefined | null, now = Date.now()): number | undefined {
  if (!value) return undefined
  const text = value.trim()
  if (!text) return undefined
  // Duration form: 1h30m, 2m, 45s, 700ms.
  const d = text.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/i)
  if (d && (d[1] || d[2] || d[3] || d[4])) {
    const ms = (Number(d[1] ?? 0) * 3600 + Number(d[2] ?? 0) * 60 + Number(d[3] ?? 0)) * 1000 + Number(d[4] ?? 0)
    return now + Math.max(0, Math.round(ms))
  }
  // Plain seconds.
  if (/^\d+(?:\.\d+)?$/.test(text)) return now + Math.round(Number(text) * 1000)
  // An HTTP date.
  const when = Date.parse(text)
  if (Number.isFinite(when)) return when
  return undefined
}

// A header as a count. Anything that is not a non-negative integer is absent: a provider that says
// nothing is unknown, and a router never reads silence as zero.
export function parseCount(value: string | undefined | null): number | undefined {
  if (!value) return undefined
  const n = Number(String(value).trim())
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.floor(n)
}

// What a provider said, folded into the snapshot. Fields it does not state keep what the previous
// answer said, so one partial update never erases a fact; an answer that says nothing of the kind
// leaves the record — and its timestamp — exactly as they were.
export function observe(snapshot: QuotaSnapshot, providerID: string, headers: Headers, now = Date.now()): QuotaSnapshot {
  const requests = parseCount(headers("x-ratelimit-remaining-requests"))
  const tokens = parseCount(headers("x-ratelimit-remaining-tokens"))
  const limit = parseCount(headers("x-ratelimit-limit-requests"))
  const reset = parseReset(headers("x-ratelimit-reset-requests"), now)
  if (requests === undefined && tokens === undefined && limit === undefined && reset === undefined) return snapshot
  const prev = snapshot[providerID] ?? { at: now }
  return {
    ...snapshot,
    [providerID]: {
      at: now,
      remainingRequests: requests ?? prev.remainingRequests,
      remainingTokens: tokens ?? prev.remainingTokens,
      limitRequests: limit ?? prev.limitRequests,
      resetAt: reset ?? prev.resetAt,
    },
  }
}

// Drop what outlived its usefulness: a window that has refilled says nothing about the next one.
export function prune(snapshot: QuotaSnapshot, now = Date.now(), ttlMs = 6 * 3600e3): QuotaSnapshot {
  const out: QuotaSnapshot = {}
  for (const [id, r] of Object.entries(snapshot)) if (now - r.at <= ttlMs) out[id] = r
  return out
}

// What the router should think of a provider right now.
//   "unknown" — nothing was ever learned, or what was has had time to refill already.
//   "out"     — the provider itself said it has no requests left, and the window has not refilled.
//   "low"     — the last request or fewer is left: still usable, but a second turn may not be.
//   "ok"      — room to spare.
export type QuotaVerdict = "unknown" | "out" | "low" | "ok"

export function verdict(rec: QuotaRecord | undefined, now = Date.now(), graceMs = 5_000): QuotaVerdict {
  if (!rec) return "unknown"
  // A window whose reset time has passed says nothing about this one: forget it.
  if (rec.resetAt !== undefined && rec.resetAt + graceMs <= now) return "unknown"
  const left = rec.remainingRequests
  if (left === undefined) return "unknown"
  if (left <= 0) return "out"
  const limit = rec.limitRequests
  if (left <= 1 || (limit !== undefined && limit > 0 && left <= Math.max(1, Math.ceil(limit * 0.02)))) return "low"
  return "ok"
}

// How long a provider the router has been told is empty should be left alone: until its window
// refills, and no longer. A provider that never said when it refills is left alone for the ordinary
// cooldown.
export function holdUntil(rec: QuotaRecord | undefined, now = Date.now(), fallbackMs = 60e3): number {
  if (!rec || rec.resetAt === undefined) return now + fallbackMs
  return Math.max(now, rec.resetAt)
}

// How many of a provider's requests it says are left, for the log. Numbers only.
export function describe(rec: QuotaRecord | undefined, now = Date.now()): string {
  if (!rec) return "unknown"
  const left = rec.remainingRequests
  const of = rec.limitRequests === undefined ? "" : `/${rec.limitRequests}`
  const inMs = rec.resetAt === undefined ? "" : `, resets in ${Math.max(0, Math.round((rec.resetAt - now) / 1000))}s`
  return left === undefined ? `unknown${inMs}` : `${left}${of} left${inMs}`
}