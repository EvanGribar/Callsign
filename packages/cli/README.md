# @callsign-dev/cli

The `callsign` command for [Callsign](https://github.com/EvanGribar/Callsign), which automates the
lifecycle of software error codes in JavaScript, TypeScript, Python, Go, Java, Kotlin, C#, PHP and Ruby: it gives each error a persistent
code, records it in a registry, checks codes in CI and retires them when errors are removed.

In a JavaScript or TypeScript project, install it as a dev dependency together with `@callsign-dev/runtime`,
from npm (`npm install -D @callsign-dev/cli` and `npm install @callsign-dev/runtime`) or from a
[GitHub release](https://github.com/EvanGribar/Callsign/releases). See the
[install guide](https://github.com/EvanGribar/Callsign/blob/main/docs/install.md). Always use the
`@callsign-dev/` scope and `npx --no -- callsign` — an unrelated package owns bare `callsign` on npm.

```bash
npx --no -- callsign init --namespace APP
npx --no -- callsign generate
npx --no -- callsign check          # run in CI
npx --no -- callsign inspect APP-8F29C2A1 --json
```

Every command except the `lsp` and `mcp` servers accepts `--json`. Requires Node.js ^22.18.0 or >=24.11.0.

See the [CLI reference](https://github.com/EvanGribar/Callsign/blob/main/docs/cli.md) for every
command, flag, exit code and JSON field.

MIT License.
