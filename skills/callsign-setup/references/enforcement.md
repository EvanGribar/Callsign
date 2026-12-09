# Stricter CI: enforcement levels

Ask the user before changing the level. The default only fails CI on codes that are missing,
duplicated or stale.

- `"enforcement": "strict"` in `callsign.config.json`: CI also fails on errors Callsign cannot prove
  (ambiguous locations).
- `"enforcement": "baseline"`: for an existing project with many ambiguous locations. Run
  `callsign baseline` once and commit `.callsign/baseline.json`, so only new ones fail. Never
  re-run `callsign baseline` later just to make a failing check pass.

Both need a release that has them: see [cli-versions.md](cli-versions.md). With an older CLI,
stay on the default and tell the user.
