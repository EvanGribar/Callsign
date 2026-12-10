# Screening log (2026-12-10)

Method: for each candidate in the seeded order (`node select.mjs`), check out the fix commit's parent, add only the
fix's test files, run them (vitest, offline, dependencies from the current `master` install), then run them on the fix.
Whether the failure "surfaces as an error" was judged from the commit message and diff; the project's issue tracker
was not reachable from this session, so no issue text was used for screening.

Rules added during screening, after the first round, applied to every candidate from then on (disclosed because
they refine the rules in PROTOCOL.md; none was chosen by looking at what Callsign would do):
(a) the hidden test must not need a new file or function name that the issue could not imply; (b) it must fail on the parent for a behavioral reason; (c) it must run with the current dependency install.

| Category | Candidate | Result | Reason |
|---|---|---|---|
| async | 6aa9dba61 | skipped | the bug hides errors (a delete is not awaited); nothing surfaces as an error |
| async | **ff26fbe94** | **selected** | upload of a large budget fails with `PayloadTooLargeError`; test fails before, passes after |
| config | a353f6a0b | skipped | silent failure (exit 0, "Listening on" printed); no error surfaces. Also its test needs a new helper module |
| config | fa10ddb9d | skipped | test imports a module the fix creates (rule a) |
| config | 02e80e3a9 | skipped | the new test already passes on the parent (rule b) |
| config | 4227d37f2 | skipped | needs the dependency set of June (rule c); the trigger is Alpine-specific and not reproducible in tests |
| config | **7cd04aaf0** | **selected** | PEM key/cert passed through environment variables is invalid (escaped newlines); the parent workspace exports `parseHTTPSConfig` so the hidden test can import it (a one-word change to the seeded workspace, no behavior change) |
| downstream API | 9cb9b72c4 | skipped | date logic bug, no error surfaces |
| downstream API | **a31cfe751** | **selected** | GoCardless linking from the desktop app is rejected for an invalid origin; test fails before, passes after |
| data/state | **1e68c8271** | **selected** | a stale session token makes the server answer `unauthorized` / `token-not-found`, which the client does not treat as an expired token; two tests fail before, pass after |

Applicability finding, reported regardless of results: of the 10 candidates examined, 4 failures surfaced as an
error that a code could attach to (the four selected); 6 either surfaced no error or could not be used for other reasons.
Most historical fixes in this project are logic bugs without an exception.

Pilot bugs: ff26fbe94 (async), 7cd04aaf0 (configuration), a31cfe751 (downstream API), 1e68c8271 (data/state).
