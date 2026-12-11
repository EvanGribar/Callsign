# Commerce reference run

**In short:** this runs Callsign on a real application, the Vercel Commerce storefront (Next.js),
for one failure a shopper sees: "Error adding item to cart". A script checks that the failure is
found, gets a stable code, shows the code safely, resolves to its source, keeps its code when the
code moves, and that a copy-pasted version gets its own code. It also measures what each step costs.
It is one application and one kind of failure, and parts of it are done by hand or by a stand-in
for an agent, as listed below.

```bash
pnpm build
node examples/commerce-reference/verify.mjs          # about 2 minutes; needs network, pnpm, openssl and Chromium
node examples/commerce-reference/verify.mjs --write  # also refreshes RESULTS.md
```

The application is cloned at one pinned commit (`f7521d5`, the archived upstream); nothing in this
repository is a copy of it. Test dependencies are pinned (`vitest@5.1.2`, `playwright-core@1.63.0`).
The script fails on any non-zero exit code it does not expect. Chromium comes from the machine:
set `CALLSIGN_CHROMIUM` to its path, or install Playwright's (`npx playwright install chromium`).

## What happens

| # | Step | Result |
|---|---|---|
| 1 | `callsign scan --failures` | The three `catch` blocks in the cart server actions that return a message are reported as failures (low confidence: a returned string only suggests a person sees it). "Item not found in cart" is not in a `catch` and is not listed |
| 2 | `annotate --plan`, accept, `annotate --apply --write`, `generate` | Each of the three gets its own code, in a comment next to it. The "accept" decisions are made by the script; in real use an agent or a person decides |
| 3 | The display edit and a visibility edit | **Not done by Callsign.** A small helper and one edit per failure put the code and a reference in the message. The script makes these edits as a stand-in for an agent. The cart's message was in a screen-reader-only element, so a second edit makes it visible |
| 3a | Unit test (Vitest, Shopify mocked) | The action returns the message with a stable code and a new reference each time, nothing internal, and logs only identifiers and the kind of failure |
| 3b | **Browser test** (headless Chromium, `next dev`, stubbed Shopify over HTTPS) | The real `AddToCart` component, cart action and Shopify client run. Clicking the button shows the message, the code and a reference on the page, visibly. The page holds none of the token, store name, address or query that the stubbed Shopify error carried, and the log line for the failure holds none either. A second failure shows the same code and a different reference |
| 4 | `callsign inspect`, `callsign context` | The code leads to the file, function and surrounding code |
| 5 | Move the file, rename the function, reword the message | The same code points at the new place after `generate`, with no hand edit to the code, and the shopper still sees the same code. (The unit test is re-run; the browser test is not.) |
| 6 | Copy-paste the failing function | `check` catches the duplicate and `generate --fix-duplicates` gives the copy a new code in its comment and in the message |
| 7 | `callsign exposure` after deliberate breakages | Delete the shown code: reported `not-referenced`. Show another registered code instead: `ambiguous`, and `check` is unaffected. Show another failure's retired code: `ambiguous` (it may be a historical mapping), and strict `check` still passes. Show an older retired code that the registry records for this same failure: `stale-reference`, which `check` ignores by default and fails on only with `exposure: "strict"`. Code only in a nested function: `ambiguous`. Mark it `[internal]`: fine, and `generate` keeps the bracket and code. Every finding stays `visibility: unverified` |

## What it does not show

- **The tests are not an end-to-end test of a deployed store.** The browser test uses the real
  component and server code under `next dev`, but Shopify is a stub, the page is a minimal test
  page, and nothing runs against a production build.
- **Showing the code is not automatic.** Callsign assigns and maintains the code. `callsign exposure`
  checks only that the code is still *written* in the function's source. It cannot prove a person
  sees it, and it covers failure annotations, not every Callsign-managed error.
- **Other failures stay uncoded.** The storefront's Shopify layer throws plain objects, the generic
  error page shows no code, and the app's own `createCart` failure logs the raw error (the browser
  test prints a note about it). Callsign did not touch those paths.
- **The overhead comparison** with a hand-kept catalog in `RESULTS.md` is counted from this run's
  changes, not executed, and assumes careful maintenance.
- One application, one failure type, one framework. Nothing here says whether the code makes
  debugging faster.

See [`RESULTS.md`](RESULTS.md) for timings and the overhead table, and
[Failure annotations](../../docs/failure-annotations.md) for the recipe.
