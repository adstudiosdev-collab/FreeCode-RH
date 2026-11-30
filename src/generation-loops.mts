// Generation-loop detection in streaming text and reasoning.
// Adapted from terry2010/opencode-loop-recover (MIT) — see LICENSE at end of file.
//
// Generated text is held only in bounded in-memory buffers while detection runs. Only hashes and
// numbers are logged; the detector itself writes nothing to disk and transmits nothing. It is purely
// observational: it never calls interrupt, prompt, synthetic, switchModel, compaction or temperature changes.

// --- circular text buffer ----------------------------------------------------------

const DEFAULT_WINDOW_CHARS = 8192 // UTF-16 code units retained per stream

export class CircularText {
  private buf = new Uint16Array(DEFAULT_WINDOW_CHARS)
  private head = 0
  private len = 0
  private total = 0 // all chars ever pushed

  push(delta: string): number {
    for (let i = 0; i < delta.length; i++) {
      this.buf[this.head] = delta.charCodeAt(i)
      this.head = (this.head + 1) % DEFAULT_WINDOW_CHARS
      if (this.len < DEFAULT_WINDOW_CHARS) this.len++
      this.total++
    }
    return this.total
  }

  // Return the most recent `n` chars (up to len)
  tail(n: number): string {
    n = Math.min(n, this.len)
    if (n === 0) return ""
    const out = new Array<string>(Math.ceil(n / 1024))
    let idx = 0
    const start = (this.head - n + DEFAULT_WINDOW_CHARS) % DEFAULT_WINDOW_CHARS
    let remain = n
    let pos = start
    while (remain > 0) {
      const chunk = Math.min(remain, 1024, DEFAULT_WINDOW_CHARS - pos)
      out[idx++] = String.fromCharCode(...this.buf.subarray(pos, pos + chunk))
      pos = (pos + chunk) % DEFAULT_WINDOW_CHARS
      remain -= chunk
    }
    return out.join("")
  }

  get length(): number { return this.total }
  get windowLength(): number { return this.len }

  clear() { this.head = this.len = this.total = 0 }
}

// --- meaningful-content filters ----------------------------------------------------

// "Substantive" characters: letters, numbers, Han/Kana/Hangul scripts.
const SUBSTANTIVE_RE = /[\p{L}\p{N}]/u

function substantiveRatio(text: string): number {
  if (text.length === 0) return 0
  let n = 0
  for (const ch of text) if (SUBSTANTIVE_RE.test(ch)) n++
  return n / [...text].length
}

// A unit has "sentence shape" if it contains at least two word-like tokens
// (alphabetic word >=2 chars, or any CJK/Kana/Hangul character).
function hasSentenceShape(text: string): boolean {
  const m = text.match(/[A-Za-z]{2,}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)
  return (m?.length ?? 0) >= 2
}

export interface MeaningfulOptions {
  minDistinctChars: number
  minSubstantiveRatio: number
  minSentenceChars: number // pool unit minimum length
}

const DEFAULT_MEANINGFUL: MeaningfulOptions = {
  minDistinctChars: 2,
  minSubstantiveRatio: 0.3,
  minSentenceChars: 8,
}

export function isMeaningfulUnit(text: string, opts: MeaningfulOptions = DEFAULT_MEANINGFUL): boolean {
  if (text.length < opts.minSentenceChars) return false
  if (new Set(text).size < opts.minDistinctChars) return false
  return substantiveRatio(text) >= opts.minSubstantiveRatio
}

// --- five detection layers ---------------------------------------------------------

export type LoopKind = "periodic" | "ngram" | "anchor" | "charrun" | "pool"

export { detectPeriodic, detectNgram, detectAnchor, detectCharRun, detectPool }

export interface LoopHit {
  kind: LoopKind
  // hash of the repeated segment (sha256 truncated to 16 hex chars)
  hash: string
  // total stream length at detection
  streamLength: number
  // repetition parameters for diagnostics
  period?: number
  repeats?: number
  unitLength?: number
  cutStart?: number
}

