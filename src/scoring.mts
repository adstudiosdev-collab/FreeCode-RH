import type { Difficulty } from "./adaptive.mts"

type Metrics = {
  success: number
  failure: number
  durations: number[]
}

export function dynamicScore(
  quality: number,
  metrics: Metrics | undefined,
  mode: string,
  difficulty: Difficulty = "medium",
  sticky = false
) {
  let weights = [0.55, 0.25, 0.20]

  if (mode === "quality")
    weights = [0.80, 0.05, 0.15]

  else if (mode === "efficient")
    weights = [0.30, 0.40, 0.30]

  else if (mode === "adaptive") {
    if (difficulty === "simple")
      weights = [0.35, 0.40, 0.25]

    if (difficulty === "complex")
      weights = [0.75, 0.10, 0.15]
  }

  // Neutral prior prevents one sample from dominating.
  const success = metrics?.success ?? 0
  const failure = metrics?.failure ?? 0
  const reliability = (success + 2.5) /
    (success + failure + 5)

  const durations = (metrics?.durations ?? [])
    .filter(d => Number.isFinite(d) && d > 0)
    .sort((a, b) => a - b)

  let speed = 0.5

  if (durations.length) {
    const median = durations[Math.floor(durations.length / 2)] ?? 0

    const observed = 1 / (1 + median / 15000)
    const confidence = durations.length /
      (durations.length + 5)

    speed = 0.5 + (observed - 0.5) * confidence
  }

  const q = Math.max(0, Math.min(1, quality))

  // Preserve explicit high-priority pins.
  if (quality > 1) return 2 + quality

  const samples = success + failure

  const instabilityPenalty = samples >= 5
    ? Math.max(0, 0.5 - reliability) * 0.30
    : 0

  const [wQuality, wSpeed, wReliability] = weights
  return (
    -instabilityPenalty +
    q * (wQuality ?? 0) +
    speed * (wSpeed ?? 0) +
    reliability * (wReliability ?? 0) +
    (sticky ? 0.03 : 0)
  )
}
