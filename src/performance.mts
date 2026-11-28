import fs from "node:fs"
import path from "node:path"
import { DIR } from "./lib.mts"

const FILE = path.join(DIR, "performance.jsonl")

export interface PerformanceEvent {
  model: string
  outcome: "success" | "failure" | "quota" | "interrupted"
  durationMs?: number
  at: number
}

export function recordPerformance(
  event: Omit<PerformanceEvent, "at">
) {
  try {
    fs.appendFileSync(
      FILE,
      JSON.stringify({ ...event, at: Date.now() }) + "\n",
      { mode: 0o600 }
    )
  } catch {
    // Metrics must never interrupt a session.
  }
}

export function loadPerformance() {
  const result = new Map<string, {
    success: number
    failure: number
    quota: number
    interrupted: number
    durations: number[]
  }>()

  try {
    const cutoff = Date.now() - 7 * 864e5

    for (const line of fs.readFileSync(FILE, "utf8").split("\n")) {
      try {
        const e = JSON.parse(line) as PerformanceEvent

        if (!e.model || e.at < cutoff) continue

        const m = result.get(e.model) ?? {
          success: 0,
          failure: 0,
          quota: 0,
          interrupted: 0,
          durations: []
        }

        if (e.outcome === "success") {
          m.success++
          if (typeof e.durationMs === "number")
            m.durations.push(e.durationMs)
        }

        if (e.outcome === "failure") m.failure++
        if (e.outcome === "quota") m.quota++
        if (e.outcome === "interrupted") m.interrupted++

        result.set(e.model, m)
      } catch {}
    }
  } catch {}

  return result
}