// Hash helper: sha256 of a string, truncated.
async function hashSegment(text: string): Promise<string> {
  const crypto = await import("node:crypto")
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)
}

/** 1) Periodic scan: tail N periods identical (period 8..256). */
async function detectPeriodic(text: string, opts: {
  minPeriod: number, maxPeriod: number, periodRepeats: number,
  meaningful: MeaningfulOptions
}): Promise<LoopHit | null> {
  const len = text.length
  const max = Math.min(opts.maxPeriod, Math.floor(len / opts.periodRepeats))
  for (let period = opts.minPeriod; period <= max; period++) {
    const need = period * opts.periodRepeats
    const tail = text.slice(len - need)
    const unit = tail.slice(0, period)
    if (!isMeaningfulUnit(unit, opts.meaningful)) continue
    let ok = true
    for (let r = 1; r < opts.periodRepeats; r++) {
      if (tail.slice(r * period, (r + 1) * period) !== unit) { ok = false; break }
    }
    if (ok) {
      let start = len - need
      while (start > 0 && text[start - 1] === text[start - 1 + period]) start--
      const h = await hashSegment(unit)
      return { kind: "periodic", hash: h, streamLength: len, period, repeats: opts.periodRepeats, cutStart: start }
    }
  }
  return null
}

/** 2) n-gram: same 64-char block appears >=3 times in recent window (step 1, no blind spots). */
async function detectNgram(text: string, opts: {
  ngramSize: number, ngramRepeats: number, ngramWindow: number,
  meaningful: MeaningfulOptions
}): Promise<LoopHit | null> {
  const window = text.length > opts.ngramWindow ? text.slice(-opts.ngramWindow) : text
  const size = opts.ngramSize
  const counts = new Map<string, { n: number; first: number }>()
  for (let i = 0; i + size <= window.length; i++) {
    const seg = window.slice(i, i + size)
    if (!isMeaningfulUnit(seg, opts.meaningful)) continue
    const e = counts.get(seg)
    if (e) {
      e.n++
      if (e.n >= opts.ngramRepeats) {
        const offset = text.length - window.length
        const h = await hashSegment(seg)
        return { kind: "ngram", hash: h, streamLength: text.length, unitLength: size, repeats: e.n, cutStart: offset + e.first }
      }
    } else {
      counts.set(seg, { n: 1, first: i })
    }
  }
  return null
}

/** 3) Anchor: tail 512-char block appears earlier, extended backwards. */
async function detectAnchor(text: string, opts: {
  anchorSize: number, anchorWindow: number,
  meaningful: MeaningfulOptions
}): Promise<LoopHit | null> {
  const size = opts.anchorSize
  if (text.length < size * 2) return null
  const window = text.length > opts.anchorWindow ? text.slice(-opts.anchorWindow) : text
  if (window.length < size * 2) return null
  const anchor = window.slice(-size)
  if (!isMeaningfulUnit(anchor, opts.meaningful)) return null
  const head = window.slice(0, -size)
  const idx = head.lastIndexOf(anchor)
  if (idx === -1) return null
  let extended = size
  let i = idx - 1, j = window.length - size - 1
  while (i >= 0 && j >= 0 && window[i] === window[j]) { extended++; i--; j-- }
  const offset = text.length - window.length
  const h = await hashSegment(anchor)
  return { kind: "anchor", hash: h, streamLength: text.length, unitLength: extended, cutStart: offset + i + 1 }
}

