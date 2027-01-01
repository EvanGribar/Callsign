"use client";

import { readErrorReport } from "@callsign-dev/runtime/next/client";

export default function OrderError({ error }: { error: Error & { digest?: string } }) {
  const { code, incidentId } = readErrorReport(error);
  return (
    <main>
      <h1>Something went wrong.</h1>
      <p>We couldn&apos;t load this order.</p>
      {code ? (
        <p>
          Error code: <code data-testid="error-code">{code}</code>
          {incidentId ? (
            <>
              {" "}
              (incident <code data-testid="incident-id">{incidentId}</code>)
            </>
          ) : null}
        </p>
      ) : (
        <p>Please try again or contact support if the problem persists.</p>
      )}
    </main>
  );
}
