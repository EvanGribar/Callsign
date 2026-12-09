# Callsign in a monorepo

**Monorepos.** If packages have their own `callsign.config.json`, each is a separate project with
its own namespace and registry. Running at the workspace root runs all of them: results are under
`workspaces`, and `check` lists every issue with `file` from the root and `workspace` naming the
project, so `callsign generate` at the root fixes them. `inspect <code>` at the root finds the
project by the code's namespace. To work on one package, add `--cwd <package dir>`. Never copy a
code from one package to another. `manifest` must run in the package being released.
