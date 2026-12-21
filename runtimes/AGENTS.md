# Native Runtimes

Per-language Callsign runtime libraries (Python, Go, Java/Kotlin, .NET, PHP, Ruby).

## Test Commands (matching CI)
- Python: `python runtimes/python/tests/test_callsign.py`
- Go: `go vet ./... && go test ./...` (in `runtimes/go/callsign`)
- JVM: `mvn -B -q verify` (in `runtimes/jvm`)
- .NET: `dotnet test runtimes/dotnet/test/Callsign.Runtime.Tests`
- PHP: `php runtimes/php/tests/run.php`
- Ruby: `ruby runtimes/ruby/test/test_callsign.rb`
- End-to-end for a single runtime (matching CI matrix): `pnpm build && node scripts/languages-e2e.mjs --require-all <lang>` (where `<lang>` is `python`, `go`, `java kotlin`, `csharp`, `php`, or `ruby`)
- End-to-end across all languages: `pnpm build && node scripts/languages-e2e.mjs --require-all`

## Rules
- Keep Python version in `runtimes/python/pyproject.toml` and `runtimes/python/src/callsign/__init__.py` aligned with the root `package.json` version (`scripts/check-plugins.mjs` checks this).
- Never leak internal error messages or stack traces in user-facing response helpers.
- Release packages (PHP zip, Ruby gem, JVM jar + pom, NuGet package) are built by `scripts/native-packages.mjs` from these directories, never from a published registry. Keep `runtimes/php/composer.json`, `runtimes/ruby/callsign-runtime.gemspec`, `runtimes/jvm/pom.xml` and the `.csproj` metadata accurate, and check a change with `pnpm pack:release && node scripts/verify-native-packages.mjs release`.
