# opencode-free-router

[![ci](https://github.com/dweee/opencode-free-router/actions/workflows/ci.yml/badge.svg)](https://github.com/dweee/opencode-free-router/actions/workflows/ci.yml)

An [opencode](https://opencode.ai) plugin that always runs on the **best free model available right
now**, so you never have to track which free models exist this week.

You pick one model, `free/auto`, and the plugin does the rest:

- **Ranked, not random.** Every free model opencode can reach is scored with
  [LMArena](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset) (agent, webdev and text
  boards) and [Artificial Analysis](https://artificialanalysis.ai) (coding, agentic and intelligence
  indices). New stealth models that have no benchmarks yet, like the ones OpenRouter and OpenCode Zen
  run for a week, are detected and placed near the top.
- **Sticky.** A session keeps its model. It doesn't switch on every request. When a better model shows up, new sessions get it.
- **Fails over.** When the model hits its quota or rate limit, gets removed, or is refused, it goes on
  cooldown and the session moves to the next-ranked model. The interrupted task then continues automatically.
- **Only free.** Free providers are an explicit allowlist, and each pick is re-checked against
  live provider data. Subscription plans that report a price of 0 are never used.
- **Sized for the session.** A model that cannot hold the conversation is not offered it, and what a
  provider says it can take is remembered instead of being discovered again with a failed request.
- **Spread over providers.** Subagents get free models of their own, from different providers, so
  parallel work does not empty one quota.

```
$ opencode-free run "explain this repo"
> build · space-bunny-free
```

## Install

Requires **opencode 2** (`opencode --version` says 2.x; `install.sh` refuses 1.x) and Node 22.18+
(or Bun), on macOS or Linux. The code is TypeScript and ships as source: opencode loads the plugin
directly, and Node 22.18+ or Bun runs the ranker without a build step.

If you upgrade opencode from 1.x to 2, run `./scripts/install.sh` again: the 1.x plugin does not load
on 2, and the script moves the `plugin` entry of your `free.jsonc` to the `plugins` entry opencode 2
reads.

```sh
git clone https://github.com/dweee/opencode-free-router
cd opencode-free-router
./scripts/install.sh          # add --bb to also register a bb agent
                             # add --agent-guidance to install the agent's guidance file
                             #   (background work, no polling) and register it in free.jsonc
```

To pin a release instead of tracking `master`, `git checkout vX.Y.Z` (see
[releases](https://github.com/dweee/opencode-free-router/releases)) before running it.

This installs into `~/.config/opencode/free-router` (or `$XDG_CONFIG_HOME/…`, or `--dir PATH`), runs
the first ranking, and links `opencode-free` into `~/.local/bin` if that is on your `PATH`. Re-run it
to upgrade. Your config, pins, keys and state are never overwritten.

Then:

```sh
opencode-free                 # TUI on free/auto
opencode-free run "..."       # one-shot
opencode-free acp             # ACP agent (Zed, JetBrains, bb, ...)
```

### The models you can pick

| Model | What it routes to |
|---|---|
| `free/auto` | the best generally ranked free model |
| `free/nix` | only a model with a recorded NixBench run |
| `free/quality` | the same free models, ranked for hard work |
| `free/efficient` | ranked for speed and reliability |
| `free/adaptive` | ranked by how hard the task in front of it is |

All five stay sticky per session and fail over within their own ranking.

### NixBench-screened models

The fork also provides `free/nix`, which routes only to models with a recorded NixBench run. The
current machine-readable catalog and screening results live at
[`data/nixbench-ranking.json`](data/nixbench-ranking.json). The plugin refreshes its local copy from
the fork's default branch every six hours and checks the selected model against the live OpenCode
model list before using it. If there are no eligible scored models, `free/nix` fails closed.

GitHub Actions refreshes the OpenRouter model catalog from [models.dev](https://models.dev), then
screens at most one newly eligible model per daily run with the public NixBench corpus. The queue
uses the same leaderboard weights as the free-model ranker: LMArena agent and webdev, then text, plus
Artificial Analysis coding, agentic, and intelligence when `ARTIFICIAL_ANALYSIS_API_KEY` is set for
the workflow. Models those boards do not match are screened first, newest release ahead of a small
model. Scored models follow in weight order. To run the
benchmarks, add an `OPENROUTER_API_KEY` Actions secret to your fork and enable Actions for the fork.
Without that secret, the workflow still refreshes the catalog but skips the model run. Catalog price
is an eligibility signal, not proof that your OpenRouter account can access a model for free; provider
availability is checked again at runtime.

The separate **NixBench OpenCode provider screens** workflow discovers zero-priced models under the
`opencode` provider and stores results in [`data/nixbench-opencode-ranking.json`](data/nixbench-opencode-ranking.json).
It runs once daily and screens at most one new model each time. Every valid task result is saved
under [`data/nixbench-progress/`](data/nixbench-progress/) as the run goes, so when the free quota runs out
the next day's run resumes the same model and only runs the missing tasks. A model is ranked once all tasks
have a valid result. Saved results are discarded if the NixBench revision or a task's digest changes. The same
workflow also screens the `opencode-go` route (your OpenCode Go subscription, same `OPENCODE_API_KEY`) for a short
allowlist of models and stores those in [`data/nixbench-opencode-go-ranking.json`](data/nixbench-opencode-go-ranking.json),
separate from the free-tier results; run it by hand with the `provider` input. To enable model calls, create an
OpenCode Console API key and add it to your repository as the Actions secret `OPENCODE_API_KEY`
(**Settings → Secrets and variables → Actions**). The key is supplied to OpenCode through its
`OPENCODE_API_KEY` environment variable and is never written into the benchmark config. Do not use
an OpenRouter key here. OpenCode's free Console models require the OpenCode client; this workflow
uses OpenCode v2 and the native `opencode` provider route. `opencode-go` subscription models are
kept out of this candidate pool. Without the secret, the workflow refreshes model availability but
defers benchmarking. These scores are separate from the OpenRouter ranking and are still one-run
screening results. Provider quota/rate-limit failures are recorded as deferred for 24 hours, allowing
the queue to try another model and retry the deferred candidate after the cooldown. Each run uploads
its NixBench task summaries and agent traces as a 30-day Actions artifact, with the Console key
redacted. Beam and newly discovered
models with no curated coding-agent benchmark run first; then comes Big Pickle's limited alias-level
evidence; then models with public agentic-coding results in the order recorded by
`scripts/nixbench-ranking.py`. New catalog entries default to the no-benchmark group until reviewed.

Scores are **one-run screening results**, not a stable or official leaderboard. NixBench 3.2.0
identifies its public corpus as calibrating, so the JSON explicitly labels results `screening-only`.
GitHub-hosted runners lack KVM, so the workflow omits NixBench's three VM tasks and records that
18-task scope with each result. Each run uses an OpenCode v2 agent whose shell tool is routed through
Bubblewrap: commands can access only the task worktree plus read-only system and Nix files, with
network disabled and a cleared environment. The sandbox bind-mounts that worktree at its real path,
so file tools and shell commands address the same files. This lets tasks run local checks without exposing the
OpenRouter key or GitHub checkout credentials to model-issued commands. OpenRouter may stay silent
between stream chunks until the 900 second task limit. Web tools, subagents, and
external-directory access remain denied. The workflow checks out NixBench at a pinned commit and
writes only the catalog and aggregate scores back to this fork.

`opencode-free` is plain `opencode` with the free-router config layered on top via `OPENCODE_CONFIG`.
Your normal `opencode` is unaffected. opencode 2 commands normally talk to a shared background
service that ignores that variable, so the wrapper runs each of them with its own private server
(`--standalone`). Three consequences: `opencode-free service` (and `serve --service`) is refused;
so are the commands that manage, restart or may auto-start that service (`debug`, `pair`, `mcp`,
`plugin`, `upgrade`, `update`, `uninstall`), because it could come up with the free-router config and
your provider keys, so run those as plain `opencode`; and a `run` message has to be quoted, because
an unquoted word `service` in it is refused too:

```sh
opencode-free run "restart the service"    # not: opencode-free run restart the service
```

## Which free models

Without any keys you get OpenCode Zen's free models. Each key you add grows the pool:

| Provider | Key | What counts as free |
|---|---|---|
| OpenCode Zen | none | models priced 0 (`*-free`, big-pickle, …) |
| OpenRouter | `OPENROUTER_API_KEY` | `:free` models (its routers like `openrouter/auto` are excluded) |
| NVIDIA | `NVIDIA_API_KEY` | models priced 0 on build.nvidia.com |
| Z.AI | `ZHIPU_API_KEY` | models priced 0 (GLM-4.7-Flash, GLM-4.5-Flash, GLM-4.6V-Flash) |
| Zhipu AI | `ZHIPU_API_KEY` | the same free GLM Flash models, for a China (BigModel) account |
| ModelScope | `MODELSCOPE_API_KEY` | models priced 0, which is all of them (2,000 requests a day) |
| Mistral | `MISTRAL_API_KEY` | Devstral Small, Codestral and Mistral Small, via the free Experiment plan |
| Groq | `GROQ_API_KEY` | all models, via the free tier |
| Cerebras | `CEREBRAS_API_KEY` | all models, via the free tier |
| Google AI Studio | `GOOGLE_GENERATIVE_AI_API_KEY` | Flash and Gemma models, via the free tier |

Keys you already have through `opencode auth login` or your shell environment just work. Otherwise
put them in `~/.config/opencode/free-router/providers.env`. That also covers launches that don't read
your shell profile, like bb or GUI apps. **Use free-plan accounts**: Groq, Cerebras, Google and
Mistral models count as free because of their free tiers, so a key with billing enabled may be
charged.

The four additions have their own caveats:

- **Z.AI / Zhipu.** The free GLM Flash models are free for every account, not trial credits. The
  catch is throughput: one request at a time, about one a second. They are two separate platforms
  sharing one variable, `ZHIPU_API_KEY`: a z.ai key only works on `zai`, a BigModel (China) key only
  on `zhipuai`. opencode reads the key for both, the wrong endpoint answers 401, and that provider
  goes on a 24-hour cooldown, so exactly one of the two ever reaches the pool.
- **ModelScope.** Everything it serves is free, with a quota of 2,000 requests a day (500 per model)
  and no card, but signup wants a phone number and the endpoint is fastest inside Asia.
- **Mistral.** The Experiment plan (no card, 1B tokens a month, 1 request a second) covers Devstral
  Small 2, Codestral and Mistral Small, but the catalog prices them, so the router matches them by
  name. Right now that means Codestral and Mistral Small: every Devstral entry Mistral lists is
  marked deprecated, including its only 0-priced one, and the router skips those. The Devstral glob
  is there for the first current Devstral Small that appears. Tune the families in `config.json` if
  Mistral changes the plan:
  `{"mistral": ["$zero", "devstral-small*", "codestral*", "mistral-small*"]}`.

Left out on purpose, because a price of 0 there does not mean free: Cloudflare Workers AI (10,000
neurons a day, and the models its free plan dropped now answer 403, which would bench the whole
provider), Vercel AI Gateway (the free credits need a payment method, and the catalog marks Llama
models as 0 that Vercel actually prices), Hugging Face ($0.10 of monthly credits), and the many
gateway clones that list every model at 0.

An optional `ARTIFICIAL_ANALYSIS_API_KEY` in `ranker.env` adds Artificial Analysis scores (free key,
100 requests a day; the ranker uses a few per refresh). Without it, ranking uses LMArena only.

## How ranking works

`rank.mts` writes `ranking.json`. The plugin re-runs it in the background whenever the file is older
than `refreshHours` (6).

1. It lists the models opencode can reach (`opencode api --standalone model.list`) and keeps the ones that
   are free, can call tools, are enabled, and have at least 64k context. A model with several price
   tiers counts as free only if every tier is.
2. It matches each model against the leaderboards by name. `mimo-v2.6-flash` never matches
   `mimo-v2.6-pro`, and AA's `ling-3-0-flash-fin` matches `ling-3.0-flash-fin-free`.
3. Each source becomes a percentile. The score is the weighted mean over the sources that matched.
4. Models with no benchmarks: stealth models (OpenRouter's `stealth/` listing) score 0.95. Others
   score about 0.25–0.35, less for small models, so an unknown 2B preview never beats a
   benchmarked model.

```sh
node ~/.config/opencode/free-router/rank.mts --status    # ranking, cooldowns, model per session
```

### Overrides: `pins.json`

```json
{
  "pin":   ["opencode/space-bunny-free"],
  "ban":   ["openrouter/liquid/lfm-2.5-2.6b:free"],
  "alias": { "opencode/some-model-free": "name-on-the-leaderboard" }
}
```

`pin` forces models to the top in that order, `ban` never uses them, and `alias` fixes a missed benchmark
match. Run `rank.mts` after editing.

### Settings: `config.json`

Everything is optional. Nested maps merge with the defaults key by key.

| Key | Default | Meaning |
|---|---|---|
| `freeTier` | see table above | allowlist: provider → model globs; `"$zero"` = models priced 0. **Merges with the defaults** — your entries add to them, they do not replace them. To restrict the router to only some providers, set `allowProviders` |
| `excludeProviders` | `[]` | never use these, e.g. `["openrouter"]` for sensitive code |
| `allowProviders` | `[]` | when set, only these providers are used at all (the strict switch for private code) |
| `projects` | `{}` | per project, by directory (`"/srv/private"`, a parent covers its children) or `"project:<id>"`: `excludeProviders`, `allowProviders`, `minContext` |
| `minContext` | `64000` | minimum context window |
| `weights` | agent 0.35, webdev 0.35, text 0.15, AA coding 0.25, agentic 0.25, intelligence 0.15 | score weights |
| `stealthScore` | `0.95` | score for unbenchmarked stealth models |
| `cooldownMinutes` | quota 360, rate 10, server 5, unavailable 1440, context 0 | how long a failed model sits out, unless `retry-after` says longer; `context` is a request that was too big for a model that is itself fine |
| `maxSwitchesPerTurn` | `3` | failover budget per message |
| `autoContinue` | `true` | retry the failed turn on the next model; `false` fails the turn instead and the next message uses the new model |
| `allCooling` | `"fail"` | what to do when every eligible model is cooling down: fail the request, or wait for the one that frees up first |
| `refreshHours` | `6` | re-rank when `ranking.json` is older than this |
| `contextHeadroom` | `0.85` | the share of a model's window a request may fill before the router looks for another |
| `specialties` | `{}` | per specialty (`coding`, `algorithms`, `security`, `design`, `research`, `review`, `docs`): board → weight. Overrides the defaults in `src/specialty.mts`, which weigh the ranking's own boards for the work at hand. A model with none of a specialty's boards keeps its general score |
| `loops` | `{ "enabled": "adaptive", "minRepeats": 5, "windowMs": 300000, "action": "model", "cooldownMs": 600000, "maxPerSession": 3 }` | notice a session asking for the same thing and getting the same answer. Only local hashes of a call's arguments and result are kept. `enabled`: `"adaptive"` (the default) watches only `free/adaptive`, the mode that can recover by changing models; `true` watches every mode and `false` opts out. `action`: `log`, `warn` (a synthetic message to the model) or `model` (change once per cooldown, only a session the router may move) |
| `learnLimits` | `true` | remember what each provider says it can take, and do not offer it more than that |
| `compact` | `enabled` true, `whenNoneFit` true, `keepTokens` 15000, `assumeTokens` 40000, `cooldownMinutes` 5 | when the router may ask opencode for its own compaction |
| `agents` | `enabled` true, `spreadProviders` true, `maxPerProvider` 1, `refreshMinutes` 15, roles below | which subagents the router gives a free model of their own |

## Which models fit the session

A session is weighed before a model is chosen for it:

- **The window** is `min(limit.input, limit.context)`, the same number opencode plans its compaction
  against. A model that cannot hold the session is not a candidate; a request may fill
  `contextHeadroom` of it, and the rest is for the answer.
- **The size** is what opencode recorded for the session's last request (its real token counts), or an
  estimate of the messages it would send when there is none yet. Only the number is ever kept.
- **What a provider says it takes** is remembered in `cache/token-limits.json`: a Groq-style
  "tokens per minute (TPM): Limit 7000, Requested 46886" becomes a 7000-token ceiling for that model,
  and it is not offered a request that big again.
- **Nothing fits** → the router asks opencode for its own compaction (once per session per
  `compact.cooldownMinutes`) and picks the model with the largest window. If even a compacted session
  cannot fit, the request fails fast instead of being repeated against a model that never had room.
- **A request that was too big** is not a broken model: when another free model has room, the session
  moves to it; when none has, opencode's own recovery (compact and retry once) handles a small window,
  and a per-minute token allowance is compacted for the next turn instead of being retried.

## Subagents

Subagents run in child sessions and inherit the parent's model when none is configured, so a parent on
a small model drags them along and they all share one provider's quota. Every subagent **that has no
model of its own** gets one of the router's free models instead, best candidate first, and from another
provider while there are candidates: parallel children do not compete for the same quota. Agents that
have a model, primary agents and agents that can run either way are never touched. The assignment is
refreshed when the ranking moves or every `agents.refreshMinutes`; `router.log` records it as
`subagents: general=… (research), …`. `free.jsonc` sets `experimental.subagent_depth` to opencode's
default of 1, so a subagent cannot start another one.

## Failover in detail

opencode keeps one model for a whole turn, including its own retries, which can wait up to fifteen
minutes on a rate limit. So when a request fails, the plugin looks at the error before opencode
retries:

1. If the model is to blame, it goes on cooldown, until `retry-after` if the provider sends one,
   otherwise the default above. A quota message, a removed model, or an auth or permission rejection (401/403) fails over at once; a
   rate limit or a server error after the second try, or at once when the wait would be over a minute.
   A request that was too big is a case of its own (see above).
2. The session moves to the next-ranked model that isn't cooling down and has room for the session. If
   every model is cooling down, `allCooling` decides: fail the request, or wait for the one that frees
   up first.
3. opencode retries the same request on the new model straight away, in the same turn. The partial
   answer of a request cut off half-way stays in the conversation and the new model continues from it.

At most `maxSwitchesPerTurn` switches happen per turn; after that the provider's error is shown at once
instead of being waited out. With `autoContinue` off the turn fails and the next message runs on the
new model.

**A failover sends the whole conversation to the next free provider without asking.** Everything said
in the session so far goes to the new model's provider, with that provider's data terms (see Privacy).

Where you can see a switch: the model shown by the TUI, the model ACP clients report, `router.log`
(`failover ...`, `too large ...`, `compact ...`) and `rank.mts --status`. There is no extra message in
the conversation.

**Choosing a model yourself ends routing for that session.** After `/model` to anything but `free/auto`
the router leaves the session and its errors alone; `/model free/auto` hands it back. The one exception
is a child session: a subagent running one of the router's free models is still kept working, because it
was the router that gave it that model.

## bb

`./scripts/install.sh --bb` registers a custom ACP agent **Free (auto)** (provider `acp-free`) that
runs `opencode-free acp`. Pick `free/auto` as its model. No other bb agent is touched. If an
older install shows only "Agent default" as the model, re-run `./scripts/install.sh --bb`.

A failover happens inside the running prompt, so bb sees one prompt answered by the new model; it
no longer receives a queued "continue" message.

## Privacy

**Free models are usually paid for with your data.** Assume prompts and completions may be logged or
used for training:

- On OpenCode Zen, most free models are explicit exceptions to Zen's zero-retention policy. During the
  free period, data "may be used to improve the model" (Big Pickle, MiMo Flash, Ling Flash Fin). NVIDIA's free
  endpoints log usage ("do not submit personal or confidential data"). "Contributor" models such as
  Muse Spark Contributor Free train on your prompts. Some stealth models state zero retention. Check
  [Zen's privacy notes](https://opencode.ai/docs/zen/) for the current list.
- On OpenRouter, free providers may keep prompts.
- Groq, Cerebras, Google and Mistral free tiers follow each provider's own terms. So do Z.AI's free
  GLM Flash models and ModelScope's free inference.

Don't point `free/auto` at confidential or client code. To narrow the pool, `ban` specific models in
`pins.json`, list whole providers in `excludeProviders`, allow only some in `allowProviders`, or give a
project its own rules under `projects`. A free tier is not a privacy guarantee: the router treats a
free provider exactly like any other until you say otherwise. See [SECURITY.md](SECURITY.md).

The auxiliary requests follow the same rules. On a project whose policy forbids the provider opencode
would use, the session's title comes from its own first words and a compaction is summarised from the
messages already in memory, so neither the title nor the summary is sent to that provider. Subagents
are given models inside the same policy, and a model opencode marks deprecated or disabled is never
chosen, even when the ranking names it.

### What the router keeps about a session

Only sizes and counts, never words:

| File | What it holds |
|---|---|
| `state.json` | the model each session is on, cooldowns and 200 characters of a provider's error message |
| `cache/token-limits.json` | what each provider said it can take, per model, for a week |
| `performance.jsonl` | per model: outcomes, the model's own time, the tools' time, the difficulty and specialty of the work — and nothing else, rotated past 1 MiB |
| `router.log` | picks, failovers, compactions and the same cut error messages; never a response body |
| `cache/candidates.json` | model metadata without headers, bodies or provider settings |

## Troubleshooting

- `rank.mts --status` shows the ranking, warnings, active cooldowns, and which model each session uses.
- `router.log` in the install directory records picks, failovers and background refreshes.
- `cache/candidates.json` holds what opencode reported for each model (without headers, request
  bodies and provider settings), which explains why a model was or wasn't eligible.

## Development

```sh
npm ci --ignore-scripts       # compiler and type definitions, for npm run check only
npm run check                 # type-check (TypeScript 7, strict)
npm test                      # unit tests (no network, no opencode 2)
npm run test:coverage         # same, plus coverage/lcov.info (Node 26+)
npm run lint:sh               # shellcheck
./scripts/e2e-failover.sh     # real opencode 2 + a fake 429 provider: failover, stickiness, fail-fast
./scripts/e2e-token-limits.sh # simulated providers only: token limits, learned ceilings, fail-fast
./scripts/e2e-loops.sh        # simulated providers only: the loop notice and the model change that follows it
./scripts/e2e-timing.sh       # real opencode 2, one slow local stream: model time vs tool time
./scripts/e2e-quota.sh        # real opencode 2, one endpoint that reports x-ratelimit-* headers
./scripts/e2e-install.sh      # a temporary install, a load check, an uninstall, and the stable installs untouched
```

`e2e-token-limits.sh` is the one that needs no provider keys and no network: it runs two fake
OpenAI-compatible providers, one that answers 429 "tokens per minute" above a few thousand tokens and
one with room, and checks that the request moves to the model with room, that what the provider said
it takes is remembered, that the session stays there, and that a run with no eligible model fails at
once. `e2e-loops.sh` works the same way: the first model repeats one tool call, and the check reads
the endpoint's own log to see that the request after the third repetition carries the loop notice and
goes to the *other* model, which then finishes the run. Both probe the local opencode catalog and
write a fixed ranking, so no ranking refresh can race them, and `KEEP=1` keeps their diagnostics.

Every push to `master` that changes shipped code (`src`, `bin`, `templates`, the install scripts,
`package.json`) is tagged and released automatically. Write entries under `## Unreleased` in
[CHANGELOG.md](CHANGELOG.md); a `[minor]` or `[major]` marker in a commit subject picks the bump,
otherwise it is a patch.

## Uninstall

```sh
./scripts/uninstall.sh [--bb] [--purge]
```

This removes the code and the wrapper (and the bb agent with `--bb`). Your config, keys and state stay
unless you pass `--purge`.

## Attribution

Model scores come from [LMArena](https://lmarena.ai) (`lmarena-ai/leaderboard-dataset`) and
[Artificial Analysis](https://artificialanalysis.ai). Not affiliated with either, or with opencode.

## License

[BSD-2-Clause](LICENSE)

### Separate benchmark contributors

Each contributor can run the queue with their own OpenRouter credentials and
independent progress. Select one account explicitly per invocation:

```sh
NIXBENCH_ACCOUNT=alice \
OPENROUTER_API_KEY_FILE=/absolute/path/to/alice-openrouter-key \
python3 scripts/nixbench-daily.py
```

The key file must have mode `600` and contain only the API key. Alternatively,
provide `OPENROUTER_API_KEY` through your secret manager or service environment.
Do not commit credentials. Named accounts require an explicit credential and
never fall back to the OpenCode login. Account labels use letters, digits,
underscores and hyphens, up to 64 characters.

Named accounts keep their queue, traces and `comparison.json` under
`~/.local/state/nixbench-guidance-compare/accounts/<label>/`. The default account
retains the existing paths and OpenCode credential fallback. A label is local
bookkeeping, not proof of OpenRouter account ownership: use one stable label per
contributor account. Each invocation checks that credential's reported quota and
stops when it is exhausted; it never switches accounts automatically. Separate
accounts must belong to separate legitimate contributors, consistent with
OpenRouter's terms. This does not install additional timers.
