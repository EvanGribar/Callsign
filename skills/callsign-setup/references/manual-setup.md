# Manual setup (fallback)

Use these steps when the pinned release table in [SKILL.md](../SKILL.md) has no `installer` row, or when setting up Callsign manually. After step 6, return to [SKILL.md](../SKILL.md) for step 7 (Report to the user).

## 3. Install

First check the downloads against the pinned hashes, in a scratch directory (never inside the
project):

```bash
mkdir "${TMPDIR:-/tmp}/callsign-dl" && cd "${TMPDIR:-/tmp}/callsign-dl"
curl -fsSLO <runtime URL from the table>
curl -fsSLO <cli URL from the table>
sha256sum -c <<'EOF'   # macOS: shasum -a 256 -c
<hash>  callsign-runtime-X.Y.Z.tgz
<hash>  callsign-cli-X.Y.Z.tgz
EOF
```

Both lines must say `OK`. If one does not, stop and tell the user: do not install it. Then, from the
project, install by the same URLs with the project's package manager:

```bash
# npm
npm install <runtime URL>
npm install --save-dev <cli URL>

# pnpm
pnpm add <runtime URL>
pnpm add -D <cli URL>
```

`package.json` records the URLs, and the lockfile pins each one with an integrity hash. Commit both.

For non-JavaScript repositories without `package.json`, install `@callsign-dev/cli` into `.callsign/cli/`
so the repository root stays free of `package.json` and `node_modules/`:

```bash
mkdir -p .callsign/cli
printf 'node_modules/\n' > .callsign/cli/.gitignore
printf '{\n  "name": "callsign-cli-local",\n  "private": true,\n  "type": "module",\n  "dependencies": { "@callsign-dev/cli": "<cli URL>" }\n}\n' > .callsign/cli/package.json
printf '#!/usr/bin/env node\nimport "./node_modules/@callsign-dev/cli/dist/bin.js";\n' > .callsign/cli/callsign.js
npm --prefix .callsign/cli install --omit=dev --ignore-scripts
```

Then add the runtime library for your language before running `generate`:

- **Python:** `pip install https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign_runtime-1.0.2-py3-none-any.whl` (or pass `--vendor-python` to `callsign-install.mjs`).
- **Go:** `go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v1.0.2`.
- **Java, Kotlin, C#, PHP, and Ruby:** runtimes live in `runtimes/` in the Callsign repository (`runtimes/jvm` via `mvn install`, `runtimes/dotnet` via `ProjectReference`, `runtimes/php` via a Composer `path` repository, `runtimes/ruby` via `gem build`, or copy the single source file; see `docs/languages.md` and `runtimes/examples`). `callsign setup` skips source rewrites until the runtime is added (pass `--allow-unverified-runtime` to override).

### Check the installed version

After step 3, and whenever Callsign was already installed, verify the installed CLI version from
`cliVersion` in `--json` output (or run `callsign --version` on older CLIs). A fresh install must
match the pinned version.

Consult [cli-versions.md](cli-versions.md) only when a command here fails with "unknown command" or
"unknown option", or needs a newer version than the one installed: each row names the first release
that has that command or option, and `unreleased` rows exist only on the main branch. Do not
improvise or report a broken setup: upgrade (see "Upgrade" in [SKILL.md](../SKILL.md)), or tell the
user the CLI is too old.

## 4. Configure and generate identifiers

Pick a short upper-case namespace for the project (ask the user if there is no obvious one), then:

```bash
npx --no -- callsign init --namespace APP --json   # creates callsign.config.json, reports what it found
npx --no -- callsign generate --dry-run --json     # preview only: the codes shown are provisional, a real run mints different ones
npx --no -- callsign generate --json               # wraps errors with identify(...) and writes the registry
npx --no -- callsign check --json                  # must exit 0
```

Always run the locally installed CLI: `npx --no -- callsign` with npm, `pnpm exec callsign` with
pnpm, `node .callsign/cli/callsign.js` in non-JavaScript repositories installed with `.callsign/cli/`,
or your package manager's equivalent for local binaries. Never a bare `npx callsign`: if the local install is
missing, npx would download an unrelated `callsign` package from the npm registry. If the command
is not found, go back to step 3. By default Callsign scans every
JavaScript and TypeScript file in the project, skipping gitignored files, `node_modules` and build
output. `init` also reports other languages it found (`languages` in the JSON) and includes them:
Python, Go, Java, Kotlin, C#, PHP and Ruby errors get codes too, and their programs need that
language's small runtime library to carry them (Python installs from the GitHub release wheel or
`--vendor-python`, Go via `go get github.com/EvanGribar/Callsign/runtimes/go/callsign@vX.Y.Z`; see
`docs/languages.md` in the Callsign repository for Java, Kotlin, C#, PHP and Ruby). Other languages get
`callsign:failure` comment marks only. The CLI itself always runs on Node, whatever the project's
language. Before the real `generate`, add tests, fixtures or scripts that should not get identifiers to
`exclude` in `callsign.config.json` (for example `"exclude": ["**/*.test.*"]`). Show the user the
dry-run summary first when the project has many errors, but never quote, store or commit a dry-run
code: they are provisional (`provisional: true` in the JSON). Take the codes you report from the
real `generate`.