/** 4) Char run: same substantive char repeated >= runMinChars in recent window. */
async function detectCharRun(text: string, opts: {
  runMinChars: number, poolWindow: number,
  meaningful: MeaningfulOptions
}): Promise<LoopHit | null> {
  const window = text.length > opts.poolWindow ? text.slice(-opts.poolWindow) : text
  const offset = text.length - window.length
  if (window.length < opts.runMinChars) return null
  let i = window.length - 1
  while (i >= 0) {
    const ch = window[i]!
    if (!SUBSTANTIVE_RE.test(ch)) { i--; continue }
    let j = i
    while (j >= 0 && window[j] === ch) j--
    const runLen = i - j
    if (runLen >= opts.runMinChars) {
      const unit = ch.repeat(runLen)
      const h = await hashSegment(unit)
      return { kind: "charrun", hash: h, streamLength: text.length, unitLength: 1, repeats: runLen, cutStart: offset + j + 1 }
    }
    i = j
  }
  return null
}

/** 5) Phrase pool: same sentence-like unit appears >= poolMinRepeats (split on punctuation). */
async function detectPool(text: string, opts: {
  poolWindow: number, poolMinRepeats: number,
  meaningful: MeaningfulOptions
}): Promise<LoopHit | null> {
  const window = text.length > opts.poolWindow ? text.slice(-opts.poolWindow) : text
  const offset = text.length - window.length
  // Split on common sentence/line terminators.
  const units = window.split(/[。！？!?\n;；.]/)
  const counts = new Map<string, { n: number; first: number }>()
  let pos = 0
  for (const raw of units) {
    const u = raw.trim()
    const start = pos
    pos += raw.length + 1
    if (u.length < opts.meaningful.minSentenceChars) continue
    if (!isMeaningfulUnit(u, opts.meaningful)) continue
    if (!hasSentenceShape(u)) continue
    const e = counts.get(u)
    if (e) {
      e.n++
      if (e.n >= opts.poolMinRepeats) {
        const h = await hashSegment(u)
        return { kind: "pool", hash: h, streamLength: text.length, unitLength: u.length, repeats: e.n, cutStart: offset + e.first }
      }
    } else {
      counts.set(u, { n: 1, first: start })
    }
  }
  return null
}

// --- per-stream detector -----------------------------------------------------------

export interface StreamDetectorOptions {
  // common
  checkEvery: number       // run detection every N chars accumulated
  minLen: number           // don't run before this many chars total
  // periodic
  minPeriod: number
  maxPeriod: number
  periodRepeats: number
  // n-gram
  ngramSize: number
  ngramRepeats: number
  ngramWindow: number
  // anchor
  anchorSize: number
  anchorWindow: number
  // char run
  runMinChars: number
  // pool
  poolWindow: number
  poolMinRepeats: number
  // meaningful filters
  minDistinctChars: number
  minSubstantiveRatio: number
  minSentenceChars: number
}

export const DEFAULT_TEXT_OPTS: StreamDetectorOptions = {
  checkEvery: 32, minLen: 256,
  minPeriod: 8, maxPeriod: 256, periodRepeats: 4,
  ngramSize: 64, ngramRepeats: 3, ngramWindow: 2048,
  anchorSize: 512, anchorWindow: 8192,
  runMinChars: 128,
  poolWindow: 8192, poolMinRepeats: 4,
  minDistinctChars: 2, minSubstantiveRatio: 0.3, minSentenceChars: 8,
}

// Reasoning stream is more conservative: higher thresholds, longer minLen.
export const DEFAULT_REASONING_OPTS: StreamDetectorOptions = {
  checkEvery: 32, minLen: 512,
  minPeriod: 16, maxPeriod: 256, periodRepeats: 5,
  ngramSize: 64, ngramRepeats: 4, ngramWindow: 2048,
  anchorSize: 512, anchorWindow: 8192,
  runMinChars: 192,
  poolWindow: 8192, poolMinRepeats: 8,
  minDistinctChars: 2, minSubstantiveRatio: 0.3, minSentenceChars: 12,
}

