# Real-world compatibility benchmark

**In short:** Callsign is run on five well-known open-source projects (Next.js, Express, Hono, Fastify and Zod), pinned to exact release commits. For each one it measures how many errors Callsign finds, whether the code it writes is exactly the original plus the error codes, how long it takes, which patterns it can't handle yet, and whether the project's own test suite still passes after the codes are added.

The purpose-built fixtures in `packages/cli/test` show that each feature works. This benchmark shows how Callsign does on code nobody wrote for it.

## What is measured

| Measure | How |
|---|---|
| **Detection coverage** | Share of `throw` statements in shipped code (tests excluded) that contain an error location Callsign identifies. Rethrows (`catch (e) { throw e }`) and thrown variables count as not covered, so 100% is not expected. |
| **Transformation accuracy** | After `callsign generate`: every changed file must still parse; removing the added `identify(…, "CODE")` wrappers and the one added import must give back the original file byte for byte ("lossless"); `callsign check` must pass; and a second `generate` must change nothing. |
| **Execution time** | Wall-clock time of a scan, `generate` and `check` on the project. |
| **Unsupported patterns** | Every uncovered `throw`, sorted by cause (ambiguous, rethrow, thrown variable, unrecognized constructor or call, non-error value), plus the most common reasons Callsign gives for ambiguous locations. |
| **Existing tests** | The project's own test suite runs before and after instrumentation, with `@callsign/runtime` linked into its `node_modules`. Failures are compared by test name, so a test that already failed before is not blamed on Callsign. Hono's typecheck (`tsc`) also runs before and after. |

Count each throw once if it encloses at least one identified site. The site total includes
nested expressions and sites outside throws. Fastify has 89 covered throws out of 92 and
93 sites overall. Lossless files use changed files as the denominator. The old verifier
missed both the Next.js binding and the generated import line for `@callsign/runtime/next`.
Reversing only wrappers bound to a runtime export with an assigned code restores all
286 changed Next.js files in the LF run.

Use `pnpm bench:compat --crlf` for a separate Git checkout with core.autocrlf enabled.
The default uses false. Upstream attributes may override conversion. Give each mode its
own fresh cache when using `--cache`.

## Windows replication

[Raw counts and baseline failures](results/windows.json) use CLI f46f376 on Windows x64,
Node 24.13.0. Both checkout modes passed strict parsing, exact reversal, check and a
second dry run with zero edits in every project. Tests ran on the LF checkout.

| Project | Covered / throws | Sites | Lossless / changed in each run | Upstream tests | Failed before / after |
|---|---:|---:|---:|---:|---:|
| Next.js | 1034/1303 | 1077 | 286/286 | 56 | 0/0 |
| Express | 15/15 | 15 | 5/5 | 1261 | 0/0 |
| Hono | 129/162 | 130 | 45/45 | 5679 | 18/18 |
| Fastify | 89/92 | 93 | 15/15 | 2423 | 0/0 |
| Zod | 122/131 | 122 | 15/15 | 8323 | 11/11 |

No new named failures appeared. Both Hono typechecks passed. Fastify skipped six tests.
Failed suites can count as one failure even if they load no tests. See repos.json for
the setup and test commands. No full production builds were run. Only Next.js route
validation was tested because building the full monorepo needs SWC and Turbopack.
A preliminary Vitest run had 29 snapshot mismatches on both sides. The table uses
upstream Jest 29.7.0 with SWC and the unchanged validate-app-paths.test.ts instead.
Use an empty tools directory outside the checkout for this optional suite.

```sh
npm install --prefix ../next-tools --ignore-scripts jest@29.7.0 @swc/core@1.11.24 @swc/jest@0.2.38
pnpm bench:compat --repos nextjs --tests --next-unit --next-tools ../next-tools
```

## Run it

```sh
pnpm bench:compat                     # detection + transformation (clones ~100 MB, about a minute)
pnpm bench:compat --tests             # also installs each project and runs its tests (about 10 minutes)
pnpm bench:compat --tests --write     # save results/latest.json and the table below
pnpm bench:compat --repos hono,zod    # only some repositories
```

Clones are cached in `callsign-compat-lf/ or callsign-compat-crlf/` under the system temp folder (`/tmp` on Linux); `--cache <dir>` puts them elsewhere. Avoid a path with a dot folder in it (like `.cache`): Express's static-file tests refuse to serve files from dot paths, so they would fail. Every run puts the source back to the pinned commit when it finishes. On Windows use a Node distribution with npm alongside node.exe. The run exits with code 1 if any file is not lossless, `check` fails, a second run changes anything, or a test newly fails.

It is too heavy for every pull request, so CI runs it on demand and once a month (`.github/workflows/compat.yml`, "Real-world compatibility" in the Actions tab), with results in the job summary. The unit tests for the measuring code (`test/`) run in normal CI.

## Repositories

Pinned in [`repos.json`](repos.json) by tag and commit; a tag that moves fails the run. To add a project, add an entry with what to scan (`include`), how to install it (`setup`) and how to run its tests (`tests`, with a `vitest-json`, `mocha-json` or `node-tap` reporter).

