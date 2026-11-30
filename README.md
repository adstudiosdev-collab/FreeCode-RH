# FreeCode R.H.

[![ci](https://github.com/adstudiosdev-collab/FreeCode-RH/actions/workflows/ci.yml/badge.svg)](https://github.com/adstudiosdev-collab/FreeCode-RH/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/adstudiosdev-collab/FreeCode-RH)](LICENSE)

> **Free AI Model Router**  
> *Making capable AI accessible to everyone.*

FreeCode R.H. is an open-source OpenCode 2 plugin that routes sessions to eligible free models. It ranks available models, keeps a session on its chosen model when possible, and moves to another eligible candidate after a quota, rate-limit, availability, or context-window failure.

[Español](README.es.md) · [Architecture](docs/ARCHITECTURE.md) · [Installation](docs/INSTALL.md) · [Configuration](docs/CONFIGURATION.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [License & Notices](NOTICE)

---

## What is implemented

- **Free-provider allowlisting** with a final runtime eligibility check against live provider data. Subscription plans that report a price of 0 are never used.
- **Ranked selection** using locally cached leaderboard inputs: LMArena (agent, webdev, text) and Artificial Analysis (coding, agentic, intelligence). New stealth models that have no benchmarks yet are detected and placed near the top.
- **Virtual routing modes**: `free/auto` (default), `free/nix` (NixBench-screened pool), `free/quality`, `free/efficient`, and `free/adaptive` (local task classification).
- **Sticky model selection per session** and automatic failover with per-class cooldowns (quota, rate, server, unavailable, context).
- **Context-window checks**, learned token limits from provider error messages, and native-compaction support (local `summary`, never a provider checkpoint).
- **Provider quota handling** from `x-ratelimit-*` response headers; silence is not treated as zero.
- **Per-conversation subagent provider spreading**: children inherit the parent's model but are given a free model from a different provider while alternatives exist.
- **Loop detection** for repeated tool calls (`loops.mts`) and, optionally, repeated generated text (`generation-loops.mts`). Only local hashes and numbers are kept; no prompt, answer, or credential is ever stored or transmitted.
- **Local performance records** separating the model's own time from tool time, difficulty, and specialty, rotated at 1 MiB.
- **Shell installers**, a wrapper command, unit tests, and hermetic end-to-end scripts for selected scenarios.

This is an **OpenCode 2 plugin**, not a standalone HTTP model-router service. It does not provide guaranteed capacity, bypass provider limits, or make paid models free.

---

## Requirements

- **OpenCode 2.x** in your `PATH` (`opencode --version` must report 2.x; the installer refuses 1.x).
- **Node.js 22.18+** or **Bun**. The installer checks the first `node` on `PATH`; if it is older than 22.18 the install fails unless you remove it from `PATH` and rely on `bun`.
- **Bash-compatible shell** (Linux, macOS, or WSL). Windows native is not validated.
- At least one provider/model route available in OpenCode (free tier or free plan).

Optional for development and testing:

- `shellcheck` for `npm run lint:sh`.
- `timeout` (GNU coreutils) or `gtimeout` on macOS; required by the end-to-end scripts.
- `python3` and `PyYAML==6.0.3` for the NixBench cache regression tests (`ci/test-*.py`).

---

## Quick install

```sh
git clone https://github.com/adstudiosdev-collab/FreeCode-RH
cd FreeCode-RH
./scripts/install.sh          # add --bb to also register a bb agent
```

The installer:

- Verifies the OpenCode major version and Node version.
- Copies the plugin source (`src/plugin/index.ts` and all `src/*.mts` modules) into `~/.config/opencode/free-router/plugin/` (or `$XDG_CONFIG_HOME/opencode/free-router`, or `--dir PATH`).
- Runs the first ranking (downloads LMArena and OpenRouter catalogs; optional Artificial Analysis key in `ranker.env`).
- Links `opencode-free` into `~/.local/bin` when that directory is on your `PATH` (so you can run `opencode-free` from anywhere). Re-run the installer to upgrade.

Your configuration, pins, keys, ranking data, and state are **never overwritten**. The one edit ever made to an existing `free.jsonc` is the migration from the old `plugin` entry to opencode 2's `plugins` array.

### Installer options

```
./scripts/install.sh [--bb] [--dir PATH] [--no-rank] [--agent-guidance]
  --bb              also register a "Free (auto)" ACP agent in bb (provider acp-free)
  --dir PATH        install directory (default: $XDG_CONFIG_HOME/opencode/free-router or ~/.config/opencode/free-router)
  --no-rank         skip the first ranking run
  --agent-guidance  install the agent's guidance file (background work, no polling) and register it in free.jsonc's "instructions"
```

After installation:

```sh
opencode-free                 # TUI on free/auto
opencode-free run "..."       # one-shot
opencode-free acp             # ACP agent (Zed, JetBrains, bb, …)
```

### Virtual models

| Model        | Routes to                                                   |
|--------------|-------------------------------------------------------------|
| `free/auto`  | Best generally ranked free model                            |
| `free/nix`   | Only a model with a recorded NixBench run (fails closed)    |
| `free/quality` | Same free models, ranked for hard work                     |
| `free/efficient` | Ranked for speed and reliability                          |
| `free/adaptive` | Uses local task classification to reweight the ranking   |

All five stay sticky per session and fail over within their own ranking.

---

## Provider keys

Keys you already have through `opencode auth login` or your shell environment just work. Otherwise put them in `~/.config/opencode/free-router/providers.env` (the installer creates the file with mode 0600).

```sh
# OPENROUTER_API_KEY=            # https://openrouter.ai/keys (only :free models are used)
# GROQ_API_KEY=                  # https://console.groq.com/keys
# CEREBRAS_API_KEY=              # https://cloud.cerebras.ai
# GOOGLE_GENERATIVE_AI_API_KEY=  # https://aistudio.google.com/apikey (project without billing)
# NVIDIA_API_KEY=                # https://build.nvidia.com (free, rate-limited; only 0-priced models are used)
# MISTRAL_API_KEY=               # https://console.mistral.ai/api-keys (free Experiment plan; Devstral Small, Codestral, Mistral Small)
# ZHIPU_API_KEY=                 # https://z.ai/manage-apikey/apikey-list (free GLM Flash models; a BigModel China account uses the same variable)
# MODELSCOPE_API_KEY=            # https://modelscope.cn/my/myaccesstoken (free inference; signup wants a phone number)
```

**Use free-plan accounts only.** Groq, Cerebras, Google and Mistral models count as free because of their free tiers, so a key with billing enabled **may be charged**.

An optional `ARTIFICIAL_ANALYSIS_API_KEY` in `ranker.env` adds Artificial Analysis scores (free key, 100 requests/day). Without it, ranking uses LMArena only.

---

## Configuration

Configuration is optional and merges with the shipped defaults. Keep real keys out of version control.

```json
{
  "allowProviders": ["opencode", "openrouter"],
  "excludeProviders": ["example-provider"],
  "projects": {
    "/path/to/private": { "allowProviders": ["opencode"] }
  },
  "loops": { "enabled": "adaptive" },
  "generationLoops": { "enabled": true }
}
```

- `allowProviders` is the strict switch for private code (only those providers may be used). `freeTier` **merges** with the defaults; it does not replace them.
- `projects` applies provider rules by directory (a parent covers its children) or by `project:<id>`. Subagents inherit the project's policy.
- `loops.enabled` defaults to `"adaptive"` (only `free/adaptive` is watched because it can recover by changing models); `false` opts out, `true` watches every mode.
- `generationLoops.enabled` is `false` by default; set `true` to watch streaming text and reasoning in any mode.

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the complete reference and examples.

---

## NixBench-screened models

The fork provides `free/nix`, which routes only to models with a recorded NixBench run. The current machine-readable catalog and screening results live at `data/nixbench-ranking.json`. The plugin refreshes its local copy from this repository's default branch every six hours and checks the selected model against the live OpenCode model list before using it. If there are no eligible scored models, `free/nix` fails closed.

GitHub Actions refresh the OpenRouter model catalog from [models.dev](https://models.dev), then screen at most one newly eligible model per daily run with the public NixBench corpus. The queue uses the same leaderboard weights as the free-model ranker: LMArena agent and webdev, then text, plus Artificial Analysis coding, agentic, and intelligence when `ARTIFICIAL_ANALYSIS_API_KEY` is set for the workflow. Models those boards do not match are screened first, newest release ahead of a small model. Scored models follow in weight order.

To run the benchmarks yourself, add an `OPENROUTER_API_KEY` Actions secret to your fork and enable Actions. Without that secret, the workflow still refreshes the catalog but skips the model run. Catalog price is an eligibility signal, not proof that your OpenRouter account can access a model for free; provider availability is checked again at runtime.

Scores are **one-run screening results**, not a stable or official leaderboard. NixBench 3.2.0 identifies its public corpus as calibrating, so the JSON explicitly labels results `screening-only`. GitHub-hosted runners lack KVM, so the workflow omits NixBench's three VM tasks and records that 18-task scope with each result.

---

## Privacy and safety

**Free endpoints can have provider-specific data-retention policies.** Do not send confidential code to a provider unless its policy is acceptable for that work. Use project provider restrictions (`allowProviders`, `excludeProviders`, `projects`) to limit where requests may go.

A failover sends the **whole conversation** to the next free provider without asking; the new provider's data terms apply. FreeCode R.H. does not store prompts or tool output in its own runtime metrics (only sizes, hashes, and numbers), but OpenCode and the selected provider have their own behavior and policies.

Read [SECURITY.md](SECURITY.md) and [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) before reporting a problem or sharing diagnostics.

---

## Development and testing

```sh
# Compiler and type definitions only (no install scripts)
npm ci --ignore-scripts

# Type-check (TypeScript 7, strict)
npm run check

# Unit tests (no network, no opencode)
npm test

# Shell script static analysis
npm run lint:sh

# Hermetic end-to-end tests (require opencode 2, coreutils timeout/gtimeout)
npm run test:e2e

# Coverage (Node 26+; experimental flag)
npm run test:coverage

# Live end-to-end failover test: consumes real OpenCode Zen quota, needs network
./scripts/e2e-failover.sh
```

The hermetic e2e suite (`npm run test:e2e`) runs five scripts that probe the local opencode catalog, write a fixed ranking, and use simulated providers on `127.0.0.1`. They do not require network access or provider keys.

Python tests for the NixBench cache infrastructure:

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install --disable-pip-version-check PyYAML==6.0.3
python3 test/nixbench-quota.test.py
python3 test/nixbench-cache.test.py
for test in ci/test-*.py; do python3 "$test" || exit; done
```

---

## Uninstall

```sh
./scripts/uninstall.sh [--bb] [--purge] [--dir PATH]
  --bb     also remove the "free" agent from bb
  --purge  also delete your keys, config, pins, ranking and state (the whole install directory)
```

Without `--purge` only the code and the wrapper are removed; your configuration, keys, and state stay.

---

## Attribution and license

FreeCode R.H. contains code inherited from the **opencode-free-router** family:

- **BSD-2-Clause** (upstream original `lettland/opencode-free-router`, fork `dweee/opencode-free-router`). Copyright (c) 2026 Valksor. See [LICENSE](LICENSE).
- **MIT** (original FreeCode R.H. contributions). Copyright (c) 2026 Fernando Retamales - A&D Studios. See [LICENSES/MIT-CONTRIBUTIONS.txt](LICENSES/MIT-CONTRIBUTIONS.txt).
- **MIT** (adapted generation-loop detection from `terry2010/opencode-loop-recover`, commit 4600e20). See [LICENSES/OPENCODE-LOOP-RECOVER-MIT.txt](LICENSES/OPENCODE-LOOP-RECOVER-MIT.txt).

Model scores come from [LMArena](https://lmarena.ai) (`lmarena-ai/leaderboard-dataset`) and [Artificial Analysis](https://artificialanalysis.ai). NixBench screening uses the public corpus from [maximilianpw/nixbench](https://github.com/maximilianpw/nixbench) at a pinned revision. No affiliation with any of the above is implied.

The license expression `BSD-2-Clause AND MIT` means the **entire distribution** must satisfy both licenses; it is **not** a dual-license where you may choose one.

See [NOTICE](NOTICE) and the [`LICENSES/`](LICENSES) directory for the full texts.

---

## Optional donations

Donations are entirely optional. They do not unlock features, change routing priority, or grant support entitlements.

[![Support on Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20the%20maintainer-ff5e5b?logo=kofi&logoColor=white)](https://ko-fi.com/adstudiosvisuals)

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on issues, pull requests, and the development workflow.