# Install and upgrade

**In short:** the easiest way is to install the Callsign plugin in your coding agent and ask it to
set Callsign up. Without an agent, one command installs Callsign from a GitHub release (with SHA-256
verification) and sets up your project, or you can install `@callsign-dev/runtime` and `@callsign-dev/cli`
from npm or directly from release tarball URLs.

Requires Node.js ^22.18.0 or >=24.11.0.

## What gets installed

| Package | What it does | Install as |
|---|---|---|
| `@callsign-dev/cli` | The `callsign` command: finds errors, assigns codes, checks and looks them up | Dev dependency (only used while developing and in CI) |
| `@callsign-dev/runtime` | `identify()` and the helpers that read codes at runtime. No dependencies. | Regular dependency (ships with your app) |

Always install both from the **same release**.

## Option 1: with a coding agent (recommended)

Install the plugin (or skill) for your agent:

| Agent | Install |
|---|---|
| Claude Code | `/plugin marketplace add EvanGribar/Callsign`, then `/plugin install callsign@callsign` |
| Codex | `codex plugin marketplace add EvanGribar/Callsign`, then `codex plugin add callsign@callsign` (or install it from the Plugins Directory) |
| Other agents ([skills.sh](https://skills.sh)) | `npx skills add EvanGribar/Callsign` |

Then ask:

> Set up Callsign and maintain error codes throughout this project.

The agent installs both packages from a pinned release with the one-command installer below, which
runs `callsign setup`: it assigns codes, adds `callsign check` to CI, and adds a short "Error codes"
section to your `AGENTS.md` or `CLAUDE.md`. See [Using Callsign with coding agents](agents.md) for when and why the
agent uses Callsign after that.

## Option 2: one command

From your project folder (JavaScript/TypeScript with `package.json`, or Python/Go without one),
with Node.js ^22.18.0 or >=24.11.0. Every release attaches `callsign-install.mjs`. Take the version from
the [releases page](https://github.com/EvanGribar/Callsign/releases), where `SHA256SUMS` also lists
the installer's hash.

```bash
curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/callsign-install.mjs
node callsign-install.mjs --namespace APP
rm callsign-install.mjs
```

The last line deletes the installer, which your project does not need afterwards.

The installer checks every download against its SHA-256 hash and refuses to install anything that
does not match, then installs those verified copies with your package manager (npm, pnpm, Yarn or
Bun, from your lockfile) and records the release URL in `package.json` and the lockfile — with the
integrity hash computed from the verified bytes, so later installs are pinned to exactly what was
checked. (Passing the URL to the package manager would download each tarball a second time, after
the check, so the installer installs the verified files instead and rewrites the recorded specs
back to the URL; if that rewrite cannot be verified, it restores your `package.json` and lockfiles
and fails.) In a
Python or Go repository without `package.json`, it installs `@callsign-dev/cli` into `.callsign/cli/`
and sets up the Python wheel or Go module (see [Languages](languages.md)), then runs
[`callsign setup`](cli.md#setup), which:

1. creates `callsign.config.json` (the namespace comes from `--namespace`, or from `package.json`, `pyproject.toml` or `go.mod`),
2. gives every error a code and writes `.callsign/errors.json`,
3. adds a GitHub Actions workflow that runs `callsign check` (only in a GitHub repository, and only
   if CI does not already run it),
4. adds the "Error codes" section to `AGENTS.md` or `CLAUDE.md`,
5. runs `callsign check`, and lists what is left: errors Callsign cannot prove (with a recommended
   enforcement level), and web framework or monitoring wiring it found in your dependencies.

That is one command instead of six, plus the CI and agent-instruction edits you would otherwise
write by hand. Review `git diff` and commit. In a monorepo it sets up every package from the root
with one shared config and one namespace per package (see [Monorepos](monorepos.md)). `--ci none`
and `--no-agents` leave CI and the agent file alone, and `--no-setup` only installs.

## Option 3: by hand

### 1. Install the packages

Install both scoped packages from npm (published via OIDC Trusted Publishing with provenance and no
runtime dependencies):

```bash
npm install @callsign-dev/runtime
npm install --save-dev @callsign-dev/cli
```

Or install directly from a [GitHub release](https://github.com/EvanGribar/Callsign/releases) by
versioned tarball URL (shown here for v1.1.0):

```bash
npm install https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/callsign-runtime-1.1.0.tgz
npm install --save-dev https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/callsign-cli-1.1.0.tgz
```

With pnpm, use `pnpm add` (and `pnpm add -D`) with the same package names or URLs. When using
tarball URLs, your `package.json` records the URL and your lockfile pins it with an integrity hash,
so installs are reproducible. Always use the `@callsign-dev/` scope — never install bare `callsign`,
which is an unrelated package on npm. (Existing projects installed from `1.0.2` or earlier tarballs
using `@callsign/runtime` continue to work with newer CLIs.)

### Runtime library for another language

Java, Kotlin, C#, PHP, Ruby, Python and Go have their own runtime library instead of the npm
tarball. Releases from 0.8.0 on attach a package for each; the install commands are below (the
[Languages](languages.md#installing-the-runtime-libraries) page has the details). Download a file
with `curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/<file>` and check it
against `SHA256SUMS`. Use the release that matches the CLI you run.

| Language | Release file | Install |
|---|---|---|
| Python | `callsign_runtime-1.1.0-py3-none-any.whl` | `pip install <url of the file>` |
| Go | tag `runtimes/go/callsign/v1.1.0` | `go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v1.1.0` |
| Java, Kotlin | `callsign-runtime-jvm-1.1.0.jar` and `.pom` | `mvn install:install-file -Dfile=callsign-runtime-jvm-1.1.0.jar -DpomFile=callsign-runtime-jvm-1.1.0.pom`, then depend on `io.github.evangribar:callsign-runtime:1.1.0` |
| C# | `Callsign.Runtime.1.1.0.nupkg` | `dotnet nuget add source ./callsign-packages --name callsign` (the folder holding the file), then `dotnet add package Callsign.Runtime --version 1.1.0` |
| PHP | `callsign-runtime-php-1.1.0.zip` | a Composer `package` repository whose `dist.url` is the file (example in [Languages](languages.md#installing-the-runtime-libraries)), then `composer require callsign/runtime:1.1.0` |
| Ruby | `callsign-runtime-1.1.0.gem` | `gem install --local callsign-runtime-1.1.0.gem` |

### 2. Set up the project

```bash
npx --no -- callsign init --namespace APP   # writes callsign.config.json and reports what it found
npx --no -- callsign generate --dry-run     # shows what would change, writes nothing
npx --no -- callsign generate               # adds codes and writes .callsign/errors.json
npx --no -- callsign check                  # should now pass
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
- run: npx --no -- callsign check
```

When it fails, the fix is almost always to run `callsign generate` locally and commit the result.

### 4. Tell your coding agents

If anyone on the team uses a coding agent, paste the [agent instructions
block](agents.md#add-callsign-to-your-agent-instructions) into the `AGENTS.md` (or `CLAUDE.md`) at
the root of your project. It tells any agent, with or without the Callsign plugin, to look codes up,
leave them intact while editing, and run `callsign check` before it finishes a task.

### Why `npx --no`

`--no` tells npx to use only the locally installed CLI. A different, unrelated package named
`callsign` exists on the npm registry, and a bare `npx callsign` would download and run it if the
local install were missing. With pnpm, use `pnpm exec callsign`. You can also add scripts to your
`package.json`:

```json
{
  "scripts": {
    "errors:generate": "callsign generate",
    "errors:check": "callsign check"
  }
}
```

## Upgrading

Install the new release's two URLs the same way. Then run `callsign generate` once, since a newer
version may recognize more errors or record more detail in the registry, and commit any changes.
The [changelog](../CHANGELOG.md) lists what changed in each release.

**Minimum version for failure annotations.** `// callsign:failure` marks (with or without the
`[user-facing]` / `[internal]` bracket) need **0.6.0 or newer**. 0.5.0 and older do not know them:
they ignore a mark that has no code and refuse a project whose registry holds a failure site, with
"upgrade Callsign", changing nothing. Do not run them on such a project, do not delete or regenerate
the registry to get past the message, and do not install a build from `main`. Upgrading never
changes a code a project already has; CI proves this against the published previous release on every
change (`scripts/verify-upgrade.mjs`). Pin the version in CI by pinning the release: the setup
installer and `uses: EvanGribar/Callsign@v<version>` both run exactly that release.

**If you ran the installer from your project folder with 1.0.0 or older,** `setup` also gave codes to
`callsign-install.mjs` itself. Nothing breaks if you leave them. To clean up, delete that file and run
`callsign generate`, which retires its codes. Newer versions leave a freshly downloaded installer alone.

### Upgrading from a 0.x release

Any 0.x release upgrades straight to 1.0, with no steps in between and nothing to convert. The
registry, configuration, baseline and release manifests that every earlier release wrote are still
read, and a code that is on an error today stays on it.

1. Commit your work, so the upgrade is a diff you can review.
2. Install the new release's URLs, and change the version everywhere it is pinned: `package.json`,
   native runtime dependencies, `uses: EvanGribar/Callsign@v…` and any CI download.
3. Run `callsign generate`, then `callsign check`. Read the diff and commit it, source and
   `.callsign/` together.
4. Upgrade everyone who runs `generate` at the same time, CI included. An older version does not
   recognize everything a newer one does.

What you may see in that diff:

| Coming from | What changes |
|---|---|
| Any 0.x | New codes, on errors the old version did not recognize. Upgrading 64 published packages from 0.6.0 added 225 codes to 24,843. |
| 0.8.2 or older, with Ruby, Python or Kotlin | Two kinds of message were rewritten into code that does not parse: a Ruby or Python `raise` continued on the next line with `\`, and a string with a quote inside embedded code, such as `"#{h["key"]}"` in Ruby or `"${h["key"]}"` in Kotlin. If a file is broken that way, restore it from before the codes were added and run `generate` again. |
| 0.6.0 or older, with Ruby | Codes written inside heredoc templates (generated source, not an error in your program) are retired. Remove the `identify` call from the template. |
| 0.5.0 or older | Failure annotations become available. They move the registry to `schemaVersion` 2 the first time you use one, and not before. |
| 0.5.0 or older, with the GitHub Action | On pull requests, the Action now also compares the registry with the base branch, and fails if a code was deleted or replaced. Set `registry-history: false` to turn that off. |

If you scripted against 0.x: every `--json` field, command, flag and exit code from every published
release still works. See [Compatibility and stability](compatibility.md) for what 1.x promises.

**Going back.** Before you use a failure annotation, an older version can still read the registry.
Prefer reverting the upgrade commit, because the older version may retire codes on errors it cannot
find. Once the registry is `schemaVersion` 2, releases before 0.6.0 refuse it and change nothing.

### Agent plugin

The agent plugin and skills update separately: they are read from this repository's default branch,
and your agent picks up a new plugin version through its usual plugin update mechanism.

## Verifying a download

Each release includes `SHA256SUMS`. To check a tarball by hand:

```bash
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/callsign-cli-1.1.0.tgz
curl -LO https://github.com/EvanGribar/Callsign/releases/download/v1.1.0/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

## Removing Callsign

Run `callsign eject --dry-run` to preview every `identify(...)` unwrap, runtime import removal,
setup artifact deletion, and manual follow-up before changing any files, then run `callsign eject`
to apply the changes:

```bash
npx --no -- callsign eject --dry-run
npx --no -- callsign eject
```

`callsign eject` unwraps `identify(...)` calls across JavaScript/TypeScript and all supported
native languages, removes Callsign runtime imports (preserving mixed imports for any other runtime
helpers and listing them as manual follow-ups), removes `callsign.config.json`, `.callsign/`,
`.github/workflows/callsign.yml` (when it contains no custom non-Callsign jobs), and strips the
`## Error codes (Callsign)` section from `AGENTS.md` or `CLAUDE.md`. Use `--keep-artifacts` to
keep config and setup files, or `--remove-comments` to also remove `callsign:failure` and
`callsign-ignore` comments.

After reviewing the git diff, uninstall the CLI and runtime packages using the package manager
commands printed by `callsign eject` (for example, `npm uninstall @callsign-dev/runtime @callsign-dev/cli`).

