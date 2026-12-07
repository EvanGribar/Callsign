# @resolve-errors/cli

The scanner, registry and `resolve-errors` command for
[Resolve](https://github.com/EvanGribar/Resolve), which automates the lifecycle of error codes in
JavaScript and TypeScript: it assigns persistent identifiers, registers them, checks them in CI and
retires them when errors are removed.

```bash
npm install --save-dev @resolve-errors/cli
npm install @resolve-errors/runtime

npx resolve-errors init --namespace APP
npx resolve-errors generate
npx resolve-errors check          # run in CI
npx resolve-errors inspect APP-8F29C2A1 --json
```

Every command accepts `--json`. Requires Node.js 22.12 or newer.

See the [main README](https://github.com/EvanGribar/Resolve#readme) for commands, configuration
and supported patterns.

MIT License.
