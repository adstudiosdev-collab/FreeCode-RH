// src/loops.mts decides when a session is repeating itself. Pure functions, no timers: every test
// says exactly what "now" is, and no test ever puts a command or an answer in the record.
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  digest,
  pruneCalls,
  repetitions,
  findLoop,
  mayIntervene,
  loopNotice,
  observe,
  withResult,
  DEFAULT_LOOPS,
} from "../src/loops.mts"

interface LoopCallLike { sessionID: string; callID: string; args?: string | undefined; result?: string | undefined; at: number }

const cfg = (over: Partial<typeof DEFAULT_LOOPS> = {}) => ({ ...DEFAULT_LOOPS, ...over })

// A call that has answered: the two hashes the detector works with.
const call = (args: string, result: string, at: number, id = `${args}${at}`): LoopCallLike => ({
  sessionID: "s1", callID: id, args: digest(args), result: digest(result), at,
})

test("the same arguments and the same answer are the same call; anything else is not", () => {
  assert.equal(digest({ command: "git status" }), digest({ command: "git status" }), "same arguments, same digest")
  assert.notEqual(digest({ command: "git status" }), digest({ command: "git status --short" }), "different arguments")
  // The result matters as much as the arguments: a status that changes is progress, not a loop.
  assert.notEqual(digest("0\n"), digest("1\n"), "different answers")
  assert.notEqual(digest({ a: 1, b: 2 }), digest({ b: 2, a: 1 }), "argument order is not ignored")
  // It is a hash, not a store: nothing of the input is in it.
  assert.ok(!digest("a very long secret command").includes("secret"))
})

test("a call that has not answered yet is not proof of anything", () => {
  const calls: LoopCallLike[] = [
    { sessionID: "s1", callID: "a", args: digest("run tests"), at: 1000 },
    { sessionID: "s1", callID: "b", args: digest("run tests"), at: 1500 },
    { sessionID: "s1", callID: "c", args: digest("run tests"), at: 2000 },
  ]
  assert.equal(repetitions(calls).size, 0, "unanswered calls are not counted")
  assert.equal(findLoop(calls, cfg({ enabled: true }), "s1", 2500), undefined, "and no loop is reported")
})

test("a loop is the same call answered the same way again and again", () => {
  const calls = [
    call("git status", "nothing to commit", 1000, "a"),
    call("git status", "nothing to commit", 2000, "b"),
    call("git status", "nothing to commit", 3000, "c"),
    call("git status", "nothing to commit", 4000, "d"),
    call("git status", "nothing to commit", 5000, "e"),
  ]
  const found = findLoop(calls, cfg({ enabled: true, minRepeats: 5 }), "s1", 5000)
  assert.ok(found, "five identical calls are a loop")
  assert.equal(found.repeats, 5)
  assert.equal(found.args, digest("git status"))
  assert.equal(found.firstAt, 1000)
  assert.equal(found.lastAt, 5000)
})

test("an answer that changes is progress, not a loop", () => {
  const calls = [
    call("git status", "dirty", 1000, "a"),
    call("git status", "clean", 2000, "b"),
    call("git status", "dirty again", 3000, "c"),
    call("git status", "clean again", 4000, "d"),
    call("git status", "finally clean", 5000, "e"),
  ]
  assert.equal(findLoop(calls, cfg({ enabled: true, minRepeats: 5 }), "s1", 5000), undefined,
    "the same command with a different answer each time is a session working")
})

test("a loop is counted across whatever else the session did in between", () => {
  // The model alternating between two files and the same failing command: the pair repeats.
  const calls = [
    call("grep -c PROBE out.txt", "0\n", 1000, "a"),
    call("read NOTAS.md", "…notes…", 1500, "b"),
    call("grep -c PROBE out.txt", "0\n", 2000, "c"),
    call("read NOTAS.md", "…notes…", 2500, "d"),
    call("grep -c PROBE out.txt", "0\n", 3000, "e"),
    call("grep -c PROBE out.txt", "0\n", 3500, "f"),
  ]
  const found = findLoop(calls, cfg({ enabled: true, minRepeats: 4 }), "s1", 3500)
  assert.ok(found && found.repeats === 4, `the repeated pair is found (was ${found?.repeats})`)
})

