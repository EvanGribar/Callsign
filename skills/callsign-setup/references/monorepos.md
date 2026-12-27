# Callsign in a monorepo

At a workspace root (`pnpm-workspace.yaml`, `package.json` `workspaces`, `lerna.json`, `nx.json` or
`rush.json`), run `callsign setup` once from the root. It creates a shared root
`callsign.config.json`, writes a thin `callsign.config.json` with `"extends": "//"` and a unique
namespace in each package that has scannable source files, runs `generate` in every package, adds
one root CI workflow and one root `AGENTS.md` section, and verifies everything with `check`.
Re-running is safe and never overwrites existing package configs or namespaces.

To give the whole repository one namespace instead, run `callsign setup --single-project` (or
create a single root config with a `namespace`). You can also initialize packages individually
with `callsign --cwd <package dir> init --namespace WEB`, then run `generate` and `check` at the
root, which run every project. Packages that only define shared error classes need no config:
Callsign follows imports into their source.

Never copy a code from one package to another. See the [monorepo guide](https://github.com/EvanGribar/Callsign/blob/main/docs/monorepos.md).
