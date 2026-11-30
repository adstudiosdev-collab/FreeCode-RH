# Contributing to FreeCode R.H.

Thank you for your interest! FreeCode R.H. is an OpenCode 2 plugin focused on free-model routing, privacy, and reliability. Contributions that align with these goals are welcome.

## How to contribute

### Reporting issues

- Search existing issues first.
- Include the output of `node rank.mts --status`, your `free.jsonc` (with keys redacted), `config.json`, and relevant `router.log` lines.
- For security-sensitive problems, see [SECURITY.md](SECURITY.md).

### Pull requests

1. Fork the repository and create a topic branch.
2. Make your changes. Keep them focused and minimal.
3. Run the full test suite locally:

   ```sh
   npm ci --ignore-scripts
   npm run check
   npm test
   npm run lint:sh
   npm run test:e2e
   ```

4. Update documentation (`README.md`, `README.es.md`, `docs/*`) if your change affects user-facing behavior.
5. Add or update unit tests in `test/` for any new logic.
6. Add an entry under `## Unreleased` in `CHANGELOG.md` describing the change. Use a `[minor]` or `[major]` marker in the commit subject if the version bump should be more than a patch.
7. Open the PR against `main`. The CI will run the test matrix (Node 22.18.0 and 24), type-check, lint, and unit tests.

### Coding conventions

- **TypeScript**: strict mode, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`. Sources are `.ts` (for `plugin/index.ts`) and `.mts` (everything else). No build step — opencode and Node/Bun run them directly.
- **Shell**: POSIX `sh` (the installer and e2e scripts use `#!/bin/sh`). Run `shellcheck` before committing.
- **Python**: `ci/test-*.py` and `test/*.test.py` use the standard library only. `PyYAML==6.0.3` is required for the cache tests.
- **No new dependencies** without a strong justification. The plugin ships with zero runtime dependencies (only `@opencode/plugin` for types at compile time).

### Commit messages

Follow the conventional format:

```
type(scope): short description

Longer explanation if needed.

[minor] or [major] if the version bump should be more than a patch.
```

Examples:

```
feat(loops): add generation-loop detector for streaming text
fix(quota): parse x-ratelimit-reset-requests in seconds
docs(readme): clarify freeTier merge behavior
```

The release workflow infers the bump from `[minor]` / `[major]` markers in commit subjects since the last tag.

## Development workflow

### Running the plugin during development

```sh
# From the repo root
./scripts/install.sh --dir /tmp/freecode-dev --no-rank --agent-guidance
# Then use the wrapper
/tmp/freecode-dev/opencode-free run "test message"
```

The `--dir` isolates the install from your main configuration.

### End-to-end tests

The hermetic suite (`npm run test:e2e`) requires:

- `opencode` 2.x on `PATH`
- `timeout` (GNU coreutils) or `gtimeout` on macOS
- `node` 22.18+ (or `bun`)

It creates temporary directories, simulated providers on `127.0.0.1`, and a fixed ranking. No network access or provider keys are used.

The live e2e test (`./scripts/e2e-failover.sh`) consumes real OpenCode Zen quota and needs network. Run it only when you explicitly want to verify against real providers.

### Python tests for NixBench cache

```sh
python3 -m venv .venv && . .venv/bin/activate
pip install --disable-pip-version-check PyYAML==6.0.3
python3 test/nixbench-quota.test.py
python3 test/nixbench-cache.test.py
for test in ci/test-*.py; do python3 "$test" || exit; done
```

## License

By contributing, you agree that your contributions will be licensed under the **MIT License** (see `LICENSES/MIT-CONTRIBUTIONS.txt`), consistent with the project's `BSD-2-Clause AND MIT` distribution terms. The inherited BSD-2-Clause code remains under its original copyright.

## Code of conduct

Be respectful, inclusive, and constructive. Harassment, discrimination, or abusive behavior will not be tolerated. This project follows the spirit of the [Contributor Covenant](https://www.contributor-covenant.org/).