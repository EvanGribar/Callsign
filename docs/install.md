# Install and upgrade

**In short:** install `@callsign/runtime` and `@callsign/cli` from npm with your package manager
(`npm`, `pnpm`, `yarn`, or `bun`), then run `npx @callsign/cli setup` (or install the Callsign
plugin in your coding agent and ask it to set Callsign up). Python projects can install
`callsign-runtime` directly from PyPI (`pip install callsign-runtime` or `uv add callsign-runtime`).
Verified GitHub Release tarballs, CycloneDX SBOMs, and `SHA256SUMS` remain available as a fallback
for air-gapped or pinned-tarball environments.

Requires Node.js 22.12 or newer for `@callsign/cli` (production dependency floor: `commander` 15
requires Node.js `>=22.12.0` and `@babel/parser` 8 declares `^22.18.0 || >=24.11.0`;
`@callsign/runtime` has zero dependencies).

## What gets installed

| Package | What it does | Install as |
|---|---|---|
| `@callsign/cli` | The `callsign` command: finds errors, assigns codes, checks and looks them up | Dev dependency (only used while developing and in CI) |
| `@callsign/runtime` | `identify()` and the helpers that read codes at runtime. No dependencies. | Regular dependency (ships with your app) |

Always install both from the **same release**. Neither package uses `postinstall` or other npm
lifecycle scripts, and both are published with npm OIDC build provenance.

## Option 1: with your package manager (recommended)

From your JavaScript or TypeScript project folder (works with `npm`, `pnpm`, `yarn`, and `bun`,
including binary `bun.lockb` lockfiles — no custom installer script or lockfile rewriting needed):

```bash
# npm
npm install @callsign/runtime
npm install --save-dev @callsign/cli
npx @callsign/cli setup --namespace APP

# pnpm
pnpm add @callsign/runtime
pnpm add -D @callsign/cli
pnpm exec callsign setup --namespace APP

# yarn
yarn add @callsign/runtime
yarn add -D @callsign/cli
yarn callsign setup --namespace APP

# bun (works with bun.lock and bun.lockb)
bun add @callsign/runtime
bun add -d @callsign/cli
bun run callsign setup --namespace APP
```

