# Labeling rubric

You are labeling code excerpts from real open-source apps (TypeScript/JavaScript). Each item shows ~35 lines of source; the line marked `>` is the site (a `catch` clause, an `if (!res.ok)`-style check, or a server response with a 5xx status). You are NOT told what any tool thought about it. Judge only from the code.

For each item choose exactly one label:

- `failure-site`: something that can really fail in production (a network call, database, cache, queue, payment, email, filesystem, subprocess, third-party API, or the app's own business operation) fails here, AND the failure is actionable: a developer or operator would want to be able to identify and track this failure (it affects a user, loses data/work, degrades behavior silently, or returns a server error). Includes: swallowed failures, failures that are only logged and the code carries on, a failed HTTP request answered with a default or a user-facing error message, 5xx responses caused by a failure.
- `expected-outcome`: normal control flow that only looks like an error. Includes: parse or validation probes (JSON.parse, new URL, decodeURIComponent), browser feature detection or storage access that may be blocked, user cancellation (share sheet, abort), predicate functions answering false, health/readiness endpoints reporting unhealthy, an ordinary "not found / not ok" that the caller is meant to interpret, a documented best-effort or optional fallback where losing the result truly does not matter, and central error handlers that respond to an error already raised elsewhere.
- `not-silent`: the failure is NOT swallowed here: the code rethrows, wraps and throws, or does real recovery/reporting work with the error (retries, reports to an error tracker, returns a meaningful error to the caller, shows the user a specific error and handles it). Use this only when the excerpt shows the failure being properly handled rather than ignored, defaulted over, or only logged.
- `unclear`: you cannot tell from the excerpt. Use sparingly.

Tie-breakers: if a failure is only logged (console/logger) but the guarded operation is a real dependency and the code continues as if nothing happened, that is `failure-site`. If the guarded code is purely a local parse/feature probe, it is `expected-outcome` even if logged. A best-effort cleanup (deleting a temp file, closing a socket) whose failure truly cannot matter is `expected-outcome`; a best-effort write that loses user data is `failure-site`.

Output: a JSON array, one object per item: `{"id": "S001", "label": "failure-site|expected-outcome|not-silent|unclear", "why": "<=15 words"}`. Write it to the output path you are given. Label every item. Do not look at any other files, tools, or repositories; use only the excerpts in your items file.
