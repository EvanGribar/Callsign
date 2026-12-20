# Languages

**In short:** Callsign works on any language in two ways. In **every** supported language you can
mark a failure with a `callsign:failure` comment and Callsign gives it a permanent code (the same
[failure annotations](failure-annotations.md) as in TypeScript). In **Python, Go, Java, Kotlin, C#,
PHP and Ruby** it also finds the errors your code raises, gives each one a code and writes the
wrapper that carries the code at run time, just as it does for JavaScript and TypeScript. One
registry, one `check`, one `inspect` cover every language in the project.

## Levels of support

| Level | Languages | What Callsign does |
|---|---|---|
| Full (Babel) | JavaScript, TypeScript, JSX, TSX | Everything in the rest of these docs |
| Native | Python, Go, Java, Kotlin, C#, PHP, Ruby | Finds raise sites, writes `identify` wrappers and the import, checks them, carries codes at run time through a small runtime library |
| Annotations | Rust, Swift, C, C++, Objective-C, Scala, Groovy, Dart, Zig, Solidity, Protocol Buffers, F#, OCaml, Pascal, Haskell, Elm, PureScript, Lua, SQL, Ada, Elixir, Crystal, Nim, Julia, R, Perl, Raku, shell, PowerShell, Tcl, CoffeeScript, Erlang, Prolog, Clojure, Common Lisp/Emacs Lisp, Scheme, Fortran, Visual Basic, Gleam, V, Odin, HCL/Terraform, Vue, Svelte, Astro | `callsign:failure` marks and `callsign-ignore` in that language's comments |

Each language is read by a lexer that knows its comments and strings, so a `callsign:failure`
inside a string literal, or a `raise` inside a comment, is never touched.

The language-specific commands that rely on the TypeScript compiler (`scan --failures`,
`annotate`, `exposure`) stay JavaScript and TypeScript only; they report other files as
unsupported instead of guessing.

## Setting up

### Python and Go (no `package.json` required)

You do not need a `package.json` in your Python or Go repository (Node.js 22.12+ is only needed on
the machine to run `@callsign/cli`).

- **Python:** install `callsign-runtime` from PyPI with your Python package manager, then run the
  scoped CLI (`npx @callsign/cli setup`):

  ```bash
  pip install callsign-runtime
  # or: uv add callsign-runtime
  # or: poetry add callsign-runtime
  npx @callsign/cli setup
  ```

  In `pyproject.toml` or `requirements.txt`, declare `callsign-runtime` directly (no GitHub Release
  wheel URL needed). For air-gapped or pinned-artifact installs, you can still install the GitHub
  Release wheel directly or pass `--vendor-python` to `callsign-install.mjs`:

  ```bash
  pip install https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign_runtime-0.6.0-py3-none-any.whl
  ```

- **Go:** require the Go submodule directly from GitHub, then run `npx @callsign/cli setup`:

  ```bash
  go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v0.6.0
  npx @callsign/cli setup
  ```

- **Fallback one-command installer (verified GitHub Release artifacts):** to install `@callsign/cli`
  into `.callsign/cli/` (leaving your repository root free of `package.json` and `node_modules/`)
  and wire the Python wheel or Go module from SHA-256-verified GitHub Release assets:

  ```bash
  curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v0.6.0/callsign-install.mjs
  node callsign-install.mjs
  ```

### Configuration and language discovery

`callsign init` looks at the project and writes an `include` for the languages it finds. A
native language is included when its manifest is present (`pyproject.toml`, `go.mod`, `pom.xml`,
`build.gradle(.kts)`, `*.csproj`, `composer.json`, `Gemfile`, ...) or when it is the language with the most files. A language read only for annotations is
included when it has the most files or when no native language was found. It prints what it found:

```text
Languages:
  ✓ Python: 41 files, errors get codes
  ✓ Rust: 3 files, callsign:failure marks
```

To add a language by hand, add its extensions to `include` in `callsign.config.json`:

```json
{ "namespace": "APP", "include": ["src/**/*.{ts,tsx}", "app/**/*.py", "native/**/*.rs"] }
```

## Native languages

Callsign only rewrites an error it can prove is **created fresh** at that line (a constructor
call). Anything that might return an existing error, such as a helper function, is reported as
ambiguous and left alone, exactly as in TypeScript. Re-raising the error being handled is never
coded.

