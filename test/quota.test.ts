// src/quota.mts reads what a provider says about its own window. Pure functions: every test says
// what the headers said and what "now" is.
import { test } from "node:test"
import assert from "node:assert/strict"
import { parseReset, parseCount, observe, prune, verdict, holdUntil, describe } from "../src/quota.mts"

const now = 1_000_000_000_000
// A provider's headers, as a lookup.
const headers = (h: Record<string, string>) => (name: string) => h[name] ?? null

test("a reset time is read in the shapes providers use", () => {
  assert.equal(parseReset("12s", now), now + 12_000, "seconds")
  assert.equal(parseReset("700ms", now), now + 700, "milliseconds")
  assert.equal(parseReset("2m30s", now), now + 150_000, "minutes and seconds")
  assert.equal(parseReset("1h", now), now + 3_600_000, "hours")
  assert.equal(parseReset("45", now), now + 45_000, "plain seconds")
  // A date, as a rate limiter may send.
  const when = new Date(now + 30_000).toUTCString()
  assert.equal(parseReset(when, now), Date.parse(when), "an HTTP date")
  // Everything else is not a reset time: silence is not inventing a number.
  assert.equal(parseReset("soon", now), undefined)
  assert.equal(parseReset("", now), undefined)
  assert.equal(parseReset(undefined, now), undefined)
})

test("a count is a non-negative integer, and anything else is absent", () => {
  assert.equal(parseCount("4211"), 4211)
  assert.equal(parseCount("0"), 0, "zero is a real number and is kept")
  assert.equal(parseCount(""), undefined)
  assert.equal(parseCount(null), undefined)
  assert.equal(parseCount("many"), undefined, "a word is not a count")
  assert.equal(parseCount("-3"), undefined, "nor is a negative one")
})

test("what a provider says is kept, and a partial answer never erases a fact", () => {
  const full = observe({}, "groq", headers({
    "x-ratelimit-remaining-requests": "3",
    "x-ratelimit-remaining-tokens": "4211",
    "x-ratelimit-limit-requests": "60",
    "x-ratelimit-reset-requests": "12s",
  }), now)
  assert.deepEqual(full.groq, { at: now, remainingRequests: 3, remainingTokens: 4211, limitRequests: 60, resetAt: now + 12_000 })

  // The next answer only says how many are left: the window's size and its reset are kept.
  const later = observe(full, "groq", headers({ "x-ratelimit-remaining-requests": "2" }), now + 1000)
  assert.equal(later.groq?.remainingRequests, 2, "the new count")
  assert.equal(later.groq?.limitRequests, 60, "the window's size is remembered")
  assert.equal(later.groq?.resetAt, now + 12_000, "and so is when it refills")

  // A provider that says nothing of the kind changes nothing at all.
  const nothing = observe(later, "groq", headers({ "content-type": "text/event-stream" }), now + 2000)
  assert.deepEqual(nothing, later, "no quota headers, no update")
})

test("an empty provider is left alone until its window refills, and no longer", () => {
  // The grace is a moment's caution: a provider that just refilled may still be recovering.
  const grace = 5_000
  const empty = { groq: { at: now, remainingRequests: 0, limitRequests: 60, resetAt: now + 60_000 } }
  assert.equal(verdict(empty.groq, now), "out", "it said it has nothing left")
  assert.equal(verdict(empty.groq, now + 59_000), "out", "still empty a moment before it refills")
  assert.equal(verdict(empty.groq, now + 60_001), "out", "the refill plus the grace has to pass")
  assert.equal(verdict(empty.groq, now + 60_000 + grace + 1), "unknown", "past it, it is not a fact about this window")
  assert.equal(holdUntil(empty.groq, now), now + 60_000, "held exactly until the refill")
})

test("the last request of a window is not room to spare", () => {
  const one = { at: now, remainingRequests: 1, limitRequests: 60 }
  assert.equal(verdict(one, now), "low", "one left: usable, but a second turn may not be")
  const nearly = { at: now, remainingRequests: 1, limitRequests: 2000 }
  assert.equal(verdict(nearly, now), "low", "or two per cent of a big window")
  assert.equal(verdict({ at: now, remainingRequests: 30, limitRequests: 60 }, now), "ok", "half left")
})

test("a provider that says nothing is unknown, never empty", () => {
  assert.equal(verdict(undefined, now), "unknown", "nothing learned")
  assert.equal(verdict({ at: now }, now), "unknown", "no counts at all")
  assert.equal(verdict({ at: now, remainingTokens: 0 }, now), "unknown",
    "no tokens left does not stop the next request: the requests counter is what says so")
})

test("an old window is forgotten", () => {
  const snapshot = {
    groq: { at: now, remainingRequests: 0, resetAt: now + 1000 },
    old: { at: now - 7 * 3600e3 - 1, remainingRequests: 5 },
  }
  const kept = prune(snapshot, now)
  assert.deepEqual(Object.keys(kept), ["groq"], "only the recent record is kept")
  assert.equal(verdict(kept.old, now), "unknown", "and a dropped record is not a fact")
})

test("the log line says numbers and nothing else", () => {
  assert.equal(describe({ at: now, remainingRequests: 3, limitRequests: 60, resetAt: now + 12_000 }, now), "3/60 left, resets in 12s")
  assert.equal(describe({ at: now, remainingRequests: 7 }, now), "7 left")
  assert.equal(describe(undefined, now), "unknown")
  assert.ok(!describe({ at: now, remainingRequests: 3 }, now).includes("http"), "no url, no key, nothing of the request")
})

test("providers keep their own records", () => {
  let s = observe({}, "groq", headers({ "x-ratelimit-remaining-requests": "9" }), now)
  s = observe(s, "cerebras", headers({ "x-ratelimit-remaining-requests": "2" }), now)
  assert.equal(s.groq?.remainingRequests, 9)
  assert.equal(s.cerebras?.remainingRequests, 2, "one provider's window is not another's")
})