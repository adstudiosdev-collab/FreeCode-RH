# Long-running work: put it in the background

## The `shell` tool can run in the background

- Call it with `background: true` for anything that may take a while: a build, a test suite, an
  install, a dev server, a download. The call **returns immediately** with a job ID, the work keeps
  running, and you are notified when it finishes.
- In the foreground the tool waits **120 000 ms by default** (`timeout`, optional). When that
  elapses the job moves to the background anyway and you get a "do not wait" instruction — asking
  for background up front is simply cleaner.
- **Never poll** a background job: no `sleep`, no loop that checks for it, no "let me see if it is
  done yet". Wait for the completion notification and act on it then.
- A moved-to-background job is never stopped by the router; its output is not lost.

## While something runs in the background

- Carry on with work that does not depend on it: read code, plan, open the next file.
- Use a subagent only for genuinely independent work (a second opinion on a different part of the
  code). **Never** to wait for a process, and never to repeat what you are already doing.
- When the notification arrives, read its output and continue from there.

## When you are stuck

- If the same command has come back with the same answer several times, **stop running it**: it is
  not going to change. Say what you know, read something else, or ask.
- Do not spend a turn re-reading files you have already read.

## Permissions

- A request for permission is the user's decision. Never approve one on their behalf, and never
  work around a refused one.