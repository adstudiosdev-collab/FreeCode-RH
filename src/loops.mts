// Loop detection: the router notices when an agent keeps asking for the same thing and getting the
// same answer, and does something about it before the turn is spent.
//
// Why this exists. In the session that motivated it, the model ran the same command 29 times in 40
// seconds, then 31 times another one, and every single call came back with the same answer. The
// tools worked, the router did not interfere and the session was never compacted: the model simply
// lost track of what it had already done. A human watching would have said "stop, do something
// else". The router says it too, and can change the model for a fresh look at the same context.
//
// Privacy: only local hashes of a call's arguments and of its result are kept. Nothing of either is
// stored, logged or transmitted: the detector answers "is this the same as before?", never "what
// did it say?".

// What a finished tool call left behind. Both hashes are short, stable digests of the argument and
// the result as opencode reported them; they are never the arguments themselves.
export interface LoopCall {
  sessionID: string
  // The id opencode gave the call, to join the two events that describe it.
  callID: string
  // A local hash of the arguments (what was asked).
  args?: string | undefined
  // A local hash of the result (what came back), once it has.
  result?: string | undefined
  // When the call was made, epoch ms.
  at: number
}

// When to speak up, and what to do about it.
export interface LoopConfig {
  // Where detection is on. The default is "adaptive" only: the mode that asks the router to choose
  // per turn is the one that can recover by changing models. `true` turns it on everywhere and
  // `false` is an explicit opt-out, so a user's choice is never overridden by the default.
  enabled: boolean | "adaptive"
  // How many identical calls (same arguments, same answer) inside the window before it is a loop.
  minRepeats: number
  // How far back identical calls are counted, in ms. A command repeated an hour later after real
  // work in between is a new question, not a loop.
  windowMs: number
  // What to do: log always; "warn" also tells the model; "model" also changes the model once.
  action: "log" | "warn" | "model"
  // How long to stay quiet after an intervention on the same session: this is what keeps the
  // recovery from cycling.
  cooldownMs: number
  // How many interventions one session may have per window, so a loop the router cannot break
  // cannot make it change models over and over either.
  maxPerSession: number
}

// The defaults: conservative. A loop has to be unmistakable before the router says anything, and it
// never acts more than once per session inside its cooldown.
export const DEFAULT_LOOPS: LoopConfig = {
  enabled: "adaptive",
  minRepeats: 5,
  windowMs: 5 * 60e3,
  action: "model",
  cooldownMs: 10 * 60e3,
  maxPerSession: 3,
}

// A loop found, described by numbers only: how many times, how far apart, and which session.
export interface LoopFinding {
  sessionID: string
  // How many identical calls there were.
  repeats: number
  // The hash of the arguments alone, for the log line.
  args: string
  // The first and the last of them, epoch ms.
  firstAt: number
  lastAt: number
}

// A local digest of a value. Only ever used to compare two values for equality: nothing is derived
// from it and it is not reversible in practice.
export function digest(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null)
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  // Two 32-bit halves, so two different arguments do not collide in the common case.
  let g = 0x9e3779b9 ^ text.length
  for (let i = text.length - 1; i >= 0; i--) {
    g ^= text.charCodeAt(i) * (i + 1)
    g = Math.imul(g, 0x85ebca6b) >>> 0
  }
  return `${h.toString(16).padStart(8, "0")}${g.toString(16).padStart(8, "0")}`
}

// Drop what outlived the window, so the record cannot grow with a long session.
export function pruneCalls(calls: readonly LoopCall[], now: number, windowMs: number): LoopCall[] {
  return calls.filter((c) => now - c.at <= windowMs)
}

