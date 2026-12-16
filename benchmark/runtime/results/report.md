# Runtime performance results (generated)

Measured on Intel(R) Xeon(R) Processor @ 2.10GHz (4 cores), linux x64, Node v22.23.5 (V8 12.4.254.21-node.57), @callsign/runtime 0.5.0.
Median of 21 rounds per scenario, baseline and Callsign runs interleaved. Absolute numbers depend on the machine; compare the rows within a table.

## Bundle size

What a consumer's bundler ships (tree-shaken ESM, minified, browser target) when importing only the listed names.

| Import | Minified | Gzip | Brotli |
|---|---:|---:|---:|
| `. { identify, getErrorCode }` | 464 B | 291 B | 246 B |
| `. { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId }` | 1320 B | 723 B | 652 B |
| `/http { toProblemDetails, problemResponse }` | 2020 B | 1126 B | 974 B |
| `/next { withCallsign }` | 3249 B | 1674 B | 1448 B |
| `/next { exposeErrorCode, parseErrorDigest }` | 2078 B | 1109 B | 983 B |
| `/next { identify }` | 1387 B | 740 B | 669 B |
| `/next/client { readErrorReport }` | 907 B | 517 B | 464 B |
| `/express { callsignErrorHandler }` | 2740 B | 1408 B | 1241 B |
| `/hono { callsignErrorHandler }` | 2855 B | 1434 B | 1270 B |
| `/fastify { callsignErrorHandler }` | 2845 B | 1418 B | 1253 B |
| `/observability { sentryIntegration }` | 763 B | 460 B | 394 B |
| `/observability { recordSpanError }` | 643 B | 398 B | 340 B |
| `/observability { pinoLogFormatter }` | 604 B | 379 B | 331 B |
| `/observability { errorAttributes }` | 498 B | 333 B | 292 B |

All published JavaScript in the package (every entry point, unminified): ESM 30315 B (12429 B gzip), CommonJS 32707 B (13198 B gzip).

## Speed

### Creating and throwing an error

The hot path adopters actually pay for: construct, throw, catch.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Error, throw, catch | 2.40 µs | 417 k |
| Callsign: identify(new Error), throw, catch | 2.59 µs | 386 k |
| Callsign (Next.js entry): identify(new Error) with digest, throw, catch | 3.32 µs | 301 k |
| plain: new Error (no throw) | 2.31 µs | 434 k |
| Callsign: identify(new Error) (no throw) | 2.43 µs | 411 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Callsign: identify(new Error), throw, catch | +195 ns |
| Callsign (Next.js entry): identify(new Error) with digest, throw, catch | +1.01 µs |

### Reading a code

Looking an identifier up on an error you caught.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| getErrorCode (identified) | 17.7 ns | 56.46 M |
| getErrorCode (plain error) | 8.6 ns | 116.60 M |
| isIdentified (identified) | 17.1 ns | 58.65 M |
| findErrorCode (code on the error itself) | 37.9 ns | 26.41 M |
| findErrorCode (code 2 causes deep) | 79.5 ns | 12.58 M |
| findErrorCode (3-deep chain, no code) | 73.3 ns | 13.64 M |
| createIncidentId | 350 ns | 2.86 M |

### RFC 9457 problem responses (/http)

Building the client-safe JSON body.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Response(JSON.stringify({...})) | 2.75 µs | 364 k |
| toProblemDetails | 476 ns | 2.10 M |
| problemResponse(toProblemDetails) | 4.01 µs | 249 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| toProblemDetails | -2.27 µs |

### Framework error handlers

One handled error per operation, with logging silenced. The baseline is the smallest handler that sends a JSON 500.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| Express: plain handler | 116 ns | 8.65 M |
| Express: callsignErrorHandler | 1.14 µs | 881 k |
| Hono: plain onError | 2.92 µs | 342 k |
| Hono: callsignErrorHandler | 4.28 µs | 233 k |
| Fastify: plain error handler | 122 ns | 8.16 M |
| Fastify: callsignErrorHandler | 1.18 µs | 848 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Express: callsignErrorHandler | +1.02 µs |
| Hono: callsignErrorHandler | +1.36 µs |
| Fastify: callsignErrorHandler | +1.06 µs |

### Next.js route handlers

Awaiting a handler: its success path (no error) and its failure path.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain handler, success | 1.65 µs | 608 k |
| withCallsign handler, success | 1.73 µs | 577 k |
| plain try/catch, failure | 3.48 µs | 287 k |
| withCallsign handler, failure | 6.40 µs | 156 k |
| exposeErrorCode (identified) | 3.31 µs | 302 k |
| readErrorReport (digest from the server) | 179 ns | 5.58 M |
| parseErrorDigest | 134 ns | 7.46 M |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| withCallsign handler, success | +88.0 ns |
| withCallsign handler, failure | +2.91 µs |

### Observability helpers

Work added per captured error. There is no baseline: without Callsign this step does not exist.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| pinoLogFormatter | 48.2 ns | 20.77 M |
| errorAttributes | 39.7 ns | 25.21 M |
| sentryIntegration().processEvent | 50.4 ns | 19.85 M |
| recordSpanError (fake span) | 36.5 ns | 27.38 M |
