# Failure annotations and `callsign annotate`

Use these guidelines when tracking non-throwing or user-visible failures, or when reviewing many failure candidates with `callsign annotate`.

## Failures that do not throw

Failures that do not throw (a `catch` that returns a default, a failed request that is only logged, a 5xx response) get no code by themselves. When you find one that someone would need to act on, and the user wants it tracked, mark it with a comment inside the failing function: `// callsign:failure Short label of what failed`. Step 3 (`callsign generate --json`) turns the comment into a permanent code, like any other. Never write the code by hand, never mark harmless fallbacks (an optional prefetch, an allowed parse failure), and never mark every `scan --failures` candidate in bulk: the report is only a list of suggestions. Needs a Callsign release newer than 0.5.0.

## Failures a person sees

The failures that matter most are where the app shows a message to a user (a server action that returns "Error adding item to cart", an API error response, an error page). Mark that failure, run step 3 (`callsign generate --json`), then show the code **and** a per-occurrence reference next to the message: `return reportFailure("Error adding item to cart", "APP-1A2B3C4D", e)`, where the helper builds `"... (code APP-1A2B3C4D, ref <createIncidentId()>)"`. The code is the same every time; the reference is new every time.

- Check that the message is actually **visible** to a person (a screen-reader-only element is not).
- Log only the code, the reference and the kind of failure: never log the raw error by default, because its message, query or cause can hold tokens or personal data; send the error itself to the project's error tracker, which scrubs it.
- Never put internal detail in what the user sees.
- Do **not** code validation messages ("Please enter a valid email") or normal business outcomes ("Item not found in cart" when the item was removed): they are answers, not failures.
- Keep the code string in the same function as its mark: when a copy gets a new code, `generate --fix-duplicates` updates the string there only if that is unambiguous, and otherwise reports "Shown code not updated" for you to fix by hand.
- Write the mark as `// callsign:failure[user-facing] <label>` (or `[internal]` for a failure that is only logged); then `callsign exposure` reports, from source only, whether the code is written in its function. It never proves a person sees it, and it covers failure annotations only.
- Failure annotations need Callsign 0.6.0 or newer: on 0.5.0 or older do not add them, and never delete or regenerate the registry to get past its "upgrade Callsign" message. A worked example is in [`examples/commerce-reference`](https://github.com/EvanGribar/Callsign/tree/main/examples/commerce-reference).

## Reviewing many candidates (`callsign annotate`)

Run `callsign annotate --plan`. It writes `.callsign/annotation-plan.json` and changes no source. Read each entry's `snippet`, `reasons` and `guarded` call, and the code around it, then set `decision` to `"accept"` only when a person would need to act on that failure (a real dependency failed and the code carried on). Otherwise set `"reject"` with a short `note`. Optionally set `intent` to `"user-facing"` or `"internal"` and edit `label` to say what failed. Use `"pending"` for anything you cannot judge, and tell the user about those. Then `callsign annotate --apply --dry-run` previews, `callsign annotate --apply` adds the comments, and step 3 (`callsign generate --json`) assigns the codes. Never edit `fileHash`, `file` or `line`.
