export type Difficulty = "simple" | "medium" | "complex"

export function classifyTask(prompt: string) {
  const text = prompt.toLowerCase()
  let complexity = 0

  const signals: [RegExp, number][] = [
    [/arquitectura|architecture|refactor/, 4],
    [/seguridad|security|concurrencia|deadlock/, 4],
    [/red neuronal|neural network|machine learning/, 4],
    [/investiga|research|investigate/, 2],
    [/optimiza|optimize|optimization/, 3],
    [/implementa|implement|desarrolla/, 2],
    [/debug|corrige|fix|depura/, 2],
    [/benchmark|compara rendimiento/, 2],
    [/compila|compile|gradle|build/, 2],
    [/android|kotlin|jetpack|compose/, 1],
    [/pruebas|testing|tests/, 2],
    [/varios archivos|multiple files|migration/, 3],
    [/multiagent|multiagente|orquestador/, 3],
    [/detecci[oó]n de drops|audio processing|dsp/, 2]
  ]

  for (const [pattern, weight] of signals) {
    if (pattern.test(text)) complexity += weight
  }

  if (text.length > 500) complexity++
  if (text.length > 1500) complexity += 2

  const specialty =
    /seguridad|security|vulnerabilidad/.test(text) ? "security" :
    /red neuronal|neural network|machine learning|dsp|detecci[oó]n de drops/.test(text) ? "algorithms" :
    /diseño|design|interfaz|ui|ux/.test(text) ? "design" :
    /investiga|research|investigate/.test(text) ? "research" :
    /traduce|translate|documentaci[oó]n/.test(text) ? "language" :
    /android|kotlin|compile|compila|debug|implement|código/.test(text) ? "coding" :
    "general"

  const needsTools =
    /investiga|research|compila|compile|pruebas|tests|adb|github|archivos|implementa|corrige|optimiza/.test(text)

  const difficulty: Difficulty =
    complexity >= 5 ? "complex" :
    complexity >= 2 ? "medium" :
    "simple"

  return {
    difficulty,
    complexity,
    specialty,
    needsTools
  }
}