// Count how many times each (arguments, result) pair was asked, and how far apart.
// A pair whose result is not known yet is left out: a call that has not answered is not proof of
// anything, and it may yet be the thing that breaks the loop.
export function repetitions(calls: readonly LoopCall[]): Map<string, { count: number; firstAt: number; lastAt: number }> {
  const seen = new Map<string, { count: number; firstAt: number; lastAt: number }>()
  for (const c of calls) {
    if (!c.args || !c.result) continue
    const key = `${c.args}/${c.result}`
    const found = seen.get(key)
    if (found) {
      found.count++
      found.lastAt = Math.max(found.lastAt, c.at)
    } else seen.set(key, { count: 1, firstAt: c.at, lastAt: c.at })
  }
  return seen
}

// The rules as they apply to one mode. A config is never passed around with `"adaptive"` still in
// it: that string is truthy, and a detector that read it as a boolean would police every mode.
export function loopsFor(cfg: LoopConfig, mode: string): LoopConfig {
  const on = cfg.enabled === true || (cfg.enabled === "adaptive" && mode === "adaptive")
  return on ? { ...cfg, enabled: true } : { ...cfg, enabled: false }
}

// The worst repetition in a session right now, if it is past the configured count. Only calls from
// this session and inside the window count: a session that repeated itself ten minutes ago and has
// worked since is not in a loop now.
export function findLoop(calls: readonly LoopCall[], cfg: LoopConfig, sessionID: string, now = Date.now()): LoopFinding | undefined {
  if (!cfg.enabled) return undefined
  const here = pruneCalls(calls.filter((c) => c.sessionID === sessionID), now, cfg.windowMs)
  let worst: LoopFinding | undefined
  for (const [key, r] of repetitions(here)) {
    if (r.count < Math.max(2, cfg.minRepeats)) continue
    // A pair asked `count` times inside the window is the loop, whatever else happened in between:
    // the alternating A-B-A-B case is exactly this.
    if (!worst || r.count > worst.repeats) {
      worst = { sessionID, repeats: r.count, args: key.split("/")[0] ?? key, firstAt: r.firstAt, lastAt: r.lastAt }
    }
  }
  return worst
}

// Whether an intervention may happen now: the finding is real, the session is past its cooldown and
// it has not already spent its budget. This is the whole guard against a recovery loop.
export function mayIntervene(finding: LoopFinding | undefined, lastAt: number, used: number, cfg: LoopConfig, now = Date.now()): boolean {
  if (!finding) return false
  if (used >= Math.max(1, cfg.maxPerSession)) return false
  if (now - lastAt < cfg.cooldownMs) return false
  return true
}

// What the router tells the model. It describes the shape of the loop by numbers, so the notice
// carries no content of the work itself.
export function loopNotice(finding: LoopFinding): string {
  const seconds = Math.round((finding.lastAt - finding.firstAt) / 1000)
  return [
    `SYSTEM NOTICE (router): the same tool call has run ${finding.repeats} times in the last ${seconds}s`,
    "and every time it came back with the same answer.",
    "Do not run it again: it is not going to change.",
    "Say what you already know, or do something else: read a different file, ask the user, or",
    "report what you have found so far.",
  ].join(" ")
}

// How many calls a session may keep: the window plus a margin, so a busy session does not grow the
// record without bound.
export const MAX_CALLS = 500

// Keep a bounded, windowed record of the finished calls of one session.
export function observe(calls: readonly LoopCall[], call: LoopCall, now = Date.now(), windowMs = DEFAULT_LOOPS.windowMs): LoopCall[] {
  const rest = pruneCalls(calls.filter((c) => c.callID !== call.callID), now, windowMs)
  if (rest.length >= MAX_CALLS) return rest.slice(-MAX_CALLS + 1).concat(call)
  return rest.concat(call)
}

// Fill in the result of a call that has already been recorded. Returns the list unchanged when the
// call is not there: a result for something the detector never saw is not its business.
export function withResult(calls: readonly LoopCall[], callID: string, result: string): LoopCall[] {
  return calls.map((c) => (c.callID === callID ? { ...c, result } : c))
}