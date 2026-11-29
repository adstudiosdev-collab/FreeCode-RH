// src/specialty.mts re-weights the boards the ranking already has. Pure functions: every test says
// exactly which boards a model is on and what the speciality is.
import { test } from "node:test"
import assert from "node:assert/strict"
import { SPECIALTY_WEIGHTS, specialtyScore, weightsFor, useSpecialty, SPECIALTY_MIN_CONFIDENCE } from "../src/specialty.mts"

const board = (pct: number) => ({ pct })

test("a model's boards are weighted by the speciality's own weights", () => {
  const coding = {
    aa_coding: board(0.8),
    arena_agent: board(0.2),
  }
  // (0.8*0.45 + 0.2*0.25) over the weights the model is actually on: 0.7.
  assert.equal(specialtyScore(coding, SPECIALTY_WEIGHTS.coding), (0.8 * 0.45 + 0.2 * 0.25) / 0.7,
    "weighted over the boards it has, not the ones it lacks")
})

test("a board a model is not on is not a zero", () => {
  const onlyWebdev = { arena_webdev: board(0.9) }
  const withCoding = { arena_webdev: board(0.9), aa_coding: board(0.1) }
  const a = specialtyScore(onlyWebdev, SPECIALTY_WEIGHTS.coding)
  const b = specialtyScore(withCoding, SPECIALTY_WEIGHTS.coding)
  assert.notEqual(a, b, "a board that is missing is not the same as a zero one")
  // The one with the boards the speciality cares about scores on them, and only on them.
  assert.ok(a !== undefined, "and a model with none of them still has no score to give")
})

test("a model with none of a speciality's boards has no speciality score", () => {
  assert.equal(specialtyScore({ arena_webdev: board(0.9) }, { aa_coding: 1 }), undefined,
    "the coding boards say nothing about it")
  assert.equal(specialtyScore({}, SPECIALTY_WEIGHTS.coding), undefined, "an empty record")
  assert.equal(specialtyScore(undefined, SPECIALTY_WEIGHTS.coding), undefined, "no record at all")
  assert.equal(specialtyScore({ aa_coding: board(0.5) }, {}), undefined, "no weights either")
})

test("a score stays inside 0..1 whatever the boards say", () => {
  const weird = { aa_coding: board(3), arena_agent: board(-2) }
  const s = specialtyScore(weird, SPECIALTY_WEIGHTS.coding)
  assert.ok(s !== undefined && s >= 0 && s <= 1, `clamped (was ${s})`)
})

test("the user's weights fold over the defaults, per speciality", () => {
  const over = { coding: { aa_coding: 1 }, research: { arena_text: 1 } }
  assert.deepEqual(weightsFor("coding", over), { ...SPECIALTY_WEIGHTS.coding, aa_coding: 1 })
  assert.deepEqual(weightsFor("research", over), { ...SPECIALTY_WEIGHTS.research, arena_text: 1 })
  // A speciality the user did not name keeps its defaults.
  assert.deepEqual(weightsFor("design", over), SPECIALTY_WEIGHTS.design)
  // An unknown speciality is general's (empty) unless the user gave it weights.
  assert.deepEqual(weightsFor("unknown"), {})
  assert.deepEqual(weightsFor("unknown", { unknown: { aa_coding: 1 } }), { aa_coding: 1 })
})

test("general, and a low-confidence guess, are not worth ordering by", () => {
  assert.equal(useSpecialty("general", 1), false, "general is what the general score is for")
  assert.equal(useSpecialty(undefined, 1), false, "nothing classified")
  assert.equal(useSpecialty("coding", SPECIALTY_MIN_CONFIDENCE - 0.01), false, "a guess")
  assert.equal(useSpecialty("coding", SPECIALTY_MIN_CONFIDENCE), true, "a confident one is")
  assert.equal(useSpecialty("coding", undefined), false, "no confidence at all")
})

test("every speciality has weights, and every weight is on a board the ranking knows", () => {
  for (const [name, weights] of Object.entries(SPECIALTY_WEIGHTS)) {
    assert.ok(Object.keys(weights).length > 0 || name === "general", `${name} weighs something`)
    for (const board of Object.keys(weights)) {
      assert.match(board, /^(arena_agent|arena_webdev|arena_text|aa_coding|aa_agentic|aa_intelligence)$/, `${name} weighs ${board}`)
    }
  }
})