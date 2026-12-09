# Callsign lifecycle reference app

**In short:** a small store API plus one automated test that walks through the whole life of an
error code, from installing Callsign to fixing a production bug in a new release. It needs no
Sentry account and no hosting: "production" and "Sentry" are simulated on your machine, so it runs
the same way for everyone, offline.

```bash
pnpm install
pnpm lifecycle:e2e     # builds Callsign, then runs the eight steps below (about 5 seconds)
```

The app is in [`app/`](app): a plain Node HTTP server with orders, payments and refunds, and a
planted bug (every test card starting with `4000` is treated as a payment-provider outage). The test
in [`test/lifecycle.test.mjs`](test/lifecycle.test.mjs) copies it to a temporary git repository, so
nothing in this folder changes.

## The eight steps

| # | Step | What the test does and asserts |
|---|---|---|
| 1 | Install and configure | Runs `callsign setup --namespace STORE` on a project that has no codes: it creates the config, the GitHub workflow (the [Callsign action](../../docs/github-action.md)) and the agent notes in `AGENTS.md`. |
| 2 | Generate persistent identifiers | All six throw sites get a `STORE-XXXXXXXX` code, written into the source and the registry. `check` passes. |
| 3 | Enforce in GitHub Actions | A pull request adds an error with no code. The commands the Action runs, `check --changed origin/main` and `diff origin/main`, fail, then pass once `generate` has run, and the diff lists the new code. |
| 4 | Create a release manifest | `callsign manifest --release 1.0.0` records every code with its file and line, and the commit. The release is tagged `v1.0.0`. |
| 5 | Deploy | The tagged source is exported into its own folder and started as a separate process (a stand-in for your host). |
| 6 | Capture a production error | A request hits the bug. The customer gets an [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) response with the code and an incident id, and never the internal message. The app reports to a local Sentry stand-in, and the event carries the `callsign.code` tag from the existing [`sentryIntegration()`](../../docs/runtime.md). An error Callsign never registered (a malformed JSON body) is reported with no invented code. |
| 7 | Resolve against the deployed version | Taking only the event's release and code, `callsign inspect <code> --manifest 1.0.0` returns the exact file and line, and the test confirms that line in `git show v1.0.0:…` contains the code and the throw. |
| 8 | Fix and release an update | The fix adds validation, so the throw moves to a later line and one new error appears. The code stays the same. The new error is caught by the PR check until it has a code, `diff` shows exactly one added code, `1.0.1` is released and deployed, the failing request now succeeds, and no new event reaches Sentry. The report from 1.0.0 still resolves to 1.0.0's line, while `1.0.1` resolves to the new one. |

## What is simulated

| Real world | Here |
|---|---|
| GitHub and a pull request | A local bare git repository. The test runs the same commands the Action runs (`check --changed`, `diff`); the Action itself runs against [`examples/nextjs-app`](../nextjs-app) in this repository's CI. |
| A hosting platform | One folder per release, exported with `git archive` from the release tag, each run as its own Node process. |
| Sentry | [`app/src/local-sentry.js`](app/src/local-sentry.js), which has the same `init` and `captureException` calls and the same integration hook as `@sentry/node`, and posts events to a local server. In a real app, import `@sentry/node` instead; nothing else changes. |
| Installing the packages | The runtime is linked from this repository's build. See [Install and upgrade](../../docs/install.md) for the real install, which the release verification scripts cover. |

This uses only the Sentry support that already exists. Other monitoring integrations are not part of it.
