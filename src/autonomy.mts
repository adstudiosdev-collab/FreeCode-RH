// Autonomy helpers: how the router keeps the agent moving without a human pressing a button.
//
// OpenCode runs some tools in the *foreground*: the agent's turn is blocked until they finish, and
// the TUI offers "Move to background" (keybinding `session.background`, ctrl+b) so the user can let
// the turn continue while the work keeps running in "background observation". That route exists in
// the HTTP API (`POST /api/session/:sessionID/background`) and is reachable from the TUI, but it is
// NOT part of the plugin context in 2.4.2 (`ctx.session` is a Pick of the SDK's session API that
// does not include it), so a plugin cannot background somebody else's tool on its own.
//
// What the router can do is not need it:
//   1. never block a hook on something that can take arbitrarily long (network, subprocess);
//   2. run its own long work in the background and continue without waiting for it;
//   3. when it must wait for something (a background job, a session's turn), do it with a bounded
//      wait and a backoff, never a busy loop, and never a wait that cannot end.
//
// This module holds the pure decisions behind that; the plugin wires them to opencode's context.

// A wait that ends. `attempt` counts from 0.
export interface Backoff {
  // Milliseconds to wait before the next attempt, or undefined when it is time to give up.
  delayFor(attempt: number): number | undefined
  // How many attempts there are in total.
  attempts: number
}

// Exponential backoff with a cap and a hard attempt budget, so a poll can never spin and can
// always finish. `first` is the first wait; each following one doubles up to `cap`.
export function backoff(attempts: number, first = 250, cap = 2000): Backoff {
  return {
    attempts: Math.max(1, attempts),
    delayFor(attempt: number) {
      if (attempt < 0 || attempt >= Math.max(1, attempts)) return undefined
      return Math.min(cap, first * 2 ** attempt)
    },
  }
}

// A single long piece of work the router started and may come back to.
export interface Job {
  id: string
  // What it is, for the log: never a command line, never a path with secrets in it.
  what: string
  startedAt: number
}

// The bookkeeping for "is this still running, and may I ask again?".
export interface Watch {
  job: Job
  attempts: number
  // When the next poll may happen, in epoch ms.
  nextAt: number
  // How many times the watcher looked without an answer (never a busy loop).
  seen: number
}

// May `watch` be polled now, and with what delay after this one?
export function nextPoll(watch: Watch, plan: Backoff, now = Date.now()): { due: boolean; delay?: number } {
  if (now < watch.nextAt) return { due: false }
  const delay = plan.delayFor(watch.attempts)
  return delay === undefined ? { due: false } : { due: true, delay }
}

// How long a watch may stay open before the router stops caring and forgets the job. A job the
// router started is auxiliary work (a ranking refresh, an assignment); forgetting it must never
// lose the session's work, so the bound is generous but finite.
export const WATCH_TTL = 30 * 60e3

// A watch that has outlived its budget is closed, not carried on.
export function watchExpired(watch: Watch, now = Date.now()) {
  return now - watch.job.startedAt > WATCH_TTL
}

// The state a session is in while it is blocked by foreground tools. The router reads it to know
// whether a session it is waiting for is really stuck, and never acts on it by itself.
export type BlockState =
  // The session is running and nothing is blocking it.
  | "running"
  // The session is blocked by tools that could be moved to the background.
  | "blocked"
  // The session is idle.
  | "idle"
  // Nobody knows (the event stream is gone, or opencode did not say).
  | "unknown"

// Whether the router should still wait for a session in this state. A blocked session is exactly
// the case the user's button is about: it is not broken, it is waiting for permission to continue,
// and pressing the button is the user's decision, not the router's.
export function shouldKeepWaiting(state: BlockState) {
  return state === "running" || state === "blocked"
}

// How the router records the work it delegated, so a later turn does not delegate the same thing
// twice while the first one is still running. One in-flight piece of work per kind.
export interface Inflight {
  what: string
  sessionID?: string | undefined
  since: number
}

// May another `what` start? No, while one of the same kind is still in flight: a second parallel
// run of the same work is the duplication this router exists to avoid.
export function mayStart(inflight: readonly Inflight[], what: string, now = Date.now(), ttl = WATCH_TTL) {
  for (const f of inflight) {
    if (f.what === what && now - f.since <= ttl) return false
  }
  return true
}

// Drop the entries that have outlived their budget, so the list cannot grow.
export function pruneInflight(inflight: readonly Inflight[], now = Date.now(), ttl = WATCH_TTL) {
  return inflight.filter((f) => now - f.since <= ttl)
}