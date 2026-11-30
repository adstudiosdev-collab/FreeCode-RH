# Installation

## Before you begin

FreeCode R.H. integrates with **OpenCode 2**. It needs **Node.js 22.18+** or **Bun** and a **Bash-compatible shell** (Linux, macOS, or WSL). On Windows native the installer has not been validated for this release.

## Install from a checkout

```sh
git clone https://github.com/adstudiosdev-collab/FreeCode-RH
cd FreeCode-RH
./scripts/install.sh
```

The installer checks the OpenCode major version and the Node version, copies the plugin files, configuration templates, and optional wrapper into the OpenCode configuration area (`~/.config/opencode/free-router` or `$XDG_CONFIG_HOME/opencode/free-router`, or `--dir PATH`), runs the first ranking, and links `opencode-free` into `~/.local/bin` when that directory is on your `PATH`. Re-running the script upgrades the code in place.

Your `free.jsonc`, `config.json`, `pins.json`, key files (`providers.env`, `ranker.env`), ranking data (`ranking.json`, `nixbench-ranking.json`), and runtime state (`state.json`, `cache/`, `router.log*`) are **never overwritten**. The one edit ever made to an existing `free.jsonc` is the migration from the old `plugin` entry to opencode 2's `plugins` array.

Use `./scripts/install.sh --help` for supported options. Back up an existing router installation before replacing it.

### Installer options

```
./scripts/install.sh [--bb] [--dir PATH] [--no-rank] [--agent-guidance]
  --bb              also register a "Free (auto)" ACP agent in bb (provider acp-free)
  --dir PATH        install directory (default: $XDG_CONFIG_HOME/opencode/free-router or ~/.config/opencode/free-router)
  --no-rank         skip the first ranking run
  --agent-guidance  install the agent's guidance file (background work, no polling) and register it in free.jsonc's "instructions"
```

## First configuration

1. Start OpenCode and make at least one free-capable provider available.
2. Use `free/auto`, or run `opencode-free` after installation.
3. Restrict providers for sensitive projects before sending a request.
4. Inspect the local ranking/status command (`node ~/.config/opencode/free-router/rank.mts --status`) when a model is not selected as expected.

See [docs/CONFIGURATION.md](CONFIGURATION.md) for configuration examples.

## Provider keys

Keys you already have through `opencode auth login` or your shell environment just work. Otherwise put them in the installer-created `providers.env` (mode 0600). Use **free-plan accounts only**; a key with billing enabled may be charged for Groq, Cerebras, Google, and Mistral models.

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

An optional `ARTIFICIAL_ANALYSIS_API_KEY` in `ranker.env` adds Artificial Analysis scores (free key, 100 requests/day). Without it, ranking uses LMArena only.

## Uninstall

```sh
./scripts/uninstall.sh [--bb] [--purge] [--dir PATH]
  --bb     also remove the "free" agent from bb
  --purge  also delete your keys, config, pins, ranking and state (the whole install directory)
```

Without `--purge` only the code and the wrapper are removed; your configuration, keys, and state stay.

## Clean-environment validation

The repository includes `scripts/e2e-install.sh`, which installs into a temporary directory with a simulated OpenCode executable and validates that the source modules required by a fresh install are present. It does not touch any established installation.

```sh
npm ci --ignore-scripts
./scripts/e2e-install.sh
```

This is not a substitute for testing against your own OpenCode installation, but it proves the plugin loads and the installer copies every module the router imports.