- **Next.js** (`packages/next/src`, vendored `compiled/` code excluded): its tests need the full monorepo build (Rust SWC, Turbopack) and take hours, so only detection and transformation run.
- **Express** (`lib`, `index.js`): Mocha suite.
- **Hono** (`src`): Vitest `main` project, plus `tsc -p tsconfig.spec.json`.
- **Fastify** (`lib`, `fastify.js`): `borp` (node:test) suite.
- **Zod** (`packages/zod/src`): full Vitest run, including its type tests. Zod uses the `nub` package manager, which isn't on npm, so pnpm installs it and resolves the parts its lockfile lacks; dependency versions can drift slightly between runs.

## Latest results

<!-- compat:results:start -->
Run 2026-12-08 with Callsign 08f1d79-dirty (this change, before commit) on Node 22.23.5 (linux x64, 4 CPUs).

**Detection** (tests excluded)

| Repository | Version | Files | Lines | `throw` statements | Covered | Error locations identified | Ambiguous (reported, not changed) |
|---|---|--:|--:|--:|--:|--:|--:|
| Next.js | v16.5.1 | 1,381 | 244,483 | 1,303 | 78.7% | 1,068 | 24 |
| Express | v5.3.0 | 7 | 2,783 | 15 | 100% | 15 | 0 |
| Hono | v5.0.0 | 157 | 25,616 | 162 | 79.6% | 130 | 1 |
| Fastify | v5.12.8 | 33 | 9,656 | 92 | 96.7% | 93 | 0 |
| Zod | v4.6.7 | 134 | 38,595 | 131 | 93.1% | 122 | 2 |

**Transformation** (`generate`, then checks on the result)

| Repository | Wrapped | Files changed | Skipped | Files still parse | Lossless (undoing gives the original) | `check` passes | Second run changes | Scan | Generate | Check |
|---|--:|--:|--:|--:|--:|:-:|--:|--:|--:|--:|
| Next.js | 1,068 | 286 | 0 | 286/286 | 286/286 | yes | 0 | 2.29s | 3.1s | 2.02s |
| Express | 15 | 5 | 0 | 5/5 | 5/5 | yes | 0 | 0.03s | 0.03s | 0.04s |
| Hono | 130 | 45 | 0 | 45/45 | 45/45 | yes | 0 | 0.3s | 1.04s | 0.25s |
| Fastify | 93 | 15 | 0 | 15/15 | 15/15 | yes | 0 | 0.24s | 0.19s | 0.08s |
| Zod | 122 | 15 | 0 | 15/15 | 15/15 | yes | 0 | 0.49s | 0.85s | 0.39s |

**Existing tests after instrumentation**

| Repository | Tests | Failing before | Failing after | Newly failing | Typecheck before → after |
|---|--:|--:|--:|--:|---|
| Express | 1,261 | 0 | 0 | **0** | n/a |
| Hono | 5,679 | 5 | 5 | **0** | pass → pass |
| Fastify | 2,423 | 0 | 0 | **0** | n/a |
| Zod | 8,323 | 3 | 3 | **0** | n/a |
| Next.js | not run | | | | Next.js tests need the full monorepo build (Rust SWC, Turbopack) and take hours; detection and transformation only. |

**Unsupported patterns** (`throw` statements not covered, by cause)

| Repository | Not covered | Ambiguous | Rethrow from `catch` | Thrown variable | Unrecognized constructor | Unrecognized call | Non-error value | Other |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| Next.js | 278 | 18 | 183 | 76 | 0 | 0 | 0 | 1 |
| Express | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Hono | 33 | 0 | 13 | 20 | 0 | 0 | 0 | 0 |
| Fastify | 3 | 0 | 2 | 1 | 0 | 0 | 0 | 0 |
| Zod | 9 | 0 | 3 | 6 | 0 | 0 | 0 | 0 |

Most common reasons for ambiguous locations:

- Next.js: `…` does not return a new error from every `…` (10); `…` returns `…`, which is ambiguous (4); it is not a class declaration Callsign can follow (4)
- Hono: it is not a function Callsign recognizes as an error factory (1)
- Zod: the constructor is not a name or a property of a name (2)
<!-- compat:results:end -->

## Reading the results

- **Fastify's uncovered throws are mostly rethrows and thrown variables**, which are deliberately not error locations. Its error classes come from a factory in a package (`createError` from `@fastify/error`); Callsign now recognizes those, and the latest run covers 96.7% of Fastify's throws with none ambiguous.
- **Next.js and Hono's uncovered throws are mostly rethrows and thrown variables**, which are deliberately not error locations (the location is wherever the error was created).
- **"Failing before" tests fail without Callsign too.** Hono's 5 check the published build (`dist/`), and Zod's 3 tree-shaking files need `nub run build`. The benchmark doesn't build packages, so they fail in both runs and are not counted.
- **Found by this benchmark:** `generate` used to insert its import between the last import and a comment on the same line (Hono's `src/jsx/dom/render.ts`), moving the comment. Fixed in the same change that added the benchmark.
