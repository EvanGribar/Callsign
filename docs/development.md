# Development

**In short:** this page is for people working on Callsign itself. You need Node.js ^22.18.0 or >=24.11.0
and pnpm.

## Repository layout

| Path | What it is |
|---|---|
| [`packages/cli`](../packages/cli) | `@callsign-dev/cli`: scanner (Babel parser plus lexical scope analysis), registry and the `callsign` command |
| [`packages/runtime`](../packages/runtime) | `@callsign-dev/runtime`: the dependency-free runtime, with `./http`, `./next`, `./next/client`, `./observability`, `./express`, `./hono` and `./fastify` entry points |
| [`runtimes`](../runtimes) | Native runtime libraries for Python, Go, Java/Kotlin, .NET, PHP and Ruby |
| [`examples/nextjs-app`](../examples/nextjs-app) | Next.js demo app and its end-to-end test |
| [`examples/lifecycle`](../examples/lifecycle) | Reference app and test for the whole lifecycle: setup, CI check, manifest, deploy, production error, fix |
| [`skills`](../skills) | Agent skills, the source of truth for skills.sh and the plugin |
| [`plugins/callsign`](../plugins/callsign) | The Claude Code and Codex plugin (skills copied from `skills/`) |
| [`benchmark`](../benchmark) | Agent effectiveness benchmark, the deterministic [maintenance benchmark](../benchmark/maintenance/README.md) and the [real-world compatibility benchmark](../benchmark/compat/README.md) and the [CLI scale benchmark](../benchmark/cli-scale/README.md) (not part of either package) |
| [`compat`](../compat) | Records of every past release (projects, `--json` shapes, runtime exports), replayed by the tests; see [Compatibility](compatibility.md) |
| [`spec`](../spec) | Language-neutral Callsign specification, JSON Schemas and conformance fixtures |
| [`docs`](../docs) | User and contributor documentation |
| [`scripts`](../scripts) | Release packing, tarball verification, compatibility capture and plugin sync scripts |

## Commands

```bash
pnpm install
pnpm verify         # fast local gate: typecheck, test, skills:check (including pinned release check), script unit tests, workflow security check
pnpm verify:full    # broader local gate: verify + bench:cli-scale:check, maintenance bench, compat benchmark tests, runtime size/zero-dep check, lifecycle e2e, public demo test
pnpm project:changes --base origin/nightly  # deterministic risk & verification projection for current branch
pnpm test           # builds the packages, then runs vitest
pnpm typecheck
pnpm example:build  # Next.js production build of the demo
pnpm example:e2e    # end-to-end workflow test against that build
pnpm lifecycle:e2e  # the full lifecycle on a reference app (simulated deploy and Sentry)
pnpm pack:release   # build the release tarballs and SHA256SUMS into release/
pnpm verify:tarball --serve release  # install the demo from those tarballs by URL, build, e2e
pnpm plugins:sync   # copy skills/ into the agent plugin after editing a skill
pnpm plugins:check  # fail if the plugin's skills or versions are out of step (runs in CI)
pnpm skills:sync    # build, sync skill-compat/versioned URLs and plugins/callsign/skills/
pnpm skills:check   # build, check skill compat, plugin sync, agent docs and pinned release (runs in CI)
node scripts/check-workflows.mjs  # check GitHub Actions SHA pinning, permissions and injection safety
pnpm bench:maintenance:check      # deterministic maintenance benchmark regression check
pnpm bench:runtime:check          # runtime size budgets and zero-dependency check
pnpm bench:maintenance --write  # re-run the maintenance benchmark and update its results
pnpm bench:runtime             # time and size cost of @callsign-dev/runtime (timings are machine-specific)
pnpm bench:cli-scale          # CLI speed and memory on 1k, 10k and 100k error locations (a few minutes)
pnpm bench:compat --tests       # run Callsign on pinned open-source projects and their test suites
pnpm build && node scripts/languages-e2e.mjs --require-all  # end-to-end tests across native runtimes
```

Inside the demo app, run the CLI with `pnpm callsign <command>`.

## Changing documentation

- The [README](../README.md) is for everyone: keep it in plain language and link to `docs/` for
  detail.
- Each page in `docs/` opens with a plain-language summary, then goes into full detail.
- When you change behavior, update the matching reference page ([CLI](cli.md),
  [configuration](configuration.md), [supported patterns](supported-patterns.md) or
  [runtime](runtime.md)).
- Give the PR a [Conventional Commits](https://www.conventionalcommits.org/) title (`feat: ...`,
  `fix: ...`, `docs: ...`). PRs are squash-merged, and release-please builds the version bump and
  the changelog entry from those titles, so don't edit `CHANGELOG.md` by hand.
- If you edit a skill in `skills/`, run `pnpm skills:sync` (and verify with `pnpm skills:check`).

## Releasing

See [RELEASING.md](../RELEASING.md). Releases are cut by merging release-please's release PR and
promoting `nightly` to `main`, publishing signed GitHub Release artifacts and the exact bundled
`@callsign-dev/runtime` and `@callsign-dev/cli` tarballs to npm via OIDC Trusted Publishing.
