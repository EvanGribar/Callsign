# Callsign documentation

New to Callsign? Start with the [README](../README.md), which explains what it does and why in
plain language. Each page below opens with a short summary, then goes into full detail.

**Start here**

- [Using Callsign with coding agents](agents.md): when and why your agent uses Callsign, and the
  block to add to your `AGENTS.md`. Most people only need this page.

**Understand it**

- [How Callsign works](how-it-works.md): codes, the registry, the lifecycle and the design
  principles.
- [Architecture](architecture.md): the module map for contributors, where to add things, and the
  decision records.

**Use it**

- [Install and upgrade](install.md): with a coding agent or by hand, CI setup, upgrades.
- [GitHub Action](github-action.md): check and diff every pull request with one workflow step.
- [CI and git hook recipes](ci.md): GitLab CI, CircleCI, Buildkite, pre-commit, lefthook and husky,
  with pinned, hash-verified downloads.
- [RFC 9457 problem details](rfc9457.md): use codes as `type` URIs and incident ids as `instance`,
  with Node, NestJS, ASP.NET Core and Spring Boot examples.
- [Runtime and frameworks](runtime.md): show codes to users, return them from APIs, Next.js.
- [Languages](languages.md): Python, Go, Java, Kotlin, C#, PHP and Ruby errors get codes too;
  `callsign:failure` marks work in 45 more languages.
- [Monorepos and workspaces](monorepos.md): one namespace per app or package, running everything
  from the root, and error classes shared between packages.

**Trust**

- [Security](security.md): what Callsign touches, how it handles hostile input, how releases are
  built and verified, and [how to report a vulnerability](../SECURITY.md).

**Reference**

- [Supported patterns](supported-patterns.md): exactly which errors Callsign finds, and the
  limits of static analysis.
- [Failure candidates](failure-candidates.md): the experimental report of swallowed failures, failed
  requests and 5xx responses, [failure annotations](failure-annotations.md) to give a chosen failure a permanent code, and
  [the registry design](failure-sites-design.md).
- [CLI reference](cli.md): commands, flags, exit codes and `--json` output.
- [Configuration and registry](configuration.md): `callsign.config.json`, the registry and
  release manifest formats.
- [Compatibility and stability](compatibility.md): what is guaranteed not to break, what may
  change, how file formats are versioned, and how past releases are tested.
- [The Callsign specification](spec.md): what any implementation, in any language, must do to be
  compatible. Includes JSON Schemas and conformance data in [`spec/`](../spec/).

**Contribute**

- [Development](development.md): repository layout and commands.
- [Knowledge index](knowledge/README.md): curated repository-native index, including
  [invariants and evidence](knowledge/invariants-and-evidence.md) and
  [portable agent procedures](knowledge/agent-procedures.md).
- [AI-native SDLC](ai-sdlc/adoption-matrix.md): adoption matrix, implementation plan and
  security/governance for the repository's development workflow.
- [RELEASING.md](../RELEASING.md) and [CHANGELOG.md](../CHANGELOG.md).
