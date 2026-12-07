# @resolve-errors/runtime

The tiny, dependency-free runtime for [Resolve](https://github.com/EvanGribar/Resolve) error
identifiers. It ships with your app; the [`@resolve-errors/cli`](https://www.npmjs.com/package/@resolve-errors/cli)
dev dependency inserts the calls for you.

```ts
import { identify, findErrorCode } from "@resolve-errors/runtime";

throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");

findErrorCode(err); // "APP-8F29C2A1", following `cause`
```

- `@resolve-errors/runtime/http`: RFC 9457 problem details (`toProblemDetails`, `problemResponse`).
- `@resolve-errors/runtime/next`: Next.js App Router helpers (`withResolve`,
  `withExposedErrorCode`, `parseErrorDigest`, `createOnRequestError`). Does not import `next`.

Works in ES modules and CommonJS. The runtime never throws. See the
[main README](https://github.com/EvanGribar/Resolve#readme) for details.

MIT License.
