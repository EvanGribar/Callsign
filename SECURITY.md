# Security policy

Callsign reads and rewrites source code and runs in CI, so security reports are welcome and taken
seriously. This page explains how to report a problem and what to expect. For what Callsign does to
protect your repository, and how to verify a release, see [docs/security.md](docs/security.md).

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately through GitHub:
[Report a vulnerability](https://github.com/EvanGribar/Callsign/security/advisories/new)
(Security tab, then "Report a vulnerability"). That opens a private conversation with the
maintainer, and the report stays private until a fix is released.

Include what you can of:

- what you found and why it matters (what an attacker gains),
- the Callsign version (`callsign --version`) and how you installed it,
- steps or a small repository that reproduces it.

## What to expect

- An acknowledgement within **5 days**.
- A first assessment (confirmed, needs more information, or not a vulnerability) within **10 days**.
- A fix and a new release for confirmed issues, with a [GitHub security advisory](https://github.com/EvanGribar/Callsign/security/advisories)
  crediting you unless you prefer not to be named. We aim to publish within **90 days** of the
  report, sooner for serious issues, and will agree the date with you.

Callsign is maintained by one person in their spare time; these are targets, not a contract.

## Supported versions

Only the latest release receives security fixes. They ship as a new patch or minor release, not as
backports, and [upgrading](docs/install.md#upgrading) within a major version keeps your codes and files
working.

## Scope

In scope: anything that lets untrusted input (a configuration file, a registry, source code, a git
revision, a pull request) make Callsign write or read outside the project, run commands, leak
secrets, or post attacker-controlled content; weaknesses in how releases, tarballs, the GitHub
Action or the installer are built, signed or verified; and vulnerable dependencies that affect
what Callsign ships.

Out of scope: findings that need an attacker to already control your machine, your `node_modules`
or the maintainer's GitHub account; the fact that Callsign edits source files when you run
`callsign generate` (that is its purpose; review the diff before you commit); and vulnerabilities
in code you wrote that Callsign merely scans.

## Verifying what you install

Every release is built by GitHub Actions from a tagged commit. Its files carry signed
[build provenance attestations](https://docs.github.com/actions/security-guides/using-artifact-attestations-to-establish-provenance-for-builds)
and a CycloneDX SBOM. See [Verify a release](docs/security.md#verify-a-release).
