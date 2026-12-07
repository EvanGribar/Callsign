"use client";

import { parseErrorDigest } from "@resolve-errors/runtime/next";

export default function OrderError({ error }: { error: Error & { digest?: string } }) {
  const ref = parseErrorDigest(error.digest);
  return (
    <main>
      <h1>Something went wrong.</h1>
      <p>We couldn&apos;t load this order.</p>
      {ref ? (
        <p>
          Error code: <code data-testid="error-code">{ref.code}</code>
          {ref.incidentId ? (
            <>
              {" "}
              (incident <code data-testid="incident-id">{ref.incidentId}</code>)
            </>
          ) : null}
        </p>
      ) : (
        <p>Reference: {error.digest ?? "unavailable"}</p>
      )}
    </main>
  );
}
