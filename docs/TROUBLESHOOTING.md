# Troubleshooting

## Quick diagnostics

- `node ~/.config/opencode/free-router/rank.mts --status` – shows the ranking, active cooldowns, and which model each session is using.
- `~/.config/opencode/free-router/router.log` – picks, failovers, compactions, and background refreshes (up to 200 characters of provider error messages, never response bodies).
- `~/.config/opencode/free-router/cache/candidates.json` – what opencode reported for each model (without headers, request bodies, or provider settings), which explains why a model was or wasn't eligible.
- `~/.config/opencode/free-router/state.json` – session-to-model mapping and cooldown timestamps.
- `~/.config/opencode/free-router/performance.jsonl` – per-model outcomes, model time, tool time, difficulty, specialty (rotated past 1 MiB).

## Common situations

### "No free model available" / free/auto stays in place

The router found no eligible free model for the current session (all candidates are cooling down, disabled, paid, or cannot fit the session). `allCooling` (default `"fail"`) makes the request fail immediately instead of waiting. Check `rank.mts --status` for cooldowns and eligibility. If you expect a model to be available, verify the provider key, the provider's free tier, and that the model is not banned or excluded.

### A model I want is not being selected

1. Run `rank.mts --status` and confirm the model appears in the ranking.
2. Check `config.json` for `excludeProviders`, `allowProviders`, `minContext`, `contextHeadroom`, and `freeTier` entries.
3. Check `pins.json` for `ban` (never used) or `pin` (forced to top) entries.
4. If the model is a stealth model (no benchmark match), its score is `stealthScore` (default 0.95). Adjust in `config.json` if needed.
5. For `free/nix`: the model must have a recorded NixBench run in `data/nixbench-ranking.json`. If it doesn't, `free/nix` fails closed.

### Failover did not happen / session stuck on a failed model

- The router only fails over when the *model* is to blame (quota, rate limit, removal, refusal, context too large). Network errors or opencode-side retries are not failover triggers unless the provider sends `retry-after` or the wait exceeds the internal threshold.
- `maxSwitchesPerTurn` (default 3) limits failovers per message; after that the provider's error is shown at once.
- `autoContinue` (default `true`) retries the failed turn on the next model in the same turn; `false` fails the turn and the next message uses the new model.

### "Request too large" / token limit errors

The router estimates the session size before each turn (opencode's real token counts when available, otherwise a conservative estimate) and compares it to each model's window (`min(limit.input, limit.context)`). A model that cannot hold the session is not offered. When a provider returns a token-limit error (e.g. Groq's "TPM: Limit 7000, Requested 46886"), that ceiling is learned in `cache/token-limits.json` and the model is never offered a request that large again. If no free model has room, the router asks opencode for its own compaction (once per session per `compact.cooldownMinutes`, default 5 min) and picks the model with the largest window. If even a compacted session cannot fit, the request fails fast.

### Session keeps repeating the same tool call

The **tool-call loop detector** (`loops.mts`) watches for identical `(arguments, result)` pairs. By default it is enabled only in `free/adaptive` (`loops.enabled: "adaptive"`). When triggered it logs a notice, sends a synthetic message to the model asking for another strategy, and (once per cooldown, only on a session the router may move) switches to a *different* free model. Set `loops.enabled: false` to disable, or `loops.action: "warn"` to only notify without switching models.

### Generated text keeps repeating (streaming loops)

The optional **generation-loop detector** (`generation-loops.mts`) watches `session.text.delta` and `session.reasoning.delta` for periodic, n-gram, anchor, char-run, and pool repetitions. It is **off by default** (`generationLoops.enabled: false` in `config.json`). When enabled it logs a finding; it does **not** interrupt, switch models, or modify the stream. Only bounded in-memory buffers are used; nothing is written to disk or transmitted.

### Subagents are all using the same provider / quota exhausted

With `agents.enabled: true` (default) every subagent that has no model of its own is given one of the router's free models, best candidate first, and from a different provider while alternatives exist. If you see quota exhaustion, check `agents.spreadProviders` (default `true`) and `agents.maxPerProvider` (default `1`). A finished sibling stops holding its provider. `agents.refreshMinutes` (default 15) controls how often the assignment is recomputed.

### Title or compaction requests are sent to a forbidden provider

On a project with `allowProviders` or `excludeProviders` that forbids the provider opencode would use, the router sets `result` on the `title` hook (the title comes from the session's own first words) and on the `compaction` hook (`localSummary` built from messages already in memory). No auxiliary request leaves the machine for that provider. Verify the project's policy in `config.json` → `projects`.

### "Cannot find module" after a fresh install

The installer copies **every module the plugin imports** (`src/plugin/index.ts` and all `src/*.mts`). If you see this error, either the installer was not run, the `--dir` points elsewhere, or a module was added to `src/` but not to the installer's copy list (`scripts/install.sh`, `scripts/uninstall.sh`, `scripts/e2e-*.sh`). The test `scripts.test.ts` verifies the copy list matches the import graph.

### Ranking never updates / stale data

The plugin re-runs `rank.mts` in the background when `ranking.json` is older than `refreshHours` (default 6 h). A lock file (`rank.lock`) prevents concurrent runs; a lock older than 10 min is treated as abandoned. You can force a refresh with `node ~/.config/opencode/free-router/rank.mts` from the shell.

### `npm run lint:sh` fails with "shellcheck not found"

Install `shellcheck` (e.g. `apt install shellcheck`, `brew install shellcheck`, `nix-shell -p shellcheck`). It is not required for the plugin to run; it only validates the shell scripts.

## Sharing diagnostics

**Do not share `providers.env`, `ranker.env`, `router.log`, `state.json`, or `cache/` publicly** — they may contain masked API key fragments, local paths, or usernames. Redact or summarize before posting. If you must share, run `node rank.mts --status` and paste the output (it contains no secrets).