# Runtime performance results (generated)

Measured on AMD Ryzen 7 PRO 8840HS w/ Radeon 780M Graphics  (16 cores), win32 x64, Node v24.13.0 (V8 13.6.233.17-node.37), @callsign/runtime 0.6.0.
Median of 21 rounds per scenario, baseline and Callsign runs interleaved. Absolute numbers depend on the machine; compare the rows within a table.

## Bundle size

What a consumer's bundler ships (tree-shaken ESM, minified, browser target) when importing only the listed names.

| Import | Minified | Gzip | Brotli |
|---|---:|---:|---:|
| `. { identify, getErrorCode }` | 496 B | 308 B | 272 B |
| `. { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId }` | 1417 B | 761 B | 691 B |
| `/http { toProblemDetails, problemResponse }` | 2967 B | 1511 B | 1297 B |
| `/next { withCallsign }` | 4720 B | 2278 B | 1988 B |
| `/next { exposeErrorCode, parseErrorDigest }` | 2331 B | 1184 B | 1046 B |
| `/next { identify }` | 1539 B | 818 B | 735 B |
| `/next/client { readErrorReport }` | 1082 B | 568 B | 511 B |
| `/express { callsignErrorHandler }` | 3990 B | 1900 B | 1656 B |
| `/hono { callsignErrorHandler }` | 4042 B | 1908 B | 1661 B |
| `/fastify { callsignErrorHandler }` | 4148 B | 1956 B | 1715 B |
| `/observability { sentryIntegration }` | 805 B | 472 B | 413 B |
| `/observability { recordSpanError }` | 661 B | 406 B | 346 B |
| `/observability { pinoLogFormatter }` | 622 B | 386 B | 338 B |
| `/observability { errorAttributes }` | 516 B | 342 B | 299 B |

All published JavaScript in the package (every entry point, unminified): ESM 36127 B (14554 B gzip), CommonJS 38834 B (15418 B gzip).

## Speed

### Creating and throwing an error

The hot path adopters actually pay for: construct, throw, catch.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Error, throw, catch | 4.89 µs | 204 k |
| Callsign: identify(new Error), throw, catch | 5.61 µs | 178 k |
| Callsign (Next.js entry): identify(new Error) with digest, throw, catch | 7.54 µs | 133 k |
| plain: new Error (no throw) | 4.61 µs | 217 k |
| Callsign: identify(new Error) (no throw) | 5.26 µs | 190 k |

| Callsign scenario | Median paired difference | Negative rounds |
|---|---:|---:|
| Callsign: identify(new Error), throw, catch | +787 ns | 5 |
| Callsign (Next.js entry): identify(new Error) with digest, throw, catch | +2.74 µs | 0 |
| Callsign: identify(new Error) (no throw) | +301 ns | 4 |

### Reading a code

Looking an identifier up on an error you caught.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| getErrorCode (identified) | 33.2 ns | 30.10 M |
| getErrorCode (plain error) | 15.6 ns | 64.18 M |
| isIdentified (identified) | 29.6 ns | 33.84 M |
| findErrorCode (code on the error itself) | 72.7 ns | 13.76 M |
| findErrorCode (code 2 causes deep) | 142 ns | 7.04 M |
| findErrorCode (3-deep chain, no code) | 132 ns | 7.57 M |
| createIncidentId | 655 ns | 1.53 M |

### RFC 9457 problem responses (/http)

Building the client-safe JSON body.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain: new Response(JSON.stringify({...})) | 4.06 µs | 246 k |
| toProblemDetails | 786 ns | 1.27 M |
| problemResponse(toProblemDetails) | 7.30 µs | 137 k |

| Callsign scenario | Median paired difference | Negative rounds |
|---|---:|---:|
| problemResponse(toProblemDetails) | +2.50 µs | 0 |

### Framework error handlers

One handled error per operation, with logging silenced. The baseline is the smallest handler that sends a JSON 500.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| Express: plain handler | 151 ns | 6.64 M |
| Express: callsignErrorHandler | 2.49 µs | 402 k |
| Hono: plain onError | 4.04 µs | 247 k |
| Hono: callsignErrorHandler | 7.60 µs | 132 k |
| Fastify: plain error handler | 159 ns | 6.29 M |
| Fastify: callsignErrorHandler | 2.32 µs | 432 k |

| Callsign scenario | Median paired difference | Negative rounds |
|---|---:|---:|
| Express: callsignErrorHandler | +2.33 µs | 0 |
| Hono: callsignErrorHandler | +3.75 µs | 0 |
| Fastify: callsignErrorHandler | +2.14 µs | 0 |

### Next.js route handlers

Awaiting a handler: its success path (no error) and its failure path.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| plain handler, success | 2.53 µs | 395 k |
| withCallsign handler, success | 2.79 µs | 358 k |
| plain try/catch, failure | 11.88 µs | 84 k |
| withCallsign handler, failure | 18.90 µs | 53 k |
| exposeErrorCode (identified) | 7.32 µs | 137 k |
| readErrorReport (digest from the server) | 265 ns | 3.77 M |
| parseErrorDigest | 176 ns | 5.69 M |

| Callsign scenario | Median paired difference | Negative rounds |
|---|---:|---:|
| withCallsign handler, success | +260 ns | 6 |
| withCallsign handler, failure | +6.81 µs | 0 |

### Observability helpers

Work added per captured error. There is no baseline: without Callsign this step does not exist.

| Scenario | Time per operation | Operations per second |
|---|---:|---:|
| pinoLogFormatter | 72.6 ns | 13.78 M |
| errorAttributes | 71.2 ns | 14.05 M |
| sentryIntegration().processEvent | 77.9 ns | 12.84 M |
| recordSpanError (fake span) | 68.6 ns | 14.57 M |
