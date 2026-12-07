# @callsign/cli

The scanner, registry and `callsign` command for
[Callsign](https://github.com/EvanGribar/Callsign), which automates the lifecycle of error codes in
JavaScript and TypeScript: it assigns persistent identifiers, registers them, checks them in CI and
retires them when errors are removed.

```bash
npm install --save-dev @callsign/cli
npm install @callsign/runtime

npx callsign init --namespace APP
npx callsign generate
npx callsign check          # run in CI
npx callsign inspect APP-8F29C2A1 --json
```

Every command accepts `--json`. Requires Node.js 22.12 or newer.

See the [main README](https://github.com/EvanGribar/Callsign#readme) for commands, configuration
and supported patterns.

MIT License.