Read `advice` in the `init` result before you generate. `advice.unprovenThrows` counts the throws
Callsign cannot prove create an error (for example `throw new C(...)` where `C` is a variable); it
leaves them alone and lists the first few in `advice.examples`. When it is not zero,
`advice.recommended` is `strict` (few: resolve them, then fail CI on new ones) or `baseline` (many:
accept today's, fail only on new ones), with `advice.nextSteps`. Tell the user the number and the
recommendation, and ask before changing `enforcement` in `callsign.config.json`: it is their policy
to set, not yours. (An older CLI has no `advice`: `throwSummary.ambiguous` in `scan --json` is the
same count.)

In a monorepo, `callsign setup` at the root configures every package; if you set up by hand, run
`init` once per app or package, each with its own namespace: read [monorepos.md](monorepos.md)
first.

## 5. Wire it into the project

- **CI:** add `callsign check` (through the package runner) to the project's CI, next to the tests.
  On GitHub Actions, prefer the Callsign action: `uses: EvanGribar/Callsign@v<pinned release>` after
  `actions/checkout` (with `fetch-depth: 0`). It runs natively on Node 24, verifies its
  CLI by SHA-256, runs `check`, and adds `diff` to pull requests. Inputs: `working-directory`,
  `enforcement`, `changed-only`, `registry-history`, `allow-identifier-changes`, `diff`, `annotations`,
  `comment`, `github-token`.
  It exits 1 when an error has no identifier, an identifier is duplicated, or the registry is stale.
- **Scripts (optional):** add `"errors:check": "callsign check"` to `package.json` scripts.
- **Stricter CI (optional, ask the user first):** failing CI on errors Callsign cannot prove, or
  allowing only the existing ones. Read [enforcement.md](enforcement.md).
- **Web framework (only if the project uses one):** HTTP APIs, Next.js, Express, Hono or Fastify.
  Read [frameworks.md](frameworks.md). If the project already has an error
  handler, ask before replacing it.
- **Monitoring (only if the project already uses Sentry, OpenTelemetry, Pino or PostHog):** read
  [monitoring.md](monitoring.md). Never add a monitoring tool the project does
  not already use.

Commit `callsign.config.json`, `.callsign/errors.json`, the source changes, `package.json`, the
lockfile and the agent instructions from step 6 together.

Something not working (command not found, unknown command, hash mismatch, scan finds too much or
too little)? Read [troubleshooting.md](troubleshooting.md).

## 6. Tell future agents about Callsign

The codes only stay correct if every agent that edits this project follows a few rules, including
agents that do not have the Callsign plugin or skill. Add the block below to the project's agent
instructions file: `AGENTS.md` if it exists, otherwise `CLAUDE.md` if that exists, otherwise create
`AGENTS.md` at the project root. If both exist and `CLAUDE.md` does not already point to
`AGENTS.md`, add it to both. Replace `npx --no -- callsign` with the project's local runner if it
does not use npm (`pnpm exec callsign`, `yarn callsign`, `bun run callsign`, or
`node .callsign/cli/callsign.js`). Do not add it twice:
skip this step if the file already has a "## Error codes (Callsign)" section.

<!-- callsign:agents-snippet:start -->
```markdown
## Error codes (Callsign)

This project gives every error a permanent code like `APP-8F29C2A1`, using Callsign. The codes
let anyone go from a bug report or log line straight to the code that failed, so keep them correct.

- **Given an error code?** Run `npx --no -- callsign context <code> --json` first (or
  `npx --no -- callsign inspect <code> --json` on CLI 0.5.0 or older) and start from the file and
  line it reports. To match the error against a log line or report, use `message`; when `message`
  is `null` (the text is built at run time), use `messagePattern` instead, for example
  `Order ${…} not found`, where each `${…}` varies. A null `message` does not mean the error has
  no message, and `messagePattern` is read from the source, never from the registry.
- **Adding an error?** Raise or throw a plain error in the project's language (or a custom error
  class). Never copy, edit or invent a Callsign error code or wrapper call: Callsign assigns codes.
- **Moving, renaming or rewording code?** Fine. Keep the existing Callsign wrapper or annotation;
  the code moves with it.
- **Before finishing a task that changed source code:** run `npx --no -- callsign check --json --compact`.
  If it fails, run `npx --no -- callsign generate --json`, then check again, and commit
  `.callsign/errors.json` with the source changes.
- Codes printed by `generate --dry-run` are provisional previews: a real run mints different ones.
  Only quote or document codes from the real `generate` or from `check`/`inspect`.
- Use the project's own CLI (`npx --no -- callsign`), never a bare `npx callsign`.
```
<!-- callsign:agents-snippet:end -->
