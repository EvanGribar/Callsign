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

### Python and Go (one command, no `package.json` required)

You do not need npm or a `package.json` in your Python or Go repository (Node.js ^22.18.0 or >=24.11.0 is only
needed on the machine to run the installer and the local CLI). From the project root:

```bash
curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign-install.mjs
node callsign-install.mjs
rm callsign-install.mjs
```

The installer verifies every download by SHA-256, installs `@callsign-dev/cli` into `.callsign/cli/`
(leaving your repository root free of `package.json` and `node_modules/`), wires the runtime
library for Python or Go, and runs `callsign setup` (deriving the namespace from `pyproject.toml`
or `go.mod`, assigning codes, adding the GitHub Action, and writing `AGENTS.md` with
`node .callsign/cli/callsign.js`).

To install the runtime library by hand:

- **Python:** install the wheel attached to the GitHub release (no repository clone or build step),
  or pass `--vendor-python` to `callsign-install.mjs` to copy `callsign/__init__.py` directly into
  the repository:

  ```bash
  pip install https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign_runtime-1.0.2-py3-none-any.whl
  ```

  In `pyproject.toml` or `requirements.txt`, use PEP 508 direct URL syntax:
  `"callsign-runtime @ https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign_runtime-1.0.2-py3-none-any.whl"`.

- **Go:** require the Go submodule directly from GitHub:

  ```bash
  go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v1.0.2
  ```

### Configuration and language discovery

`callsign init` looks at the project and writes an `include` for the languages it finds. A
native language is included when its manifest is present (`pyproject.toml`, `go.mod`, `pom.xml`,
`build.gradle(.kts)`, `*.csproj`, `composer.json`, `Gemfile`, ...) or when it is the language with the most files. A language read only for annotations is
included when it has the most files, when its manifest is present (`Cargo.toml`, `Package.swift`,
`build.sbt`, `mix.exs`, `pubspec.yaml`), or when no native language was found. It prints what it found:

