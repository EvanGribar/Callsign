# Troubleshooting setup

| Symptom | What to do |
| --- | --- |
| `callsign: command not found` | The CLI is not installed in this package. Go back to step 3. **Never** run a bare `npx callsign`: it would download an unrelated package from the npm registry. Use `npx --no -- callsign`, `pnpm exec callsign` or the package manager's local runner. |
| `unknown command` / `unknown option` | The installed CLI is older than the instructions. Check `callsign --version` against [cli-versions.md](cli-versions.md); upgrade to the pinned release (step 8) or tell the user. Do not improvise. |
| A SHA-256 does not match | Stop. Do not install. Tell the user: the file differs from the pinned release. |
| `npm install @callsign-dev/...` or `@callsign/...` fails (404) | Use the `@callsign-dev/` scope and a published version (`@callsign` is unavailable on npm; `1.0.2` and earlier are only on GitHub Releases), or install from the pinned GitHub release URLs. Never install unscoped `callsign`. |
| Can't download from github.com | Tell the user; don't switch to other sources. |
| `--version` prints a different version than the pin | The two packages may be on different versions; reinstall both from the pinned release. |
| Scan finds test files or fixtures | Add them to `exclude` in `callsign.config.json` before the real `generate`. |
| Scan finds too few errors | Run `callsign scan --json`: read `ambiguous` and `throws[]` (every `throw` and why it was skipped). |
| Node is unsupported (not `^22.18.0` or `>=24.11.0`) | The CLI needs Node.js ^22.18.0 or >=24.11.0. Tell the user. |
