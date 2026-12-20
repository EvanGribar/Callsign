# `callsign check` issues

Each issue in `check --json` has a `fix` with `action`, `command`, `autoFixable` and `instructions`.
The same by `type`:

| Issue | What it means | Fix |
|---|---|---|
| `missing-identifier` | A new error has no code | `callsign generate`, then commit |
| `registry-out-of-date` | Source and registry disagree (code added, moved, retired) | `callsign generate`, then commit |
| `registry-missing` | Codes exist in source but there is no registry file | `callsign generate`, then commit |
| `registry-conflict` | A git merge left conflict markers in the registry | `callsign generate` (it keeps both sides' codes), then `git add` the registry. Never resolve it by hand |
| `duplicate-identifier` | One code appears in two places | `callsign generate --fix-duplicates --json`. It keeps the code on the original and gives copies new codes. If a duplicate stays with `fixable: false`, read its `reason`, remove the `identify()` wrapper from the copy (usually the newer one; check `git log`), then `generate` |
| `invalid-identifier` | A code is missing, dynamic, malformed or uses another namespace | Remove that `identify()` wrapper by hand (never invent a code). If the error is ambiguous, add `// callsign-track` on the line above. Then run `generate` |
| `registry-invalid` | The registry is unreadable or has the wrong namespace | Restore it from git (`git checkout -- .callsign/errors.json`) or fix the namespace, then `generate` |
| `parse-error` | A file has a syntax error | Fix the syntax error, or add the file to `exclude` in the config if it is not source |
| `unresolved-error` | Strict or baseline enforcement: Callsign cannot prove a location creates an error | Make it provable (import the class or factory directly, or list the package's error in `packageErrors`), add `// callsign-track` on the line above and run `callsign generate`, or, only if it should have no code, put `// callsign-ignore: <reason>` on the line above. Never invent a code by hand, turn enforcement off, or add the location to the baseline to pass |
| `baseline-stale` | A location the baseline allowed is gone (fixed, moved or renamed) | `callsign baseline --prune --json`, then commit the baseline. It only removes entries |
| `baseline-missing` | Baseline enforcement is on but `.callsign/baseline.json` does not exist | Ask the user before running `callsign baseline`: it allows every current ambiguous location |
| `baseline-invalid` | The baseline file cannot be read | Restore it from git. Never regenerate it to pass |
| `retired-code-reused` | A retired code is on an error it was not retired from | `callsign generate --fix-reused --json` gives the error a new code. Never reactivate the retired record |
| `registry-code-removed`, `registry-history-modified` | (only with `check --base`) Codes were deleted from the registry, or a retired record or the namespace was edited | `callsign recover --from <base> --json` restores them from the base branch (it never touches source), then commit the registry. Never delete or regenerate the registry to pass |
| `identifier-changed` | (only with `check --base`) An error's code was replaced by a new one | Put the original code back, then `generate`. Only if the replacement is deliberate: `check --base ... --allow-identifier-changes`, and say why |
| `stale-code-reference` | (only with `"exposure": "strict"`) The message a failure shows names an older, retired code of that same failure | Put the code from the `callsign:failure` comment in its place, in the same function. Run `callsign exposure` to see the reason |
| `integrity-base-unavailable` | (only with `check --base`) The base revision's registry could not be read | Fetch full history (`fetch-depth: 0`); do not drop `--base` to pass |

Never turn enforcement off, edit codes by hand, delete the registry or remove the CI step to make a
check pass.
