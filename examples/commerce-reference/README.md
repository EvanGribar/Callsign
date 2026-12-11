# Commerce reference run

**In short:** this runs Callsign on a real application, the Vercel Commerce storefront (Next.js),
and checks six things about one failure a shopper actually sees: "Error adding item to cart".
It is found, gets a stable code, shows that code safely, resolves to its source, keeps its code
when the code moves, and a copy-pasted version gets its own code. Everything is checked by a
script, and what each step costs is measured.

```bash
pnpm build
node examples/commerce-reference/verify.mjs          # about 15 seconds, needs network and pnpm
node examples/commerce-reference/verify.mjs --write  # also refreshes RESULTS.md
```

The application is cloned at one pinned commit (`f7521d5`, the archived upstream). Nothing in
this repository is a copy of it.

## What happens

| # | Step | Result |
|---|---|---|
| 1 | `callsign scan --failures` | The three `catch` blocks in the cart actions, which return a message to the shopper, are reportable failures. The validation message ("Item not found in cart", which is not in a `catch`) is not listed |
| 2 | `annotate --plan`, accept, `annotate --apply --write`, `generate` | Each of the three failures gets its own code, kept in a comment next to it |
| 3 | The display edit (a small helper in the app, written by the agent in real use) | The shopper sees `Error adding item to cart (code SHOP-XXXXXXXX, ref 01M9...)`. The code is the same every time, the reference is new every time, and the error's own message, query and address never reach the shopper. The server log has the code, the reference and the real error. A test proves each of these |
| 4 | `callsign inspect`, `callsign context` | The code leads to the file, function and surrounding code |
| 5 | Move the file, rename the function, reword the message | The same code now points at the new place, `generate` records it with no hand edit, and the shopper still sees the same code |
| 6 | Copy-paste the failing function | `check` catches the duplicate, `generate --fix-duplicates` gives the copy a new code in its comment **and** in the message it shows |

## What it does not do

- It does not make the app's other errors visible. The storefront's Shopify layer throws plain
  objects, not errors, so those failures get no code, and the generic error page ("Oh no!") does
  not show one. Callsign leaves unprovable throws alone and says so.
- The display edit is not automatic. Callsign assigns and maintains the code; an agent (or a person)
  still has to put it in the message. The skill tells agents to do this, and nothing yet verifies
  that a mark's code is actually shown anywhere.
- It is one application and one failure type (a server action that returns a message). It says
  nothing about other frameworks, and nothing about whether the code makes debugging faster.

See [`RESULTS.md`](RESULTS.md) for timings and the overhead comparison, and
[Failure annotations](../../docs/failure-annotations.md) for the recipe.
