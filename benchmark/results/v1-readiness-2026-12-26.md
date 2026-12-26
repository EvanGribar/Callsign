# 1.0 readiness: published packages and speed (December 26, 2026)

**In short:** before 1.0, Callsign was run on 64 published packages. That found five bugs that wrote
broken code or lost comments, all fixed in [#340](https://github.com/EvanGribar/Callsign/pull/340),
and four sharp edges that are now documented. Speed did not change, and profiling showed nothing
worth optimizing. No AI model was involved in any measurement here.

## Real packages

The sources came from npm (22 JavaScript or TypeScript packages), PyPI (10), the Go module proxy (8),
Maven Central (5 Java, 5 Kotlin) and RubyGems (14). On a copy of each: `init`, `generate`, parse the
changed files, `generate` again, move a third of the files that hold codes, `generate`, `eject`.

| Check | Result after the fixes |
|---|---|
| Codes assigned | 25,066 in 61 packages. Two have no error Callsign can code, and Django stops before writing anything (below) |
| Changed Python, Go, Java and Ruby files still parse | All |
| A second `generate` changes nothing | All |
| Codes kept when 1,623 files moved | All but one: a file renamed to `test_*.py`, which Callsign skips by default |
| `eject` restores the source | Yes. Python and Ruby short raises come back in their long form (`raise Foo, "x"` as `raise Foo.new("x")`), which means the same |
| Upgrade from 0.8.2 | 25,041 codes: none lost, 4 retired (all inside Ruby strings 0.8.2 had broken), 25 added |
| Upgrade from 0.6.0 | 24,843 codes: none lost, 2 retired (inside Ruby heredoc templates), 225 added |

**Not covered.** The Kotlin output was not compiled. No C# or PHP package was tried; those languages
have tests only. These are libraries read from package archives, not applications used by a team, so
this says nothing about how setup or daily use feels to people.

### What went wrong, and what was decided

| Finding | Severity | Outcome |
|---|---|---|
| Ruby and Python raises continued with `\` were rewritten into invalid code | Data loss | Fixed in #340 |
| Quotes inside string interpolation ended the string early (Ruby, Kotlin and others) | Data loss | Fixed in #340 |
| Ruby percent literals and multi-line messages made whole files be skipped | Bug | Fixed in #340 |
| `eject` deleted the comment after a Kotlin file's imports | Data loss | Fixed in #340 |
| `eject` left an extra blank line | Cosmetic | Fixed in #340 |
| One file that does not parse stops `generate` for the project (Django ships a template named `.js`) | Sharp edge | Kept: writing codes around a file Callsign cannot read could duplicate or retire them. The message names the file and says to exclude it |
| Codes older versions put inside Ruby heredoc templates are retired | Sharp edge | In the [upgrade guide](../../docs/install.md#upgrading-from-a-0x-release) |
| Older versions may have left broken Ruby strings behind | Sharp edge | In the upgrade guide |
| 2,758 places are reported as ambiguous rather than given a code | By design | Callsign only codes what it can prove is a new error |

No data-loss problem found this way is still open.

## Speed

Version 0.8.2 against the code with #340, one after the other on the same machine (4 cores, Linux,
Node 22.24.0). "Large" is 95,000 error locations in 10,000 files, run once. "Medium" is 9,500 in
1,000 files, median of 5.

| Step, single project | Medium: 0.8.2 | Medium: after | Large: 0.8.2 | Large: after |
|---|---:|---:|---:|---:|
| scan | 809 ms | 791 ms | 4.96 s | 5.01 s |
| generate (first run: assign every code) | 1.57 s | 1.50 s | 12.3 s | 10.8 s |
| check (everything coded) | 847 ms | 816 ms | 5.61 s | 5.05 s |
| generate (nothing to do) | 852 ms | 797 ms | 5.93 s | 5.24 s |
| check --changed (1% of files edited) | 943 ms | 994 ms | 5.83 s | 5.67 s |

The differences go both ways and are the size of the noise between runs. A CPU profile of `scan`, `check` and
`generate` on the medium project is flat: the largest single entry is garbage collection (about 9%), then
walking the syntax tree (6%), then loading modules and parsing. No change was made for speed.

`@callsign/runtime` did not change: all 14 bundle sizes are identical to 0.8.2 and within budget, it still has no dependencies, and
`identify` adds about 0.1 µs to creating and throwing an error in both.

Reproduce with `pnpm bench:cli-scale` and `pnpm bench:runtime`. The published reference reports are
[cli-scale](../cli-scale/results/report.md) and [runtime](../runtime/results/report.md).
