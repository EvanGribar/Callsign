# Security

**In short:** Callsign is built to be safe to run in a repository you care about. It never runs
your code, never makes network calls of its own, and only writes to a short list of files inside
the project. Releases are built by GitHub Actions, come with signed provenance, include software
bills of materials for the CLI, the JavaScript runtime and the Python wheel, and can be verified
with one command. To report a vulnerability, see
[SECURITY.md](../SECURITY.md).

## What Callsign does to your repository

| Part | Reads | Writes | Network |
|---|---|---|---|
| CLI (`callsign ...`) | Source files that match `include`, `callsign.config.json`, the registry, the baseline, release manifests, git history (for `--changed` and `diff`) | Only: source files (`generate`, `check --fix`, `annotate --apply`, `eject`); the registry (`generate`, `recover`, `check --fix`); the baseline (`baseline`, `check --fix`); `callsign.config.json` (`init`, `setup`); `manifest --out`; a SARIF report (`check --sarif-file`); CI and `AGENTS.md` files (`setup`); and removals (`eject`). `lsp` applies workspace edits when the editor asks | None |
| Runtime (`@callsign-dev/runtime`) | Nothing | Nothing | None. It has no dependencies. |
| GitHub Action | Your checkout | The job summary, and a pull request comment only if you turn `comment` on | Downloads the pinned, self-contained CLI release tarball from GitHub (zero npm registry calls for bundled releases; see below) |
| Installer (`callsign-install.mjs`) | `package.json` (and lockfiles), plus Python (`pyproject.toml`, `requirements*.txt`, `*.py`, virtualenv) and Go (`go.mod`, `*.go`) project markers | For JS/TS: what your package manager writes (restored on failure); without `package.json`: `.callsign/cli/`; for Python: installs the verified wheel into an active or project virtualenv (or writes `callsign/__init__.py` with `--vendor-python`); for Go: updates `go.mod` via `go get`; plus `callsign setup`'s files | Downloads the needed GitHub release assets (CLI tarball, JS runtime tarball when `package.json` is present, and Python wheel when Python is detected), checks every SHA-256 before installing (recording the release URL and the integrity computed from those verified copies for JS/TS, and restoring `package.json` and lockfiles on failure), and runs `go get` for Go projects |

Callsign **parses** your code with Babel. It does not run, import or evaluate it, so a malicious
file in a pull request cannot execute anything through Callsign.

## How the CLI protects the project

- **Nothing outside the project root.** Every path from configuration, the registry or a flag is
  resolved, including symbolic links, and rejected if it leaves the project. This covers the
  registry and baseline locations, `manifest --out`, registry entries that name a file, and source
  files. Symlinked source files are never scanned or rewritten. (Exit code 2, error type
  `outside-project`.)
- **Strict input validation.** The configuration, registry, baseline and manifests are parsed with
  strict schemas: unknown keys, wrong types, malformed identifiers and a `__proto__` key are
  rejected with exit code 2, and the file is left untouched. A malformed registry never causes
  source files to be rewritten.
- **Verified rewrites.** Before `generate` writes a source file, it re-parses the rewritten file and checks
  that it still has exactly the same error locations, carrying exactly the expected codes. If not,
  the file is left alone and reported as an "unsafe transformation". JavaScript and TypeScript are
  re-parsed in full; the other languages are re-read by Callsign's own lexer, not by their compiler, so
  build or test those files before you commit the first run.
- **Git is called without a shell.** Revisions are passed as arguments, never as options (a value
  starting with `-` is refused), and never through a shell.
- **Hostile text stays inert.** Error messages and file names come from source code and can come
  from a pull request. Terminal output replaces control characters (so a message cannot rewrite
  your screen). `callsign diff --markdown`, which the Action can post as a pull request comment,
  puts every piece of source text in a code span with markup, control and bidirectional-override
  characters neutralized, so it cannot add links, images, HTML or `@` mentions to a comment from
  the bot.

These behaviours are covered by tests (`packages/cli/test/security.test.ts` and
`boundary-module.test.ts`) that run in CI on Linux, macOS and Windows.

## GitHub Action permissions

The Action needs only read access:

```yaml
permissions:
  contents: read
```

Add `pull-requests: write` only if you set `comment: true`. GitHub Actions passes `INPUT_GITHUB-TOKEN`
(defaulting to `${{ github.token }}`) to `action/run.mjs` on every run, `action/run.mjs` reads it
only when `comment` is enabled, and deletes both `INPUT_GITHUB-TOKEN` and `INPUT_GITHUB_TOKEN` from
`childEnv` before spawning `callsign` or `git`.
The Action does not use `pull_request_target`,
needs no secrets, and refuses a `working-directory` outside the checkout.

