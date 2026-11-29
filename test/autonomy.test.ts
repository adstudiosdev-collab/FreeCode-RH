// src/autonomy.mts holds the router's own decisions about waiting: how long, how often, and when
// to stop caring. Pure functions, no timers: every test says exactly what "now" is.
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  backoff,
  nextPoll,
  watchExpired,
  shouldKeepWaiting,
  mayStart,
  pruneInflight,
  WATCH_TTL,
} from "../src/autonomy.mts"

test("a backoff doubles, is capped, and runs out", () => {
  const plan = backoff(4, 100, 1000)
  assert.equal(plan.attempts, 4)
  assert.deepEqual([plan.delayFor(0), plan.delayFor(1), plan.delayFor(2)], [100, 200, 400])
  // Capped: the third doubling would be 800, the fourth 1600.
  assert.equal(plan.delayFor(3), 800)
  assert.equal(plan.delayFor(4), undefined, "the budget is spent")
  assert.equal(plan.delayFor(-1), undefined, "and there is no attempt before the first")
})

test("a backoff always allows at least one attempt", () => {
  const plan = backoff(0)
  assert.equal(plan.attempts, 1)
  assert.equal(plan.delayFor(0), 250, "the default first wait")
  assert.equal(plan.delayFor(1), undefined)
})

test("a watch is polled only when it is due, and with the plan's delay", () => {
  const plan = backoff(3, 100, 400)
  const watch = { job: { id: "j", what: "ranking refresh", startedAt: 1000 }, attempts: 1, nextAt: 1200, seen: 0 }

  // Not due yet: no poll, and nothing about the delay is said.
  assert.deepEqual(nextPoll(watch, plan, 1100), { due: false })
  // Due: the delay for attempt 1 is what waits after this poll.
  assert.deepEqual(nextPoll(watch, plan, 1300), { due: true, delay: 200 })
  // Out of attempts: due is false even though the clock is past.
  assert.deepEqual(nextPoll({ ...watch, attempts: 3 }, plan, 5000), { due: false })
})

test("a watch outlives its budget and is then closed", () => {
  const watch = { job: { id: "j", what: "x", startedAt: 0 }, attempts: 0, nextAt: 0, seen: 0 }
  assert.equal(watchExpired(watch, WATCH_TTL - 1), false, "still inside its budget")
  assert.equal(watchExpired(watch, WATCH_TTL + 1), true, "past it, it is closed")
})

test("a blocked session is the case the user's button is for, and it is not stuck", () => {
  assert.equal(shouldKeepWaiting("running"), true)
  assert.equal(shouldKeepWaiting("blocked"), true)
  assert.equal(shouldKeepWaiting("idle"), false)
  assert.equal(shouldKeepWaiting("unknown"), false)
})

test("the same work never runs twice while it is in flight", () => {
  const now = 10_000
  const inflight = [{ what: "ranking refresh", since: now - 1000 }]
  assert.equal(mayStart(inflight, "ranking refresh", now), false, "one of the same kind is already running")
  assert.equal(mayStart(inflight, "subagent assignment refresh", now), true, "another kind may")
  // Once the first has outlived its budget, its kind may run again: a stale entry must not
  // block the router's own work forever.
  assert.equal(mayStart(inflight, "ranking refresh", now + WATCH_TTL + 1), true)
})

test("pruning drops what outlived its budget and keeps the rest", () => {
  const now = 10_000
  const inflight = [
    { what: "old", since: now - WATCH_TTL - 1 },
    { what: "fresh", since: now - 10 },
  ]
  assert.deepEqual(pruneInflight(inflight, now), [{ what: "fresh", since: now - 10 }])
  // The input is not touched: a caller keeps its own list.
  assert.equal(inflight.length, 2)
})