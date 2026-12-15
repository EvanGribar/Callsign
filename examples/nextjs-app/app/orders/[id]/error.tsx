"use client";

import { readErrorReport } from "@callsign/runtime/next/client";

export default function OrderError({ error }: { error: Error & { digest?: string } }) {
  const { code, reference, digest } = readErrorReport(error);
  return (
    <main>
      <h1>Something went wrong.</h1>
      <p>We couldn&apos;t load this order.</p>
      {code ? (
        <p>
          Error code: <code data-testid="error-code">{code}</code>
          {reference ? (
            <>
              {" "}
              (incident <code data-testid="incident-id">{reference}</code>)
            </>
          ) : null}
        </p>
      ) : (
        <p>Reference: {digest ?? "unavailable"}</p>
      )}
    </main>
  );
}
