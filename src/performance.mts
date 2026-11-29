// What the router has seen of each model: how often it answered, how often it failed, how long
// it took. Only numbers are kept: never a prompt, never an answer, never a credential.
import fs from "node:fs"
import path from "node:path"
import { DIR } from "./lib.mts"

const FILE = path.join(DIR, "performance.jsonl")

// A rotation keeps the file from growing without end; the old copy is dropped.
const MAX_BYTES = 1 << 20
// How long a sample counts.
export const WINDOW_DAYS = 7

export type Outcome =
  // The turn ended well. That says the provider worked, not that the answer was good.
  | "success"
  // The provider failed (transport, server, refused).
  | "failure"
  // The provider's quota is spent.
  | "quota"
  // The turn was interrupted (the user stopped it, or the session ended).
  | "interrupted"
  // The request did not fit the model or the provider's token allowance.
  | "toobig"

export interface PerformanceEvent {
  model: string
  outcome: Outcome
  // The whole turn, model time and tool time together.
  durationMs?: number | undefined
  // The time the model itself took, without the tools.
  inferenceMs?: number | undefined
  // The time the tools took.
  toolMs?: number | undefined
  // The time the turn spent on the router's own work: waits, retries, compaction and the
  // subagent children that ran while this session was idle. Neither the model's nor the tools'.
  overheadMs?: number | undefined
  // How many model steps the turn had.
  steps?: number | undefined
  // How hard the task was, when the router knew.
  difficulty?: string | undefined
  // What kind of work it was, when the router knew.
  specialty?: string | undefined
  at: number
}

export function recordPerformance(event: Omit<PerformanceEvent, "at">) {
  try {
    // A file that grew past its limit is rotated, so it never grows without end.
    const st = fs.statSync(FILE, { throwIfNoEntry: false })
    if (st && st.size > MAX_BYTES) fs.rmSync(FILE, { force: true })
    fs.appendFileSync(
      FILE,
      JSON.stringify({ ...event, at: Date.now() }) + "\n",
      { mode: 0o600 }
    )
  } catch {
    // Metrics must never interrupt a session.
  }
}

export interface ModelMetrics {
  success: number
  failure: number
  quota: number
  interrupted: number
  toobig: number
  durations: number[]
  inference: number[]
  tool: number[]
  // The router's own time in the turns that went well.
  overhead: number[]
  // Successes per difficulty: simple, medium, complex.
  byDifficulty: Record<string, { success: number; failure: number }>
  bySpecialty: Record<string, { success: number; failure: number }>
}

const empty = (): ModelMetrics => ({
  success: 0,
  failure: 0,
  quota: 0,
  interrupted: 0,
  toobig: 0,
  durations: [],
  inference: [],
  tool: [],
  overhead: [],
  byDifficulty: {},
  bySpecialty: {},
})

export function loadPerformance() {
  const result = new Map<string, ModelMetrics>()

  try {
    const cutoff = Date.now() - WINDOW_DAYS * 864e5

    for (const line of fs.readFileSync(FILE, "utf8").split("\n")) {
      try {
        const e = JSON.parse(line) as PerformanceEvent

        if (!e.model || e.at < cutoff) continue

        const m = result.get(e.model) ?? empty()

        if (e.outcome === "success") {
          m.success++
          if (typeof e.durationMs === "number") m.durations.push(e.durationMs)
          if (typeof e.inferenceMs === "number") m.inference.push(e.inferenceMs)
          if (typeof e.toolMs === "number") m.tool.push(e.toolMs)
          if (typeof e.overheadMs === "number") m.overhead.push(e.overheadMs)
        }

        if (e.outcome === "failure") m.failure++
        if (e.outcome === "quota") m.quota++
        if (e.outcome === "interrupted") m.interrupted++
        if (e.outcome === "toobig") m.toobig++

        // What the model was asked to do, so a model can be judged on its own kind of work.
        if (e.difficulty || e.specialty) {
          if (e.difficulty) {
            const d = (m.byDifficulty[e.difficulty] ??= { success: 0, failure: 0 })
            if (e.outcome === "success") d.success++
            else if (e.outcome === "failure" || e.outcome === "quota") d.failure++
          }
          if (e.specialty) {
            const s = (m.bySpecialty[e.specialty] ??= { success: 0, failure: 0 })
            if (e.outcome === "success") s.success++
            else if (e.outcome === "failure" || e.outcome === "quota") s.failure++
          }
        }

        result.set(e.model, m)
      } catch {}
    }
  } catch {}

  return result
}
