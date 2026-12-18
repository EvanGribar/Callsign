# Callsign public demo

**In short:** one command plays the whole story. A shopper hits an error and sees a code.
An agent is handed that code, resolves it to the exact line, fixes the bug, and passes the
check. Months later the file moves, the function is renamed and the message is reworded —
and the same code still resolves to the same throw, and is still what the shopper sees.

```bash
pnpm demo                      # the three acts, auto-played (about 10 seconds, offline)
pnpm demo -- --step            # pause after Acts 1 and 2 with the shop open in your browser
pnpm demo -- --keep            # keep the demo workspace afterwards and explore it
pnpm demo -- --transcript out.txt
```

Needs this repo installed (`pnpm install`) and Node ≥ 22.12. The `demo` script builds
Callsign first. Nothing is changed in this repository: the demo copies
[`app/`](app) to a temporary workspace, works there, and deletes it afterwards (unless
`--keep`).

## The three acts

| Act | What you see | What proves it |
|---|---|---|
| **1 — a shopper pays, and it fails** | A real checkout request returns an RFC 9457 problem with a code and an incident id. The shopper sees only “Something went wrong” plus that code — never the internal message. In `--step` mode the shop's checkout page stays open so you can click Pay yourself. | The runner asserts the status, the code, the incident id, and that the internal message is absent from the response. |
| **2 — the agent is handed the code** | Given only the code from the shopper's screenshot, the agent runs `callsign inspect <code> --json`, opens the reported line, sees the bug (`card.startsWith("4000")` treats every 4000-range test card as a provider outage), applies the fix shown as a diff, watches `callsign check` fail on its new validation error, runs `generate`, and replays the shopper's card to success. | Every step is asserted against the real server and CLI, including: the inspector's line is the line that carries the code; the new error gets a different code; the shopper's card now succeeds; the outage-simulator card still fails with the original code. |
| **3 — the app changes, the code does not** | A routine refactor: `src/payments.js` → `src/billing/charge.js`, `charge()` → `processPayment()`, “Payment provider unavailable” → “Issuer gateway unavailable”, plus lines added above. Nobody touches the code inside `identify(...)`. | `generate` updates the registry entry in place (file, symbol, message) and `check` passes; a search for the old message finds nothing while `inspect <same code>` lands on the new line; replaying the failing card still shows the shopper the same code. |

## What is real, and what is a stand-in

- **Real:** the store API, the checkout HTTP requests, the browser checkout page, every
  Callsign command, the generated codes and registry, the fix, the refactor, and all 18
  checks the runner asserts live. If any of them stop being true, the demo exits non-zero.
- **Stand-in:** the agent. No model is called, so the demo runs offline and plays
  identically for everyone. The stand-in runs the same commands a coding agent runs
  (`inspect`, then `check`/`generate` before finishing, per the
  [agent skill](../../skills/callsign/SKILL.md)) and applies the one fix printed as a diff.
  In real use your agent does the reading and editing; Callsign hands it the exact line.
- **Simulated:** the payment provider (one test card simulates an outage, by design).

## What this demo does not show

- **No speed claim.** Whether a code makes debugging faster has been tested and not shown;
  see the [benchmark results](../../benchmark/README.md). This demo shows a code naming
  one line, and keeping that name through a fix and a refactor — nothing more.
- **No monitoring or release story.** Sentry tags, release manifests and old-version
  lookups are covered end to end by the [lifecycle example](../lifecycle/README.md).
- **No real coding agent.** For Claude Code, Codex or another agent resolving a code for
  real, see [Using Callsign with coding agents](../../docs/agents.md).

## Captured from a live run

Codes, ports and incident ids are minted fresh each run; this capture is from one real run
(`pnpm demo`), trimmed only at the setup lines:

```text
ACT 1 - A shopper pays, and it fails
  What the shopper sees:
    Something went wrong. Please try again later.
    Error code: STORE-505E0C7B (incident 01M9YHEKKQBVGK5TH13R)
  ok  the shopper sees a code and an incident id - never the internal message or a stack trace

ACT 2 - The agent is handed the code
  $ callsign inspect STORE-505E0C7B --json
  -> src/payments.js:16  in charge()  [Error] "Payment provider unavailable"
  ok  the code resolves to one exact place in the source
    ...
  $ callsign check --json
src/payments.js:10 missing-identifier
  ok  check fails as it should: the new error needs its own code
  ok  generate gave the new error STORE-DA64E31D (a different code, for a different error)
  ok  STORE-505E0C7B is still the same code, now at line 25 (the fix moved the line, not the code)
  ok  the shopper's card (4000000000000099) now succeeds: {"ok":true,"charge":{"id":"ch_0099_500"}}

ACT 3 - Three months later: the app changes, the code does not
  $ grep -r "Payment provider unavailable" src/
    (no matches - the wording the original report would have searched for no longer exists)
  $ callsign inspect STORE-505E0C7B --json
  -> src/billing/charge.js:28  in processPayment()  [Error] "Issuer gateway unavailable"
  ok  the same code resolves to the new file, function and wording
  ok  and the shopper still sees STORE-505E0C7B when that branch fires today

FINALE - one code, before and after
  STORE-505E0C7B
  Act 1   src/payments.js:16        charge()          "Payment provider unavailable"
  Act 3   src/billing/charge.js:28  processPayment()  "Issuer gateway unavailable"
Demo passed: 18 checks.
```

## Watch it as a film

The same three acts, recreated as product surfaces in React (checkout page, terminal, code
morphs) with Remotion + Remocn, are in
[`launch-video/`](../../launch-video/README.md#product-demo-film):
[out/Callsign-Product-Demo.mp4](../../launch-video/out/Callsign-Product-Demo.mp4) (48s, silent,
works muted). Rebuild there with `npm run product-demo`; `npm run product-demo:check` runs its
frame gate. The film uses this demo's captured live-run values; this terminal demo remains the
runnable ground truth.

## Keeping it honest

`pnpm demo:test` runs the demo as a subprocess and asserts the three acts and the single
surviving code appear in its output; CI runs both `pnpm demo` and `pnpm demo:test`, so the
story cannot quietly drift from what the product does.