```text
Languages:
  ✓ Python: 41 files, errors get codes
  - Rust: 3 files, callsign:failure marks (not covered: annotations only; add its glob to "include" to register callsign:failure marks in Rust)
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

In **Python and Go** an error held in a variable is followed to where it was created
(`err = ValueError("x")` ... `raise err`, `err := fmt.Errorf("x")` ... `return err`), and the code is
written there. That happens only when the function binds the name exactly once, by a plain
assignment or declaration. A parameter, a second assignment, a loop or `except` binding, unpacking,
Go's `&err` or a shared module or package value leaves it alone. Java, Kotlin, C#, PHP and Ruby do
not follow variables yet.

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
`@callsign-dev/runtime`: identify an error, read its code (directly or through its causes and
multi-error containers), make an incident ID, build RFC 9457 problem details and log attributes.
Codes are attached without changing the error's type, message or stack. All runtimes ignore empty
string codes without locking the error, enforce first-code-wins for non-empty codes, bound
traversal to depth 10 with cycle protection, and are verified against the shared conformance
vectors in `spec/conformance/runtime-contract.json`.

| Language | Read the code | Through causes and multi-error containers |
|---|---|---|
| Python | `get_error_code(err)` | `find_error_code(err)` follows `__cause__`, unsuppressed `__context__`, and `BaseExceptionGroup.exceptions` |
| Go | `callsign.GetErrorCode(err)` | `callsign.FindErrorCode(err)` follows `Unwrap() error` and `Unwrap() []error` (joined errors); works with `errors.Is` and `errors.As` |
| Java, Kotlin | `Callsign.getErrorCode(e)` | `Callsign.findErrorCode(e)` follows `getCause()` |
| C# | `Callsign.GetErrorCode(e)` | `Callsign.FindErrorCode(e)` follows `InnerException` and `AggregateException.InnerExceptions` |
| PHP | `\Callsign\get_error_code($e)` | `\Callsign\find_error_code($e)` follows `getPrevious()` |
| Ruby | `Callsign.get_error_code(e)` | `Callsign.find_error_code(e)` follows `cause` |

## Installing the runtime libraries

Releases from 0.8.0 on attach a package for each native runtime (the PHP, Ruby, JVM and NuGet files
below do not exist in earlier releases, so their URLs only work from 0.8.0), checked against `SHA256SUMS` and covered
by the release's build provenance attestation. All of them have the same version as the CLI, so
install the release that matches the CLI you run (`callsign --version`). Nothing is published to
npm, PyPI, Maven Central, NuGet.org, Packagist or RubyGems.

| Language | Release file | Install |
|---|---|---|
| Python | `callsign_runtime-1.0.2-py3-none-any.whl` | `pip install <url>` (above) |
| Go | tag `runtimes/go/callsign/v1.0.2` | `go get ...@v1.0.2` (above) |
| Java, Kotlin | `callsign-runtime-jvm-1.0.2.jar` and `.pom` | see below |
| C# | `Callsign.Runtime.1.0.2.nupkg` | see below |
| PHP | `callsign-runtime-php-1.0.2.zip` | see below |
| Ruby | `callsign-runtime-1.0.2.gem` | see below |

Download the file first (`curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/<file>`),
then:

- **Java and Kotlin** (one jar for both, compiled for Java 8). Install it into your local Maven
  repository, then depend on it as `io.github.evangribar:callsign-runtime:1.0.2`:

  ```bash
  mvn install:install-file -Dfile=callsign-runtime-jvm-1.0.2.jar -DpomFile=callsign-runtime-jvm-1.0.2.pom
  ```

  Without Maven, put the jar on the classpath (`javac -cp callsign-runtime-jvm-1.0.2.jar ...`, or a
  Gradle `files("libs/callsign-runtime-jvm-1.0.2.jar")` dependency).

- **C#** (`netstandard2.0`). Put the `.nupkg` in a folder and add that folder as a NuGet source:

  ```bash
  dotnet nuget add source ./callsign-packages --name callsign
  dotnet add package Callsign.Runtime --version 1.0.2
  ```

- **PHP** (8.0 or later). Declare the zip as a Composer `package` repository in `composer.json`,
  using the full release URL (or a local path) as `dist.url`:

  ```json
  {
    "repositories": [{
      "type": "package",
      "package": {
        "name": "callsign/runtime",
        "version": "1.0.2",
        "dist": { "url": "https://github.com/EvanGribar/Callsign/releases/download/v1.0.2/callsign-runtime-php-1.0.2.zip", "type": "zip" },
        "autoload": { "files": ["src/callsign.php"] }
      }
    }],
    "require": { "callsign/runtime": "1.0.2" }
  }
  ```

- **Ruby** (2.7 or later):

  ```bash
  gem install --local callsign-runtime-1.0.2.gem
  ```

Each package is built from `runtimes/` by `pnpm pack:release` (`scripts/native-packages.mjs`). The
PHP zip and the gem are built by Node alone and are byte-for-byte reproducible; the jar needs a JDK
(`javac --release 8`) and the NuGet package needs the .NET SDK, so a tagged release refuses to build
without them. `scripts/verify-native-packages.mjs release` installs each package with its real
package manager and checks that it carries a code, and the release workflow runs it. To build from a
checkout instead, use the commands in [`runtimes/AGENTS.md`](../runtimes/AGENTS.md) or copy the
single source file; [`runtimes/examples`](../runtimes/examples) shows each library wired up.

## How it is tested

`scripts/languages-e2e.mjs` copies each example project, runs `check` (it must fail: codes are
missing), `generate`, `check` again (it must pass) and `generate` once more (it must change
nothing), then compiles and runs the program with the real toolchain and confirms that each error
carries the code the registry recorded. CI runs each runtime library's own tests, conformance checks, and end-to-end
script across Linux, macOS, and Windows (Kotlin runs on `ubuntu-latest`, where `kotlinc` ships
pre-installed on the runner image; the other six native runtimes are required on all three OSes).

`scripts/test/install-template.test.mjs` also runs `callsign-install.mjs` end-to-end offline
against clean Python (with `--vendor-python`) and Go fixture repositories served from a local
HTTP server, verifying SHA-256 checks (and fail-closed rejection on mismatch), `.callsign/cli/`
installation without adding `package.json` or `node_modules/` to the repository root, runtime
wiring, and initial `callsign setup`. Run it directly with
`node --test "scripts/test/install-template.test.mjs"` or as part of `pnpm verify`.