function mergeOpts(base: StreamDetectorOptions, patch?: Partial<StreamDetectorOptions>): StreamDetectorOptions {
  const out = { ...base }
  if (patch) for (const k of Object.keys(patch) as (keyof StreamDetectorOptions)[]) {
    const v = patch[k]
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
  }
  // sanity
  if (out.minPeriod < 1) out.minPeriod = 1
  if (out.maxPeriod < out.minPeriod) out.maxPeriod = out.minPeriod
  if (out.periodRepeats < 2) out.periodRepeats = 2
  if (out.ngramRepeats < 2) out.ngramRepeats = 2
  if (out.runMinChars < 16) out.runMinChars = 16
  return out
}

export class StreamLoopDetector {
  private text = new CircularText()
  private nextCheck = 0
  private readonly opts: StreamDetectorOptions
  private readonly meaningful: MeaningfulOptions

  constructor(opts: StreamDetectorOptions) {
    this.opts = opts
    this.meaningful = {
      minDistinctChars: opts.minDistinctChars,
      minSubstantiveRatio: opts.minSubstantiveRatio,
      minSentenceChars: opts.minSentenceChars,
    }
    this.nextCheck = opts.minLen
  }

  async push(delta: string): Promise<LoopHit | null> {
    const total = this.text.push(delta)
    if (total < this.nextCheck) return null
    this.nextCheck = total - (total % this.opts.checkEvery) + this.opts.checkEvery
    const tail = this.text.tail(Math.max(this.opts.anchorWindow, this.opts.poolWindow, this.opts.ngramWindow, this.opts.maxPeriod * this.opts.periodRepeats, this.opts.runMinChars))
    return this.analyze(tail, total)
  }

  // Called with the full authoritative text from an `ended` event.
  // Replaces the internal buffer with the tail of the full text and forces a check.
  reconcile(fullText: string): Promise<LoopHit | null> {
    // rebuild circular from tail of fullText (up to window)
    const keep = Math.min(fullText.length, DEFAULT_WINDOW_CHARS)
    const tail = fullText.slice(-keep)
    this.text.clear()
    this.text.push(tail)
    this.nextCheck = fullText.length - (fullText.length % this.opts.checkEvery) + this.opts.checkEvery
    return this.analyze(tail, fullText.length)
  }

  private async analyze(text: string, _streamLength: number): Promise<LoopHit | null> {
    if (text.length < this.opts.minLen) return null
    const hits = await Promise.all([
      detectPeriodic(text, {
        minPeriod: this.opts.minPeriod, maxPeriod: this.opts.maxPeriod, periodRepeats: this.opts.periodRepeats,
        meaningful: this.meaningful,
      }),
      detectNgram(text, {
        ngramSize: this.opts.ngramSize, ngramRepeats: this.opts.ngramRepeats, ngramWindow: this.opts.ngramWindow,
        meaningful: this.meaningful,
      }),
      detectAnchor(text, {
        anchorSize: this.opts.anchorSize, anchorWindow: this.opts.anchorWindow,
        meaningful: this.meaningful,
      }),
      detectCharRun(text, {
        runMinChars: this.opts.runMinChars, poolWindow: this.opts.poolWindow,
        meaningful: this.meaningful,
      }),
      detectPool(text, {
        poolWindow: this.opts.poolWindow, poolMinRepeats: this.opts.poolMinRepeats,
        meaningful: this.meaningful,
      }),
    ])
    const hit = hits.find(h => h !== null)
    return hit ?? null
  }

  get length(): number { return this.text.length }
  get windowLength(): number { return this.text.windowLength }
}

// --- manager: coordinates multiple streams, handles events, memory bounds ----------

export interface GenerationLoopsConfig {
  enabled: boolean | "adaptive"
  // memory limits
  maxBuffers: number          // active stream states
  staleMs: number             // evict inactive after this many ms
  // per-stream-type thresholds (partial, merged with defaults)
  text?: Partial<StreamDetectorOptions>
  reasoning?: Partial<StreamDetectorOptions>
}

export const DEFAULT_GENERATION_LOOPS: GenerationLoopsConfig = {
  enabled: false, // disabled by default; "adaptive" watches free/adaptive only
  maxBuffers: 128,
  staleMs: 15 * 60 * 1000,
  text: {},
  reasoning: {},
}

