# Changelog

All notable changes to Callsign are documented here. The project uses
[Semantic Versioning](https://semver.org/), and both packages share one version number.
After 0.1.0, [release-please](https://github.com/googleapis/release-please) writes the entries
from [Conventional Commits](https://www.conventionalcommits.org/) on `main`; see
[RELEASING.md](RELEASING.md).

## [0.7.0](https://github.com/EvanGribar/Callsign/compare/v0.6.0...v0.7.0) (2026-12-19)


### Features

* **cli:** identify fresh normalizer branches and resolve proven constructor choices ([48879a7](https://github.com/EvanGribar/Callsign/commit/48879a7b58d3ba1ff138996395d3cfea5ad947b3))
* **cli:** identify fresh normalizer branches without tagging rethrows ([c7686ba](https://github.com/EvanGribar/Callsign/commit/c7686baee70edab896ab732756aec4acfa6864ec))
* **install:** simplify Python and Go setup and release wheels ([#134](https://github.com/EvanGribar/Callsign/issues/134)) ([ad345de](https://github.com/EvanGribar/Callsign/commit/ad345de4ab12a9edd4de6ba3cb7891d6e3932793))


### Bug Fixes

* **action:** harden Node version, path containment, and step summary ([#147](https://github.com/EvanGribar/Callsign/issues/147), [#148](https://github.com/EvanGribar/Callsign/issues/148), [#149](https://github.com/EvanGribar/Callsign/issues/149)) ([#160](https://github.com/EvanGribar/Callsign/issues/160)) ([755cf6b](https://github.com/EvanGribar/Callsign/commit/755cf6b470833be8ea1d90b00c6b501dccaaefab))
* atomically replace CLI files and bound Action output ([01d14f2](https://github.com/EvanGribar/Callsign/commit/01d14f21f17902365a350b99d26fb36081a6037f))
* **bench:** isolate Git conversion and preserve scale failures on Windows ([81f77fd](https://github.com/EvanGribar/Callsign/commit/81f77fdc3bef1d50b524aebddafbfd45637fba72))
* **bench:** make both Windows 100k scale runs reliable ([a094ccc](https://github.com/EvanGribar/Callsign/commit/a094ccc44fa02a584c767cc28c12838e52acdd88))
* **cli:** harden boundary fs errors and config validation ([#153](https://github.com/EvanGribar/Callsign/issues/153), [#156](https://github.com/EvanGribar/Callsign/issues/156)) ([#163](https://github.com/EvanGribar/Callsign/issues/163)) ([3e64a00](https://github.com/EvanGribar/Callsign/commit/3e64a002e32f7749b76fe5721e20eaeceb7158aa))
* **cli:** reject namespace mismatch in generate and preserve registry $schema ([#151](https://github.com/EvanGribar/Callsign/issues/151), [#155](https://github.com/EvanGribar/Callsign/issues/155)) ([#164](https://github.com/EvanGribar/Callsign/issues/164)) ([e978c2d](https://github.com/EvanGribar/Callsign/commit/e978c2dd040e3b9bc84396b2d603aa1423c45478))
* **cli:** resolve historical excerpts from the project root ([#85](https://github.com/EvanGribar/Callsign/issues/85)) ([44000ac](https://github.com/EvanGribar/Callsign/commit/44000acb89e913020e06e1fa271e89188214c7e8))
* **cli:** return early on namespace mismatch and invalidate --changed on baseline edit ([#150](https://github.com/EvanGribar/Callsign/issues/150), [#152](https://github.com/EvanGribar/Callsign/issues/152)) ([#161](https://github.com/EvanGribar/Callsign/issues/161)) ([2a79706](https://github.com/EvanGribar/Callsign/commit/2a79706be6a67525614066434685421de3c07332))
* **compat:** resolve runtime bindings and verify exact line endings ([94610dc](https://github.com/EvanGribar/Callsign/commit/94610dc046ec8cf4a08baea95a35a3ba8977174f))
* **compat:** reverse a prefix-only import before a same-line expression ([5912eb5](https://github.com/EvanGribar/Callsign/commit/5912eb547e5313273890e54375dc7caa20db9525))
* **compat:** verify Next.js bindings and publish LF, CRLF and upstream results ([832f42f](https://github.com/EvanGribar/Callsign/commit/832f42f9e560a1fd779769f1b3c69567d18d4eba))
* **install:** install verified tarballs, pin URLs in lockfile; yarn workspace-root flag by version ([#115](https://github.com/EvanGribar/Callsign/issues/115)) ([#136](https://github.com/EvanGribar/Callsign/issues/136)) ([5023f27](https://github.com/EvanGribar/Callsign/commit/5023f27a4eab07770faf3f432080fee5a353c733))
* replace source and registry files atomically and bound action output ([dbd144e](https://github.com/EvanGribar/Callsign/commit/dbd144e0d000d510bd66c2386de00ff006ee76f7))
* **runtime:** reuse error.digest incident ID and validate problem.status ([#162](https://github.com/EvanGribar/Callsign/issues/162)) ([1363cd4](https://github.com/EvanGribar/Callsign/commit/1363cd46d40628f923d23d28a081dd325d9f467d))


### Performance Improvements

* **cli:** bound AST retention and share scans across check, exposure and doctor ([a3d9cfb](https://github.com/EvanGribar/Callsign/commit/a3d9cfb170e33bc00eb2355f52bb7cdbfb733bd7))
* **cli:** bound retained syntax trees and reuse doctor scan results ([64cc3ad](https://github.com/EvanGribar/Callsign/commit/64cc3ad2e157d5169b645a6812ba193a90c94916))
* **cli:** optimize AST analysis and concurrent scanning ([f46f376](https://github.com/EvanGribar/Callsign/commit/f46f37609cced66d192063106bc65c889f3af367))
* **cli:** optimize AST analysis and concurrent scanning ([48b0a1f](https://github.com/EvanGribar/Callsign/commit/48b0a1ff350cfc0d69908d222a4c5a17091ec88e))

## [0.6.0](https://github.com/EvanGribar/Callsign/compare/v0.5.0...v0.6.0) (2026-12-15)


### Features

* **action:** compare the registry with the base branch on pull requests ([#69](https://github.com/EvanGribar/Callsign/issues/69)) ([4f71286](https://github.com/EvanGribar/Callsign/commit/4f71286c7b5bf3b920e6494b50ff0fa86f693c75))
* add multi-language support (native codes for 7 languages, annotations for 45) ([#120](https://github.com/EvanGribar/Callsign/issues/120)) ([cb72cb5](https://github.com/EvanGribar/Callsign/commit/cb72cb5cc3bddfe55e309368fd122a4cd17df199))
* callsign context command and captureFailure for Sentry ([#76](https://github.com/EvanGribar/Callsign/issues/76)) ([386b97e](https://github.com/EvanGribar/Callsign/commit/386b97e68ba91c15eedd9d9b1819b6137550fa59))
* **cli:** check that failure codes are still written in source (`callsign exposure`) ([#87](https://github.com/EvanGribar/Callsign/issues/87)) ([e9d5de9](https://github.com/EvanGribar/Callsign/commit/e9d5de9ea97ff0916be9a824979ddfb8b139ed6f))
* **cli:** report failure candidates with scan --failures (report only) ([#71](https://github.com/EvanGribar/Callsign/issues/71)) ([0a71895](https://github.com/EvanGribar/Callsign/commit/0a71895907939f6ebd36bea87b4d654d47f0d28b))
* **cli:** reviewed failure annotations (annotate --plan/--apply) ([#75](https://github.com/EvanGribar/Callsign/issues/75)) ([887bdfe](https://github.com/EvanGribar/Callsign/commit/887bdfe3898d33849def568f0250eb76ea7d1986))
* codes that reach users, demonstrated on Vercel Commerce (scope reset) ([#86](https://github.com/EvanGribar/Callsign/issues/86)) ([6585aee](https://github.com/EvanGribar/Callsign/commit/6585aeeffcea934089afa3aa8e06177a3616da8a))
* error codes reach Next.js error pages (identify from @callsign/runtime/next, readErrorReport) ([#89](https://github.com/EvanGribar/Callsign/issues/89)) ([cc1c45b](https://github.com/EvanGribar/Callsign/commit/cc1c45b8bae912ba64ac536331c699e11e6e1eba))
* explicit failure annotations (// callsign:failure) ([#73](https://github.com/EvanGribar/Callsign/issues/73)) ([dc3d8dd](https://github.com/EvanGribar/Callsign/commit/dc3d8dd2cfa7f98c3c6056c7c3ee3841f6f06647))
* **failures:** lower-priority tier for surfaced failures, plus caveated human labels ([#72](https://github.com/EvanGribar/Callsign/issues/72)) ([94809d6](https://github.com/EvanGribar/Callsign/commit/94809d6e182be12e89d3bfe1c1f8963cab6ea5a3))
* resolve conditional constructors and pass-through wrappers; fix compat script bugs ([#127](https://github.com/EvanGribar/Callsign/issues/127)) ([bfb9daf](https://github.com/EvanGribar/Callsign/commit/bfb9daf525b76196d60d7a98d95e31a9f8d28462))


### Bug Fixes

* align spec schemas, runtime validators and docs (workspace envelopes, registry/manifest strictness) ([#125](https://github.com/EvanGribar/Callsign/issues/125)) ([2369e76](https://github.com/EvanGribar/Callsign/commit/2369e763eadcd5592b8d10eced59102226d8baef)), closes [#107](https://github.com/EvanGribar/Callsign/issues/107)
* CLI JSON error envelope, context --event errors, recover edge cases, canonical registry paths ([#133](https://github.com/EvanGribar/Callsign/issues/133)) ([2e8bc8a](https://github.com/EvanGribar/Callsign/commit/2e8bc8a23fb663a80edb7aab082ad9fd2148c672))
* close static-analysis gaps that made fresh error calls ambiguous ([#119](https://github.com/EvanGribar/Callsign/issues/119)) ([93f89d1](https://github.com/EvanGribar/Callsign/commit/93f89d1b2cf5d2c199edb73a565838f5f4797455)), closes [#94](https://github.com/EvanGribar/Callsign/issues/94)
* close the project-boundary bypass through dangling symlinks ([#110](https://github.com/EvanGribar/Callsign/issues/110)) ([8fa9a70](https://github.com/EvanGribar/Callsign/commit/8fa9a70974293f0d578122f10daaeed7ef365d1a)), closes [#91](https://github.com/EvanGribar/Callsign/issues/91)
* doctor framework/CI detection, setup reused codes, and workspace-root CLI commands ([#130](https://github.com/EvanGribar/Callsign/issues/130)) ([c3cd0b4](https://github.com/EvanGribar/Callsign/commit/c3cd0b4e14806a90d5badf720924a3c7abeea092)), closes [#100](https://github.com/EvanGribar/Callsign/issues/100)
* exposure symbols match the scan, JSX text counts as shown, strict check survives a bad registry ([#113](https://github.com/EvanGribar/Callsign/issues/113)) ([01d9ba6](https://github.com/EvanGribar/Callsign/commit/01d9ba6feed816f51dec50692e21e77240eb3538)), closes [#97](https://github.com/EvanGribar/Callsign/issues/97)
* generate keeps nested edits, unspaced failure marks, and reports --fix-reused correctly ([#116](https://github.com/EvanGribar/Callsign/issues/116)) ([e01efad](https://github.com/EvanGribar/Callsign/commit/e01efadcb8b7771d2677316c34d3b5d8c28f648c)), closes [#95](https://github.com/EvanGribar/Callsign/issues/95)
* GitHub Action comment token, per-folder comments, shallow checkouts, and release/CI gaps ([#131](https://github.com/EvanGribar/Callsign/issues/131)) ([6b70e8d](https://github.com/EvanGribar/Callsign/commit/6b70e8d4200be51b7aa5bbcb20b5c5ba21c46174)), closes [#106](https://github.com/EvanGribar/Callsign/issues/106)
* harden runtime core, problem details and Fastify adapter edge cases ([#121](https://github.com/EvanGribar/Callsign/issues/121)) ([63de2f1](https://github.com/EvanGribar/Callsign/commit/63de2f148cc39a4b6f2e35fa341d7aa40d3d2729))
* honor callsign-ignore and NextResponse in failure scan; make annotate plan/apply reliable ([#122](https://github.com/EvanGribar/Callsign/issues/122)) ([32765d7](https://github.com/EvanGribar/Callsign/commit/32765d7fc630ac37f6790c16c6eed8d5c2cf11d2)), closes [#98](https://github.com/EvanGribar/Callsign/issues/98)
* keep package errors working under tsconfig baseUrl, merge array extends, resolve bare "." and ".." ([#112](https://github.com/EvanGribar/Callsign/issues/112)) ([ba3d487](https://github.com/EvanGribar/Callsign/commit/ba3d487a427539f17b3f937ccec614442f3cd98b)), closes [#93](https://github.com/EvanGribar/Callsign/issues/93)
* keep the base branch's retired record when merging registry history ([#111](https://github.com/EvanGribar/Callsign/issues/111)) ([b32815d](https://github.com/EvanGribar/Callsign/commit/b32815d86e52bd9935533bb6f80d527f18909ebf)), closes [#92](https://github.com/EvanGribar/Callsign/issues/92)
* make the test suite and verification scripts pass on Windows (CRLF checkouts, GIT_EDITOR) ([#114](https://github.com/EvanGribar/Callsign/issues/114)) ([e333685](https://github.com/EvanGribar/Callsign/commit/e3336850bc2c3e76bd11061d657b30e7860c837d)), closes [#105](https://github.com/EvanGribar/Callsign/issues/105)
* Next.js 16 control digests, digest getters, client report validation, Sentry Scope captures ([#118](https://github.com/EvanGribar/Callsign/issues/118)) ([190e1eb](https://github.com/EvanGribar/Callsign/commit/190e1eb27794951bba73846d8c7934c9326e2f02))
* preserve late imports, normalize problem headers, and contain async logger rejections ([#90](https://github.com/EvanGribar/Callsign/issues/90)) ([8dc2cd1](https://github.com/EvanGribar/Callsign/commit/8dc2cd198d0034eb508ea8873a4b44a27b996c38))
* resolve nested-config workspace imports; harden pnpm-workspace parsing, gitignore ancestry and Next detection ([#123](https://github.com/EvanGribar/Callsign/issues/123)) ([613d8ae](https://github.com/EvanGribar/Callsign/commit/613d8aea450be510faf709c34f2bd39586822ae0)), closes [#99](https://github.com/EvanGribar/Callsign/issues/99)
* scan rt.identify namespaces and const alias chains; inspect resolves cross-file errors ([#117](https://github.com/EvanGribar/Callsign/issues/117)) ([e2d56a1](https://github.com/EvanGribar/Callsign/commit/e2d56a1cb9cd954996153345adb1156d708abef5)), closes [#96](https://github.com/EvanGribar/Callsign/issues/96)


### Performance Improvements

* cache boundary realpaths, batch git for check --changed, parse once in annotate ([#124](https://github.com/EvanGribar/Callsign/issues/124)) ([97f11c0](https://github.com/EvanGribar/Callsign/commit/97f11c08f61ccb74a93f58b60a5f72c349179191)), closes [#104](https://github.com/EvanGribar/Callsign/issues/104)

## [0.5.0](https://github.com/EvanGribar/Callsign/compare/v0.4.0...v0.5.0) (2026-12-10)


### Features

* callsign recover rebuilds a lost or damaged registry without losing a code ([#63](https://github.com/EvanGribar/Callsign/issues/63)) ([18f771f](https://github.com/EvanGribar/Callsign/commit/18f771fa815ebcc34414a17cc1759321341eaa95))
* compatibility policy, replay of every past release, and format-version handling ([#59](https://github.com/EvanGribar/Callsign/issues/59)) ([6690a2c](https://github.com/EvanGribar/Callsign/commit/6690a2cf7148313f21f6c06caada1842bcb55dd7))
* protect registry history (check --base, retired-code reuse, generate --fix-reused) ([#58](https://github.com/EvanGribar/Callsign/issues/58)) ([c2f3071](https://github.com/EvanGribar/Callsign/commit/c2f3071d973e9c89880152edbaff0786c8886422))
* **security:** SBOMs, provenance, pinned deps and hostile-input hardening ([#60](https://github.com/EvanGribar/Callsign/issues/60)) ([87efcfe](https://github.com/EvanGribar/Callsign/commit/87efcfe0687ac6b7f811ea56fdb8269a83664adf))


### Bug Fixes

* **action:** retry the CLI tarball download up to 3 times ([#55](https://github.com/EvanGribar/Callsign/issues/55)) ([3179ef5](https://github.com/EvanGribar/Callsign/commit/3179ef589926e7cf78c66a6033cfd7c1178a2c73))
* address CodeQL findings and raise the test timeout for slow runners ([#67](https://github.com/EvanGribar/Callsign/issues/67)) ([94e29a6](https://github.com/EvanGribar/Callsign/commit/94e29a6b97762a75f60f51718d270b6b1b317370))


### Performance Improvements

* **cli:** CLI scale benchmark and fix quadratic first generate ([#62](https://github.com/EvanGribar/Callsign/issues/62)) ([221a0e1](https://github.com/EvanGribar/Callsign/commit/221a0e1ac55faabdde108f76fbf5129d2b97e5d2))

## [0.4.0](https://github.com/EvanGribar/Callsign/compare/v0.3.1...v0.4.0) (2026-12-09)


### Features

* **action:** first-party GitHub Action ([#40](https://github.com/EvanGribar/Callsign/issues/40)) ([0a11c72](https://github.com/EvanGribar/Callsign/commit/0a11c72295bb9a0fdd6464fd20972ffc1cdaf020))
* **benchmark:** runtime performance and bundle-size benchmark ([#42](https://github.com/EvanGribar/Callsign/issues/42)) ([0a847e3](https://github.com/EvanGribar/Callsign/commit/0a847e3016bad6453ade1f06a6187e0f66306dea))
* **init:** summarize unproven throws and recommend strict or baseline ([#45](https://github.com/EvanGribar/Callsign/issues/45)) ([e27a25d](https://github.com/EvanGribar/Callsign/commit/e27a25d8655e8ac1debb26720c157fa08dc1da44))
* one-command onboarding with callsign setup and a release installer ([#52](https://github.com/EvanGribar/Callsign/issues/52)) ([c775172](https://github.com/EvanGribar/Callsign/commit/c775172217609166957c894d3ec8d101d6bd6c71))


### Bug Fixes

* **action:** name the listing "Callsign for GitHub" ([#50](https://github.com/EvanGribar/Callsign/issues/50)) ([1630cec](https://github.com/EvanGribar/Callsign/commit/1630cec58cce40663821736627d764dbd98d9389))
* **doctor:** version-pinned doc URLs and self-contained fix instructions ([#39](https://github.com/EvanGribar/Callsign/issues/39)) ([8a4d2d9](https://github.com/EvanGribar/Callsign/commit/8a4d2d99bc84dc64e7625aef62f11f0ca687d043))


### Performance Improvements

* **runtime:** batch random bytes in createIncidentId (1.8 µs to 0.3 µs) ([#47](https://github.com/EvanGribar/Callsign/issues/47)) ([3736bef](https://github.com/EvanGribar/Callsign/commit/3736bef861a0cc8e3003d85e388ffd83b4c97590))

## [0.3.1](https://github.com/EvanGribar/Callsign/compare/v0.3.0...v0.3.1) (2026-12-09)


### Bug Fixes

* **release:** record the CLI surface of every release and commit new files in the sync job ([#37](https://github.com/EvanGribar/Callsign/issues/37)) ([0ac36ec](https://github.com/EvanGribar/Callsign/commit/0ac36ecc12150ddc40de51128430af06e92fc3db))

## [0.3.0](https://github.com/EvanGribar/Callsign/compare/v0.2.0...v0.3.0) (2026-12-09)


### Features

* **benchmark:** real-world compatibility benchmark on pinned open-source repos ([#23](https://github.com/EvanGribar/Callsign/issues/23)) ([08f1d79](https://github.com/EvanGribar/Callsign/commit/08f1d79389dff9bd370bf1b80c207a8b2e464b2b))
* **cli:** account for every throw statement in scan, generate and check ([#33](https://github.com/EvanGribar/Callsign/issues/33)) ([9c20615](https://github.com/EvanGribar/Callsign/commit/9c206151b76477110148199abb90044f6a1b2721))
* **cli:** baseline enforcement and configurable enforcement levels ([#24](https://github.com/EvanGribar/Callsign/issues/24)) ([541da0f](https://github.com/EvanGribar/Callsign/commit/541da0fa0913ae34dfcf3354af020c453f232f75))
* **cli:** callsign diff between releases, branches and the working tree ([#26](https://github.com/EvanGribar/Callsign/issues/26)) ([42744ad](https://github.com/EvanGribar/Callsign/commit/42744ade38fcb8be5654c094fada231cb3701f53))
* **cli:** callsign doctor to diagnose the whole setup ([#29](https://github.com/EvanGribar/Callsign/issues/29)) ([6aeefb0](https://github.com/EvanGribar/Callsign/commit/6aeefb09452969a543cbc5f0df54300e2dd2a063))
* **cli:** expand error detection (path aliases, package errors, strict check) ([#21](https://github.com/EvanGribar/Callsign/issues/21)) ([c686cf1](https://github.com/EvanGribar/Callsign/commit/c686cf12caf97ea6abf7a3fcd98f4be5ffd63a9a))
* **cli:** label dry-run codes provisional and keep static template message patterns ([#34](https://github.com/EvanGribar/Callsign/issues/34)) ([55db02a](https://github.com/EvanGribar/Callsign/commit/55db02a3648c2b789b48049162aa1c4cec1e838f))
* **cli:** monorepo support with per-package projects and cross-workspace imports ([#30](https://github.com/EvanGribar/Callsign/issues/30)) ([6ba21a2](https://github.com/EvanGribar/Callsign/commit/6ba21a2fb68fcf38959760d27baf461698bcca52))
* **cli:** recognize error classes from class factories like @fastify/error ([#25](https://github.com/EvanGribar/Callsign/issues/25)) ([97add00](https://github.com/EvanGribar/Callsign/commit/97add00160ab6556b1679d0487e98d98a91a3664))
* **runtime:** Express, Hono and Fastify error handlers ([#31](https://github.com/EvanGribar/Callsign/issues/31)) ([0211d6a](https://github.com/EvanGribar/Callsign/commit/0211d6a51e96bd5d049c32dfa3e56d73a98778b4))
* **runtime:** observability integrations for Sentry, OpenTelemetry, Pino and PostHog ([#27](https://github.com/EvanGribar/Callsign/issues/27)) ([bdc703a](https://github.com/EvanGribar/Callsign/commit/bdc703a8bbeacdddb643305445e24e4a196ce644))
* **skills:** enforce skill/CLI compatibility and test the packaged workflow ([#32](https://github.com/EvanGribar/Callsign/issues/32)) ([8101ef2](https://github.com/EvanGribar/Callsign/commit/8101ef20e892b248ea75784b1eb7f0680a59676b))
* **skills:** pin a verified release with SHA-256 hashes in the setup skill ([#35](https://github.com/EvanGribar/Callsign/issues/35)) ([6f80ed0](https://github.com/EvanGribar/Callsign/commit/6f80ed03b80b1c570fe07e4c382b5a7af8ef34b2))


### Bug Fixes

* **benchmark:** keep compat clone cache out of dot folders ([#28](https://github.com/EvanGribar/Callsign/issues/28)) ([f43ebed](https://github.com/EvanGribar/Callsign/commit/f43ebedd95e57b38ec57ac3fede5ecbd5e70b573))

## [0.2.0](https://github.com/EvanGribar/Callsign/compare/v0.1.0...v0.2.0) (2026-12-08)


### Features

* **cli:** fix duplicate codes and inspect older releases ([#14](https://github.com/EvanGribar/Callsign/issues/14)) ([f6491ff](https://github.com/EvanGribar/Callsign/commit/f6491ff6f691bdd076aab6dcafe918204fe26c35))
* **cli:** fix hints in check --json and check --changed ([#13](https://github.com/EvanGribar/Callsign/issues/13)) ([97d8bad](https://github.com/EvanGribar/Callsign/commit/97d8badf3ae7f0478a38343fb7a5497c9a7e33c2))
* **cli:** follow helper-object throws and resolve registry merge conflicts ([#19](https://github.com/EvanGribar/Callsign/issues/19)) ([3e125e8](https://github.com/EvanGribar/Callsign/commit/3e125e8d145123b3f101ddc55b9fe30ed291d53e))

## [0.1.0] - 2026-12-07

First public release. Callsign is distributed through GitHub Releases (package tarballs with
`SHA256SUMS`) and coding agent plugins. It is not published to the npm registry.

### Added

- `@callsign/cli`: Babel-based scanner, line-independent registry (`.callsign/errors.json`)
  and the `callsign` command with `init`, `scan`, `generate`, `check`, `inspect`, `list`
  and `manifest`. Every command supports `--json`.
- Detection of supported error sites: `throw new X(...)` and `Error(...)` without `new` for the
  built-in error types; custom error classes whose `extends` chain ends at a built-in error,
  declared locally or imported from scanned files (relative imports, aliases, re-exports,
  barrels, default exports and CommonJS); error factories where every `return` creates an
  error; and `Promise.reject(<error>)` and `reject(<error>)` in Promise executors. The registry
  `kind` of a custom error is its class name.
- Ambiguous locations (package imports, path aliases, member expressions, unproven classes or
  factories) are reported by `scan` and `generate` under `ambiguous` with a reason, and never
  transformed.
- `@callsign/runtime`: dependency-free `identify()`, `getErrorCode()`, `findErrorCode()`,
  `isIdentified()` and `createIncidentId()`, for ES modules and CommonJS.
- `@callsign/runtime/http`: RFC 9457 problem details responses.
- `@callsign/runtime/next`: Next.js App Router helpers (`withCallsign`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`).
- Agent skill (`skills/callsign/SKILL.md`) for investigating and registering errors.
- Next.js demo app with an end-to-end test against a production build.
- Release workflow that builds, verifies and attaches the package tarballs to a GitHub release.
- CI check that the Next.js demo installs from tarball URLs with npm and pnpm, including the
  lockfile, a clean install from it and a production build.
- Claude Code plugin marketplace (`.claude-plugin/marketplace.json`), Codex plugin marketplace
  (`.agents/plugins/marketplace.json`) and the shared `callsign` plugin in `plugins/callsign`.
- `callsign-setup` agent skill: install Callsign from GitHub Releases, configure and upgrade it.
  Both skills install through skills.sh (`npx skills add EvanGribar/Callsign`).

[0.1.0]: https://github.com/EvanGribar/Callsign/releases/tag/v0.1.0
