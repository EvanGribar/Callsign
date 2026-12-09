# Runtime performance results (generated)

Measured on Intel(R) Xeon(R) Processor @ 2.30GHz (4 cores), linux x64, Node v22.23.5 (V8 12.4.254.21-node.57), @callsign/runtime 0.3.1.
Median of 21 rounds per scenario, baseline and Callsign runs interleaved. Absolute numbers depend on the machine; compare the rows within a table.

## Bundle size

What a consumer's bundler ships (tree-shaken ESM, minified, browser target) when importing only the listed names.

| Import | Minified | Gzip | Brotli |
|---|---:|---:|---:|
| `. { identify, getErrorCode }` | 464 B | 291 B | 246 B |
| `. { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId }` | 1320 B | 723 B | 652 B |
| `/http { toProblemDetails, problemResponse }` | 2020 B | 1126 B | 974 B |
| `/next { withCallsign }` | 3249 B | 1671 B | 1441 B |
| `/next { exposeErrorCode, parseErrorDigest }` | 2078 B | 1108 B | 986 B |
| `/express { callsignErrorHandler }` | 2740 B | 1408 B | 1241 B |
| `/hono { callsignErrorHandler }` | 2855 B | 1434 B | 1270 B |
| `/fastify { callsignErrorHandler }` | 2845 B | 1418 B | 1253 B |
| `/observability { sentryIntegration }` | 728 B | 440 B | 379 B |
| `/observability { recordSpanError }` | 643 B | 398 B | 340 B |
| `/observability { pinoLogFormatter }` | 604 B | 379 B | 331 B |
| `/observability { errorAttributes }` | 498 B | 333 B | 292 B |

All published JavaScript in the package (every entry point, unminified): ESM 24818 B (10300 B gzip), CommonJS 26634 B (10945 B gzip).

## Speed

### Creating and throwing an error

The hot path adopters actually pay for: construct, throw, catch.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Error, throw, catch | 1.94 µs | 517 k |
| Callsign: identify(new Error), throw, catch | 2.04 µs | 490 k |
| plain: new Error (no throw) | 1.86 µs | 538 k |
| Callsign: identify(new Error) (no throw) | 1.97 µs | 509 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Callsign: identify(new Error), throw, catch | +106 ns |
| Callsign: identify(new Error) (no throw) | +108 ns |

### Reading a code

Looking an identifier up on an error you caught.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| getErrorCode (identified) | 15.8 ns | 63.34 M |
| getErrorCode (plain error) | 7.1 ns | 141.35 M |
| isIdentified (identified) | 15.8 ns | 63.40 M |
| findErrorCode (code on the error itself) | 35.6 ns | 28.06 M |
| findErrorCode (code 2 causes deep) | 69.1 ns | 14.48 M |
| findErrorCode (3-deep chain, no code) | 64.6 ns | 15.47 M |
| createIncidentId | 286 ns | 3.50 M |

### RFC 9457 problem responses (/http)

Building the client-safe JSON body.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Response(JSON.stringify({...})) | 2.18 µs | 458 k |
| toProblemDetails | 382 ns | 2.62 M |
| problemResponse(toProblemDetails) | 3.54 µs | 283 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| toProblemDetails | -1.80 µs |

### Framework error handlers

One handled error per operation, with logging silenced. The baseline is the smallest handler that sends a JSON 500.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| Express: plain handler | 95.2 ns | 10.50 M |
| Express: callsignErrorHandler | 868 ns | 1.15 M |
| Hono: plain onError | 2.29 µs | 437 k |
| Hono: callsignErrorHandler | 3.52 µs | 284 k |
| Fastify: plain error handler | 96.9 ns | 10.32 M |
| Fastify: callsignErrorHandler | 875 ns | 1.14 M |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Express: callsignErrorHandler | +773 ns |
| Hono: callsignErrorHandler | +1.23 µs |
| Fastify: callsignErrorHandler | +778 ns |

### Next.js route handlers

Awaiting a handler: its success path (no error) and its failure path.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain handler, success | 1.31 µs | 765 k |
| withCallsign handler, success | 1.19 µs | 838 k |
| plain try/catch, failure | 2.68 µs | 373 k |
| withCallsign handler, failure | 4.99 µs | 200 k |
| exposeErrorCode (identified) | 2.72 µs | 368 k |
| parseErrorDigest | 108 ns | 9.23 M |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| withCallsign handler, success | -114 ns |
| withCallsign handler, failure | +2.31 µs |

### Observability helpers

Work added per captured error. There is no baseline: without Callsign this step does not exist.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| pinoLogFormatter | 44.5 ns | 22.50 M |
| errorAttributes | 38.5 ns | 26.00 M |
| sentryIntegration().processEvent | 47.8 ns | 20.93 M |
| recordSpanError (fake span) | 34.1 ns | 29.34 M |
