# Runtime performance results (generated)

Measured on Intel(R) Xeon(R) Processor @ 2.30GHz (4 cores), linux x64, Node v22.23.5 (V8 12.4.254.21-node.57), @callsign/runtime 0.3.1.
Median of 21 rounds per scenario, baseline and Callsign runs interleaved. Absolute numbers depend on the machine; compare the rows within a table.

## Bundle size

What a consumer's bundler ships (tree-shaken ESM, minified, browser target) when importing only the listed names.

| Import | Minified | Gzip | Brotli |
|---|---:|---:|---:|
| `. { identify, getErrorCode }` | 464 B | 291 B | 246 B |
| `. { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId }` | 1070 B | 601 B | 543 B |
| `/http { toProblemDetails, problemResponse }` | 1770 B | 1008 B | 866 B |
| `/next { withCallsign }` | 2999 B | 1556 B | 1339 B |
| `/next { exposeErrorCode, parseErrorDigest }` | 1828 B | 987 B | 870 B |
| `/express { callsignErrorHandler }` | 2490 B | 1288 B | 1133 B |
| `/hono { callsignErrorHandler }` | 2605 B | 1319 B | 1165 B |
| `/fastify { callsignErrorHandler }` | 2595 B | 1304 B | 1143 B |
| `/observability { sentryIntegration }` | 728 B | 440 B | 379 B |
| `/observability { recordSpanError }` | 643 B | 398 B | 340 B |
| `/observability { pinoLogFormatter }` | 604 B | 379 B | 331 B |
| `/observability { errorAttributes }` | 498 B | 333 B | 292 B |

All published JavaScript in the package (every entry point, unminified): ESM 23908 B (9959 B gzip), CommonJS 25724 B (10603 B gzip).

## Speed

### Creating and throwing an error

The hot path adopters actually pay for: construct, throw, catch.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Error, throw, catch | 1.94 µs | 516 k |
| Callsign: identify(new Error), throw, catch | 2.05 µs | 488 k |
| plain: new Error (no throw) | 1.86 µs | 538 k |
| Callsign: identify(new Error) (no throw) | 1.98 µs | 506 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Callsign: identify(new Error), throw, catch | +110 ns |
| Callsign: identify(new Error) (no throw) | +119 ns |

### Reading a code

Looking an identifier up on an error you caught.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| getErrorCode (identified) | 15.5 ns | 64.61 M |
| getErrorCode (plain error) | 7.1 ns | 140.85 M |
| isIdentified (identified) | 14.2 ns | 70.30 M |
| findErrorCode (code on the error itself) | 30.9 ns | 32.34 M |
| findErrorCode (code 2 causes deep) | 65.9 ns | 15.17 M |
| findErrorCode (3-deep chain, no code) | 63.1 ns | 15.84 M |
| createIncidentId | 1.83 µs | 547 k |

### RFC 9457 problem responses (/http)

Building the client-safe JSON body.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Response(JSON.stringify({...})) | 3.10 µs | 323 k |
| toProblemDetails | 1.77 µs | 566 k |
| problemResponse(toProblemDetails) | 7.43 µs | 135 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| toProblemDetails | -1.33 µs |

### Framework error handlers

One handled error per operation, with logging silenced. The baseline is the smallest handler that sends a JSON 500.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| Express: plain handler | 121 ns | 8.29 M |
| Express: callsignErrorHandler | 2.70 µs | 370 k |
| Hono: plain onError | 3.03 µs | 330 k |
| Hono: callsignErrorHandler | 5.83 µs | 172 k |
| Fastify: plain error handler | 112 ns | 8.96 M |
| Fastify: callsignErrorHandler | 2.49 µs | 401 k |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| Express: callsignErrorHandler | +2.58 µs |
| Hono: callsignErrorHandler | +2.80 µs |
| Fastify: callsignErrorHandler | +2.38 µs |

### Next.js route handlers

Awaiting a handler: its success path (no error) and its failure path.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain handler, success | 1.71 µs | 585 k |
| withCallsign handler, success | 1.56 µs | 639 k |
| plain try/catch, failure | 2.89 µs | 347 k |
| withCallsign handler, failure | 7.62 µs | 131 k |
| exposeErrorCode (identified) | 4.63 µs | 216 k |
| parseErrorDigest | 105 ns | 9.56 M |

| Callsign scenario | Time added vs its plain baseline |
|---|---:|
| withCallsign handler, success | -144 ns |
| withCallsign handler, failure | +4.74 µs |

### Observability helpers

Work added per captured error. There is no baseline: without Callsign this step does not exist.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| pinoLogFormatter | 46.6 ns | 21.47 M |
| errorAttributes | 39.6 ns | 25.27 M |
| sentryIntegration().processEvent | 50.8 ns | 19.69 M |
| recordSpanError (fake span) | 35.6 ns | 28.09 M |
