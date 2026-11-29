// Model choice by specialty. The ranking already carries, per model, how it did on each board it
// appears on (as a share of that board, 0..1). Those are the same numbers the general score is
// weighted from; a task that is mostly coding, or mostly research, should be weighted differently.
//
// This re-weights what the ranking already knows. It invents nothing: when a speciality's boards are
// not there for a model, the model has no speciality score, and the router falls back to the general
// one rather than treating a missing board as a zero.
import type { Specialty } from "./adaptive.mts"

// What a ranking entry says about one board.
export interface BoardScore {
  pct: number
}

// How each speciality weighs the boards it cares about. The names are the ranking's own source
// keys, so a ranking with only some of them still works: the weights are normalised over what is
// there.
export const SPECIALTY_WEIGHTS: Record<Specialty, Record<string, number>> = {
  coding: { aa_coding: 0.45, arena_agent: 0.25, arena_webdev: 0.2, arena_text: 0.1 },
  algorithms: { aa_intelligence: 0.4, aa_coding: 0.35, arena_agent: 0.15, arena_text: 0.1 },
  security: { aa_agentic: 0.4, arena_agent: 0.35, aa_coding: 0.25 },
  design: { arena_webdev: 0.55, arena_text: 0.25, arena_agent: 0.2 },
  research: { arena_text: 0.45, aa_intelligence: 0.35, arena_webdev: 0.2 },
  review: { arena_agent: 0.4, aa_coding: 0.35, arena_text: 0.25 },
  docs: { arena_text: 0.6, arena_agent: 0.25, arena_webdev: 0.15 },
  general: {},
}

// How a model did on the boards a speciality cares about, as one number in 0..1, or undefined when
// none of those boards has anything to say about it.
export function specialtyScore(sources: Record<string, BoardScore> | undefined, weights: Record<string, number>): number | undefined {
  if (!sources) return undefined
  let sum = 0
  let weight = 0
  for (const [board, w] of Object.entries(weights)) {
    const hit = sources[board]
    // Only a board the model actually appears on counts: a missing board is not a zero.
    if (!hit || !Number.isFinite(hit.pct)) continue
    sum += hit.pct * w
    weight += w
  }
  if (weight <= 0) return undefined
  return Math.max(0, Math.min(1, sum / weight))
}

// The weights for a speciality, with the user's overrides folded over the defaults. An unknown
// speciality keeps the defaults it can use, and the general one stays as it is.
export function weightsFor(specialty: string, overrides: Record<string, Record<string, number>> = {}): Record<string, number> {
  const base = SPECIALTY_WEIGHTS[specialty as Specialty]
  return { ...(base ?? {}), ...(overrides[specialty] ?? {}) }
}

// How confident the classification has to be before the speciality's boards are used to order the
// candidates. Below this, the general score decides: a guess is not worth acting on.
export const SPECIALTY_MIN_CONFIDENCE = 0.5

// Whether the router should order by this task's speciality at all.
export function useSpecialty(specialty: string | undefined, confidence: number | undefined): boolean {
  if (!specialty || specialty === "general") return false
  return (confidence ?? 0) >= SPECIALTY_MIN_CONFIDENCE
}