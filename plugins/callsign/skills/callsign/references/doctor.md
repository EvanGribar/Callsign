# Checking the whole setup

`callsign check` covers the codes. `callsign doctor --json` covers everything around them: the
config, the workspace, both packages, CI, the agent instructions, monitoring helpers, framework adapters
and the failure annotations (`exposure`). Run it when the user asks
whether Callsign is working, after an upgrade, or when a command behaves unexpectedly.

- Each entry in `checks` has a `status` (`pass`, `warn`, `fail`, `skip`) and, when it is not
  passing, a `fix` with `action`, `command`, `autoFixable` and `instructions`.
- `callsign doctor --fix --json` applies only the fixes with `autoFixable: true` (`generate` or
  `baseline --prune`) and lists them in `fixed`. Review and commit what it changed.
- Everything else needs an edit. Do the ones that clearly belong to your task. Ask the user first
  before changing CI, enforcement (`choose-enforcement`), dependencies or the namespace, and never
  add a monitoring tool the project does not already use.
