# Configuration examples

Configuration is optional and merges with project defaults. Keep real keys in
the user configuration area or provider login flow; never commit them.

## Restrict providers for a sensitive project

```json
{
  "allowProviders": ["opencode", "openrouter"]
}
```

An allowlist is the appropriate control when a project must never route to any
other provider. A free-model choice remains subject to provider availability
and your provider account terms.

## Avoid specific providers

```json
{
  "excludeProviders": ["example-provider"]
}
```

## Choose a routing mode

```text
free/auto       default general ranking
free/quality    favors quality-oriented scoring
free/efficient  favors speed and reliability signals
free/adaptive   uses local task classification to reweight the ranking
free/nix        uses the NixBench-screened pool when eligible candidates exist
```

The configured policy always has priority over routing mode. No mode may select
a model that is excluded, unavailable, paid, or unsuitable for known context
limits.

## Key handling

The installer supports user-local environment files for provider and ranking
credentials. These files are ignored by Git. Set restrictive filesystem
permissions and never paste their contents into issues, logs, or pull requests.
