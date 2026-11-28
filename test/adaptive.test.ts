// How hard a task is and what kind of work it is: from the message and from what the session
// already carries.
import { test } from "node:test"
import assert from "node:assert/strict"
import { classifyTask } from "../src/adaptive.mts"

const task = (s: Parameters<typeof classifyTask>[0]) => classifyTask(s)

test("a plain question is simple, a build is not", () => {
  assert.equal(task({ prompt: "what does this function do" }).difficulty, "simple")
  assert.equal(task({ prompt: "what is 2 + 2" }).difficulty, "simple")
  assert.equal(task({ prompt: "why is the sky blue" }).specialty, "general")

  const fix = task({ prompt: "fix the failing test in the login module" })
  assert.equal(fix.difficulty, "medium")
  assert.equal(fix.specialty, "coding")

  const build = task({ prompt: "implementa la autenticacion OAuth y a\u00f1ade pruebas de integraci\u00f3n" })
  assert.equal(build.difficulty, "medium")
  assert.equal(build.needsTools, true)
})

test("hard work is hard, in either language", () => {
  for (const prompt of [
    "refactoriza la arquitectura del modulo de pagos con concurrencia",
    "audit the security of the token handling and fix the vulnerability",
    "design a multiagent orchestrator with a distributed pipeline",
  ]) {
    const t = task({ prompt })
    assert.equal(t.difficulty, "complex", prompt)
    assert.ok(t.confidence > 0.4, prompt)
  }
})

test("the specialty is the most specific one", () => {
  assert.equal(task({ prompt: "revisa el codigo en busca de vulnerabilidades de seguridad" }).specialty, "security")
  assert.equal(task({ prompt: "optimiza este algoritmo y su complejidad O(n)" }).specialty, "algorithms")
  assert.equal(task({ prompt: "redise\u00f1a la interfaz y el layout del panel" }).specialty, "design")
  assert.equal(task({ prompt: "investiga el estado del arte en reranking" }).specialty, "research")
  assert.equal({ prompt: "actualiza el README y traduce los comentarios" }.prompt.length > 0 && task({ prompt: "actualiza el README y traduce los comentarios" }).specialty, "docs")
  // A security question stays a security question even though it is about code.
  assert.equal(task({ prompt: "arregla el bug de autenticacion y revisa los permisos" }).specialty, "security")
})

test("what the session carries makes the work harder", () => {
  const small = task({ prompt: "explain this repo" })
  assert.equal(small.difficulty, "simple")

  const carried = task({ prompt: "explain this repo", tokens: 60000, messages: 30 })
  assert.equal(carried.difficulty, "medium", "a long session on the same question is not a small one")
  assert.ok(carried.complexity > small.complexity)

  // A huge session is a question of room, not of difficulty: the router's window filter decides
  // which model can hold it. What the signals do say is that the work is not a one-liner.
  const huge = task({ prompt: "explain this repo", tokens: 200000, messages: 60, steps: 20 })
  assert.equal(huge.difficulty, "medium")
  assert.ok(huge.complexity > carried.complexity)
  const noDowngrade = task({ prompt: "explain this repo", tokens: 200000, messages: 60, previous: "complex" })
  assert.equal(noDowngrade.difficulty, "complex", "and a complex session never drops back")

  const retried = task({ prompt: "explain this repo", failures: 1 })
  assert.equal(retried.difficulty, "medium", "work that has already failed is not easier than it looked")

  const many = task({ prompt: "explain this repo", failures: 4, steps: 20 })
  assert.equal(many.difficulty, "complex")
})

test("work never gets easier halfway through a session", () => {
  const t = task({ prompt: "what is 2 + 2", previous: "complex" })
  assert.equal(t.difficulty, "complex", "a complex session stays complex")
  assert.equal(task({ prompt: "refactoriza la arquitectura", previous: "simple" }).difficulty, "complex")
  assert.equal(task({ prompt: "what is 2 + 2", previous: "medium" }).difficulty, "medium")
})

test("a weak signal is classified with little confidence", () => {
  const guess = task({ prompt: "android" })
  assert.ok(guess.confidence < 0.5, "one weak keyword is a guess")
  const strong = task({ prompt: "refactoriza la arquitectura del modulo de pagos con concurrencia y seguridad" })
  assert.ok(strong.confidence > guess.confidence)
  assert.equal(guess.specialty, "coding")
})

test("an empty message still classifies", () => {
  const t = task({ prompt: "" })
  assert.equal(t.difficulty, "simple")
  assert.equal(t.specialty, "general")
  assert.equal(t.needsTools, false)
})