export type StreamType = "text" | "reasoning"

export interface StreamKey {
  sessionID: string
  assistantMessageID: string
  ordinal: number
  type: StreamType
}

function keyToString(k: StreamKey): string {
  return `${k.sessionID}:${k.assistantMessageID}:${k.ordinal}:${k.type}`
}

export interface StreamState {
  detector: StreamLoopDetector
  key: StreamKey
  lastAt: number
  discontinuous: boolean
  hitLogged: boolean
}

interface CompletedRecord {
  key: string
  sessionID: string
  length: number
  hash: string
  at: number
}

export class GenerationLoopManager {
  private active = new Map<string, StreamState>()
  private completed = new Map<string, CompletedRecord>()
  private discarded = new Map<string, string>() // evicted stream key -> owning session
  private config: GenerationLoopsConfig
  private log: (msg: string) => void

  constructor(config: GenerationLoopsConfig, log: (msg: string) => void) {
    this.config = config
    this.log = log
  }

  // Determine if detection is active for a given mode.
  private isEnabled(mode: string): boolean {
    const e = this.config.enabled
    return e === true || (e === "adaptive" && mode === "adaptive")
  }

  private getOpts(type: StreamType): StreamDetectorOptions {
    const base = type === "text" ? DEFAULT_TEXT_OPTS : DEFAULT_REASONING_OPTS
    const patch = type === "text" ? this.config.text : this.config.reasoning
    return mergeOpts(base, patch)
  }

  private getOrCreate(key: StreamKey): StreamState {
    const ks = keyToString(key)
    let st = this.active.get(ks)
    if (!st) {
      // enforce maxBuffers
      if (this.active.size >= this.config.maxBuffers) {
        const oldest = this.active.keys().next().value
        if (oldest) {
          const old = this.active.get(oldest)!
          this.discarded.set(oldest, old.key.sessionID)
          this.completed.set(oldest, {
            key: oldest, sessionID: old.key.sessionID, length: old.detector.length,
            hash: "", at: Date.now()
          })
          this.active.delete(oldest)
        }
      }
      st = {
        detector: new StreamLoopDetector(this.getOpts(key.type)),
        key,
        lastAt: Date.now(),
        discontinuous: this.discarded.has(ks), // if we discarded this key earlier, mark discontinuous
        hitLogged: false,
      }
      this.active.set(ks, st)
    } else {
      st.lastAt = Date.now()
      // refresh recency
      this.active.delete(ks)
      this.active.set(ks, st)
    }
    return st
  }

  // Called for each ephemeral delta event.
  async handleDelta(ev: { sessionID: string; assistantMessageID: string; ordinal: number; delta: string; type: StreamType }, mode: string): Promise<LoopHit | null> {
    if (!this.isEnabled(mode)) return null
    const key: StreamKey = { sessionID: ev.sessionID, assistantMessageID: ev.assistantMessageID, ordinal: ev.ordinal, type: ev.type }
    const st = this.getOrCreate(key)
    if (st.discontinuous) return null // suppress detection across gaps
    const hit = await st.detector.push(ev.delta)
    if (hit && !st.hitLogged) {
      st.hitLogged = true
      this.logFinding(key, hit, "delta")
    }
    return hit
  }

