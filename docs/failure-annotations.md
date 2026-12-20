# Failure annotations

**In short:** You (or your coding agent) can mark a place where an actionable failure happens by
writing a comment, `// callsign:failure`, next to it. `callsign generate` writes a permanent code
into the comment, and that code then lives like an error code: it survives moves and refactors,
is never reused, is retired when the comment is removed, and appears in release manifests. It
needs no detector, adds no runtime code, and changes nothing about how your program behaves.

## When to use it

Callsign gives codes to errors it can see being created (`throw new Error(...)`). Many real
failures never throw: a `catch` that returns a default, a failed request that is only logged, a
5xx response. [`scan --failures`](failure-candidates.md) lists the ones it can spot, and it
misses others. Marking is how a person or an agent says "this place is a failure site" directly,
whether or not the detector noticed it. The detector never writes a mark for you.

You do not need to mark anything harmless (an optional prefetch, a parse that is allowed to fail).
Nothing requires a mark, and `check` never asks for one.

## How to mark a site

```ts
async function syncInvoices() {
  try {
    await stripe.invoices.list();
  } catch (err) {
    // callsign:failure Invoice sync could not reach Stripe
    log.error("Invoice sync failed", err);
    return [];
  }
}
```

Then run `callsign generate`. The comment becomes:

```ts
    // callsign:failure APP-1A2B3C4D Invoice sync could not reach Stripe
```

Put the code in your log line, alert or error message if you want to find the failure later:
`log.error("APP-1A2B3C4D Invoice sync failed", err)`. `callsign inspect APP-1A2B3C4D` and
`inspect --manifest` then tell you where that failure site is, and was at each release.

Rules:

- The comment must start with `callsign:failure` (a `//` comment, or `/* ... */`). Prose that only
  mentions it is ignored. Only the first line of a comment counts.
- The words after the code are the **label**. They are stored in the registry, so keep them short
  and specific; they tell two marks in one function apart. A label is optional. Editing the label
  never changes the code.
- Put the comment inside the function that fails (usually in the `catch` or just above the failing
  call). The registry records the enclosing function name, not a line number.
- Never write or edit the code by hand. `generate` mints it. Copying a marked block gives a
  duplicate: `check` reports it and `generate --fix-duplicates` gives the copy its own code.
- To stop tracking a failure site, delete the comment. The code is retired, never reused.

## Who should see the code: intent

A mark can say whether its code is meant to be shown to people:

```ts
// callsign:failure[user-facing] SHOP-8681E9C0 Add to cart failed   (a person is meant to see the code)
// callsign:failure[internal] SHOP-1A2B3C4D Retry queue is full     (logs and tools only)
// callsign:failure SHOP-9F8E7D6C Invoice sync failed               (unspecified: nothing stated)
```

The bracket comes right after `callsign:failure`, before the code. Only `[user-facing]` and
`[internal]` are intent. A misspelled one such as `[internl]` is **not** silently treated as intent:
the mark counts as `unspecified` and `callsign exposure` (and `doctor`) report a non-blocking
`invalid-intent` note naming it. A mark without a bracket is `unspecified`, so existing marks keep working. `generate` writes the
code after the bracket. Intent lives in the source comment only; it is not stored in the registry,
so no file format changed.

**Older versions.** Failure annotations need Callsign **0.6.0 or newer**. Releases up to 0.5.0 do
not know them, and fail safe: they ignore a mark that has no code yet, and they refuse a project
whose registry holds a failure site (`schemaVersion 2`, "upgrade Callsign"), changing nothing. This
is tested on every change against the published 0.5.0 (`scripts/verify-upgrade.mjs`), together
with the other direction: upgrading a project keeps every code it already has. Never delete or
regenerate the registry to get around that message; upgrade Callsign instead. (Builds taken from
`main` between the annotation work and 0.6.0 are not releases: do not run them on a real project.)

