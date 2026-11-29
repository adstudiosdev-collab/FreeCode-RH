// How hard a task is and what kind of work it is, so the router can pick a model for it.
// The classification reads the message the user just wrote plus what the session already carries
// (its size, how many turns it has had, what it has already failed at). The message is read here
// and nowhere else: nothing is stored, and the rest of the router only ever sees the result.
export type Difficulty = "simple" | "medium" | "complex"

export type Specialty =
  | "coding"
  | "algorithms"
  | "security"
  | "design"
  | "research"
  | "review"
  | "docs"
  | "general"

export interface TaskSignals {
  // The message the user just wrote.
  prompt: string
  // How big the session already is, and how many messages it carries.
  tokens?: number | undefined
  messages?: number | undefined
  // What this session has already been through: how often a model failed on it, and how hard the
  // work was classified before. Work that has already failed is not easier than it looked.
  failures?: number | undefined
  previous?: Difficulty | undefined
  // How many model steps the session has taken: a long tool-driven run is not a simple reply.
  steps?: number | undefined
}

export interface TaskClassification {
  difficulty: Difficulty
  specialty: Specialty
  needsTools: boolean
  // The score the difficulty came from, for the router's log.
  complexity: number
  // How much evidence there was for this classification: a single weak keyword is not a verdict.
  confidence: number
}

// Weighted signals in the text. A big weight is a strong claim about the work.
const SIGNALS: [RegExp, number][] = [
  [/arquitectura|architecture/, 4],
  [/seguridad|security|vulnerabilidad|vulnerability|cve\b|exploit/, 4],
  [/concurrencia|concurrency|deadlock|race condition/, 4],
  [/red neuronal|neural network|machine learning|\bml\b|entrenamiento|training set/, 4],
  [/algoritmo|algorithm|complejidad|complexity|o\(n\)|optimiza|optimize|optimization/, 3],
  [/refactor|migraci[oó]n|migration|limpieza|cleanup/, 3],
  [/multiagent|multiagente|orquestador|orchestrator|pipeline|workflow/, 4],
  [/distribuido|distributed|event-driven|as[ií]ncrono|asynchronous|escalable|scale|colas?|queue/, 3],
  [/varios archivos|multiple files|monorepo|cross-cutting|end-to-end/, 3],
  [/investiga|research|investigate|analiza|analy[sz]e|benchmark|compara rendimiento|compare/, 2],
  [/implementa|implement|desarrolla|develop|a[ñn]ade|add feature/, 2],
  [/debug|depura|corrige|fix|regresi[oó]n|regression|stack trace/, 2],
  [/pruebas|testing|tests?|cobertura|coverage|unit test/, 2],
  [/auditor|audit|revisa|review|inspecc|inspect/, 3],
  [/compila|compile|gradle|build|makefile|linker/, 2],
  [/dsp|detecci[oó]n de drops|audio processing|se[ñn]al|signal processing/, 2],
  [/android|kotlin|jetpack|compose|gradle/, 1],
  [/dise[ñn]o|design|interfaz|\bui\b|\bux\b|estilo|style|css|layout/, 1],
  [/documenta|documentation|readme|comentario|comment/, 1],
  [/traduce|translate|locali[sz]a|localize|i18n/, 1],
]

// What kind of work it is, most specific first: a security question is a security question even
// when it is also about code.
const SPECIALTIES: [Specialty, RegExp][] = [
  ["security", /seguridad|security|vulnerabilidad|vulnerability|permiso|permission|auth|cifrad|encrypt|exploit|cve\b|firma|secret/],
  ["algorithms", /algoritmo|algorithm|complejidad|complexity|o\(n\)|red neuronal|neural network|machine learning|\bml\b|optimiza|optimize|dsp|se[ñn]al|signal processing|matem|math/],
  ["design", /dise[ñn]o|design|interfaz|\bui\b|\bux\b|layout|\bcss\b|estilo|tipograf|typograph|animaci|animation/],
  ["research", /investiga|research|investigate|analiza|analy[sz]e|benchmark|compara|compare|estado del arte|state of the art/],
  ["review", /revisa|review|auditor|audit|code review|inspecc|inspect/],
  ["docs", /documenta|documentation|readme|comentario|comment|traduce|translate|changelog/],
  ["coding", /c[oó]digo|code|funci[oó]n|function|clase|class|bug|debug|compila|compile|test|prueba|android|kotlin|api|endpoint|migraci|migrat|refactor/],
]

// Work that has to touch the machine or the outside world.
const TOOLS = /investiga|research|compila|compile|pruebas|tests?|adb|github|archivos|files?|implementa|corrige|optimiza|revisa|review|busca|search|ejecuta|run|descarga|download|analiza|analyz/

// A session that already carries this much is not a small question.
const BIG_SESSION = 30000
const LONG_SESSION = 12

export function classifyTask(signals: TaskSignals | string): TaskClassification {
  const s: TaskSignals = typeof signals === "string" ? { prompt: signals } : signals
  const text = s.prompt.toLowerCase()
  let complexity = 0
  let strong = 0
  let matched = 0

  for (const [pattern, weight] of SIGNALS) {
    if (!pattern.test(text)) continue
    complexity += weight
    matched++
    if (weight >= 3) strong++
  }

  if (text.length > 500) complexity++
  if (text.length > 1500) complexity += 2

  // What the session already carries. A long conversation, a big context and a task that has
  // already failed once are all harder than the message alone looks.
  const tokens = s.tokens ?? 0
  if (tokens > BIG_SESSION) complexity += 2
  else if (tokens > 8000) complexity += 1
  if ((s.messages ?? 0) > LONG_SESSION) complexity++
  // A task a model has already failed on is never the small question it looked like.
  const failures = Math.min(3, s.failures ?? 0)
  if (failures > 0) complexity = Math.max(complexity + 2 * failures, 3)
  if ((s.steps ?? 0) > 6) complexity++

  // The specialty is the most specific one, and how many of its words the message actually used is
  // how much evidence there is for it: one keyword is a hint, four are a claim.
  let specialty: Specialty = "general"
  let specialtyHits = 0
  for (const [name, pattern] of SPECIALTIES) {
    const hits = [...text.matchAll(new RegExp(pattern.source, "g"))].length
    if (hits === 0) continue
    specialty = name
    specialtyHits = hits
    break
  }
  // A single weak keyword, or none at all: the classification is a guess. The evidence for the
  // specialty counts as much as the signals for the difficulty, because both are being acted on.
  const confidence = Math.max(0, Math.min(1,
    0.25 * strong + 0.15 * matched - 0.05 * (matched - strong) + 0.1 * specialtyHits))

  const difficulty: Difficulty =
    complexity >= 7 ? "complex" :
    complexity >= 3 ? "medium" :
    "simple"

  // Work never gets easier halfway through: a session that was complex stays complex.
  const floor: Record<Difficulty, number> = { simple: 0, medium: 1, complex: 2 }
  const previous = s.previous ?? "simple"
  const top = floor[difficulty] >= floor[previous] ? difficulty : previous

  return {
    difficulty: top,
    specialty,
    needsTools: TOOLS.test(text),
    complexity,
    confidence: +confidence.toFixed(2),
  }
}