test("nothing older than the window is counted, however often it happened", () => {
  const calls = [
    call("git status", "same", 0, "a"),
    call("git status", "same", 10_000, "b"),
    call("git status", "same", 20_000, "c"),
    call("git status", "same", 30_000, "d"),
    call("git status", "same", 40_000, "e"),
  ]
  const window = 5000
  assert.equal(findLoop(calls, cfg({ enabled: true, minRepeats: 5, windowMs: window }), "s1", 40_000), undefined,
    "five calls over forty seconds with a five-second window is not a loop")
  assert.equal(pruneCalls(calls, 40_000, window).length, 1, "and only the recent one is kept")
})

test("detection is off unless it is asked for", () => {
  const calls = [
    call("git status", "same", 1000, "a"),
    call("git status", "same", 2000, "b"),
    call("git status", "same", 3000, "c"),
  ]
  assert.equal(findLoop(calls, cfg({ enabled: false }), "s1", 3000), undefined, "the default leaves sessions alone")
})

test("one intervention per session per cooldown, and only a few in total", () => {
  const finding = { sessionID: "s1", repeats: 9, args: "ab12", firstAt: 0, lastAt: 1000 }
  // A ten-minute cooldown by default: straight after an intervention, quiet.
  assert.equal(mayIntervene(finding, 1_000_000, 1, cfg({ enabled: true }), 1_100_000), false, "inside the cooldown")
  // Past it: speak.
  assert.equal(mayIntervene(finding, 1_000_000, 1, cfg({ enabled: true }), 1_700_000), true, "past the cooldown")
  // Budget spent: silent however long the router waits. This is what stops a recovery cycle.
  assert.equal(mayIntervene(finding, 1_000_000, 3, cfg({ enabled: true, maxPerSession: 3 }), 9_000_000), false,
    "the session spent its budget")
  assert.equal(mayIntervene(undefined, 1_000_000, 0, cfg({ enabled: true }), 1_700_000), false, "no finding, nothing to do")
})

test("the notice says what to do and carries nothing of the work", () => {
  const notice = loopNotice({ sessionID: "s1", repeats: 29, args: "9f2c", firstAt: 0, lastAt: 29_000 })
  assert.match(notice, /29 times/, "how many times")
  assert.match(notice, /Do not run it again/, "what not to do")
  assert.match(notice, /do something else/, "and what to do instead")
  assert.ok(!notice.includes("9f2c"), "not even the hash, which is not the model's business")
})

test("the record stays bounded and windowed", () => {
  let calls: LoopCallLike[] = []
  for (let i = 0; i < 50; i++) calls = observe(calls, call("x", "y", i * 1000, `c${i}`), i * 1000, 5000)
  // 50 calls a second apart, a five-second window: the last six survive (now included).
  assert.equal(calls.length, 6, "only the window survived")
  // A result for a call the detector never saw changes nothing.
  assert.equal(withResult(calls, "not-there", "abc").length, calls.length, "and the length is unchanged")
})

test("a call is replaced by its result, not duplicated", () => {
  const calls: LoopCallLike[] = [{ sessionID: "s1", callID: "c1", args: digest("run tests"), at: 1000 }]
  const withRes = withResult(calls, "c1", digest("fail"))
  assert.equal(withRes.length, 1, "one call, with its result")
  assert.equal(withRes[0]?.result, digest("fail"))
  assert.equal(calls[0]?.result, undefined, "the caller's list is untouched")
})

test("only hashes are ever kept: a record of a secret is not the secret", () => {
  const calls = [call("cat ~/.ssh/id_rsa", "PRIVATE KEY BLOCK", 1000, "a"), call("cat ~/.ssh/id_rsa", "PRIVATE KEY BLOCK", 2000, "b")]
  const text = JSON.stringify(calls)
  assert.ok(!text.includes("ssh"), "no path")
  assert.ok(!text.includes("PRIVATE"), "no result")
  assert.equal(digest("cat ~/.ssh/id_rsa"), calls[0]?.args, "only the digest")
})