Intent only changes how a missing code is described by [`callsign exposure`](cli.md#exposure): an
`[internal]` failure with no code in its message is fine, a `[user-facing]` one is a warning.
It never makes anything fail.

## Checking that the code is still shown

`callsign exposure` checks, in source only, whether each mark's code is written in its own
function, and reports ambiguity instead of guessing. It covers **failure annotations only**, not
every error Callsign manages, and it cannot prove that a person sees a code (a hidden element, a
condition or a build step is invisible to it). Every result says `visibility: "unverified"`.
`exposure` exits `1` (`ok: false`) on stale-reference violations or parse errors, while warnings
(`not-referenced` on `[user-facing]` marks), `info` findings, and `invalid-intent` diagnostics
remain non-blocking (exit `0`, `ok: true`). See [`exposure`](cli.md#exposure).

## Showing the code to the person who sees the failure

A code only helps if it reaches the person who reports the failure. Callsign does **not** do this
step for you and does not yet check that it was done: an agent or a person has to put the code in
the message. When the failing place shows a message to a user, put the **code** and a **reference**
next to it:

```ts
} catch (e) {
  // callsign:failure SHOP-8681E9C0 addItem: addToCart failed and the user sees a message
  return reportFailure("Error adding item to cart", "SHOP-8681E9C0", e);
}
```

where `reportFailure` (about ten lines in your own app) makes the message
`Error adding item to cart (code SHOP-8681E9C0, ref 01M98Y1JXQXC2Y72EZ8C)`:

| | What it is | Changes |
|---|---|---|
| **Code** | Names the failure: this place in your software | Never. It survives moves, renames and rewording |
| **Reference** (incident id, `createIncidentId()`) | Names this one occurrence | Every time |

- **Make sure the message is visible.** In the Commerce reference app the message sat in a
  screen-reader-only element, so a sighted shopper would have seen nothing. That needed a separate edit.
- **Do not log the raw error by default.** An error's message, query or cause can hold tokens,
  addresses or personal data. Log the code, the reference and the kind of failure, and send the
  error itself to an error tracker that scrubs and restricts data. (`withCallsign`'s default log
  line does include the error; replace it with `onError` if your errors can carry secrets.)
- **Never put internal detail in what the user sees.**
- **Do not code validation messages** (`"Please enter a valid email"`) **or normal business
  outcomes** (`"Item not found in cart"`): they answer the user's input; they are not a failure of
  the software.

Keep the code string in the same function as its mark. When a copy of the function gets a new code
(`generate --fix-duplicates`), Callsign updates that string too, but only when it is unambiguous:
exact matches inside strings and templates of the innermost function around the mark. If the function
holds several marks, or the code appears inside a nested function, nothing is rewritten and
`generate` reports "Shown code not updated" so you can fix it by hand.

The [`examples/commerce-reference`](../examples/commerce-reference/README.md) run does all of this on
the Vercel Commerce storefront and tests it in a browser.

## What it changes in your files

- Source: only the comment text gains the code.
- Registry (`.callsign/errors.json`): the entry has `type: "failure-site"`, `kind: "annotation"`,
  your label as `message`. The first mark moves the registry to `schemaVersion` 2; before that,
  and for projects that never mark anything, the file is byte-identical to before.
- Manifests get the same `type`; `diff`, `recover`, `check --base` and `list` handle these entries
  like any other code.

Older Callsign releases refuse a version 2 registry with "written by a newer Callsign: upgrade"
instead of misreading it. Once a registry is version 2 it is never downgraded, even if every
failure site is later retired, so no history is lost.

## Why a comment, and why a `type` field

A comment adds no import, no function call and no runtime cost, works in any file the scanner
reads, and cannot change behavior. The registry field (rather than a reserved prefix on `kind`)
fails closed with older tools. The reasoning, with measurements, is in
[failure-sites-design.md](failure-sites-design.md).

## Marking after review: `callsign annotate` (experimental, opt-in)

**Experimental.** It is opt-in and nothing runs it for you. How accurate an agent's accept/reject decisions are has **not been measured**: the detector's own candidates are about 60% right for catch blocks, and review may or may not improve on that. Treat the accepted list as something a person can skim, not as verified.

When there are many candidates, `callsign annotate --plan` writes a review file
(`.callsign/annotation-plan.json`) listing the primary candidates with the code around each, and
reports any already-marked, experimental, or unsupported sites omitted from the plan. It
changes no source. For every entry, you or your agent set `decision` to `accept` or `reject`
(reasons go in `note`), may set `intent` to `"user-facing"`, `"internal"`, or `"unspecified"`
(default `"unspecified"`), and may edit `label`. Then `callsign annotate --apply --dry-run` previews
what it would add, and `callsign annotate --apply` adds one `// callsign:failure <label>` comment
(with `[user-facing]` or `[internal]` when `intent` is set) per accepted entry, inside the `catch`
handler or above the statement (`--write` is accepted as a deprecated no-op alias). `--apply` exits
`1` (`ok: false`) if any accepted entry is skipped. `callsign generate` then assigns the codes, and
`callsign exposure` checks code references.

Safety: only accepted entries are written; only comments are added, never code; a file that
changed since the plan was made is skipped; the result is re-parsed to confirm each new comment is a
valid mark; paths outside the project are refused; labels are cleaned to one line. A decision belongs to the code it was made about: if the `try` statement or statement changed, `--plan` resets it to pending with a note. Rejected
entries are remembered while their code is unchanged. A site that already has a mark (inside it or directly above it) is skipped. Comments that configure the next line (`@ts-expect-error`, `eslint-disable-next-line`, `prettier-ignore`, ...) stay attached to their line: the new comment goes above them, and `--apply` checks that the code and every such directive are unchanged. Expected outcomes, secondary candidates and
the experimental failed-request pattern are not offered. Workspace roots: run it in one package
(`--cwd <package>`).

## Not included

No marking without an explicit accept, no CI rule that requires marks, and no runtime helper. A failure candidate
reported by `scan --failures` stays a suggestion until someone marks it.
