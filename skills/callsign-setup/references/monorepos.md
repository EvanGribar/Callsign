# Callsign in a monorepo

In a monorepo, run `init` once in each app or package that throws errors, from the root with
`--cwd <package dir>`, and give each its own namespace (for example `WEB`, `API`). Packages that
only define shared error classes need no config: Callsign follows imports into their source. A
single config at the root (one namespace for everything) also works; ask the user if it is unclear.
Then run `generate` and `check` at the root, which run every project. See the [monorepo guide](https://github.com/EvanGribar/Callsign/blob/main/docs/monorepos.md).

Never copy a code from one package to another.