[`callsign setup`](cli.md#setup):

1. creates `callsign.config.json` (the namespace comes from `--namespace`, or from `package.json`, `pyproject.toml` or `go.mod`),
2. gives every error a code and writes `.callsign/errors.json`,
3. adds a GitHub Actions workflow that runs `callsign check` (only in a GitHub repository, and only
   if CI does not already run it),
4. adds the "Error codes" section to `AGENTS.md` or `CLAUDE.md`,
5. runs `callsign check`, and lists what is left: errors Callsign cannot prove (with a recommended
   enforcement level), and web framework or monitoring wiring it found in your dependencies.

Review `git diff` and commit. In a monorepo it asks for one setup per package (see
[Monorepos](monorepos.md)). `--ci none` and `--no-agents` leave CI and the agent file alone.

To verify npm OIDC build provenance after installing:

```bash
npm audit signatures
```

## Option 2: with a coding agent

Install the plugin (or skill) for your agent:

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` (or install it from the Plugins Directory) |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

Then ask:

> Set up Callsign and maintain error codes throughout this project.

The agent installs `@callsign/runtime` and `@callsign/cli` with your project's package manager (or
sets up Python/Go), runs `callsign setup`, adds `callsign check` to CI, and adds a short "Error
codes" section to your `AGENTS.md` or `CLAUDE.md`. See [Using Callsign with coding agents](agents.md)
for when and why the agent uses Callsign after that.

## Option 3: step by step

### 1. Install the packages

```bash
npm install @callsign/runtime
npm install --save-dev @callsign/cli
```

Your package manager updates `package.json` and your lockfile directly with registry integrity
hashes.

### 2. Set up the project

```bash
npm exec callsign -- init --namespace APP   # writes callsign.config.json and reports what it found
npm exec callsign -- generate --dry-run     # shows what would change, writes nothing
npm exec callsign -- generate               # adds codes and writes .callsign/errors.json
npm exec callsign -- check                  # should now pass
```

Pick a namespace that names your app or service: 2 to 10 characters, starting with a capital
letter, then capitals or digits (`APP`, `SHOP`, `BILLING2`). It is the prefix of every code.

`init` reports something like:

```text
Callsign

Created callsign.config.json (namespace APP)

  128 source files analyzed
  34 supported error locations discovered
  29 errors without identifiers
  5 existing identifiers preserved
```

Review the diff, then commit `callsign.config.json`, `.callsign/errors.json` and the source
changes together.

### 3. Add the check to CI

On GitHub Actions, the [Callsign Action](github-action.md) does this for you with one step. Otherwise:

Add `callsign check` as a CI step after dependencies are installed. It exits with code 1 when an
error is missing a code, a code is duplicated or the registry is out of date, and never modifies
files. For example, in GitHub Actions:

```yaml
- run: npm exec callsign -- check
```

When it fails, the fix is almost always to run `callsign generate` locally and commit the result.

### 4. Tell your coding agents

If anyone on the team uses a coding agent, paste the [agent instructions
block](agents.md#add-callsign-to-your-agent-instructions) into the `AGENTS.md` (or `CLAUDE.md`) at
the root of your project. It tells any agent, with or without the Callsign plugin, to look codes up,
leave them intact while editing, and run `callsign check` before it finishes a task.

### Why `npx @callsign/cli` or `npm exec callsign` (never bare `npx callsign`)

An unrelated package named `callsign` exists on the npm registry. Running a bare `npx callsign`
would download and execute that unrelated package if a local install were missing. Always use the
scoped package (`npx @callsign/cli <command>`) or your package manager's local binary runner
(`npm exec callsign`, `npx --no -- callsign`, `pnpm exec callsign`, `yarn callsign`, or
`bun run callsign`). You can also add scripts to your `package.json`:

```json
{
  "scripts": {
    "errors:generate": "callsign generate",
    "errors:check": "callsign check"
  }
}
```

## Fallback: verified GitHub Release tarballs and air-gapped installs

Every [GitHub release](https://github.com/EvanGribar/Callsign/releases) also attaches
`callsign-runtime-X.Y.Z.tgz`, `callsign-cli-X.Y.Z.tgz`, `callsign_runtime-X.Y.Z-py3-none-any.whl`,
`callsign-install.mjs`, CycloneDX SBOMs (`*.cdx.json`), and `SHA256SUMS`, each with a GitHub
Actions Sigstore build provenance attestation.

To install directly from pinned GitHub Release tarballs (shown here for v0.6.0):

```bash
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-runtime-0.6.0.tgz
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-cli-0.6.0.tgz
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS

npm install https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-runtime-0.6.0.tgz
npm install --save-dev https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-cli-0.6.0.tgz
```

For Python or Go repositories without `package.json` (or when you want automated SHA-256 verification
of GitHub Release tarballs), you can also run the fallback installer script:

```bash
curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-install.mjs
node callsign-install.mjs --namespace APP
```

Note: for JavaScript/TypeScript projects — especially Bun projects using binary `bun.lockb` —
prefer native registry installation (`npm`/`pnpm`/`yarn`/`bun` above) over `callsign-install.mjs`.

## Upgrading

Upgrade both packages together with your package manager (for example
`npm install @callsign/runtime@latest && npm install --save-dev @callsign/cli@latest`, or pin a
specific version like `@callsign/runtime@0.6.0` and `@callsign/cli@0.6.0`). Then run
`callsign generate` once, since a newer version may recognize more errors or record more detail in
the registry, and commit any changes. The [changelog](../CHANGELOG.md) lists what changed in each
release.

**Minimum version for failure annotations.** `// callsign:failure` marks (with or without the
`[user-facing]` / `[internal]` bracket) need **0.6.0 or newer**. 0.5.0 and older do not know them:
they ignore a mark that has no code and refuse a project whose registry holds a failure site, with
"upgrade Callsign", changing nothing. Do not run them on such a project, do not delete or regenerate
the registry to get past the message, and do not install a build from `main`. Upgrading never
changes a code a project already has; CI proves this against the published previous release on every
change (`scripts/verify-upgrade.mjs`). Pin the version in CI by pinning the release: the
Callsign Action (`uses: EvanGribar/Callsign@v<version>`) and exact package versions both run that
release.

The agent plugin and skills update separately: they are read from this repository's default branch,
and your agent picks up a new plugin version through its usual plugin update mechanism.

## Verifying provenance and downloads

For npm installs, verify the OIDC build provenance signatures directly:

```bash
npm audit signatures
```

For GitHub Release tarballs, verify the Sigstore attestation with `gh attestation verify` or compare
`SHA256SUMS`:

```bash
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-cli-0.6.0.tgz
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

## Removing Callsign

Uninstalling the packages leaves `identify(...)` calls in your source, which need the runtime. To
remove Callsign completely, replace each `identify(<error>, "CODE")` with `<error>`, remove the
`@callsign/runtime` imports, and delete `callsign.config.json` and `.callsign/`.
