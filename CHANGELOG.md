# Changelog

Add entries under `## Unreleased`. The next push to `master` that changes shipped code cuts a
release: the release workflow moves them under the new version, tags it and publishes the GitHub
release. A `[minor]` or `[major]` marker in a commit subject picks the bump; otherwise it is a patch.

## Unreleased

- **Loop protection is on by default where it can recover.** `loops.enabled` now takes
  `true | false | "adaptive"` and defaults to `"adaptive"`: only `free/adaptive` is watched, since
  that is the mode that can answer a loop by changing models. `false` is an explicit opt-out and
  `true` keeps the old global behaviour. The mode is tracked per request, including after a failover,
  a session is never intervened twice at once, and failed tool calls count as repetitions too.
  Proven end to end by `scripts/e2e-loops.sh`: the request after the third repetition carries the
  notice and already goes to the other model, which finishes the run.
- **A private project's compaction never leaves for a provider its policy forbids.** The router
  refuses to ask for such a compaction itself, and on opencode's own compaction hook it sets a
  summary built from the messages already in memory (`localSummary`), which skips the request. A
  provider the project may use, and a project with no policy, are left alone.
- **Two races closed.** A token-limit failover sets its retry decision before the first `await`, so
  an interrupted failover cannot resurrect the provider's long retry; and the optional subagent
  assignment runs in the background, so a slow agent API can no longer hold the session hooks
  hostage.
- **A suspended model is not a fallback.** A model opencode marks `deprecated` or `enabled: false`
  is never chosen, even when the ranking names it and nothing else is left; the error surfaces
  instead. A private project's subagents only get models from providers its policy allows.
- **The token-limit e2e is deterministic and says why it failed.** `scripts/e2e-token-limits.sh`
  probes the local opencode catalog, writes a fixed ranking and pins `FREE_ROUTER_RANKING=1` with
  `allowProviders:["opencode"]`, so no network, no ranking refresh and no real provider can interfere.
  `KEEP=1` keeps the diagnostics, one `EXIT` trap cleans up on signals too, every stage logs its
  duration, and a timeout is no longer confused with any other non-zero exit. It now passes in ~42 s.

- **A session that repeats itself is noticed.** The router keeps local hashes of each tool call's
  arguments and of its answer, never either itself, and speaks up when the same pair comes back
  unchanged: a log line with the counts, a synthetic message asking for another strategy, and, once
  per cooldown and only on a session the router may move, a change to a *different* free model for a
  fresh look at the same context. New: `src/loops.mts`, `loops`.
- **The model's own time is measured to the end of its answer, not to its headers.** Reading the
  response body in `http.response` locks the stream opencode still needs (verified: opencode then
  reports `ReadableStream is locked` and retries without ever answering), so the clock now stops on
  opencode's own `session.step.streamed` event, which arrives before any tool of that step runs. A
  retry's wait is measured as the time it actually takes, a subagent child's run is credited to its
  parent only where the two overlap, and a turn with no generation records no model time. New:
  `scripts/e2e-timing.sh`.
- **A provider that says it has run out is believed.** `x-ratelimit-remaining-requests` and its
  companions are read from the response headers and put the provider on the router's own provider
  cooldown until exactly the reset it declares. Silence is not zero: a provider that says nothing is
  left alone, and one request left is reported before it is spent. New: `src/quota.mts`,
  `scripts/e2e-quota.sh`.
- **The specialty weighs the boards the ranking already has.** `coding`, `algorithms`, `security`,
  `design`, `research`, `review` and `docs` re-weight the ranking's own source percentiles for the
  work at hand; a model with none of those boards keeps its general score, and a low-confidence
  classification changes nothing. New: `src/specialty.mts`, `specialties`.
- **Subagents are spread per conversation.** The siblings that matter are the ones running now, so a
  child that inherited its parent's model gets one whose provider neither its parent nor a running
  sibling holds; a finished sibling stops holding one. New: `spreadSibling` in `src/agents.mts`.
- **A private project's title never leaves for a name.** Setting `result` on opencode's title hook
  skips the model request (verified), so on a project whose policy forbids the provider the title
  comes from the session's own first words instead. New: `localTitle` in `src/tokens.mts`.
- **The agent is told how to work in the background**, and the install can register it:
  `install.sh --agent-guidance` writes `agent-guidance.md` and adds it to `free.jsonc`'s
  `instructions` (verified: it reaches every session). New: `scripts/e2e-install.sh` for a temporary
  install, a load check, an uninstall and proof that no established installation was touched.
- **The attribution names the sources the run reached**: without `ARTIFICIAL_ANALYSIS_API_KEY` those
  boards are empty and the ranking no longer credits them.
- Documented that `freeTier` merges with the defaults: `allowProviders` is the strict switch.

