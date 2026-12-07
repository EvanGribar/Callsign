# @callsign/runtime

The tiny, dependency-free runtime for [Callsign](https://github.com/EvanGribar/Callsign) error
identifiers. It ships with your app; the [`@callsign/cli`](https://www.npmjs.com/package/@callsign/cli)
dev dependency inserts the calls for you.

```ts
import { identify, findErrorCode } from "@callsign/runtime";

throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");

findErrorCode(err); // "APP-8F29C2A1", following `cause`
```

- `@callsign/runtime/http`: RFC 9457 problem details (`toProblemDetails`, `problemResponse`).
- `@callsign/runtime/next`: Next.js App Router helpers (`withCallsign`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`). Does not import `next`.

Works in ES modules and CommonJS. The runtime never throws. See the
[main README](https://github.com/EvanGribar/Callsign#readme) for details.

MIT License.
