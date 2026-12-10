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
(`.callsign/annotation-plan.json`) listing the primary candidates with the code around each. It
changes no source. For every entry, you or your agent set `decision` to `accept` or `reject`
(reasons go in `note`) and may edit `label`. Then `callsign annotate --apply` shows what it would
add, and `--apply --write` adds one `// callsign:failure <label>` comment per accepted entry,
inside the `catch` handler or above the statement. `callsign generate` then assigns the codes.

Safety: only accepted entries are written; only comments are added, never code; a file that
changed since the plan was made is skipped; the result is re-parsed to confirm each new comment is a
valid mark; paths outside the project are refused; labels are cleaned to one line. A decision belongs to the code it was made about: if the `try` statement or statement changed, `--plan` resets it to pending with a note. Rejected
entries are remembered while their code is unchanged. A site that already has a mark (inside it or directly above it) is skipped. Comments that configure the next line (`@ts-expect-error`, `eslint-disable-next-line`, `prettier-ignore`, ...) stay attached to their line: the new comment goes above them, and `--apply` checks that the code and every such directive are unchanged. Expected outcomes, secondary candidates and
the experimental failed-request pattern are not offered. Workspace roots: run it in one package
(`--cwd <package>`).

## Not included

No marking without an explicit accept, no CI rule that requires marks, and no runtime helper. A failure candidate
reported by `scan --failures` stays a suggestion until someone marks it.