- **Only a model with room is offered a session.** The router weighs the session (opencode's own token
  counts when it has them, an estimate when it does not), reads each model's real window
  (`min(limit.input, limit.context)`, the number opencode compacts against) and leaves out any model
  that cannot hold it. A Groq-style "tokens per minute (TPM): Limit 7000, Requested 46886" is read as
  counts, remembered in `cache/token-limits.json` as that model's ceiling, and never offered a request
  that big again. New: `contextHeadroom`, `learnLimits`, `src/tokens.mts`.
- **Compaction is opencode's own.** When no free model can hold a session, the router asks opencode to
  compact it (`ctx.session.compact`), once per session per `compact.cooldownMinutes`, and routes to the
  largest window. A request that was too big moves to a model with room; when none has room, a small
  window is left to opencode's own recovery and a per-minute allowance is compacted for the next turn
  instead of being repeated. `free.jsonc` sets local `summary` compaction, since a provider checkpoint
  cannot follow a session to another free provider.
- **Subagents get free models of their own.** Every subagent without a model gets one, best candidate
  first and from another provider while there are candidates, so parallel children do not share one
  quota. Agents with a model, primary agents and "all" agents are never touched; a child session
  running one of the router's free models is kept working like any other. New: `src/agents.mts`,
  `agents` config, `free/adaptive` now classifies from the session as well as the message.
- **`free/quality`, `free/efficient` and `free/adaptive` are declared** in `free.jsonc` (the code has
  routed them since the fork began), with a `compaction` block and opencode's default `subagent_depth`.
- **Metrics tell a model's time from its tools'.** `performance.jsonl` records the model's own time
  (request out to answer in) apart from the turn's tool time, plus the difficulty and specialty of the
  work, and rotates past 1 MiB. Only numbers are ever written.
- **Per-project provider rules.** `projects` restricts providers by directory (a parent covers its
  children) or project id; `allowProviders` is the strict form for private code.
- **A model that is only a little better does not replace the one a session runs on** (hysteresis), and
  the task classifier now reads the session's size, length, failures and previous difficulty, never
  downgrading work that was complex.
- `install.sh` copies and `uninstall.sh` removes every module the plugin loads; a new install was
  missing `adaptive.mts`, `scoring.mts` and `performance.mts` and did not load at all.
- `decodeModel` reads `limit.input` and `limit.output`; `classifyFailure` has a `tooLarge` decision for
  requests that do not fit; `allCooling` chooses between failing and waiting when every eligible model
  is cooling down.
- New tests: `test/tokens.test.ts`, `test/agents.test.ts`, `test/adaptive.test.ts`,
  `test/performance.test.ts`, plus plugin tests for compaction, learned limits, subagents, project
  policies and the timing split. New e2e with simulated providers: `scripts/e2e-token-limits.sh`.
  `npm run check` is now clean (it was not).

## 0.1.8 — 2026-10-26

- Add OpenCode free model NixBench screening flow

## 0.1.7 — 2026-10-25

- Screen free models with no leaderboard match before scored ones.

## 0.1.6 — 2026-10-25

- Order NixBench screens by the public leaderboards.

## 0.1.5 — 2026-10-24

- Keep NixBench screens from aborting on the sandbox path and provider idle timeouts.

## 0.1.4 — 2026-10-21

- Sandbox NixBench shell while enabling local checks
- Allow NixBench generated prompt reads
- Use explicit OpenRouter-compatible provider for NixBench
- Allow slower free-model NixBench runs
- Register newly free models for OpenCode screening

## 0.1.3 — 2026-10-19

- **Breaking: opencode 2 only.** The plugin is ported to opencode 2's plugin API; opencode 1.x is no
  longer supported and `install.sh` refuses it. After upgrading opencode, **re-run `install.sh`**: it
  installs the plugin as `plugin/index.ts`, removes the old `plugin.ts`, and rewrites the one-line
  `"plugin": ["./plugin.ts"]` of an existing `free.jsonc` to `"plugins": ["./plugin"]`. A multi-line
  entry is left alone and the install stops with the edit to make. The template now uses opencode 2's
  config keys (`providers`, `package`, `settings`, `capabilities`); an existing `free.jsonc` with the
  old provider block keeps working.
- Failover is now done inside opencode's own retry: the plugin switches the session's model and
  opencode retries the request on it at once, in the same turn. The abort / wait-for-idle / "continue"
  prompt, the status polling and the bb queued message are gone, and so is the `[free-router]` message
  in the conversation. `autoContinue: false` now means the turn fails and the next message uses the
  new model. When the switch budget (`maxSwitchesPerTurn`) is spent or no model is left, the provider's
  error is shown at once instead of waiting out a long retry.
