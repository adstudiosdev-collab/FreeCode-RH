# Architecture

## Scope

FreeCode R.H. runs inside OpenCode 2 as a TypeScript plugin. It is not a proxy
server and does not replace provider authentication or OpenCode configuration.

## Main flow

```text
OpenCode session
  -> virtual model request (free/*)
  -> eligibility and privacy-policy filtering
  -> ranking / mode-specific scoring
  -> sticky session choice
  -> provider request
  -> success, learned limits, or classified failure
  -> cooldown + next eligible candidate when failover is safe
```

## Components

| Area | Main modules | Responsibility |
| --- | --- | --- |
| Selection | `src/lib.mts`, `src/scoring.mts`, `src/specialty.mts` | Candidate filtering, ranking, sticky choice, specialty-aware ordering. |
| Plugin integration | `src/plugin/index.ts` | OpenCode hooks, model resolution, request lifecycle, and state coordination. |
| Ranking | `src/rank.mts` | Reads available model data and produces the local ranking input. |
| Session limits | `src/tokens.mts`, `src/quota.mts` | Context fit, learned limits, and provider-declared quota windows. |
| Recovery | `src/loops.mts`, `src/generation-loops.mts` | Detects repeated tool calls (hashes only) and, optionally, generated-text loops using bounded in-memory buffers; nothing is written to disk or transmitted. |
| Session topology | `src/agents.mts`, `src/autonomy.mts` | Subagent model spreading and bounded background bookkeeping. |
| Measurements | `src/performance.mts` | Local timing/outcome records separated from tool work. |

## State and privacy boundaries

Runtime state is local. Configuration, rankings, provider keys, caches, and
logs are intentionally ignored by Git. The router aims to retain identifiers,
hashes, counters, and error classifications rather than prompt or tool content.
Provider requests still leave the machine and are governed by the selected
provider's policy.

## Failure behavior

Failover is intentionally conservative. A model is not retried when it is in a
relevant cooldown or cannot fit the known session. When no candidate is safe,
the router fails explicitly instead of silently selecting a paid or disallowed
model.