Pin the Action to a release tag, or to the full commit SHA of that tag if your organization requires
SHA pinning. The CLI it runs is fixed by the Action's own version: the Action checks the standalone
CLI bundle's SHA-256 against the hash committed in this repository before executing anything
(falling back on older releases to the hash-pinned CLI tarball). The CLI tarball also bundles all
of its pure-JavaScript runtime dependencies into `dist/` and declares no runtime `dependencies` in
its packed `package.json`, so direct tarball installs (`npm`, `pnpm`, `yarn`, `bun`),
`callsign-install.mjs`, and the Action run offline without querying the npm registry (older
unbundled tarballs fall back to `npm ci --ignore-scripts`). Every bundled package and its SHA-512
hash remain recorded in `callsign-cli-X.Y.Z.cdx.json`, and third-party license notices ship inside
the tarball as `THIRD-PARTY-LICENSES.txt`.

## How releases are built

- **Zero long-lived npm tokens (OIDC Trusted Publishing).** The npm packages (`@callsign-dev/runtime`
  and `@callsign-dev/cli`) are published from the exact same bundled, zero-dependency tarballs attached
  to the GitHub Release, using npm OIDC Trusted Publishing with `--provenance` and no `NPM_TOKEN`
  secret. The CLI tarball bundles its pure-JS dependencies and declares no runtime `dependencies`.
- **Built in CI from a tag.** The Release workflow runs the tests, packs the tarballs, installs them
  into real projects with npm and pnpm, and only then publishes. It runs with the least privilege
  each job needs, and every third-party action is pinned to a commit SHA (a CI check enforces this).
- **Signed provenance.** Every file in `release/` — the CLI and JavaScript runtime tarballs, the CLI
  bundle, the Python wheel `callsign_runtime-X.Y.Z-py3-none-any.whl`, the JVM, .NET, Ruby and PHP
  libraries, the installer, the SBOMs and `SHA256SUMS` — has a
  Sigstore-signed [build provenance attestation](https://docs.github.com/actions/security-guides/using-artifact-attestations-to-establish-provenance-for-builds)
  that names the repository, workflow and commit that built it. The workflow verifies them after
  publishing.
- **SBOM.** Callsign ships three [CycloneDX](https://cyclonedx.org/) software bills of materials:
  `callsign-cli-X.Y.Z.cdx.json` for the CLI tarball, `callsign-runtime-X.Y.Z.cdx.json` for the
  JavaScript runtime tarball, and `callsign_runtime-X.Y.Z-py3-none-any.cdx.json` for the Python
  wheel. Each records what that package depends on (production dependencies only, with SHA-512
  hashes from the lockfile); the JavaScript runtime has no dependencies, so its SBOM has no
  components. The JVM, C#, Ruby and PHP libraries have no SBOM: each is one source file with no
  dependencies.
- **Pinned hashes.** The setup skill, the installer and the Action pin the SHA-256 of each
  downloaded release archive (the CLI and JS runtime tarballs, plus the Python wheel in the
  installer), so a changed download is refused.
- **Automated upkeep.** Dependabot proposes updates to actions and dependencies, CodeQL scans the
  code and the workflows, and a weekly audit checks the production dependencies for known
  vulnerabilities.

## Verify a release

With the [GitHub CLI](https://cli.github.com/), download a file from the release and verify that it
was built by this repository's workflow:

```bash
gh release download v1.1.0 --repo EvanGribar/Callsign --pattern 'callsign-cli-*.tgz'
gh attestation verify callsign-cli-1.1.0.tgz --repo EvanGribar/Callsign
```

Without it, compare checksums:

```bash
gh release download v1.1.0 --repo EvanGribar/Callsign --pattern SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

(Attestations and SBOMs start with the first release that includes this feature; earlier releases
have checksums only.)

## For maintainers

- Run `node scripts/check-workflows.mjs` after editing a workflow: it requires full-SHA action pins, workflow concurrency and runner job timeouts,
  explicit `permissions`, no `pull_request_target`, and no untrusted expressions inside `run:`.
- Repository settings that complement this (cannot be set from a file): turn on private
  vulnerability reporting, secret scanning with push protection, and Dependabot alerts; protect
  `main` with required checks; and require approval for workflow runs from outside contributors.