- A session is routed while it is on `free/auto` or on the model the router picked for it (kept in the
  session's metadata as well as in `state.json`); choosing another model with `/model` ends routing
  for that session, `/model free/auto` brings it back. Child sessions and forks follow the pick of
  the session they came from.
- `opencode-free` runs every command that can with its own server (`--standalone`), since opencode 2's
  shared background service ignores `OPENCODE_CONFIG`. It refuses the `service` command, `serve
  --service`, an unquoted `service` word in a message, and the commands that manage or may
  auto-start the service (`debug`, `pair`, `mcp`, `plugin`, `upgrade`, `update`, `uninstall`): run
  those as plain `opencode`, so the service never comes up with the router's config and keys.
- The ranker lists models with `opencode api --standalone model.list`. A model counts as free only if
  every one of its price tiers is zero, and disabled models are skipped. `cache/candidates.json` no
  longer keeps headers, request bodies or provider settings.
- `router.log` and `state.json` keep up to 200 characters of a provider's error message, never its
  response body (SECURITY.md).
- To go back to opencode 1.x, first look at `free.jsonc` in the install directory. With a `"provider"`
  block (the old format) whose plugin line this version's `install.sh` rewrote, replace
  `"plugins": ["./plugin"]` with `"plugin": ["./plugin.ts"]`. With a `"providers"` block it was made
  from this version's template with opencode 2 keys: move it aside (`mv "$dir/free.jsonc"
  "$dir/free.jsonc.v2"`); v0.1.2's `install.sh` then creates a v1 one, and you carry any provider or
  model settings of your own over by hand. Either way, run the `install.sh` of v0.1.2 (this version
  deleted `plugin.ts`), then `rm -f "$dir/plugin/index.ts"; rmdir "$dir/plugin"` in the install
  directory.

## 0.1.2 — 2026-09-30

- Split the plugin's server closure into named factories

## 0.1.1 — 2026-09-28

- The code is now TypeScript, type-checked by TypeScript 7 in strict mode, and still ships as source
  with no build step: opencode loads `plugin.ts`, and Node or Bun runs `rank.mts`. **Node 22.18 or
  newer is now required** (Bun works as before); `install.sh` refuses an older `node` on `PATH`,
  since the plugin starts the ranker with it.
- Upgrading with `install.sh` replaces `plugin.js`, `lib.mjs` and `rank.mjs` with the new files and
  points the `plugin` entry of an existing `free.jsonc` at `./plugin.ts`. Nothing else in your files
  changes.
- `config.json`, `pins.json`, `state.json`, the ranking and every API response are now checked field
  by field when read. A value of the wrong type in `config.json` keeps its default, and malformed
  entries in `pins.json` are skipped, where before they could break a ranking run.

- Four more free providers on the `freeTier` allowlist, each checked against the provider's own terms
  rather than a price of 0: Z.AI and Zhipu AI (the free GLM Flash models, same key for both
  endpoints), ModelScope (all of its inference is free, with a 2,000 requests a day quota) and
  Mistral (Devstral Small, Codestral and Mistral Small on the free Experiment plan, matched by name
  since the catalog prices them). `providers.env.example` and the README list their keys and caveats.
  Cloudflare Workers AI, Vercel AI Gateway, Hugging Face and the OpenRouter clone gateways were left
  out on purpose, and the README says why.
- A new test keeps `templates/config.example.json` in step with the shipped defaults.
- A `402 Payment Required` now fails over like a removed model (24-hour cooldown) instead of being
  ignored, so a free-plan account that asks for a model it cannot pay for moves on instead of
  retrying a request that can never succeed.
- Tests now run `rank.mjs` as a CLI (stubbed network, fake `opencode`) and `plugin.js` against a
  fake opencode client, bringing line coverage of `src/` to 100%. No behavior change; an
  unreachable API-key check in `rank.mjs` was removed.
- The bb agent registered by `install.sh --bb` now lists its model with `opencode-free
  --list-models`, which prints `free/auto` without starting opencode. Listing it through opencode
  (an ACP probe, or `opencode models free`) sometimes failed, for example with "database is locked"
  while other opencode processes were running, and bb then showed only "Agent default" until a
  later refresh happened to succeed. Re-registering keeps fields you set on the entry by hand, such
  as `icon`, and a failed registration no longer prints the other agents' env values.

## 0.1.0 — 2026-09-25

First public release.

- `free/auto` model for opencode: the plugin swaps it for the best-ranked free model and keeps it
  for the whole session.
- Ranking from LMArena (agent, webdev, text) and Artificial Analysis (coding, agentic,
  intelligence), with stealth-model detection via OpenRouter and `pins.json` overrides.
- Failover on quota, rate limit, removal or refusal: cooldown, next-ranked model, automatic
  continue (a visible thread message under bb).
- Free providers are an explicit allowlist (Zen, OpenRouter and NVIDIA 0-priced models; Groq,
  Cerebras and Google free tiers). Subscription plans that report price 0 are never used.
- The plugin refreshes the ranking itself when it is older than 6 hours.
- `install.sh` / `uninstall.sh`, the `opencode-free` wrapper, and optional bb agent
  registration (`--bb`).