| Language | Gets a code | Written as | Runtime library |
|---|---|---|---|
| Python | `raise ValueError("...")`, `raise MyError(...)`, `raise MyError` | `raise identify(ValueError("..."), "APP-…")` | `callsign-runtime` (`from callsign import identify`) |
| Go | `return errors.New(...)`, `fmt.Errorf(...)`, `pkg/errors`, `cockroachdb/errors`, `panic(errors.New(...))` | `callsign.Identify(errors.New("..."), "APP-…")` | `github.com/EvanGribar/Callsign/runtimes/go/callsign` |
| Java | `throw new X(...)` | `throw Callsign.identify(new X(...), "APP-…")` | `io.github.evangribar:callsign-runtime` |
| Kotlin | `throw X(...)` where `X` is an exception class | `throw Callsign.identify(X(...), "APP-…")` | `io.github.evangribar:callsign-runtime` |
| C# | `throw new X(...)` | `throw Callsign.Identify(new X(...), "APP-…")` | `Callsign.Runtime` (namespace `CallsignRuntime`) |
| PHP | `throw new X(...)` | `throw \Callsign\identify(new X(...), 'APP-…')` | `callsign/runtime` |
| Ruby | `raise X, "..."`, `raise X.new(...)`, `raise "..."`, `fail ...` | `raise Callsign.identify(X.new("..."), "APP-…")` | `callsign-runtime` (`require "callsign"`) |

`generate` adds the import (Python `from callsign import identify`, Go's import block, Java and
Kotlin `import io.github.evangribar.callsign.Callsign`, C# `using CallsignRuntime;`, Ruby
`require "callsign"`) unless the file already has it, and picks another local name if the usual
one is taken.

The message is read from the first string argument, so `inspect` shows it. Interpolated messages
(`f"order {id}"`, `fmt.Errorf("order %d", id)`, `$"order {id}"`, `"order #{id}"`) become a
pattern such as `order ${…}`.

### Which names are exception classes

In Python, Kotlin and Ruby a call such as `NotFound(...)` looks like any other call. Callsign
treats it as a new error only when `NotFound` is a built-in exception, or a class declared in the
project whose bases lead to one. A class from a library is unknown: Callsign reports the site as
ambiguous and asks you to name it in `errorClasses`:

```json
{ "errorClasses": { "python": ["requests.HTTPError", "PermissionDenied"], "ruby": ["Faraday::Error"] } }
```

A name that a Python file imports from somewhere else (`from requests import ConnectionError`)
is not taken to be the built-in of the same name.

## Runtime libraries

Each library is small, has no dependencies and offers the same functions as
`@callsign/runtime`: identify an error, read its code (directly or through its causes), make an
incident ID, build RFC 9457 problem details and log attributes. Codes are attached without
changing the error's type, message or stack.

| Language | Read the code | Through causes |
|---|---|---|
| Python | `get_error_code(err)` | `find_error_code(err)` follows `__cause__` and `__context__` |
| Go | `callsign.GetErrorCode(err)` | `callsign.FindErrorCode(err)` follows `Unwrap()`, including joined errors; works with `errors.Is` and `errors.As` |
| Java, Kotlin | `Callsign.getErrorCode(e)` | `Callsign.findErrorCode(e)` follows `getCause()` |
| C# | `Callsign.GetErrorCode(e)` | `Callsign.FindErrorCode(e)` follows `InnerException` and `AggregateException` |
| PHP | `\Callsign\get_error_code($e)` | `\Callsign\find_error_code($e)` follows `getPrevious()` |
| Ruby | `Callsign.get_error_code(e)` | `Callsign.find_error_code(e)` follows `cause` |

Python installs from PyPI (`callsign-runtime`, with GitHub Release wheels as a fallback) and Go
installs via `go get` above;
the remaining five libraries live in [`runtimes/`](../runtimes) in this repository and are not yet
published to Maven Central, NuGet, Packagist or RubyGems. Depend on those from a checkout of this
repository (`mvn install` in `runtimes/jvm`, a `ProjectReference`, a Composer `path` repository,
`gem build`) or by copying the single source file into your project. The examples in
[`runtimes/examples`](../runtimes/examples) show each one wired up.

## How it is tested

`scripts/languages-e2e.mjs` copies each example project, runs `check` (it must fail: codes are
missing), `generate`, `check` again (it must pass) and `generate` once more (it must change
nothing), then compiles and runs the program with the real toolchain and confirms that each error
carries the code the registry recorded. CI runs it for all seven native languages, along with each
runtime library's own tests.
