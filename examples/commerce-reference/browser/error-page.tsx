"use client";

import { readErrorReport } from "@callsign-dev/runtime/next/client";

// Commerce's own error page, unchanged except that it shows the code and the reference when the
// error has them. An error with no code (or only Next.js's own hash) shows neither.
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const report = readErrorReport(error);
  return (
    <div className="mx-auto my-4 flex max-w-xl flex-col rounded-lg border border-neutral-200 bg-white p-8 md:p-12 dark:border-neutral-800 dark:bg-black">
      <h2 className="text-xl font-bold">Oh no!</h2>
      <p className="my-2">
        There was an issue with our storefront. This could be a temporary issue,
        please try your action again.
      </p>
      {report.code ? (
        <p className="text-sm text-neutral-500">
          Error code {report.code}
          {report.reference ? `, ref ${report.reference}` : ""}
        </p>
      ) : null}
      <button
        className="mx-auto mt-4 flex w-full items-center justify-center rounded-full bg-blue-600 p-4 tracking-wide text-white hover:opacity-90"
        onClick={() => reset()}
      >
        Try Again
      </button>
    </div>
  );
}