  // Called for each durable ended event (authoritative full text).
  async handleEnded(ev: { sessionID: string; assistantMessageID: string; ordinal: number; text: string; type: StreamType }, mode: string): Promise<LoopHit | null> {
    if (!this.isEnabled(mode)) return null
    const key: StreamKey = { sessionID: ev.sessionID, assistantMessageID: ev.assistantMessageID, ordinal: ev.ordinal, type: ev.type }
    const ks = keyToString(key)
    const existing = this.active.get(ks)
    let hit: LoopHit | null = null
    if (existing) {
      // If continuous, reconcile to catch anything the delta checks missed (final tail).
      if (!existing.discontinuous) {
        hit = await existing.detector.reconcile(ev.text)
        if (hit && !existing.hitLogged) {
          existing.hitLogged = true
          this.logFinding(key, hit, "ended")
        }
      } else {
        // Discontinuous: we cannot trust the delta prefix; run detection on full text once.
        const fresh = new StreamLoopDetector(this.getOpts(key.type))
        hit = await fresh.reconcile(ev.text)
        if (hit) this.logFinding(key, hit, "ended-reconciled")
      }
    } else {
      // No deltas seen at all (e.g. stream ended before we got deltas, or during disconnect).
      const fresh = new StreamLoopDetector(this.getOpts(key.type))
      hit = await fresh.reconcile(ev.text)
      if (hit) this.logFinding(key, hit, "ended-only")
    }
    // Record completion (for duplicate-ended dedup) and remove active state.
    if (hit) {
      this.completed.set(ks, { key: ks, sessionID: key.sessionID, length: hit.streamLength, hash: hit.hash, at: Date.now() })
    }
    this.active.delete(ks)
    return hit
  }

  private logFinding(key: StreamKey, hit: LoopHit, source: "delta" | "ended" | "ended-reconciled" | "ended-only") {
    this.log(`generation loop ${key.sessionID}: ${hit.kind} in ${key.type} (${source}), len=${hit.streamLength}, hash=${hit.hash}${key.type === "reasoning" ? ", reasoning" : ""}`)
  }

  // Called when the event stream drops (network disconnect, process crash, etc.).
  // Marks all active buffers as discontinuous so no future delta is trusted.
  markDiscontinuous() {
    for (const st of this.active.values()) st.discontinuous = true
  }

  // Called when a session is deleted: forget everything belonging to it.
  forgetSession(sessionID: string) {
    for (const [ks, st] of this.active) if (st.key.sessionID === sessionID) this.active.delete(ks)
    for (const [ks, rec] of this.completed) if (rec.sessionID === sessionID) this.completed.delete(ks)
    for (const [ks, owner] of this.discarded) if (owner === sessionID) this.discarded.delete(ks)
  }

  // Periodic cleanup of stale active states and old completed/discarded records.
  prune(now = Date.now()) {
    for (const [ks, st] of this.active) {
      if (now - st.lastAt > this.config.staleMs) {
        this.discarded.set(ks, st.key.sessionID)
        this.completed.set(ks, { key: ks, sessionID: st.key.sessionID, length: st.detector.length, hash: "", at: now })
        this.active.delete(ks)
      }
    }
    // bound completed/discarded maps (keep last 2 * maxBuffers)
    const maxRec = this.config.maxBuffers * 2
    if (this.completed.size > maxRec) {
      const toDel = [...this.completed.keys()].slice(0, this.completed.size - maxRec)
      for (const k of toDel) this.completed.delete(k)
    }
    if (this.discarded.size > maxRec) {
      const toDel = [...this.discarded.keys()].slice(0, this.discarded.size - maxRec)
      for (const k of toDel) this.discarded.delete(k)
    }
  }

  // Diagnostics for tests/memory reporting.
  stats() {
    let totalChars = 0
    for (const st of this.active.values()) totalChars += st.detector.windowLength
    return {
      active: this.active.size,
      completed: this.completed.size,
      discarded: this.discarded.size,
      bufferedChars: totalChars,
      // each active buffer holds up to DEFAULT_WINDOW_CHARS UTF-16 units (2 bytes each)
      estimatedBytes: this.active.size * DEFAULT_WINDOW_CHARS * 2,
    }
  }
}

// --- MIT License (terry2010/opencode-loop-recover) -----------------------------------
// The detection algorithms above are adapted from terry2010/opencode-loop-recover
// (commit 4600e20cfe5417075d06de026c02f1a462665178, MIT License).
//
// MIT License
//
// Copyright (c) 2026 terry2010
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.